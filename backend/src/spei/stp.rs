//! STP (Sistema de Transferencias y Pagos, participante SPEI 90646): el
//! participante liquidador de producción detrás de [`Pasarela`].
//!
//! # Contrato
//!
//! Verificado en el SDK oficial de STP para Python, `stpmex` 3.15.1 de PyPI
//! (`auth.py`, `client.py`, `resources/base.py` y `resources/ordenes.py`).
//! Nada de lo que sigue se supone:
//!
//! - **registraOrden**: `PUT {STP_URL_BASE}/speiws/rest/ordenPago/registra`
//!   con la orden en JSON, `empresa` y `firma`. Responde
//!   `{"resultado":{"id":N}}`: `N > 0` es el id de la orden en STP; con
//!   `descripcionError`, un error (`N ≤ 0`).
//! - **consultaOrden**: `POST {STP_URL_CONSULTA}/efws/API/consultaOrden` con
//!   `{empresa, claveRastreo, tipoOrden: "E", fechaOperacion, firma}`.
//!   `fechaOperacion` (`AAAAMMDD`) solo para un día anterior: sin ella, STP
//!   consulta su día de operación vigente (el siguiente hábil tras el corte).
//!   Responde `{"estado":0,"mensaje":...,"respuesta":{...}}`; `estado` 6: sin
//!   datos; 8: fecha futura.
//! - **Firma**: RSA PKCS#1 v1.5 con SHA-256, en base64, de la *cadena
//!   original*: `||`, los 34 campos de [`CAMPOS_ORDEN`] separados por `|` y
//!   `||` (el monto con dos decimales; un campo ausente, vacío). La de la
//!   consulta: `||empresa|claveRastreo|tipoOrden|fechaOperacion||`.
//!
//! La llave es la que la empresa da de alta en STP, en PKCS#8 cifrado
//! (PBES2: PBKDF2 con AES o 3DES); se descifra al arrancar (config.rs) y ring
//! firma con ella (RSA de 2048 a 4096 bits). Su certificado es también el de
//! cliente en el mTLS con STP.
//!
//! # Qué cuenta como rechazo
//!
//! El despachador reembolsa al cliente el rechazo de un primer intento
//! ([`super::outbound`]), así que solo es [`Registro::Rechazada`] lo que
//! prueba que STP no registró la orden: los errores de validación que el SDK
//! reconoce por su id y su texto (firma, campo obligatorio, empresa, cuenta,
//! institución, tipo de cuenta, monto, CLABE de otro banco, misma cuenta,
//! clave de rastreo inválida, rechazo de STP), con causa [`CAUSA_RECHAZO`] y
//! un motivo neutro, nunca el texto de STP. Cualquier otra respuesta ("clave
//! de rastreo ya utilizada", "no se recibió respuesta del servicio", un error
//! HTTP, un cuerpo ilegible) es un resultado desconocido
//! ([`ErrorPasarela::Transitorio`]): se consulta antes de reenviar y nunca se
//! reembolsa por ella.
//!
//! # Estados
//!
//! Mapeo conservador de los 34 estados de STP ([`ESTADOS`]): liquidada (LQ,
//! TLQ), devuelta (D, TD), cancelada (CN, CL, CA, RA, RL, RB, EL, TCL) y en
//! proceso todos los demás, XD ("por devolver") incluido: el dinero aún no
//! regresa, así que no se reembolsa, y un centavo de verificación que el banco
//! está devolviendo no verifica nada. Un código fuera del catálogo es un
//! error, nunca un reembolso.
//!
//! # CEP
//!
//! El SDK no documenta en consultaOrden los datos del CEP (el titular que
//! informa el banco receptor) y aquí no se suponen: el titular, con su RFC o
//! CURP, llega firmado con HMAC a `/spei/webhook/cep` (o con el estado, a
//! `/spei/webhook/estado`) desde el relevo del operador. Por eso
//! [`PasarelaStp`] no implementa [`Pasarela::titular_cep`].

use std::{fmt, sync::Arc};

use anyhow::{bail, Context};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::NaiveDate;
use pkcs8::der::Document;
use ring::{
    rand::SystemRandom,
    signature::{RsaKeyPair, RSA_PKCS1_SHA256},
};
use rust_decimal::Decimal;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde_json::Value;
use zeroize::Zeroizing;

use super::{
    hoy_cdmx, participantes,
    pasarela::{ConsultaOrden, ErrorPasarela, EstadoProveedor, Futuro, OrdenPasarela, Pasarela, Registro},
};
use crate::https::{
    certificados_pem, ClienteHttps, ErrorHttps, IdentidadTls, Limites, Metodo, Peticion, Respuesta, Transporte,
    UrlHttps,
};

/// Ruta de registraOrden (sobre `STP_URL_BASE`).
pub const RUTA_REGISTRA: &str = "/speiws/rest/ordenPago/registra";
/// Ruta de consultaOrden (sobre `STP_URL_CONSULTA`).
pub const RUTA_CONSULTA: &str = "/efws/API/consultaOrden";
/// `tipoOrden` de una orden enviada (las nuestras y los centavos de verificación).
pub const TIPO_ORDEN_ENVIADA: &str = "E";

/// Causa con que se guarda un rechazo de STP al registrar (la columna admite
/// de 1 a 99; las de devolución de Banxico son las bajas). El motivo dice el
/// código de STP.
pub const CAUSA_RECHAZO: i16 = 99;

/// Etiqueta PEM de la llave: PKCS#8 cifrado.
const ETIQUETA_LLAVE: &str = "ENCRYPTED PRIVATE KEY";

/// Largo máximo de nombres y concepto (el SDK los recorta a 39).
const MAX_TEXTO: usize = 39;
/// Largo máximo de la clave de rastreo (el SDK la recorta a 29; aquí, una
/// más larga no se envía: recortarla la cambiaría).
const MAX_RASTREO: usize = 29;
/// Tipo de cuenta CLABE.
const CUENTA_CLABE: &str = "40";

// -----------------------------------------------------------------------------
// Credenciales
// -----------------------------------------------------------------------------

/// La llave de firma de la empresa en STP (descifrada) y su certificado.
pub struct CredencialesStp {
    par: RsaKeyPair,
    /// La llave en PKCS#8 sin cifrar, para el certificado de cliente del mTLS.
    pkcs8: Zeroizing<Vec<u8>>,
    certificados: Vec<CertificateDer<'static>>,
}

impl fmt::Debug for CredencialesStp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CredencialesStp")
            .field("bits", &self.bits())
            .field("certificados", &self.certificados.len())
            .field("llave", &"<oculta>")
            .finish()
    }
}

impl CredencialesStp {
    /// Descifra la llave (`STP_LLAVE_PRIVADA_PEM`, PKCS#8 cifrado) con su
    /// contraseña y comprueba que el certificado (`STP_CERTIFICADO_PEM`) sea
    /// el suyo. Lo que haya antes del bloque PEM (los "Bag Attributes" de una
    /// llave exportada de un .p12) se ignora. Los errores nombran la variable,
    /// nunca la contraseña ni la llave.
    pub fn cargar(llave_pem: &str, clave: &str, certificado_pem: &str) -> anyhow::Result<Self> {
        let cifrada = bloque_pem(llave_pem)?;
        let info = pkcs8::EncryptedPrivateKeyInfo::try_from(cifrada.as_bytes())
            .map_err(|_| anyhow::anyhow!("STP_LLAVE_PRIVADA_PEM no es una llave PKCS#8 cifrada válida"))?;
        let llave = info.decrypt(clave.as_bytes()).map_err(|_| {
            anyhow::anyhow!(
                "STP_CLAVE_PRIVADA_PASS no descifra STP_LLAVE_PRIVADA_PEM (o su cifrado no se admite: PBES2 con \
                 PBKDF2 y AES o 3DES)"
            )
        })?;
        let pkcs8 = Zeroizing::new(llave.as_bytes().to_vec());
        let par = RsaKeyPair::from_pkcs8(&pkcs8).map_err(|e| {
            anyhow::anyhow!("STP_LLAVE_PRIVADA_PEM no es una llave RSA de 2048 a 4096 bits que ring admita ({e})")
        })?;
        let bits = par.public().modulus_len() * 8;
        if !(2048..=4096).contains(&bits) {
            bail!("STP_LLAVE_PRIVADA_PEM: la llave RSA debe ser de 2048 a 4096 bits (es de {bits})");
        }
        let certificados = certificados_pem("STP_CERTIFICADO_PEM", certificado_pem)?;
        // `ring` se conserva a propósito por ahora (rustls la marca obsoleta por no traer algoritmos
        // poscuánticos); la migración poscuántica se sigue aparte.
        #[allow(deprecated)]
        let proveedor = rustls::crypto::ring::default_provider();
        // rustls compara la llave pública del certificado con la de la llave.
        rustls::sign::CertifiedKey::from_der(
            certificados.clone(),
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8.to_vec())),
            &proveedor,
        )
        .and_then(|c| c.keys_match())
        .map_err(|e| match e {
            rustls::Error::InconsistentKeys(_) => {
                anyhow::anyhow!("STP_CERTIFICADO_PEM no es el certificado de STP_LLAVE_PRIVADA_PEM")
            }
            otro => anyhow::anyhow!("STP_CERTIFICADO_PEM no se puede usar con STP_LLAVE_PRIVADA_PEM ({otro})"),
        })?;
        Ok(Self { par, pkcs8, certificados })
    }

    /// Tamaño de la llave en bits.
    pub fn bits(&self) -> usize {
        self.par.public().modulus_len() * 8
    }

    /// La llave pública (RSAPublicKey en DER), para verificar firmas.
    pub fn llave_publica(&self) -> &[u8] {
        self.par.public().as_ref()
    }

    /// Firma RSA PKCS#1 v1.5 con SHA-256 de `cadena`, en base64.
    pub fn firmar(&self, cadena: &str) -> anyhow::Result<String> {
        let mut firma = vec![0; self.par.public().modulus_len()];
        self.par
            .sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), cadena.as_bytes(), &mut firma)
            .map_err(|_| anyhow::anyhow!("no se pudo firmar con la llave de STP"))?;
        Ok(BASE64.encode(firma))
    }

    /// El certificado de cliente del mTLS con STP.
    pub fn identidad_tls(&self) -> IdentidadTls {
        IdentidadTls {
            cadena: self.certificados.clone(),
            llave: PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.pkcs8.to_vec())),
        }
    }
}

/// El bloque PEM de la llave cifrada, decodificado.
fn bloque_pem(texto: &str) -> anyhow::Result<Document> {
    let inicio = format!("-----BEGIN {ETIQUETA_LLAVE}-----");
    let fin = format!("-----END {ETIQUETA_LLAVE}-----");
    let (Some(desde), Some(hasta)) = (texto.find(&inicio), texto.find(&fin)) else {
        if texto.contains("PRIVATE KEY") {
            bail!(
                "STP_LLAVE_PRIVADA_PEM debe ser PKCS#8 cifrado ({ETIQUETA_LLAVE}); conviértela con: openssl pkcs8 \
                 -topk8 -v2 aes-256-cbc -in llave.pem -out llave-pkcs8.pem"
            );
        }
        bail!("STP_LLAVE_PRIVADA_PEM no contiene una llave PEM ({ETIQUETA_LLAVE})");
    };
    if hasta < desde {
        bail!("STP_LLAVE_PRIVADA_PEM: bloque PEM mal formado");
    }
    let bloque = &texto[desde..hasta + fin.len()];
    let (_, documento) =
        Document::from_pem(bloque).map_err(|e| anyhow::anyhow!("STP_LLAVE_PRIVADA_PEM: PEM inválido ({e})"))?;
    Ok(documento)
}

/// `STP_EMPRESA`: el nombre de la empresa en STP. Va en la cadena original,
/// así que es ASCII imprimible sin `|`.
pub fn validar_empresa(texto: &str) -> anyhow::Result<String> {
    let empresa = texto.trim();
    let valida = !empresa.is_empty()
        && empresa.len() <= 50
        && empresa.bytes().all(|b| (b == b' ' || b.is_ascii_graphic()) && b != b'|');
    if !valida {
        bail!("STP_EMPRESA debe ser el nombre de la empresa en STP: de 1 a 50 caracteres ASCII, sin '|'");
    }
    Ok(empresa.to_owned())
}

/// Configuración de STP (`STP_*`), ya validada.
#[derive(Debug, Clone)]
pub struct ConfigStp {
    /// Base de registraOrden (`STP_URL_BASE`).
    pub url_base: UrlHttps,
    /// Base de consultaOrden (`STP_URL_CONSULTA`; por omisión, la de `STP_URL_BASE`).
    pub url_consulta: UrlHttps,
    pub empresa: String,
    pub credenciales: Arc<CredencialesStp>,
}

// -----------------------------------------------------------------------------
// Cadena original y cuerpo de una orden
// -----------------------------------------------------------------------------

/// Los campos de la cadena original de una orden, en su orden (el
/// `ORDEN_FIELDNAMES` del SDK).
pub const CAMPOS_ORDEN: [&str; 34] = [
    "institucionContraparte",
    "empresa",
    "fechaOperacion",
    "folioOrigen",
    "claveRastreo",
    "institucionOperante",
    "monto",
    "tipoPago",
    "tipoCuentaOrdenante",
    "nombreOrdenante",
    "cuentaOrdenante",
    "rfcCurpOrdenante",
    "tipoCuentaBeneficiario",
    "nombreBeneficiario",
    "cuentaBeneficiario",
    "rfcCurpBeneficiario",
    "emailBeneficiario",
    "tipoCuentaBeneficiario2",
    "nombreBeneficiario2",
    "cuentaBeneficiario2",
    "rfcCurpBeneficiario2",
    "conceptoPago",
    "conceptoPago2",
    "claveCatUsuario1",
    "claveCatUsuario2",
    "clavePago",
    "referenciaCobranza",
    "referenciaNumerica",
    "tipoOperacion",
    "topologia",
    "usuario",
    "medioEntrega",
    "prioridad",
    "iva",
];

/// Un valor de la orden: texto (cadena JSON) o número (su texto JSON exacto,
/// nunca un f64).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Valor {
    Texto(String),
    Numero(String),
}

impl Valor {
    fn texto(&self) -> &str {
        match self {
            Valor::Texto(t) | Valor::Numero(t) => t,
        }
    }
}

/// Los 34 campos de una orden en el orden de [`CAMPOS_ORDEN`]; `None`, ausente.
pub type CamposOrden = [Option<Valor>; 34];

/// `||campo1|campo2|...|campo34||`, lo que se firma.
pub fn cadena_original(campos: &CamposOrden) -> String {
    let valores: Vec<&str> = campos.iter().map(|c| c.as_ref().map_or("", Valor::texto)).collect();
    format!("||{}||", valores.join("|"))
}

fn poner(campos: &mut CamposOrden, campo: &str, valor: Valor) {
    let i = CAMPOS_ORDEN.iter().position(|c| *c == campo).expect("campo de la cadena original");
    campos[i] = Some(valor);
}

/// Texto para STP, como el SDK: sin espacios en los extremos, recortado a
/// `max` caracteres y sin espacios al final. ASCII imprimible sin `|` (el
/// separador de la cadena original); el texto de una orden ya pasó por
/// [`super::texto_spei`].
fn texto_stp(campo: &str, valor: &str, max: usize) -> Result<String, String> {
    let v = valor.trim();
    if v.is_empty() || !v.bytes().all(|b| (b == b' ' || b.is_ascii_graphic()) && b != b'|') {
        return Err(format!("{campo} vacío o con caracteres que STP no admite"));
    }
    Ok(v[..v.len().min(max)].trim_end().to_owned())
}

fn cuenta_clabe(campo: &str, clabe: &str) -> Result<String, String> {
    let c = clabe.trim();
    if c.len() != 18 || !c.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("{campo} no es una CLABE de 18 dígitos"));
    }
    Ok(c.to_owned())
}

/// Los campos de una orden nuestra para STP. `Err`: la orden no puede ir a
/// STP (nada se envía).
pub fn campos_orden(empresa: &str, o: &OrdenPasarela) -> Result<CamposOrden, String> {
    let beneficiario = cuenta_clabe("la cuenta beneficiaria", &o.beneficiario_clabe)?;
    let banco = &beneficiario[..3];
    if o.banco_receptor.trim() != banco {
        return Err("el banco receptor no es el de la CLABE beneficiaria".into());
    }
    let contraparte = participantes::participante(banco)
        .ok_or_else(|| format!("el banco {banco} no está en el catálogo de participantes SPEI"))?;
    let rastreo = o.clave_rastreo.trim();
    if rastreo.is_empty() || rastreo.len() > MAX_RASTREO || !rastreo.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(format!("la clave de rastreo debe tener de 1 a {MAX_RASTREO} caracteres alfanuméricos"));
    }
    if o.monto <= Decimal::ZERO || o.monto.round_dp(2) != o.monto {
        return Err("el monto debe ser positivo y en centavos".into());
    }
    if !(1..=9_999_999).contains(&o.referencia_numerica) {
        return Err("la referencia numérica debe ser de 1 a 9999999".into());
    }
    let mut c: CamposOrden = std::array::from_fn(|_| None);
    poner(&mut c, "institucionContraparte", Valor::Texto(contraparte.into()));
    poner(&mut c, "empresa", Valor::Texto(empresa.into()));
    poner(&mut c, "claveRastreo", Valor::Texto(rastreo.into()));
    poner(&mut c, "institucionOperante", Valor::Numero(participantes::STP.into()));
    poner(&mut c, "monto", Valor::Numero(format!("{:.2}", o.monto)));
    // Tercero a tercero.
    poner(&mut c, "tipoPago", Valor::Numero("1".into()));
    poner(&mut c, "tipoCuentaOrdenante", Valor::Numero(CUENTA_CLABE.into()));
    poner(
        &mut c,
        "nombreOrdenante",
        Valor::Texto(texto_stp("el nombre del ordenante", &o.ordenante_nombre, MAX_TEXTO)?),
    );
    poner(&mut c, "cuentaOrdenante", Valor::Texto(cuenta_clabe("la cuenta ordenante", &o.ordenante_clabe)?));
    if let Some(rfc) = o.ordenante_rfc_curp.as_deref().filter(|r| !r.trim().is_empty()) {
        poner(&mut c, "rfcCurpOrdenante", Valor::Texto(texto_stp("el RFC o CURP del ordenante", rfc, 18)?));
    }
    poner(&mut c, "tipoCuentaBeneficiario", Valor::Numero(CUENTA_CLABE.into()));
    poner(
        &mut c,
        "nombreBeneficiario",
        Valor::Texto(texto_stp("el nombre del beneficiario", &o.beneficiario_nombre, MAX_TEXTO)?),
    );
    poner(&mut c, "cuentaBeneficiario", Valor::Texto(beneficiario));
    // Sin RFC o CURP del beneficiario, "ND" (no disponible), como el SDK.
    let rfc_beneficiario = match o.beneficiario_rfc_curp.as_deref().filter(|r| !r.trim().is_empty()) {
        Some(rfc) => texto_stp("el RFC o CURP del beneficiario", rfc, 18)?,
        None => "ND".into(),
    };
    poner(&mut c, "rfcCurpBeneficiario", Valor::Texto(rfc_beneficiario));
    poner(&mut c, "conceptoPago", Valor::Texto(texto_stp("el concepto", &o.concepto, MAX_TEXTO)?));
    poner(&mut c, "referenciaNumerica", Valor::Numero(o.referencia_numerica.to_string()));
    poner(&mut c, "topologia", Valor::Texto("T".into()));
    poner(&mut c, "medioEntrega", Valor::Numero("3".into()));
    // Prioridad normal.
    poner(&mut c, "prioridad", Valor::Numero("0".into()));
    Ok(c)
}

/// El JSON de registraOrden: los campos presentes y la firma.
pub fn cuerpo_registro(campos: &CamposOrden, firma: &str) -> Vec<u8> {
    let texto = |t: &str| serde_json::to_string(t).expect("una cadena siempre se serializa");
    let mut json = String::from("{");
    for (nombre, valor) in CAMPOS_ORDEN.iter().zip(campos) {
        let Some(valor) = valor else { continue };
        json.push_str(&texto(nombre));
        json.push(':');
        match valor {
            Valor::Texto(t) => json.push_str(&texto(t)),
            Valor::Numero(n) => json.push_str(n),
        }
        json.push(',');
    }
    json.push_str("\"firma\":");
    json.push_str(&texto(firma));
    json.push('}');
    json.into_bytes()
}

/// La cadena que se firma en consultaOrden.
pub fn cadena_consulta(empresa: &str, clave_rastreo: &str, fecha: Option<NaiveDate>) -> String {
    let fecha = fecha.map(|f| f.format("%Y%m%d").to_string()).unwrap_or_default();
    format!("||{empresa}|{clave_rastreo}|{TIPO_ORDEN_ENVIADA}|{fecha}||")
}

fn cuerpo_consulta(empresa: &str, clave_rastreo: &str, fecha: Option<NaiveDate>, firma: &str) -> Vec<u8> {
    let mut cuerpo = serde_json::json!({
        "empresa": empresa,
        "claveRastreo": clave_rastreo,
        "tipoOrden": TIPO_ORDEN_ENVIADA,
    });
    if let Some(f) = fecha {
        cuerpo["fechaOperacion"] = Value::String(f.format("%Y%m%d").to_string());
    }
    cuerpo["firma"] = Value::String(firma.into());
    serde_json::to_vec(&cuerpo).expect("JSON serializable")
}

/// Las consultas de una orden: con fecha, las de días anteriores a hoy; una
/// sola sin fecha (el día de operación vigente de STP) por hoy y los días
/// futuros. Sin candidatas, solo esa.
fn fechas_de_consulta(candidatas: &[NaiveDate], hoy: NaiveDate) -> Vec<Option<NaiveDate>> {
    let mut fechas = Vec::new();
    for f in candidatas {
        let f = (*f < hoy).then_some(*f);
        if !fechas.contains(&f) {
            fechas.push(f);
        }
    }
    if fechas.is_empty() {
        fechas.push(None);
    }
    fechas
}

// -----------------------------------------------------------------------------
// Respuestas
// -----------------------------------------------------------------------------

/// Los errores de registraOrden que prueban que STP no registró la orden:
/// `(id, fragmento del texto de STP en minúsculas, motivo)`. Son los que el
/// SDK reconoce (`client.py`, `_raise_description_error_exc`).
const RECHAZOS: [(i64, &str, &str); 11] = [
    (0, "error validando la firma", "STP no validó la firma de la orden (revisar la llave y STP_EMPRESA)"),
    (0, "es obligatorio", "STP rechazó la orden: falta un campo obligatorio"),
    (0, "no entity found for query", "STP no reconoce la empresa o la firma de la orden"),
    (-7, "no existe", "STP rechazó la orden: la cuenta no existe"),
    (-9, "no es valida", "STP rechazó la orden: institución inválida"),
    (-11, "es invalido", "STP rechazó la orden: tipo de cuenta inválido"),
    (-20, "monto", "STP rechazó la orden: monto inválido"),
    (-22, "no coincide para la institucion operante", "STP rechazó la orden: la CLABE no es de ese banco"),
    (-24, "misma_cuenta", "STP rechazó la orden: la cuenta ordenante y la beneficiaria son la misma"),
    (-34, "clave rastreo invalida", "STP rechazó la orden: clave de rastreo inválida"),
    (-200, "se rechaza por", "STP rechazó la orden"),
];

/// Un número JSON entero, o su texto.
fn entero(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// `AAAAMMDD`, como número o como texto.
fn fecha(v: Option<&Value>) -> Option<NaiveDate> {
    let texto = match v? {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.trim().to_owned(),
        _ => return None,
    };
    NaiveDate::parse_from_str(&texto, "%Y%m%d").ok()
}

/// Texto de STP para la bitácora y el último error de la orden (nunca para el
/// cliente): imprimible y corto.
fn texto_corto(texto: &str) -> String {
    texto.chars().filter(|c| !c.is_control()).take(160).collect()
}

/// La respuesta de registraOrden.
pub fn interpretar_registro(r: &Respuesta) -> Result<Registro, ErrorPasarela> {
    let desconocido = |detalle: String| Err(ErrorPasarela::Transitorio(format!("registraOrden: {detalle}")));
    let Ok(json) = serde_json::from_slice::<Value>(&r.cuerpo) else {
        return desconocido(format!("respuesta HTTP {} ilegible", r.estado));
    };
    let resultado = json.get("resultado").unwrap_or(&json);
    let id = entero(resultado.get("id"));
    let error = resultado.get("descripcionError").and_then(Value::as_str).map(str::trim).filter(|e| !e.is_empty());
    match (id, error) {
        (Some(id), None) if id > 0 && r.exitosa() => {
            Ok(Registro::Aceptada { id: id.to_string(), fecha_operacion: None })
        }
        (Some(id), Some(error)) if id <= 0 => {
            let minusculas = error.to_lowercase();
            match RECHAZOS.iter().find(|(codigo, fragmento, _)| *codigo == id && minusculas.contains(fragmento)) {
                Some((_, _, motivo)) => {
                    Ok(Registro::Rechazada { causa: CAUSA_RECHAZO, motivo: format!("{motivo} (código {id})") })
                }
                None => desconocido(format!("STP respondió el código {id}: {}", texto_corto(error))),
            }
        }
        _ => desconocido(format!("respuesta HTTP {} inesperada", r.estado)),
    }
}

/// Los 34 estados de una orden en STP (el `Estado` del SDK).
pub const ESTADOS: [&str; 34] = [
    "C", "PL", "L", "PA", "A", "E", "LQ", "CN", "TL", "TC", "TA", "TLQ", "TCL", "TD", "R", "XD", "D", "CXO", "CCE",
    "CCO", "CCR", "XC", "CL", "CR", "RL", "CA", "RA", "EA", "RB", "EL", "XR", "RE", "EP", "EC",
];

pub fn es_estado(codigo: &str) -> bool {
    ESTADOS.contains(&codigo)
}

/// Qué significa un estado de STP para el dinero (mapeo conservador; ver el
/// encabezado del módulo). `None`: no es un estado de STP.
pub fn estado_de_orden(
    codigo: &str,
    fecha_operacion: Option<NaiveDate>,
    causa: Option<i64>,
) -> Option<EstadoProveedor> {
    if !es_estado(codigo) {
        return None;
    }
    let causa = causa.and_then(|c| i16::try_from(c).ok()).filter(|c| (1..=99).contains(c)).unwrap_or(CAUSA_RECHAZO);
    Some(match codigo {
        "LQ" | "TLQ" => EstadoProveedor::Liquidada { fecha_operacion },
        "D" | "TD" => {
            EstadoProveedor::Devuelta { causa, motivo: format!("devuelta por el banco receptor (STP: {codigo})") }
        }
        "CN" | "CL" | "CA" | "RA" | "RL" | "RB" | "EL" | "TCL" => {
            EstadoProveedor::Cancelada { causa, motivo: format!("cancelada antes de liquidarse (STP: {codigo})") }
        }
        _ => EstadoProveedor::EnProceso { fecha_operacion },
    })
}

/// La respuesta de consultaOrden. `Ok(None)`: STP no tiene datos para esa
/// fecha (estado 6 u 8).
pub fn interpretar_consulta(r: &Respuesta, clave_rastreo: &str) -> Result<Option<EstadoProveedor>, ErrorPasarela> {
    let desconocido = |detalle: String| Err(ErrorPasarela::Transitorio(format!("consultaOrden: {detalle}")));
    let Ok(json) = serde_json::from_slice::<Value>(&r.cuerpo) else {
        return desconocido(format!("respuesta HTTP {} ilegible", r.estado));
    };
    match entero(json.get("estado")) {
        Some(0) if r.exitosa() => {}
        Some(6 | 8) => return Ok(None),
        Some(estado) => {
            let mensaje = json.get("mensaje").and_then(Value::as_str).unwrap_or_default();
            return desconocido(format!("STP respondió el estado {estado}: {}", texto_corto(mensaje)));
        }
        None => return desconocido(format!("respuesta HTTP {} inesperada", r.estado)),
    }
    let Some(orden) = json.get("respuesta").filter(|o| o.is_object()) else {
        return desconocido("respuesta sin datos de la orden".into());
    };
    if let Some(rastreo) = orden.get("claveRastreo").and_then(Value::as_str) {
        if !rastreo.trim().eq_ignore_ascii_case(clave_rastreo) {
            return desconocido("STP respondió por otra clave de rastreo".into());
        }
    }
    let Some(codigo) = orden.get("estado").and_then(Value::as_str).map(str::trim) else {
        return desconocido("respuesta sin el estado de la orden".into());
    };
    match estado_de_orden(codigo, fecha(orden.get("fechaOperacion")), entero(orden.get("causaDevolucion"))) {
        Some(estado) => Ok(Some(estado)),
        None => desconocido(format!("estado de STP desconocido: {}", texto_corto(codigo))),
    }
}

/// Un error de transporte: lo que no salió no se registró.
fn error_de_transporte(e: ErrorHttps) -> ErrorPasarela {
    match e {
        ErrorHttps::NoEnviada(detalle) => ErrorPasarela::NoRecibida(detalle),
        ErrorHttps::Tiempo => ErrorPasarela::Tiempo,
        ErrorHttps::Comunicacion(detalle) => ErrorPasarela::Transitorio(detalle),
    }
}

// -----------------------------------------------------------------------------
// Pasarela
// -----------------------------------------------------------------------------

/// STP detrás de [`Pasarela`]: hyper + rustls con mTLS ([`ClienteHttps`]).
pub struct PasarelaStp {
    url_base: UrlHttps,
    url_consulta: UrlHttps,
    empresa: String,
    credenciales: Arc<CredencialesStp>,
    transporte: Arc<dyn Transporte>,
}

impl fmt::Debug for PasarelaStp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PasarelaStp")
            .field("url_base", &self.url_base)
            .field("url_consulta", &self.url_consulta)
            .field("empresa", &self.empresa)
            .finish_non_exhaustive()
    }
}

impl PasarelaStp {
    /// Con el cliente HTTPS real: raíces públicas y el certificado de la
    /// empresa como certificado de cliente.
    pub fn nueva(config: &ConfigStp) -> anyhow::Result<Self> {
        let cliente = ClienteHttps::nuevo(Some(config.credenciales.identidad_tls()), Limites::default())
            .context("no se pudo preparar el cliente TLS de STP con su certificado")?;
        Ok(Self::con_transporte(config, Arc::new(cliente)))
    }

    /// Con otro transporte (pruebas).
    pub fn con_transporte(config: &ConfigStp, transporte: Arc<dyn Transporte>) -> Self {
        Self {
            url_base: config.url_base.clone(),
            url_consulta: config.url_consulta.clone(),
            empresa: config.empresa.clone(),
            credenciales: Arc::clone(&config.credenciales),
            transporte,
        }
    }

    async fn registrar_en_stp(&self, orden: &OrdenPasarela) -> Result<Registro, ErrorPasarela> {
        let campos = match campos_orden(&self.empresa, orden) {
            Ok(campos) => campos,
            // Nada salió: la orden no puede ir a STP.
            Err(motivo) => {
                tracing::warn!(rastreo = %orden.clave_rastreo, %motivo, "orden SPEI que STP no admitiría: no se envía");
                return Ok(Registro::Rechazada {
                    causa: CAUSA_RECHAZO,
                    motivo: format!("la orden no puede ir a STP: {motivo}"),
                });
            }
        };
        let firma = self
            .credenciales
            .firmar(&cadena_original(&campos))
            .map_err(|e| ErrorPasarela::NoRecibida(e.to_string()))?;
        let peticion =
            Peticion::json(Metodo::Put, self.url_base.destino(RUTA_REGISTRA), cuerpo_registro(&campos, &firma));
        let respuesta = self.transporte.enviar(peticion).await.map_err(error_de_transporte)?;
        let registro = interpretar_registro(&respuesta);
        match &registro {
            Ok(Registro::Aceptada { id, .. }) => {
                tracing::info!(rastreo = %orden.clave_rastreo, id_stp = %id, "STP registró la orden")
            }
            Ok(Registro::Rechazada { motivo, .. }) => {
                tracing::warn!(rastreo = %orden.clave_rastreo, %motivo, "STP rechazó la orden")
            }
            Err(e) => {
                tracing::warn!(rastreo = %orden.clave_rastreo, error = %e, "registraOrden con resultado desconocido")
            }
        }
        registro
    }

    async fn consultar_en_stp(&self, consulta: &ConsultaOrden) -> Result<EstadoProveedor, ErrorPasarela> {
        let rastreo = consulta.clave_rastreo.trim();
        if rastreo.is_empty() || !rastreo.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(ErrorPasarela::Transitorio("clave de rastreo inválida para consultar a STP".into()));
        }
        for fecha in fechas_de_consulta(&consulta.fechas_candidatas, hoy_cdmx()) {
            let firma = self
                .credenciales
                .firmar(&cadena_consulta(&self.empresa, rastreo, fecha))
                .map_err(|e| ErrorPasarela::NoRecibida(e.to_string()))?;
            let peticion = Peticion::json(
                Metodo::Post,
                self.url_consulta.destino(RUTA_CONSULTA),
                cuerpo_consulta(&self.empresa, rastreo, fecha, &firma),
            );
            let respuesta = self.transporte.enviar(peticion).await.map_err(error_de_transporte)?;
            if let Some(estado) = interpretar_consulta(&respuesta, rastreo)? {
                return Ok(estado);
            }
        }
        Ok(EstadoProveedor::NoExiste)
    }
}

impl Pasarela for PasarelaStp {
    fn nombre(&self) -> &'static str {
        "stp"
    }

    fn registrar<'a>(&'a self, orden: &'a OrdenPasarela) -> Futuro<'a, Result<Registro, ErrorPasarela>> {
        Box::pin(self.registrar_en_stp(orden))
    }

    fn consultar<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<EstadoProveedor, ErrorPasarela>> {
        Box::pin(self.consultar_en_stp(consulta))
    }
}

/// Llaves y certificados de prueba (`tests/fixtures/stp`, en DER: el
/// repositorio no guarda llaves en PEM).
#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    /// La contraseña de las llaves de prueba (la de los ejemplos del SDK).
    pub const CLAVE: &str = "12345678";
    /// RSA 2048, PKCS#8 cifrado con PBKDF2-SHA1 y 3DES (como las de STP).
    pub const LLAVE_3DES: &[u8] = include_bytes!("../../tests/fixtures/stp/stp-llave-3des.der");
    /// La misma llave, cifrada con PBKDF2-SHA256 y AES-256-CBC (OpenSSL 3).
    pub const LLAVE_AES: &[u8] = include_bytes!("../../tests/fixtures/stp/stp-llave-aes.der");
    /// RSA 1024 (como la de los ejemplos del SDK): ring la rechaza.
    pub const LLAVE_1024: &[u8] = include_bytes!("../../tests/fixtures/stp/stp-llave-1024.der");
    pub const CERTIFICADO: &[u8] = include_bytes!("../../tests/fixtures/stp/stp-certificado.der");
    /// El certificado de otra llave.
    pub const OTRO_CERTIFICADO: &[u8] = include_bytes!("../../tests/fixtures/stp/otro-certificado.der");

    /// Un PEM armado en memoria.
    pub fn pem(etiqueta: &str, der: &[u8]) -> String {
        let base64 = BASE64.encode(der);
        let lineas: Vec<&str> =
            base64.as_bytes().chunks(64).map(|l| std::str::from_utf8(l).expect("base64 es ASCII")).collect();
        format!("-----BEGIN {etiqueta}-----\n{}\n-----END {etiqueta}-----\n", lineas.join("\n"))
    }

    pub fn llave_pem(der: &[u8]) -> String {
        pem(ETIQUETA_LLAVE, der)
    }

    pub fn certificado_pem(der: &[u8]) -> String {
        pem("CERTIFICATE", der)
    }

    pub fn credenciales() -> CredencialesStp {
        CredencialesStp::cargar(&llave_pem(LLAVE_3DES), CLAVE, &certificado_pem(CERTIFICADO)).unwrap()
    }
}

#[cfg(test)]
mod pruebas {
    use std::str::FromStr;

    use ring::signature::{UnparsedPublicKey, RSA_PKCS1_2048_8192_SHA256};

    use super::{fixtures::*, *};
    use crate::https::TransporteEnMemoria;

    /// La cadena original del ejemplo del SDK (`tests/test_auth.py`).
    const CADENA_SDK: &str = "||40072|TAMIZI|||CR1564969083|90646|1.20|1|40||646180110400000007||40|Ricardo \
                              Sanchez|072691004495711499|ND||||||Prueba||||||5273144||T||3|0|||";

    /// `openssl dgst -sha256 -sign` de [`CADENA_SDK`] con la llave de prueba
    /// (tests/fixtures/stp/README.md).
    const FIRMA_OPENSSL: &str =
        "j7OZsoMg+2w+0ADkpSeHLxrG9THWF7ewRXGybQavlbe54E+JAAh1ZHuSiKTIsRc2w8ZmlQY6b5mXT8B3oU+O5/2+\
                                 9DWh7qzJfy6MaUJR2rk95HOnuA+IYOlwZBiYkbUV6M8wvnM7D+aUXlr6otEKuJS+GSQBrgUoS7hsUU8peB9zz\
                                 L1CNOocJk32ViwcrhbIN4ylzbQC05YOQrrJlnXFBg9UclxJfmRKim0+9pVZ0proF322MrtgnasAZ4zYXqlA9HR\
                                 zzEzamTh1SDvuroKEjzDCkV3MwRU9CmUds3aUg7WK9D1bzNDwgFoVy/Nh30oKB/bAIrVNbebXHMRJU9GNSA==";

    /// Los campos del ejemplo del SDK (`tests/conftest.py`, `orden_dict`).
    fn campos_sdk() -> CamposOrden {
        let mut c: CamposOrden = std::array::from_fn(|_| None);
        for (campo, valor) in [
            ("institucionContraparte", Valor::Texto("40072".into())),
            ("empresa", Valor::Texto("TAMIZI".into())),
            ("claveRastreo", Valor::Texto("CR1564969083".into())),
            ("institucionOperante", Valor::Numero("90646".into())),
            ("monto", Valor::Numero("1.20".into())),
            ("tipoPago", Valor::Numero("1".into())),
            ("tipoCuentaOrdenante", Valor::Numero("40".into())),
            ("cuentaOrdenante", Valor::Texto("646180110400000007".into())),
            ("tipoCuentaBeneficiario", Valor::Numero("40".into())),
            ("nombreBeneficiario", Valor::Texto("Ricardo Sanchez".into())),
            ("cuentaBeneficiario", Valor::Texto("072691004495711499".into())),
            ("rfcCurpBeneficiario", Valor::Texto("ND".into())),
            ("conceptoPago", Valor::Texto("Prueba".into())),
            ("referenciaNumerica", Valor::Numero("5273144".into())),
            ("topologia", Valor::Texto("T".into())),
            ("medioEntrega", Valor::Numero("3".into())),
            ("prioridad", Valor::Numero("0".into())),
        ] {
            poner(&mut c, campo, valor);
        }
        c
    }

    fn orden() -> OrdenPasarela {
        OrdenPasarela {
            clave_rastreo: "SC20261013000000000042".into(),
            fecha_solicitud: NaiveDate::from_ymd_opt(2026, 10, 13).unwrap(),
            monto: Decimal::from_str("1500.50").unwrap(),
            ordenante_nombre: "ANA PRUEBA SINTETICA".into(),
            ordenante_clabe: "646180157000000017".into(),
            ordenante_rfc_curp: Some("PUAN800101AB1".into()),
            banco_receptor: "072".into(),
            beneficiario_clabe: "072180005757575715".into(),
            beneficiario_nombre: "ANA PRUEBA SINTETICA".into(),
            beneficiario_rfc_curp: None,
            concepto: "RETIRO A CUENTA PROPIA".into(),
            referencia_numerica: 42,
        }
    }

    fn verifica(c: &CredencialesStp, cadena: &str, firma: &str) -> bool {
        let firma = BASE64.decode(firma).unwrap();
        UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, c.llave_publica()).verify(cadena.as_bytes(), &firma).is_ok()
    }

    #[test]
    fn la_cadena_original_es_la_del_sdk() {
        assert_eq!(CAMPOS_ORDEN.len(), 34);
        assert_eq!(cadena_original(&campos_sdk()), CADENA_SDK);
    }

    #[test]
    fn la_firma_es_rsa_sha256_como_la_de_openssl() {
        for llave in [LLAVE_3DES, LLAVE_AES] {
            let c = CredencialesStp::cargar(&llave_pem(llave), CLAVE, &certificado_pem(CERTIFICADO)).unwrap();
            assert_eq!(c.bits(), 2048);
            // PKCS#1 v1.5 es determinista: la misma firma que OpenSSL.
            assert_eq!(c.firmar(CADENA_SDK).unwrap(), FIRMA_OPENSSL);
            assert!(verifica(&c, CADENA_SDK, FIRMA_OPENSSL));
            assert!(!verifica(&c, &CADENA_SDK.replace("1.20", "1.21"), FIRMA_OPENSSL));
        }
    }

    #[test]
    fn las_credenciales_invalidas_no_cargan() {
        let llave = llave_pem(LLAVE_3DES);
        let certificado = certificado_pem(CERTIFICADO);
        let error = |l: &str, clave: &str, cert: &str| CredencialesStp::cargar(l, clave, cert).unwrap_err().to_string();
        let e = error(&llave, "clave-equivocada", &certificado);
        assert!(e.contains("STP_CLAVE_PRIVADA_PASS") && !e.contains("clave-equivocada"), "{e}");
        let e = error(&llave_pem(LLAVE_1024), CLAVE, &certificado);
        assert!(e.contains("2048"), "{e}");
        let e = error(&llave, CLAVE, &certificado_pem(OTRO_CERTIFICADO));
        assert!(e.contains("no es el certificado"), "{e}");
        let e = error(&pem("PRIVATE KEY", LLAVE_3DES), CLAVE, &certificado);
        assert!(e.contains("openssl pkcs8 -topk8"), "{e}");
        let e = error("no es una llave", CLAVE, &certificado);
        assert!(e.contains("STP_LLAVE_PRIVADA_PEM"), "{e}");
        let e = error(&llave, CLAVE, "sin certificado");
        assert!(e.contains("STP_CERTIFICADO_PEM"), "{e}");
        // El texto antes del bloque (Bag Attributes de un .p12) se ignora.
        let con_atributos = format!("Bag Attributes\n    friendlyName: prueba\n{llave}");
        let c = CredencialesStp::cargar(&con_atributos, CLAVE, &certificado).unwrap();
        let depurado = format!("{c:?}");
        assert!(depurado.contains("<oculta>") && depurado.contains("2048"), "{depurado}");
    }

    #[test]
    fn los_campos_de_una_orden_nuestra() {
        let campos = campos_orden("TAMIZI", &orden()).unwrap();
        assert_eq!(
            cadena_original(&campos),
            "||40072|TAMIZI|||SC20261013000000000042|90646|1500.50|1|40|ANA PRUEBA SINTETICA|646180157000000017|\
             PUAN800101AB1|40|ANA PRUEBA SINTETICA|072180005757575715|ND||||||RETIRO A CUENTA PROPIA||||||42||T||3|0|||"
        );
        // Como el SDK: 39 caracteres, sin espacios en los extremos.
        let largo = |nombre: &str| {
            let c = campos_orden("TAMIZI", &OrdenPasarela { beneficiario_nombre: nombre.into(), ..orden() }).unwrap();
            c[13].clone().unwrap()
        };
        assert_eq!(largo(&format!("{} B", "A".repeat(38))), Valor::Texto("A".repeat(38)));
        assert_eq!(largo(&format!("{} B", "A".repeat(37))), Valor::Texto(format!("{} B", "A".repeat(37))));
        assert_eq!(largo(&"A".repeat(60)), Valor::Texto("A".repeat(39)));
        // Un monto entero va con dos decimales y la referencia como número.
        let c = campos_orden("TAMIZI", &OrdenPasarela { monto: Decimal::from(7), ..orden() }).unwrap();
        assert_eq!(c[6], Some(Valor::Numero("7.00".into())));
        // Con RFC del beneficiario, ese en vez de ND.
        let c =
            campos_orden("TAMIZI", &OrdenPasarela { beneficiario_rfc_curp: Some("PUAN800101AB1".into()), ..orden() })
                .unwrap();
        assert_eq!(c[15], Some(Valor::Texto("PUAN800101AB1".into())));

        for (o, error) in [
            (OrdenPasarela { banco_receptor: "012".into(), ..orden() }, "banco receptor"),
            (
                OrdenPasarela {
                    beneficiario_clabe: "999180005757575715".into(),
                    banco_receptor: "999".into(),
                    ..orden()
                },
                "catálogo",
            ),
            (OrdenPasarela { beneficiario_clabe: "07218000575757571".into(), ..orden() }, "18 dígitos"),
            (OrdenPasarela { clave_rastreo: "A".repeat(30), ..orden() }, "rastreo"),
            (OrdenPasarela { clave_rastreo: "SC-1".into(), ..orden() }, "rastreo"),
            (OrdenPasarela { monto: Decimal::from_str("1.001").unwrap(), ..orden() }, "centavos"),
            (OrdenPasarela { monto: Decimal::ZERO, ..orden() }, "centavos"),
            (OrdenPasarela { referencia_numerica: 10_000_000, ..orden() }, "referencia"),
            (OrdenPasarela { referencia_numerica: 0, ..orden() }, "referencia"),
            (OrdenPasarela { beneficiario_nombre: "ANA|PRUEBA".into(), ..orden() }, "beneficiario"),
            (OrdenPasarela { concepto: "PAGO Ñ".into(), ..orden() }, "concepto"),
            (OrdenPasarela { ordenante_nombre: "  ".into(), ..orden() }, "ordenante"),
        ] {
            let e = campos_orden("TAMIZI", &o).unwrap_err();
            assert!(e.contains(error), "{e} (esperaba «{error}»)");
        }
    }

    #[test]
    fn el_cuerpo_lleva_los_campos_con_sus_tipos_y_la_firma() {
        let campos = campos_orden("TAMIZI", &orden()).unwrap();
        let cuerpo = cuerpo_registro(&campos, "FIRMA");
        let texto = String::from_utf8(cuerpo.clone()).unwrap();
        // El monto va con su texto exacto, nunca un f64.
        assert!(texto.contains("\"monto\":1500.50,"), "{texto}");
        let json: Value = serde_json::from_slice(&cuerpo).unwrap();
        assert_eq!(json["institucionOperante"], 90646);
        assert_eq!(json["institucionContraparte"], "40072");
        assert_eq!(json["tipoCuentaBeneficiario"], 40);
        assert_eq!(json["referenciaNumerica"], 42);
        assert_eq!(json["empresa"], "TAMIZI");
        assert_eq!(json["firma"], "FIRMA");
        assert_eq!(json["rfcCurpBeneficiario"], "ND");
        // Lo ausente no va.
        for ausente in ["fechaOperacion", "folioOrigen", "emailBeneficiario", "iva", "usuario", "tipoOperacion"] {
            assert!(json.get(ausente).is_none(), "{ausente}");
        }
        assert_eq!(json.as_object().unwrap().len(), 20, "19 campos y la firma");
    }

    #[test]
    fn la_cadena_de_la_consulta() {
        let f = NaiveDate::from_ymd_opt(2026, 10, 13).unwrap();
        assert_eq!(cadena_consulta("TAMIZI", "SC1", Some(f)), "||TAMIZI|SC1|E|20261013||");
        assert_eq!(cadena_consulta("TAMIZI", "SC1", None), "||TAMIZI|SC1|E|||");
        let cuerpo: Value = serde_json::from_slice(&cuerpo_consulta("TAMIZI", "SC1", Some(f), "F")).unwrap();
        assert_eq!(
            cuerpo,
            serde_json::json!({"empresa": "TAMIZI", "claveRastreo": "SC1", "tipoOrden": "E", "fechaOperacion": "20261013", "firma": "F"})
        );
        let cuerpo: Value = serde_json::from_slice(&cuerpo_consulta("TAMIZI", "SC1", None, "F")).unwrap();
        assert!(cuerpo.get("fechaOperacion").is_none());
    }

    #[test]
    fn las_fechas_de_consulta() {
        let hoy = NaiveDate::from_ymd_opt(2026, 10, 14).unwrap();
        let d = |dia| NaiveDate::from_ymd_opt(2026, 10, dia).unwrap();
        assert_eq!(fechas_de_consulta(&[], hoy), vec![None]);
        assert_eq!(fechas_de_consulta(&[d(14), d(15), d(16)], hoy), vec![None], "hoy y después: una sin fecha");
        assert_eq!(fechas_de_consulta(&[d(13), d(12), d(14), d(15)], hoy), vec![Some(d(13)), Some(d(12)), None]);
    }

    fn respuesta(estado: u16, json: Value) -> Respuesta {
        Respuesta::json(estado, &json)
    }

    #[test]
    fn interpreta_el_registro() {
        let r = interpretar_registro(&respuesta(200, serde_json::json!({"resultado": {"id": 4242}}))).unwrap();
        assert_eq!(r, Registro::Aceptada { id: "4242".into(), fecha_operacion: None });

        let rechazo = |id: i64, error: &str| {
            interpretar_registro(&respuesta(
                200,
                serde_json::json!({"resultado": {"id": id, "descripcionError": error}}),
            ))
        };
        for (id, error) in [
            (0, "Error validando la firma"),
            (0, "El campo <CONCEPTO PAGO> es obligatorio"),
            (0, "Firma invalida No entity found for query"),
            (-7, "La cuenta {646180257067226640} no existe "),
            (-9, "La Institucion 90679 no es valida"),
            (-11, "El tipo de cuenta 3 es invalido"),
            (-20, "El monto {500000000.0} no es válido"),
            (-22, "Clave de institucion 40072 no coincide para la institucion operante"),
            (-24, "Cuenta {646180257067226640} - {MISMA_CUENTA}"),
            (-34, "Clave rastreo invalida : ASDF"),
            (-200, "Se rechaza por PLD"),
        ] {
            match rechazo(id, error) {
                Ok(Registro::Rechazada { causa, motivo }) => {
                    assert_eq!(causa, CAUSA_RECHAZO);
                    assert!(motivo.contains(&format!("código {id}")), "{motivo}");
                    // Un motivo neutro: nunca el texto de STP.
                    assert!(!motivo.to_lowercase().contains("pld"), "{motivo}");
                }
                otro => panic!("{id} {error}: {otro:?}"),
            }
        }
        // Lo que no prueba que la orden no se registró es desconocido.
        for (id, error) in [
            (-1, "La clave de rastreo {CR1} para la fecha {20200314} de la institucion {90646} ya fue utilizada"),
            (0, "No se recibió respuesta del servicio"),
            (-7, "otro texto"),
            (-99, "Error nuevo"),
            (5, "id positivo con error"),
        ] {
            assert!(matches!(rechazo(id, error), Err(ErrorPasarela::Transitorio(_))), "{id} {error}");
        }
        for r in [
            respuesta(500, serde_json::json!({"resultado": {"id": 4242}})),
            respuesta(200, serde_json::json!({"resultado": {"id": 0}})),
            respuesta(200, serde_json::json!({"otro": 1})),
            Respuesta { estado: 200, cuerpo: b"<html>".to_vec() },
            Respuesta { estado: 502, cuerpo: Vec::new() },
        ] {
            assert!(matches!(interpretar_registro(&r), Err(ErrorPasarela::Transitorio(_))), "{r:?}");
        }
    }

    #[test]
    fn todos_los_estados_de_stp_tienen_significado() {
        let mut vistos = std::collections::HashSet::new();
        let f = NaiveDate::from_ymd_opt(2026, 10, 13);
        for codigo in ESTADOS {
            assert!(vistos.insert(codigo), "{codigo} repetido");
            let estado = estado_de_orden(codigo, f, Some(3)).unwrap();
            let esperado = match codigo {
                "LQ" | "TLQ" => "liquidada",
                "D" | "TD" => "devuelta",
                "CN" | "CL" | "CA" | "RA" | "RL" | "RB" | "EL" | "TCL" => "cancelada",
                _ => "en proceso",
            };
            let obtenido = match estado {
                EstadoProveedor::Liquidada { fecha_operacion } => {
                    assert_eq!(fecha_operacion, f);
                    "liquidada"
                }
                EstadoProveedor::Devuelta { causa, .. } => {
                    assert_eq!(causa, 3);
                    "devuelta"
                }
                EstadoProveedor::Cancelada { .. } => "cancelada",
                EstadoProveedor::EnProceso { .. } => "en proceso",
                EstadoProveedor::NoExiste => "no existe",
            };
            assert_eq!(obtenido, esperado, "{codigo}");
        }
        assert_eq!(estado_de_orden("ZZ", f, None), None);
        assert_eq!(estado_de_orden("lq", f, None), None);
        // Sin causa de Banxico válida, la de STP.
        assert!(matches!(
            estado_de_orden("D", f, Some(0)),
            Some(EstadoProveedor::Devuelta { causa: CAUSA_RECHAZO, .. })
        ));
        assert!(matches!(estado_de_orden("D", f, None), Some(EstadoProveedor::Devuelta { causa: CAUSA_RECHAZO, .. })));
    }

    #[test]
    fn interpreta_la_consulta() {
        let consulta = |json: Value| interpretar_consulta(&respuesta(200, json), "SC1");
        let f = NaiveDate::from_ymd_opt(2026, 10, 13);
        let ok = |orden: Value| serde_json::json!({"estado": 0, "mensaje": "Datos consultados correctamente", "respuesta": orden});
        assert_eq!(
            consulta(ok(serde_json::json!({"claveRastreo": "sc1", "estado": "LQ", "fechaOperacion": 20261013})))
                .unwrap(),
            Some(EstadoProveedor::Liquidada { fecha_operacion: f })
        );
        assert_eq!(
            consulta(ok(serde_json::json!({"estado": "E", "fechaOperacion": "20261013"}))).unwrap(),
            Some(EstadoProveedor::EnProceso { fecha_operacion: f })
        );
        assert!(matches!(
            consulta(ok(serde_json::json!({"estado": "D", "causaDevolucion": "1"}))).unwrap(),
            Some(EstadoProveedor::Devuelta { causa: 1, .. })
        ));
        assert!(matches!(
            consulta(ok(serde_json::json!({"estado": "CN"}))).unwrap(),
            Some(EstadoProveedor::Cancelada { causa: CAUSA_RECHAZO, .. })
        ));
        assert_eq!(consulta(serde_json::json!({"estado": 6, "mensaje": "No se encontraron datos"})).unwrap(), None);
        assert_eq!(consulta(serde_json::json!({"estado": 8, "mensaje": "La fecha no puede ser mayor"})).unwrap(), None);
        for json in [
            serde_json::json!({"estado": 2, "mensaje": "Bad request"}),
            ok(serde_json::json!({"estado": "ZZ"})),
            ok(serde_json::json!({"claveRastreo": "OTRA", "estado": "LQ"})),
            ok(serde_json::json!({"fechaOperacion": 20261013})),
            serde_json::json!({"estado": 0}),
            serde_json::json!({"mensaje": "sin estado"}),
        ] {
            assert!(matches!(consulta(json.clone()), Err(ErrorPasarela::Transitorio(_))), "{json}");
        }
        let r = respuesta(500, ok(serde_json::json!({"estado": "LQ"})));
        assert!(matches!(interpretar_consulta(&r, "SC1"), Err(ErrorPasarela::Transitorio(_))));
    }

    #[test]
    fn la_empresa_va_en_la_cadena_sin_separadores() {
        assert_eq!(validar_empresa(" TAMIZI ").unwrap(), "TAMIZI");
        assert_eq!(validar_empresa("MI EMPRESA").unwrap(), "MI EMPRESA");
        for mala in ["", "   ", "A|B", "EMP\tRESA", "ÑANDÚ", &"A".repeat(51)] {
            assert!(validar_empresa(mala).is_err(), "{mala:?}");
        }
    }

    fn config(credenciales: CredencialesStp) -> ConfigStp {
        ConfigStp {
            url_base: UrlHttps::nueva("STP_URL_BASE", "https://demo.stpmex.com:7024").unwrap(),
            url_consulta: UrlHttps::nueva("STP_URL_CONSULTA", "https://efws-dev.stpmex.com").unwrap(),
            empresa: "TAMIZI".into(),
            credenciales: Arc::new(credenciales),
        }
    }

    /// Lo que STP haría con la firma: rearmar la cadena con los valores del
    /// JSON recibido y verificarla con la llave pública de la empresa.
    fn cadena_del_cuerpo(cuerpo: &[u8]) -> (String, String) {
        let campos: std::collections::HashMap<String, Box<serde_json::value::RawValue>> =
            serde_json::from_slice(cuerpo).unwrap();
        let texto = |crudo: &serde_json::value::RawValue| {
            serde_json::from_str::<String>(crudo.get()).unwrap_or_else(|_| crudo.get().to_owned())
        };
        let valores: Vec<String> =
            CAMPOS_ORDEN.iter().map(|c| campos.get(*c).map(|v| texto(v)).unwrap_or_default()).collect();
        (format!("||{}||", valores.join("|")), texto(&campos["firma"]))
    }

    #[tokio::test]
    async fn registra_y_consulta_con_stp() {
        let c = config(credenciales());
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|p| {
            Ok(if p.destino.ruta == RUTA_REGISTRA {
                Respuesta::json(200, &serde_json::json!({"resultado": {"id": 4242}}))
            } else {
                Respuesta::json(
                    200,
                    &serde_json::json!({"estado": 0, "respuesta": {"claveRastreo": "SC20261013000000000042", "estado": "LQ", "fechaOperacion": 20261013}}),
                )
            })
        }));
        let stp = PasarelaStp::con_transporte(&c, transporte.clone());
        assert_eq!(stp.nombre(), "stp");
        assert!(stp.operativa());
        let o = orden();
        assert_eq!(stp.registrar(&o).await.unwrap(), Registro::Aceptada { id: "4242".into(), fecha_operacion: None });

        let recibidas = transporte.recibidas();
        let p = &recibidas[0];
        assert_eq!(p.metodo, Metodo::Put);
        assert_eq!(p.destino.to_string(), "https://demo.stpmex.com:7024/speiws/rest/ordenPago/registra");
        assert_eq!(p.cabecera("content-type"), Some("application/json"));
        let (cadena, firma) = cadena_del_cuerpo(&p.cuerpo);
        assert_eq!(cadena, cadena_original(&campos_orden("TAMIZI", &o).unwrap()));
        assert!(verifica(&c.credenciales, &cadena, &firma), "STP valida la firma");

        // Una consulta de hoy va sin fecha y a la URL de consulta.
        let consulta = ConsultaOrden {
            clave_rastreo: o.clave_rastreo.clone(),
            id_proveedor: Some("4242".into()),
            fechas_candidatas: vec![hoy_cdmx()],
        };
        assert!(matches!(stp.consultar(&consulta).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        let p = &transporte.recibidas()[1];
        assert_eq!(p.metodo, Metodo::Post);
        assert_eq!(p.destino.to_string(), "https://efws-dev.stpmex.com/efws/API/consultaOrden");
        let json: Value = serde_json::from_slice(&p.cuerpo).unwrap();
        assert!(json.get("fechaOperacion").is_none());
        let cadena = cadena_consulta("TAMIZI", &o.clave_rastreo, None);
        assert!(verifica(&c.credenciales, &cadena, json["firma"].as_str().unwrap()));
        // STP no da el CEP por consultaOrden: llega por el webhook.
        assert_eq!(stp.titular_cep(&consulta).await.unwrap(), None);
    }

    #[tokio::test]
    async fn sin_datos_en_ninguna_fecha_la_orden_no_existe() {
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| {
            Ok(Respuesta::json(200, &serde_json::json!({"estado": 6, "mensaje": "No se encontraron datos"})))
        }));
        let stp = PasarelaStp::con_transporte(&config(credenciales()), transporte.clone());
        let hoy = hoy_cdmx();
        let ayer = hoy.pred_opt().unwrap();
        let consulta = ConsultaOrden {
            clave_rastreo: "SC1".into(),
            id_proveedor: None,
            fechas_candidatas: vec![ayer, hoy, hoy.succ_opt().unwrap()],
        };
        assert_eq!(stp.consultar(&consulta).await.unwrap(), EstadoProveedor::NoExiste);
        let fechas: Vec<Option<String>> = transporte
            .recibidas()
            .iter()
            .map(|p| serde_json::from_slice::<Value>(&p.cuerpo).unwrap()["fechaOperacion"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(fechas, vec![Some(ayer.format("%Y%m%d").to_string()), None]);
    }

    #[tokio::test]
    async fn los_errores_de_transporte_dicen_si_la_orden_salio() {
        for (error, esperado) in [
            (ErrorHttps::NoEnviada("conexión rechazada".into()), "no_recibida"),
            (ErrorHttps::Tiempo, "tiempo"),
            (ErrorHttps::Comunicacion("conexión cerrada".into()), "transitorio"),
        ] {
            let e = error.clone();
            let stp = PasarelaStp::con_transporte(
                &config(credenciales()),
                Arc::new(TransporteEnMemoria::nuevo(move |_| Err(e.clone()))),
            );
            let obtenido = match stp.registrar(&orden()).await {
                Err(ErrorPasarela::NoRecibida(_)) => "no_recibida",
                Err(ErrorPasarela::Tiempo) => "tiempo",
                Err(ErrorPasarela::Transitorio(_)) => "transitorio",
                Ok(r) => panic!("{r:?}"),
            };
            assert_eq!(obtenido, esperado, "{error:?}");
        }
        // Una orden que STP no admitiría no sale.
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| panic!("no debe enviarse")));
        let stp = PasarelaStp::con_transporte(&config(credenciales()), transporte.clone());
        let o =
            OrdenPasarela { beneficiario_clabe: "999180005757575715".into(), banco_receptor: "999".into(), ..orden() };
        assert!(matches!(stp.registrar(&o).await.unwrap(), Registro::Rechazada { causa: CAUSA_RECHAZO, .. }));
        assert!(transporte.recibidas().is_empty());
    }
}
