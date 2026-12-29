//! WebAuthn del lado del servidor (W3C, nivel 3): las opciones con que el
//! navegador registra una llave de acceso o la usa, y la verificación de lo
//! que devuelve. Sin dependencias nuevas: CBOR con [`super::cbor`] y firmas
//! con `ring` (ES256, EdDSA y RS256, los algoritmos de casi todos los
//! autenticadores; nunca el crate `rsa`, ver backend/.cargo/audit.toml). Aquí
//! no hay base de datos: [`super::llaves`] guarda y lee.
//!
//! **Registro** (`navigator.credentials.create`, §7.1 de la especificación):
//! - `clientDataJSON`: tipo `webauthn.create`, el desafío que emitimos
//!   (comparado en tiempo constante), uno de los orígenes permitidos y nunca
//!   desde el iframe de otro sitio;
//! - `attestationObject` (CBOR): los datos del autenticador con el hash de
//!   nuestro RP ID, la presencia **y la verificación** de la persona
//!   (biometría o PIN: pedimos `userVerification: "required"`), banderas de
//!   respaldo coherentes y la credencial: su id (el mismo que anuncia el
//!   navegador) y su clave pública COSE en uno de los algoritmos ofrecidos.
//!   Pedimos `attestation: "none"` y solo aceptamos dos formatos
//!   ([`FORMATOS_ATESTACION`]): `none`, con su declaración vacía, y la
//!   autoatestación `packed` (la que un navegador puede dejar pasar aunque no se
//!   pida), con su firma verificada con la propia llave. Una atestación con
//!   certificados, o de otro formato, se rechaza. El `aaguid` es informativo.
//! - **El personal** (0040) es al revés: solo vale `packed` con los certificados de
//!   su fabricante, verificados hasta una raíz conocida ([`super::atestacion`]).
//!
//! **Uso** (`navigator.credentials.get`, §7.2): tipo `webauthn.get`, desafío y
//! origen como arriba; el hash del RP ID, presencia y verificación de la
//! persona, la misma elegibilidad de respaldo que al registrarla, la firma
//! sobre `authenticatorData || SHA-256(clientDataJSON)` con la clave guardada
//! y el contador de firmas, que debe avanzar salvo en un autenticador que
//! siempre reporta 0: uno que no avanza delata una copia de la llave (la base
//! de datos lo vuelve a exigir, migración 0027).

use base64::{
    alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
    Engine as _,
};
use rand::RngCore;
use ring::signature::{self, RsaPublicKeyComponents, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use rustls::pki_types::UnixTime;

use super::{
    atestacion,
    cbor::{self, ErrorCbor, Valor},
};
use crate::config::ConfigWebauthn;

/// COSE: ECDSA P-256 con SHA-256.
pub const ALG_ES256: i64 = -7;
/// COSE: EdDSA (Ed25519).
pub const ALG_EDDSA: i64 = -8;
/// COSE: RSASSA-PKCS1-v1_5 con SHA-256.
pub const ALG_RS256: i64 = -257;
/// Los que ofrecemos al registrar, en orden de preferencia (el CHECK de 0027).
pub const ALGORITMOS: [i64; 3] = [ALG_ES256, ALG_EDDSA, ALG_RS256];

/// Los formatos de atestación que se aceptan al registrar; cualquier otro se
/// rechaza. `packed`, solo sin certificados (autoatestación).
pub const FORMATOS_ATESTACION: [&str; 2] = ["none", "packed"];

/// Bytes de un desafío (el CHECK de `kyc.desafios_webauthn`).
pub const BYTES_DESAFIO: usize = 32;
/// Lo que el navegador espera a la persona: menos que la vigencia del desafío
/// (5 minutos), así el navegador se rinde antes de que venza.
pub const TIEMPO_MS: u32 = 240_000;
/// El id de una credencial (el CHECK de `kyc.credenciales_webauthn`).
pub const LARGO_CREDENCIAL: std::ops::RangeInclusive<usize> = 16..=1023;
/// Los transportes que conoce la especificación (los demás se ignoran).
pub const TRANSPORTES: [&str; 6] = ["usb", "nfc", "ble", "internal", "hybrid", "smart-card"];

const MAX_DATOS_CLIENTE: usize = 4 * 1024;
const MAX_ATESTACION: usize = 32 * 1024;
const MAX_DATOS_AUTENTICADOR: usize = 4 * 1024;
const MAX_FIRMA: usize = 1024;
const MAX_IDENTIFICADOR: usize = 64;

// Banderas de los datos del autenticador.
const UP: u8 = 0x01;
const UV: u8 = 0x04;
const BE: u8 = 0x08;
const BS: u8 = 0x10;
const AT: u8 = 0x40;
const ED: u8 = 0x80;

/// base64url sin relleno (lo que usa WebAuthn); al leer se tolera el relleno.
const B64URL: GeneralPurpose = GeneralPurpose::new(
    &alphabet::URL_SAFE,
    GeneralPurposeConfig::new().with_encode_padding(false).with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

pub fn b64url(bytes: &[u8]) -> String {
    B64URL.encode(bytes)
}

fn de_b64url(texto: &str, campo: &'static str, maximo: usize) -> Result<Vec<u8>, ErrorWebauthn> {
    // 4 caracteres por cada 3 bytes: lo que excede el máximo ni se decodifica.
    if texto.len() > maximo.div_ceil(3) * 4 + 2 {
        return Err(ErrorWebauthn::Formato(campo));
    }
    let bytes = B64URL.decode(texto).map_err(|_| ErrorWebauthn::Formato(campo))?;
    if bytes.is_empty() || bytes.len() > maximo {
        return Err(ErrorWebauthn::Formato(campo));
    }
    Ok(bytes)
}

/// Un desafío nuevo: 32 bytes del generador del sistema.
pub fn desafio() -> [u8; BYTES_DESAFIO] {
    let mut d = [0u8; BYTES_DESAFIO];
    rand::rngs::OsRng.fill_bytes(&mut d);
    d
}

/// Por qué se rechazó lo que entregó el navegador (para la bitácora del
/// servidor; la respuesta al cliente es genérica).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ErrorWebauthn {
    #[error("{0}: formato inválido")]
    Formato(&'static str),
    #[error("clientDataJSON: {0}")]
    DatosCliente(&'static str),
    #[error("el desafío no es el emitido")]
    Desafio,
    #[error("origen no permitido: {0}")]
    Origen(String),
    #[error("authenticatorData: {0}")]
    DatosAutenticador(&'static str),
    #[error("la llave es de otro sitio (rpIdHash)")]
    RpId,
    #[error("el autenticador no confirmó la presencia de la persona")]
    SinPresencia,
    #[error("el autenticador no verificó a la persona (biometría o PIN)")]
    SinVerificacion,
    #[error("atestación: {0}")]
    Atestacion(&'static str),
    #[error("clave pública COSE: {0}")]
    Clave(&'static str),
    #[error("algoritmo COSE no admitido: {0}")]
    Algoritmo(i128),
    #[error("el id de la credencial no coincide")]
    Credencial,
    #[error("la elegibilidad de respaldo cambió")]
    Respaldo,
    #[error("firma inválida")]
    Firma,
    #[error("el contador de firmas no avanzó ({guardado} -> {recibido}): posible llave clonada")]
    Contador { guardado: u32, recibido: u32 },
    #[error("CBOR: {0}")]
    Cbor(#[from] ErrorCbor),
}

impl ErrorWebauthn {
    /// Una firma válida con un contador que no avanzó: una copia de la llave.
    pub fn es_clon(&self) -> bool {
        matches!(self, Self::Contador { .. })
    }
}

// -----------------------------------------------------------------------------
// Opciones para el navegador (PublicKeyCredential*OptionsJSON)
// -----------------------------------------------------------------------------

/// `PublicKeyCredentialCreationOptionsJSON`: lo que recibe
/// `PublicKeyCredential.parseCreationOptionsFromJSON` (o su equivalente).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpcionesRegistro {
    pub challenge: String,
    pub rp: RpJson,
    pub user: UsuarioJson,
    pub pub_key_cred_params: Vec<ParametroJson>,
    pub timeout: u32,
    pub exclude_credentials: Vec<DescriptorJson>,
    pub authenticator_selection: SeleccionJson,
    pub attestation: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpJson {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsuarioJson {
    /// El identificador aleatorio de `kyc.usuarios_webauthn`, nunca el id ni el correo.
    pub id: String,
    pub name: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ParametroJson {
    #[serde(rename = "type")]
    pub tipo: &'static str,
    pub alg: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DescriptorJson {
    #[serde(rename = "type")]
    pub tipo: &'static str,
    pub id: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub transports: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeleccionJson {
    pub resident_key: &'static str,
    pub require_resident_key: bool,
    pub user_verification: &'static str,
}

/// `PublicKeyCredentialRequestOptionsJSON`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpcionesUso {
    pub challenge: String,
    pub timeout: u32,
    pub rp_id: String,
    /// Vacía en el inicio de sesión: el autenticador ofrece las llaves que
    /// guarda para este sitio (credenciales descubribles).
    pub allow_credentials: Vec<DescriptorJson>,
    pub user_verification: &'static str,
}

/// Una llave ya registrada, para excluirla (al registrar) o permitirla (al usar).
pub fn descriptor(credencial: &[u8], transportes: &[String]) -> DescriptorJson {
    DescriptorJson { tipo: "public-key", id: b64url(credencial), transports: transportes.to_vec() }
}

/// Registro: una credencial descubrible (la llave sabe de quién es), con
/// verificación de la persona y sin atestación (al personal se le pide). `excluir`: las llaves activas
/// del cliente, para que un autenticador no registre dos veces la misma.
pub fn opciones_registro(
    rp: &ConfigWebauthn,
    desafio: &[u8],
    identificador: &[u8],
    nombre: &str,
    nombre_visible: &str,
    excluir: Vec<DescriptorJson>,
    personal: bool,
) -> OpcionesRegistro {
    OpcionesRegistro {
        challenge: b64url(desafio),
        rp: RpJson { id: rp.rp_id.clone(), name: rp.rp_nombre.clone() },
        user: UsuarioJson { id: b64url(identificador), name: nombre.into(), display_name: nombre_visible.into() },
        pub_key_cred_params: ALGORITMOS.iter().map(|&alg| ParametroJson { tipo: "public-key", alg }).collect(),
        timeout: TIEMPO_MS,
        exclude_credentials: excluir,
        authenticator_selection: SeleccionJson {
            resident_key: "required",
            require_resident_key: true,
            user_verification: "required",
        },
        attestation: if personal { "direct" } else { "none" },
    }
}

/// Uso: con verificación de la persona; `permitir` vacía para el inicio de
/// sesión, las llaves activas del cliente para la verificación reforzada.
pub fn opciones_uso(rp: &ConfigWebauthn, desafio: &[u8], permitir: Vec<DescriptorJson>) -> OpcionesUso {
    OpcionesUso {
        challenge: b64url(desafio),
        timeout: TIEMPO_MS,
        rp_id: rp.rp_id.clone(),
        allow_credentials: permitir,
        user_verification: "required",
    }
}

// -----------------------------------------------------------------------------
// Respuestas del navegador (RegistrationResponseJSON, AuthenticationResponseJSON)
// -----------------------------------------------------------------------------

/// `RegistrationResponseJSON`: lo que entrega `PublicKeyCredential.toJSON()`
/// (o frontend/src/lib/webauthn.ts) al registrar. Como todo cuerpo de la API,
/// rechaza campos desconocidos: se aceptan exactamente los del nivel 3 de la
/// especificación, y los que no se usan se ignoran.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RespuestaCreacion {
    pub id: String,
    #[serde(default)]
    pub raw_id: Option<String>,
    #[serde(rename = "type")]
    pub tipo: String,
    pub response: RespuestaAtestacion,
    /// "platform" o "cross-platform": informativo.
    #[serde(default)]
    pub authenticator_attachment: Option<String>,
    #[serde(default)]
    pub client_extension_results: Option<ResultadosExtensiones>,
}

/// `AuthenticatorAttestationResponseJSON`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RespuestaAtestacion {
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    pub attestation_object: String,
    #[serde(default)]
    pub transports: Vec<String>,
    /// Lo que ya trae `attestationObject`, repetido por `toJSON()`: se ignora
    /// (la verificación lee el objeto de atestación).
    #[serde(default)]
    pub authenticator_data: Option<String>,
    #[serde(default)]
    pub public_key: Option<String>,
    #[serde(default)]
    pub public_key_algorithm: Option<i64>,
}

/// `AuthenticationResponseJSON`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RespuestaUso {
    pub id: String,
    #[serde(default)]
    pub raw_id: Option<String>,
    #[serde(rename = "type")]
    pub tipo: String,
    pub response: RespuestaAsercion,
    /// "platform" o "cross-platform": informativo.
    #[serde(default)]
    pub authenticator_attachment: Option<String>,
    #[serde(default)]
    pub client_extension_results: Option<ResultadosExtensiones>,
}

/// `AuthenticatorAssertionResponseJSON`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RespuestaAsercion {
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    pub authenticator_data: String,
    pub signature: String,
    #[serde(default)]
    pub user_handle: Option<String>,
    /// Nivel 3: una atestación en el uso; no la pedimos y se ignora.
    #[serde(default)]
    pub attestation_object: Option<String>,
}

/// `clientExtensionResults`: no pedimos extensiones. Se tolera `credProps`,
/// que algunos gestores de contraseñas informan sin que se pida; cualquier otra
/// cosa es un 400.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultadosExtensiones {
    #[serde(default)]
    pub cred_props: Option<PropiedadesCredencial>,
}

/// La salida de la extensión `credProps`: si la credencial es descubrible.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PropiedadesCredencial {
    #[serde(default)]
    pub rk: Option<bool>,
}

/// El id de la credencial: `id` y, si viene, `rawId` (el mismo, en base64url).
fn id_credencial(id: &str, raw_id: Option<&str>, tipo: &str) -> Result<Vec<u8>, ErrorWebauthn> {
    if tipo != "public-key" {
        return Err(ErrorWebauthn::Formato("type"));
    }
    let credencial = de_b64url(id, "id", *LARGO_CREDENCIAL.end())?;
    if let Some(raw) = raw_id {
        if de_b64url(raw, "rawId", *LARGO_CREDENCIAL.end())? != credencial {
            return Err(ErrorWebauthn::Credencial);
        }
    }
    if !LARGO_CREDENCIAL.contains(&credencial.len()) {
        return Err(ErrorWebauthn::Formato("id"));
    }
    Ok(credencial)
}

// -----------------------------------------------------------------------------
// clientDataJSON
// -----------------------------------------------------------------------------

#[derive(Deserialize)]
struct DatosCliente {
    #[serde(rename = "type")]
    tipo: String,
    challenge: String,
    origin: String,
    #[serde(rename = "crossOrigin", default)]
    cross_origin: Option<bool>,
}

/// Comprueba `clientDataJSON` y devuelve su SHA-256 (lo que firma el autenticador).
fn verificar_datos_cliente(
    json: &[u8],
    tipo: &str,
    desafio: &[u8],
    rp: &ConfigWebauthn,
) -> Result<[u8; 32], ErrorWebauthn> {
    let datos: DatosCliente = serde_json::from_slice(json).map_err(|_| ErrorWebauthn::DatosCliente("JSON inválido"))?;
    if datos.tipo != tipo {
        return Err(ErrorWebauthn::DatosCliente("tipo de ceremonia equivocado"));
    }
    let recibido = B64URL.decode(&datos.challenge).map_err(|_| ErrorWebauthn::Desafio)?;
    if recibido.len() != desafio.len() || !bool::from(recibido.ct_eq(desafio)) {
        return Err(ErrorWebauthn::Desafio);
    }
    if !rp.origenes.contains(&datos.origin) {
        return Err(ErrorWebauthn::Origen(datos.origin.chars().take(120).collect()));
    }
    // Desde el iframe de otro sitio, no.
    if datos.cross_origin == Some(true) {
        return Err(ErrorWebauthn::DatosCliente("crossOrigin"));
    }
    Ok(Sha256::digest(json).into())
}

// -----------------------------------------------------------------------------
// authenticatorData
// -----------------------------------------------------------------------------

/// Los datos del autenticador (§6.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatosAutenticador {
    pub rp_id_hash: [u8; 32],
    pub banderas: u8,
    pub contador: u32,
    /// Solo al registrar (bandera AT).
    pub credencial: Option<CredencialAtestada>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredencialAtestada {
    pub aaguid: [u8; 16],
    pub id: Vec<u8>,
    /// La clave COSE tal como viene (se guarda así).
    pub clave_cose: Vec<u8>,
}

impl DatosAutenticador {
    pub fn leer(datos: &[u8]) -> Result<Self, ErrorWebauthn> {
        const ERROR: ErrorWebauthn = ErrorWebauthn::DatosAutenticador("truncados");
        if datos.len() < 37 {
            return Err(ERROR);
        }
        let mut rp_id_hash = [0u8; 32];
        rp_id_hash.copy_from_slice(&datos[..32]);
        let banderas = datos[32];
        let contador = u32::from_be_bytes([datos[33], datos[34], datos[35], datos[36]]);
        let mut resto = &datos[37..];
        let mut credencial = None;
        if banderas & AT != 0 {
            if resto.len() < 18 {
                return Err(ERROR);
            }
            let mut aaguid = [0u8; 16];
            aaguid.copy_from_slice(&resto[..16]);
            let largo = usize::from(u16::from_be_bytes([resto[16], resto[17]]));
            resto = &resto[18..];
            if !LARGO_CREDENCIAL.contains(&largo) || resto.len() < largo {
                return Err(ErrorWebauthn::DatosAutenticador("id de credencial"));
            }
            let id = resto[..largo].to_vec();
            resto = &resto[largo..];
            let (_, usados) = cbor::leer(resto)?;
            let clave_cose = resto[..usados].to_vec();
            resto = &resto[usados..];
            credencial = Some(CredencialAtestada { aaguid, id, clave_cose });
        }
        if banderas & ED != 0 {
            let (extensiones, usados) = cbor::leer(resto)?;
            if extensiones.como_mapa().is_none() {
                return Err(ErrorWebauthn::DatosAutenticador("extensiones"));
            }
            resto = &resto[usados..];
        }
        if !resto.is_empty() {
            return Err(ErrorWebauthn::DatosAutenticador("sobran bytes"));
        }
        Ok(Self { rp_id_hash, banderas, contador, credencial })
    }

    pub fn respaldo_elegible(&self) -> bool {
        self.banderas & BE != 0
    }

    pub fn respaldada(&self) -> bool {
        self.banderas & BS != 0
    }

    /// Lo común a registrar y usar: nuestro RP ID, presencia y verificación
    /// de la persona, banderas de respaldo coherentes.
    fn comprobar(&self, rp: &ConfigWebauthn) -> Result<(), ErrorWebauthn> {
        let esperado: [u8; 32] = Sha256::digest(rp.rp_id.as_bytes()).into();
        if self.rp_id_hash != esperado {
            return Err(ErrorWebauthn::RpId);
        }
        if self.banderas & UP == 0 {
            return Err(ErrorWebauthn::SinPresencia);
        }
        if self.banderas & UV == 0 {
            return Err(ErrorWebauthn::SinVerificacion);
        }
        if self.respaldada() && !self.respaldo_elegible() {
            return Err(ErrorWebauthn::DatosAutenticador("respaldada sin poder respaldarse"));
        }
        Ok(())
    }
}

// -----------------------------------------------------------------------------
// Claves COSE y firmas
// -----------------------------------------------------------------------------

/// Una clave pública COSE de uno de los tres algoritmos admitidos.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClavePublica {
    /// Punto sin comprimir: 0x04 || x || y.
    Es256([u8; 65]),
    Ed25519([u8; 32]),
    /// Módulo y exponente en big-endian, sin ceros a la izquierda.
    Rs256 {
        n: Vec<u8>,
        e: Vec<u8>,
    },
}

fn bytes_de<'a>(clave: &'a Valor, campo: i128, error: &'static str) -> Result<&'a [u8], ErrorWebauthn> {
    clave.campo_entero(campo).and_then(Valor::como_bytes).ok_or(ErrorWebauthn::Clave(error))
}

fn sin_ceros(bytes: &[u8]) -> &[u8] {
    let inicio = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len());
    &bytes[inicio..]
}

impl ClavePublica {
    /// Lee una COSE_Key (RFC 9052/9053, RFC 8230) y su algoritmo.
    pub fn de_cose(cose: &[u8]) -> Result<(Self, i64), ErrorWebauthn> {
        let clave = cbor::leer_todo(cose)?;
        if clave.como_mapa().is_none() {
            return Err(ErrorWebauthn::Clave("no es un mapa"));
        }
        let kty = clave.campo_entero(1).and_then(Valor::como_entero).ok_or(ErrorWebauthn::Clave("sin kty"))?;
        let alg = clave.campo_entero(3).and_then(Valor::como_entero).ok_or(ErrorWebauthn::Clave("sin alg"))?;
        let crv = clave.campo_entero(-1).and_then(Valor::como_entero);
        match (alg, kty) {
            (a, 2) if a == i128::from(ALG_ES256) => {
                if crv != Some(1) {
                    return Err(ErrorWebauthn::Clave("ES256 pide la curva P-256"));
                }
                let x = bytes_de(&clave, -2, "sin x")?;
                let y = bytes_de(&clave, -3, "sin y")?;
                if x.len() != 32 || y.len() != 32 {
                    return Err(ErrorWebauthn::Clave("coordenadas de P-256"));
                }
                let mut punto = [0u8; 65];
                punto[0] = 0x04;
                punto[1..33].copy_from_slice(x);
                punto[33..].copy_from_slice(y);
                Ok((Self::Es256(punto), ALG_ES256))
            }
            (a, 1) if a == i128::from(ALG_EDDSA) => {
                if crv != Some(6) {
                    return Err(ErrorWebauthn::Clave("EdDSA pide la curva Ed25519"));
                }
                let x: [u8; 32] =
                    bytes_de(&clave, -2, "sin x")?.try_into().map_err(|_| ErrorWebauthn::Clave("clave de Ed25519"))?;
                Ok((Self::Ed25519(x), ALG_EDDSA))
            }
            (a, 3) if a == i128::from(ALG_RS256) => {
                let n = sin_ceros(bytes_de(&clave, -1, "sin n")?);
                let e = sin_ceros(bytes_de(&clave, -2, "sin e")?);
                // De 2048 a 4096 bits (ring no verifica menos de 2048); un exponente impar.
                if !(256..=512).contains(&n.len()) || e.is_empty() || e.len() > 4 || e[e.len() - 1] & 1 == 0 {
                    return Err(ErrorWebauthn::Clave("clave RSA"));
                }
                Ok((Self::Rs256 { n: n.to_vec(), e: e.to_vec() }, ALG_RS256))
            }
            (a, _) if ALGORITMOS.iter().any(|&x| i128::from(x) == a) => {
                Err(ErrorWebauthn::Clave("tipo de clave que no corresponde al algoritmo"))
            }
            (a, _) => Err(ErrorWebauthn::Algoritmo(a)),
        }
    }

    /// Firma de `mensaje` con esta clave (ES256: DER, como la entrega WebAuthn).
    pub fn verifica(&self, mensaje: &[u8], firma: &[u8]) -> bool {
        match self {
            Self::Es256(punto) => {
                UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_ASN1, &punto[..]).verify(mensaje, firma).is_ok()
            }
            Self::Ed25519(x) => UnparsedPublicKey::new(&signature::ED25519, &x[..]).verify(mensaje, firma).is_ok(),
            Self::Rs256 { n, e } => RsaPublicKeyComponents { n: &n[..], e: &e[..] }
                .verify(&signature::RSA_PKCS1_2048_8192_SHA256, mensaje, firma)
                .is_ok(),
        }
    }
}

// -----------------------------------------------------------------------------
// Registro
// -----------------------------------------------------------------------------

/// Con qué respaldo nació una llave.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Atestacion {
    Ninguna,
    /// `packed` firmada por la propia llave.
    Propia,
    /// `packed` con los certificados del fabricante; el SHA-256 de su raíz.
    Fabricante([u8; 32]),
}

impl Atestacion {
    /// `kyc.credenciales_webauthn.atestacion`.
    pub fn bd(self) -> &'static str {
        match self {
            Self::Ninguna => "none",
            Self::Propia => "packed-self",
            Self::Fabricante(_) => "packed-x5c",
        }
    }
}

/// Una llave verificada, lista para guardarse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Registro {
    pub credencial: Vec<u8>,
    pub clave_cose: Vec<u8>,
    pub algoritmo: i64,
    pub contador: u32,
    pub aaguid: [u8; 16],
    pub respaldo_elegible: bool,
    pub respaldada: bool,
    pub atestacion: Atestacion,
    /// Los que anunció el navegador, conocidos, sin repetir.
    pub transportes: Vec<String>,
}

/// La autoatestación `packed` (§8.2): la propia llave firma sus datos. No dice
/// quién hizo el autenticador, pero sí que quien registra la llave la tiene.
fn verificar_autoatestacion(
    declaracion: &Valor,
    clave: &ClavePublica,
    algoritmo: i64,
    firmados: &[u8],
    hash: &[u8; 32],
) -> Result<(), ErrorWebauthn> {
    if declaracion.campo("x5c").is_some() || declaracion.campo("ecdaaKeyId").is_some() {
        return Err(ErrorWebauthn::Atestacion("con certificados que no se pueden verificar"));
    }
    if declaracion.campo("alg").and_then(Valor::como_entero) != Some(i128::from(algoritmo)) {
        return Err(ErrorWebauthn::Atestacion("el algoritmo no es el de la llave"));
    }
    let firma = declaracion.campo("sig").and_then(Valor::como_bytes).ok_or(ErrorWebauthn::Atestacion("sin firma"))?;
    if firma.len() > MAX_FIRMA || !clave.verifica(&[firmados, hash].concat(), firma) {
        return Err(ErrorWebauthn::Atestacion("firma inválida"));
    }
    Ok(())
}

/// Verifica la respuesta de `navigator.credentials.create` al desafío `desafio`.
/// `personal`: exige la atestación del fabricante.
pub fn verificar_registro(
    rp: &ConfigWebauthn,
    desafio: &[u8],
    r: &RespuestaCreacion,
    personal: bool,
) -> Result<Registro, ErrorWebauthn> {
    let credencial = id_credencial(&r.id, r.raw_id.as_deref(), &r.tipo)?;
    let datos_cliente = de_b64url(&r.response.client_data_json, "clientDataJSON", MAX_DATOS_CLIENTE)?;
    let objeto = de_b64url(&r.response.attestation_object, "attestationObject", MAX_ATESTACION)?;
    let hash = verificar_datos_cliente(&datos_cliente, "webauthn.create", desafio, rp)?;

    let objeto = cbor::leer_todo(&objeto)?;
    let formato = objeto.campo("fmt").and_then(Valor::como_texto).ok_or(ErrorWebauthn::Atestacion("sin fmt"))?;
    let declaracion = objeto.campo("attStmt").ok_or(ErrorWebauthn::Atestacion("sin attStmt"))?;
    let campos = declaracion.como_mapa().ok_or(ErrorWebauthn::Atestacion("sin attStmt"))?;
    let firmados =
        objeto.campo("authData").and_then(Valor::como_bytes).ok_or(ErrorWebauthn::Atestacion("sin authData"))?;
    if !FORMATOS_ATESTACION.contains(&formato) {
        return Err(ErrorWebauthn::Atestacion("formato no admitido"));
    }
    if formato == "none" && !campos.is_empty() {
        return Err(ErrorWebauthn::Atestacion("\"none\" con declaración"));
    }

    let datos = DatosAutenticador::leer(firmados)?;
    datos.comprobar(rp)?;
    let atestada = datos.credencial.as_ref().ok_or(ErrorWebauthn::DatosAutenticador("sin credencial"))?;
    if atestada.id != credencial {
        return Err(ErrorWebauthn::Credencial);
    }
    let (clave, algoritmo) = ClavePublica::de_cose(&atestada.clave_cose)?;
    let atestacion = if personal {
        if formato != "packed" {
            return Err(ErrorWebauthn::Atestacion("el personal registra solo llaves atestadas por su fabricante"));
        }
        let ahora = UnixTime::now();
        Atestacion::Fabricante(atestacion::verificar_x5c(
            declaracion,
            &atestada.aaguid,
            firmados,
            &hash,
            &rp.raices,
            ahora,
        )?)
    } else if formato == "packed" {
        verificar_autoatestacion(declaracion, &clave, algoritmo, firmados, &hash)?;
        Atestacion::Propia
    } else {
        Atestacion::Ninguna
    };

    let mut transportes: Vec<String> = Vec::new();
    for t in &r.response.transports {
        if TRANSPORTES.contains(&t.as_str()) && !transportes.contains(t) {
            transportes.push(t.clone());
        }
    }
    Ok(Registro {
        credencial,
        clave_cose: atestada.clave_cose.clone(),
        algoritmo,
        contador: datos.contador,
        aaguid: atestada.aaguid,
        respaldo_elegible: datos.respaldo_elegible(),
        respaldada: datos.respaldada(),
        atestacion,
        transportes,
    })
}

// -----------------------------------------------------------------------------
// Uso
// -----------------------------------------------------------------------------

/// La respuesta de `navigator.credentials.get`, decodificada: con el id de la
/// credencial se busca la llave antes de verificarla.
#[derive(Debug, Clone)]
pub struct Asercion {
    pub credencial: Vec<u8>,
    /// El `user.id` que guardó el autenticador (el identificador del cliente).
    pub identificador: Option<Vec<u8>>,
    datos_cliente: Vec<u8>,
    datos_autenticador: Vec<u8>,
    firma: Vec<u8>,
}

/// Lo que se guardó al registrar la llave.
#[derive(Debug, Clone, Copy)]
pub struct LlaveGuardada<'a> {
    pub clave_cose: &'a [u8],
    pub algoritmo: i64,
    pub contador: u32,
    pub respaldo_elegible: bool,
}

/// Un uso verificado: el contador nuevo y el respaldo que reportó.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UsoVerificado {
    pub contador: u32,
    pub respaldada: bool,
}

impl Asercion {
    pub fn leer(r: &RespuestaUso) -> Result<Self, ErrorWebauthn> {
        let credencial = id_credencial(&r.id, r.raw_id.as_deref(), &r.tipo)?;
        let identificador = match r.response.user_handle.as_deref() {
            None | Some("") => None,
            Some(u) => Some(de_b64url(u, "userHandle", MAX_IDENTIFICADOR)?),
        };
        Ok(Self {
            credencial,
            identificador,
            datos_cliente: de_b64url(&r.response.client_data_json, "clientDataJSON", MAX_DATOS_CLIENTE)?,
            datos_autenticador: de_b64url(&r.response.authenticator_data, "authenticatorData", MAX_DATOS_AUTENTICADOR)?,
            firma: de_b64url(&r.response.signature, "signature", MAX_FIRMA)?,
        })
    }

    /// Verifica el uso de `llave` con el desafío `desafio`. La firma se
    /// comprueba antes que el contador: un contador que no avanza solo
    /// delata una copia si la firma es de la llave.
    pub fn verificar(
        &self,
        rp: &ConfigWebauthn,
        desafio: &[u8],
        llave: &LlaveGuardada<'_>,
    ) -> Result<UsoVerificado, ErrorWebauthn> {
        let hash = verificar_datos_cliente(&self.datos_cliente, "webauthn.get", desafio, rp)?;
        let datos = DatosAutenticador::leer(&self.datos_autenticador)?;
        if datos.credencial.is_some() {
            return Err(ErrorWebauthn::DatosAutenticador("credencial atestada en un uso"));
        }
        datos.comprobar(rp)?;
        if datos.respaldo_elegible() != llave.respaldo_elegible {
            return Err(ErrorWebauthn::Respaldo);
        }
        let (clave, algoritmo) = ClavePublica::de_cose(llave.clave_cose)?;
        if algoritmo != llave.algoritmo {
            return Err(ErrorWebauthn::Clave("el algoritmo no es el registrado"));
        }
        let mut mensaje = Vec::with_capacity(self.datos_autenticador.len() + hash.len());
        mensaje.extend_from_slice(&self.datos_autenticador);
        mensaje.extend_from_slice(&hash);
        if !clave.verifica(&mensaje, &self.firma) {
            return Err(ErrorWebauthn::Firma);
        }
        if !contador_avanza(llave.contador, datos.contador) {
            return Err(ErrorWebauthn::Contador { guardado: llave.contador, recibido: datos.contador });
        }
        Ok(UsoVerificado { contador: datos.contador, respaldada: datos.respaldada() })
    }
}

/// §7.2, paso 22: si alguno no es 0, el nuevo debe ser mayor (la misma regla
/// que `kyc.fn_proteger_passkey`).
pub fn contador_avanza(guardado: u32, recibido: u32) -> bool {
    recibido > guardado || (recibido == 0 && guardado == 0)
}

#[cfg(test)]
pub(crate) mod pruebas {
    //! Un autenticador de software (claves de `ring`) que arma lo que entrega
    //! un navegador, y las pruebas de la verificación con él.

    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, Ed25519KeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
    };
    use serde_json::json;

    use super::*;

    pub(crate) fn rp() -> ConfigWebauthn {
        ConfigWebauthn {
            rp_id: "localhost".into(),
            rp_nombre: "Synthetic Capital".into(),
            origenes: vec!["http://localhost:3000".into()],
            raices: Vec::new(),
        }
    }

    /// Codifica lo justo de CBOR para armar objetos de atestación y claves.
    pub(crate) enum C {
        I(i64),
        B(Vec<u8>),
        T(&'static str),
        M(Vec<(C, C)>),
    }

    fn cabecera(mayor: u8, n: u64, salida: &mut Vec<u8>) {
        let m = mayor << 5;
        match n {
            0..=23 => salida.push(m | n as u8),
            24..=0xff => salida.extend([m | 24, n as u8]),
            0x100..=0xffff => {
                salida.push(m | 25);
                salida.extend((n as u16).to_be_bytes());
            }
            _ => {
                salida.push(m | 26);
                salida.extend((n as u32).to_be_bytes());
            }
        }
    }

    impl C {
        pub(crate) fn cbor(&self) -> Vec<u8> {
            let mut salida = Vec::new();
            self.escribir(&mut salida);
            salida
        }

        fn escribir(&self, salida: &mut Vec<u8>) {
            match self {
                C::I(n) if *n >= 0 => cabecera(0, *n as u64, salida),
                C::I(n) => cabecera(1, (-1 - *n) as u64, salida),
                C::B(b) => {
                    cabecera(2, b.len() as u64, salida);
                    salida.extend(b);
                }
                C::T(t) => {
                    cabecera(3, t.len() as u64, salida);
                    salida.extend(t.as_bytes());
                }
                C::M(pares) => {
                    cabecera(5, pares.len() as u64, salida);
                    for (k, v) in pares {
                        k.escribir(salida);
                        v.escribir(salida);
                    }
                }
            }
        }
    }

    pub(crate) enum Par {
        Es256(EcdsaKeyPair),
        Ed25519(Ed25519KeyPair),
    }

    /// Una llave de acceso de software.
    pub(crate) struct Autenticador {
        pub credencial: Vec<u8>,
        pub par: Par,
        pub contador: u32,
        pub banderas: u8,
        rng: SystemRandom,
    }

    impl Autenticador {
        pub(crate) fn es256() -> Self {
            let rng = SystemRandom::new();
            let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
            let par = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).unwrap();
            Self::nuevo(Par::Es256(par), rng)
        }

        pub(crate) fn ed25519() -> Self {
            let rng = SystemRandom::new();
            let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
            Self::nuevo(Par::Ed25519(Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap()), rng)
        }

        fn nuevo(par: Par, rng: SystemRandom) -> Self {
            let mut credencial = vec![0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut credencial);
            Self { credencial, par, contador: 0, banderas: UP | UV | BE | BS, rng }
        }

        pub(crate) fn clave_cose(&self) -> Vec<u8> {
            match &self.par {
                Par::Es256(p) => {
                    let punto = p.public_key().as_ref();
                    C::M(vec![
                        (C::I(1), C::I(2)),
                        (C::I(3), C::I(-7)),
                        (C::I(-1), C::I(1)),
                        (C::I(-2), C::B(punto[1..33].to_vec())),
                        (C::I(-3), C::B(punto[33..].to_vec())),
                    ])
                    .cbor()
                }
                Par::Ed25519(p) => C::M(vec![
                    (C::I(1), C::I(1)),
                    (C::I(3), C::I(-8)),
                    (C::I(-1), C::I(6)),
                    (C::I(-2), C::B(p.public_key().as_ref().to_vec())),
                ])
                .cbor(),
            }
        }

        fn firmar(&self, mensaje: &[u8]) -> Vec<u8> {
            match &self.par {
                Par::Es256(p) => p.sign(&self.rng, mensaje).unwrap().as_ref().to_vec(),
                Par::Ed25519(p) => p.sign(mensaje).as_ref().to_vec(),
            }
        }

        pub(crate) fn datos_autenticador(&self, rp_id: &str, atestada: bool) -> Vec<u8> {
            let mut d = Sha256::digest(rp_id.as_bytes()).to_vec();
            d.push(self.banderas | if atestada { AT } else { 0 });
            d.extend(self.contador.to_be_bytes());
            if atestada {
                d.extend([0u8; 16]);
                d.extend((self.credencial.len() as u16).to_be_bytes());
                d.extend(&self.credencial);
                d.extend(self.clave_cose());
            }
            d
        }

        /// Lo que entrega `navigator.credentials.create` (atestación "none").
        pub(crate) fn registrar(&self, desafio: &str, origen: &str) -> serde_json::Value {
            let datos_cliente = json!({"type": "webauthn.create", "challenge": desafio, "origin": origen,
                                       "crossOrigin": false})
            .to_string();
            let objeto = C::M(vec![
                (C::T("fmt"), C::T("none")),
                (C::T("attStmt"), C::M(vec![])),
                (C::T("authData"), C::B(self.datos_autenticador("localhost", true))),
            ])
            .cbor();
            json!({
                "id": b64url(&self.credencial),
                "rawId": b64url(&self.credencial),
                "type": "public-key",
                "authenticatorAttachment": "platform",
                "response": {
                    "clientDataJSON": b64url(datos_cliente.as_bytes()),
                    "attestationObject": b64url(&objeto),
                    "transports": ["internal", "hybrid", "internal", "carrier-pigeon"],
                },
                "clientExtensionResults": {},
            })
        }

        /// Lo que entrega `navigator.credentials.get`; el contador avanza antes.
        pub(crate) fn usar(&mut self, desafio: &str, origen: &str, identificador: Option<&[u8]>) -> serde_json::Value {
            if self.contador > 0 {
                self.contador += 1;
            }
            self.firmar_uso(desafio, origen, identificador)
        }

        /// Como [`Self::usar`], sin tocar el contador.
        pub(crate) fn firmar_uso(
            &self,
            desafio: &str,
            origen: &str,
            identificador: Option<&[u8]>,
        ) -> serde_json::Value {
            let datos_cliente =
                json!({"type": "webauthn.get", "challenge": desafio, "origin": origen, "crossOrigin": false})
                    .to_string();
            let datos = self.datos_autenticador("localhost", false);
            let mut mensaje = datos.clone();
            mensaje.extend(Sha256::digest(datos_cliente.as_bytes()));
            json!({
                "id": b64url(&self.credencial),
                "rawId": b64url(&self.credencial),
                "type": "public-key",
                "response": {
                    "clientDataJSON": b64url(datos_cliente.as_bytes()),
                    "authenticatorData": b64url(&datos),
                    "signature": b64url(&self.firmar(&mensaje)),
                    "userHandle": identificador.map(b64url),
                },
                "clientExtensionResults": {},
            })
        }
    }

    fn registro(a: &Autenticador, desafio: &[u8]) -> Result<Registro, ErrorWebauthn> {
        let r: RespuestaCreacion =
            serde_json::from_value(a.registrar(&b64url(desafio), "http://localhost:3000")).unwrap();
        verificar_registro(&rp(), desafio, &r, false)
    }

    fn uso(r: serde_json::Value, desafio: &[u8], guardada: &Registro) -> Result<UsoVerificado, ErrorWebauthn> {
        let r: RespuestaUso = serde_json::from_value(r).unwrap();
        let llave = LlaveGuardada {
            clave_cose: &guardada.clave_cose,
            algoritmo: guardada.algoritmo,
            contador: guardada.contador,
            respaldo_elegible: guardada.respaldo_elegible,
        };
        Asercion::leer(&r)?.verificar(&rp(), desafio, &llave)
    }

    #[test]
    fn registra_y_usa_una_llave_es256_y_una_ed25519() {
        for mut a in [Autenticador::es256(), Autenticador::ed25519()] {
            a.contador = 7;
            let d = desafio();
            let mut guardada = registro(&a, &d).unwrap();
            assert_eq!(guardada.credencial, a.credencial);
            assert_eq!(guardada.contador, 7);
            assert!(guardada.respaldo_elegible && guardada.respaldada);
            assert_eq!(guardada.transportes, ["internal", "hybrid"], "conocidos y sin repetir");
            assert_eq!(ClavePublica::de_cose(&guardada.clave_cose).unwrap().1, guardada.algoritmo);

            let d = desafio();
            let r = a.usar(&b64url(&d), "http://localhost:3000", None);
            assert_eq!(uso(r, &d, &guardada).unwrap(), UsoVerificado { contador: 8, respaldada: true });
            guardada.contador = 8;
            // La misma respuesta otra vez (otro desafío): no.
            let d2 = desafio();
            let repetida = a.firmar_uso(&b64url(&d), "http://localhost:3000", None);
            assert_eq!(uso(repetida, &d2, &guardada), Err(ErrorWebauthn::Desafio));
        }
    }

    #[test]
    fn un_contador_que_no_avanza_delata_una_copia() {
        let mut a = Autenticador::es256();
        a.contador = 10;
        let d = desafio();
        let mut guardada = registro(&a, &d).unwrap();
        guardada.contador = 12; // la original ya firmó dos veces más
        let d = desafio();
        let r = a.usar(&b64url(&d), "http://localhost:3000", None); // la copia firma con 11
        let error = uso(r, &d, &guardada).unwrap_err();
        assert_eq!(error, ErrorWebauthn::Contador { guardado: 12, recibido: 11 });
        assert!(error.es_clon());

        assert!(contador_avanza(0, 0), "un autenticador que no cuenta");
        assert!(contador_avanza(0, 1) && contador_avanza(5, 6));
        assert!(!contador_avanza(5, 5) && !contador_avanza(5, 0) && !contador_avanza(5, 4));
    }

    #[test]
    fn la_firma_de_otra_llave_no_vale() {
        let a = Autenticador::es256();
        let d = desafio();
        let guardada = registro(&a, &d).unwrap();
        let mut otra = Autenticador::es256();
        otra.credencial = a.credencial.clone();
        let d = desafio();
        let r = otra.usar(&b64url(&d), "http://localhost:3000", None);
        assert_eq!(uso(r, &d, &guardada), Err(ErrorWebauthn::Firma));
    }

    #[test]
    fn rechaza_otro_origen_otro_desafio_y_otra_ceremonia() {
        let a = Autenticador::es256();
        let d = desafio();
        let r: RespuestaCreacion = serde_json::from_value(a.registrar(&b64url(&d), "https://evil.example")).unwrap();
        assert_eq!(verificar_registro(&rp(), &d, &r, false), Err(ErrorWebauthn::Origen("https://evil.example".into())));
        let r: RespuestaCreacion =
            serde_json::from_value(a.registrar(&b64url(&desafio()), "http://localhost:3000")).unwrap();
        assert_eq!(verificar_registro(&rp(), &d, &r, false), Err(ErrorWebauthn::Desafio));

        let guardada = registro(&a, &d).unwrap();
        // Una respuesta de registro presentada como uso: otro tipo de ceremonia.
        let mut r = a.firmar_uso(&b64url(&d), "http://localhost:3000", None);
        let datos_cliente =
            json!({"type": "webauthn.create", "challenge": b64url(&d), "origin": "http://localhost:3000"}).to_string();
        r["response"]["clientDataJSON"] = json!(b64url(datos_cliente.as_bytes()));
        assert_eq!(uso(r, &d, &guardada), Err(ErrorWebauthn::DatosCliente("tipo de ceremonia equivocado")));
        // Desde el iframe de otro sitio.
        let mut r = a.firmar_uso(&b64url(&d), "http://localhost:3000", None);
        let datos_cliente = json!({"type": "webauthn.get", "challenge": b64url(&d), "origin": "http://localhost:3000",
                                   "crossOrigin": true})
        .to_string();
        r["response"]["clientDataJSON"] = json!(b64url(datos_cliente.as_bytes()));
        assert_eq!(uso(r, &d, &guardada), Err(ErrorWebauthn::DatosCliente("crossOrigin")));
    }

    #[test]
    fn exige_presencia_verificacion_y_nuestro_rp_id() {
        let mut a = Autenticador::es256();
        let d = desafio();
        let guardada = registro(&a, &d).unwrap();
        for (banderas, error) in [
            (UV | BE, ErrorWebauthn::SinPresencia),
            (UP | BE, ErrorWebauthn::SinVerificacion),
            (UP | UV | BS, ErrorWebauthn::DatosAutenticador("respaldada sin poder respaldarse")),
            (UP | UV, ErrorWebauthn::Respaldo),
        ] {
            a.banderas = banderas;
            let d = desafio();
            let r = a.firmar_uso(&b64url(&d), "http://localhost:3000", None);
            assert_eq!(uso(r, &d, &guardada), Err(error), "banderas {banderas:#04x}");
        }
        a.banderas = UP | UV | BE | BS;
        let mut ajena = rp();
        ajena.rp_id = "evil.example".into();
        ajena.origenes = vec!["http://localhost:3000".into()];
        let d = desafio();
        let r: RespuestaCreacion = serde_json::from_value(a.registrar(&b64url(&d), "http://localhost:3000")).unwrap();
        assert_eq!(verificar_registro(&ajena, &d, &r, false), Err(ErrorWebauthn::RpId));
    }

    /// La respuesta de registro de `a` con otra atestación.
    fn con_atestacion(a: &Autenticador, d: &[u8], fmt: &'static str, campos: Vec<(C, C)>) -> RespuestaCreacion {
        let mut r = a.registrar(&b64url(d), "http://localhost:3000");
        let objeto = C::M(vec![
            (C::T("fmt"), C::T(fmt)),
            (C::T("attStmt"), C::M(campos)),
            (C::T("authData"), C::B(a.datos_autenticador("localhost", true))),
        ]);
        r["response"]["attestationObject"] = json!(b64url(&objeto.cbor()));
        serde_json::from_value(r).unwrap()
    }

    /// Riesgo 47: `none` y la autoatestación `packed` con su firma; lo demás, no.
    #[test]
    fn solo_acepta_las_atestaciones_de_la_lista() {
        for (a, alg) in [(Autenticador::es256(), ALG_ES256), (Autenticador::ed25519(), ALG_EDDSA)] {
            let d = desafio();
            // Lo que firma el autenticador: sus datos y el hash de clientDataJSON.
            let datos_cliente =
                de_b64url(&con_atestacion(&a, &d, "none", vec![]).response.client_data_json, "", 4096).unwrap();
            let mensaje = [a.datos_autenticador("localhost", true), Sha256::digest(&datos_cliente).to_vec()].concat();
            let firma = || (C::T("sig"), C::B(a.firmar(&mensaje)));
            let algoritmo = || (C::T("alg"), C::I(alg));
            let verificar = |fmt, campos| verificar_registro(&rp(), &d, &con_atestacion(&a, &d, fmt, campos), false);

            assert!(verificar("none", vec![]).is_ok());
            assert_eq!(verificar("packed", vec![algoritmo(), firma()]).unwrap().credencial, a.credencial);
            let otra = Autenticador::es256().firmar(&mensaje);
            for (campos, error) in [
                (vec![algoritmo(), (C::T("sig"), C::B(otra))], "firma inválida"),
                (vec![algoritmo()], "sin firma"),
                (vec![(C::T("alg"), C::I(ALG_RS256)), firma()], "el algoritmo no es el de la llave"),
                (vec![firma()], "el algoritmo no es el de la llave"),
                (
                    vec![algoritmo(), firma(), (C::T("x5c"), C::B(vec![1]))],
                    "con certificados que no se pueden verificar",
                ),
            ] {
                assert_eq!(verificar("packed", campos), Err(ErrorWebauthn::Atestacion(error)));
            }
            for fmt in ["tpm", "android-key", "android-safetynet", "fido-u2f", "apple", "compound", "None", ""] {
                assert_eq!(
                    verificar(fmt, vec![algoritmo(), firma()]),
                    Err(ErrorWebauthn::Atestacion("formato no admitido")),
                    "{fmt}"
                );
            }
        }
    }

    #[test]
    fn una_atestacion_none_viene_vacia_y_el_id_coincide() {
        let a = Autenticador::es256();
        let d = desafio();
        let mut r: RespuestaCreacion =
            serde_json::from_value(a.registrar(&b64url(&d), "http://localhost:3000")).unwrap();
        let con_declaracion = C::M(vec![
            (C::T("fmt"), C::T("none")),
            (C::T("attStmt"), C::M(vec![(C::T("alg"), C::I(-7))])),
            (C::T("authData"), C::B(a.datos_autenticador("localhost", true))),
        ])
        .cbor();
        r.response.attestation_object = b64url(&con_declaracion);
        assert_eq!(
            verificar_registro(&rp(), &d, &r, false),
            Err(ErrorWebauthn::Atestacion("\"none\" con declaración"))
        );

        let mut r: RespuestaCreacion =
            serde_json::from_value(a.registrar(&b64url(&d), "http://localhost:3000")).unwrap();
        r.id = b64url(&[9u8; 32]);
        r.raw_id = None;
        assert_eq!(verificar_registro(&rp(), &d, &r, false), Err(ErrorWebauthn::Credencial));
        let mut r: RespuestaCreacion =
            serde_json::from_value(a.registrar(&b64url(&d), "http://localhost:3000")).unwrap();
        r.raw_id = Some(b64url(&[9u8; 32]));
        assert_eq!(verificar_registro(&rp(), &d, &r, false), Err(ErrorWebauthn::Credencial));
        let mut r: RespuestaCreacion =
            serde_json::from_value(a.registrar(&b64url(&d), "http://localhost:3000")).unwrap();
        r.tipo = "password".into();
        assert_eq!(verificar_registro(&rp(), &d, &r, false), Err(ErrorWebauthn::Formato("type")));
    }

    #[test]
    fn las_respuestas_aceptan_los_campos_del_nivel_3_y_ningun_otro() {
        let a = Autenticador::es256();
        let d = desafio();
        // Lo que agrega `toJSON()` del nivel 3, y `credProps`: se aceptan (y se ignoran).
        let mut r = a.registrar(&b64url(&d), "http://localhost:3000");
        r["response"]["publicKey"] = json!("AA");
        r["response"]["publicKeyAlgorithm"] = json!(-7);
        r["response"]["authenticatorData"] = json!("AA");
        r["clientExtensionResults"] = json!({"credProps": {"rk": true}});
        let leida: RespuestaCreacion = serde_json::from_value(r.clone()).unwrap();
        assert!(verificar_registro(&rp(), &d, &leida, false).is_ok());
        // Un campo inyectado, en cualquier nivel, no.
        for (ruta, valor) in [
            ("/cliente_id", json!("00000000-0000-0000-0000-000000000000")),
            ("/response/rol", json!("OPERADOR")),
            ("/clientExtensionResults/prf", json!({})),
            ("/clientExtensionResults/credProps/saldo", json!("1")),
        ] {
            let mut inyectada = r.clone();
            let (padre, campo) = ruta.rsplit_once('/').unwrap();
            inyectada.pointer_mut(padre).unwrap()[campo] = valor;
            assert!(serde_json::from_value::<RespuestaCreacion>(inyectada).is_err(), "{ruta}");
        }
        let mut u = a.firmar_uso(&b64url(&d), "http://localhost:3000", None);
        u["response"]["attestationObject"] = json!("oA");
        assert!(serde_json::from_value::<RespuestaUso>(u.clone()).is_ok());
        u["response"]["saldo"] = json!("1");
        assert!(serde_json::from_value::<RespuestaUso>(u).is_err());
    }

    #[test]
    fn los_datos_del_autenticador_no_traen_bytes_de_mas() {
        let a = Autenticador::es256();
        let mut datos = a.datos_autenticador("localhost", true);
        assert!(DatosAutenticador::leer(&datos).is_ok());
        datos.push(0);
        assert_eq!(DatosAutenticador::leer(&datos), Err(ErrorWebauthn::DatosAutenticador("sobran bytes")));
        assert_eq!(DatosAutenticador::leer(&datos[..36]), Err(ErrorWebauthn::DatosAutenticador("truncados")));
        // Con extensiones (bandera ED): un mapa después de la clave.
        let mut con_extensiones = a.datos_autenticador("localhost", true);
        con_extensiones[32] |= ED;
        con_extensiones.extend(C::M(vec![(C::T("credProtect"), C::I(2))]).cbor());
        let leidos = DatosAutenticador::leer(&con_extensiones).unwrap();
        assert_eq!(leidos.credencial.unwrap().clave_cose, a.clave_cose());
        // Un id de credencial más largo que lo que queda.
        let mut corto = a.datos_autenticador("localhost", true);
        corto[53] = 0xff;
        assert!(DatosAutenticador::leer(&corto).is_err());
    }

    #[test]
    fn claves_cose_que_no_se_aceptan() {
        for (clave, error) in [
            // ES384 (-35)
            (C::M(vec![(C::I(1), C::I(2)), (C::I(3), C::I(-35))]), ErrorWebauthn::Algoritmo(-35)),
            // ES256 en otra curva (P-384 = 2)
            (
                C::M(vec![
                    (C::I(1), C::I(2)),
                    (C::I(3), C::I(-7)),
                    (C::I(-1), C::I(2)),
                    (C::I(-2), C::B(vec![1; 32])),
                    (C::I(-3), C::B(vec![1; 32])),
                ]),
                ErrorWebauthn::Clave("ES256 pide la curva P-256"),
            ),
            // ES256 con una coordenada corta
            (
                C::M(vec![
                    (C::I(1), C::I(2)),
                    (C::I(3), C::I(-7)),
                    (C::I(-1), C::I(1)),
                    (C::I(-2), C::B(vec![1; 31])),
                    (C::I(-3), C::B(vec![1; 32])),
                ]),
                ErrorWebauthn::Clave("coordenadas de P-256"),
            ),
            // EdDSA declarado como EC2
            (
                C::M(vec![(C::I(1), C::I(2)), (C::I(3), C::I(-8)), (C::I(-1), C::I(6)), (C::I(-2), C::B(vec![1; 32]))]),
                ErrorWebauthn::Clave("tipo de clave que no corresponde al algoritmo"),
            ),
            // RSA de 1024 bits
            (
                C::M(vec![
                    (C::I(1), C::I(3)),
                    (C::I(3), C::I(-257)),
                    (C::I(-1), C::B(vec![0xc5; 128])),
                    (C::I(-2), C::B(vec![1, 0, 1])),
                ]),
                ErrorWebauthn::Clave("clave RSA"),
            ),
            // Sin alg
            (C::M(vec![(C::I(1), C::I(2))]), ErrorWebauthn::Clave("sin alg")),
        ] {
            assert_eq!(ClavePublica::de_cose(&clave.cbor()), Err(error));
        }
        assert_eq!(ClavePublica::de_cose(&[0x01]), Err(ErrorWebauthn::Clave("no es un mapa")));
    }

    /// Un uso RS256 firmado fuera de la prueba (OpenSSL, RSA-2048, PKCS#1
    /// v1.5 con SHA-256): `ring` no genera claves RSA y el repositorio no
    /// guarda una privada. Mensaje: los datos del autenticador de abajo y el
    /// SHA-256 de `DATOS_CLIENTE`.
    const RS256_N: &str = concat!(
        "c06a1a4878eb33a625bde220338179481a7837332e4e6f44f731c42195a579a509a6c72617c159ccaf452e2248bd3e5b",
        "45f6138ecc6d2ef14358400908a70f6cc60ee7308b13ebf4452e1a34e7423f4122abb23a3b1b764c5ce26fed6c1aec26",
        "0c69dfd217b1a7b4175d2ec086b4ce6f2109f593fdec5fa6ced51f992c120dd9a22c4ffab3ac3a5c898777a5b32c0a55",
        "308f67e5e2e82a730cde19502336011c107f5461e597a55b172a2be73da85d21454f9ab49d7cec27494680709eeea955",
        "223d05cf8a800ef84d774c35d5748cdfb6e37e5f3e4faccf1397883f8c8dcfca7aee88872e43e1406a00a9cfd7f11300",
        "8077f131c346aacfc68c06803d404e65",
    );
    const RS256_FIRMA: &str = concat!(
        "38b94cea0f5f0ea9f5d2a1dd652ae89736b48750b18cbbf2c6e1ffb1fcde36d7381ad38978c12dcb5ce747368d90c99f",
        "23e8a3d461165ae3bc301c34f624037c83c3732dc74c697f217c54f4b992940a06c898582acf99f1224be77f0e1ca9bd",
        "e76fe88aca68565f2b47139afd05f8e7ba3c1dde9333b6c9e7c8e2ba9e280b6e01b57bf78a5bad4ec3c16dcd42daa3e8",
        "673d1676d502c132fd046b215ca7708014c3df7264b3c36760d27db310f56c7f1e9e1a757f39b3961ca2b2ff4bcc7809",
        "ca24355ae274d7fe0662bda91b6f208e0d83b1a60b2ccd72fae774628538c04d5934376d242c77e8655a2421dc019867",
        "721d93386f0596abb440e531dbcb43d4",
    );
    const DATOS_CLIENTE_RS256: &str = r#"{"type":"webauthn.get","challenge":"BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc","origin":"http://localhost:3000","crossOrigin":false}"#;

    #[test]
    fn verifica_una_firma_rs256() {
        let n = hex::decode(RS256_N).unwrap();
        let clave = C::M(vec![
            (C::I(1), C::I(3)),
            (C::I(3), C::I(-257)),
            // Con un cero a la izquierda, como lo codifican algunos autenticadores.
            (C::I(-1), C::B([vec![0], n].concat())),
            (C::I(-2), C::B(vec![1, 0, 1])),
        ])
        .cbor();
        let mut datos = Sha256::digest(b"localhost").to_vec();
        datos.push(UP | UV);
        datos.extend(1u32.to_be_bytes());
        let r = json!({
            "id": b64url(&[0x42; 20]),
            "type": "public-key",
            "response": {
                "clientDataJSON": b64url(DATOS_CLIENTE_RS256.as_bytes()),
                "authenticatorData": b64url(&datos),
                "signature": b64url(&hex::decode(RS256_FIRMA).unwrap()),
            },
        });
        let r: RespuestaUso = serde_json::from_value(r).unwrap();
        let llave = LlaveGuardada { clave_cose: &clave, algoritmo: ALG_RS256, contador: 0, respaldo_elegible: false };
        let asercion = Asercion::leer(&r).unwrap();
        assert_eq!(asercion.verificar(&rp(), &[7u8; 32], &llave), Ok(UsoVerificado { contador: 1, respaldada: false }));
        // Otro desafío no es esa firma; ni otro mensaje.
        assert_eq!(asercion.verificar(&rp(), &[8u8; 32], &llave), Err(ErrorWebauthn::Desafio));
        let mut alterada = asercion.clone();
        alterada.datos_autenticador[36] = 2;
        assert_eq!(alterada.verificar(&rp(), &[7u8; 32], &llave), Err(ErrorWebauthn::Firma));
    }

    #[test]
    fn las_opciones_siguen_el_formato_json_de_webauthn() {
        let excluir = vec![descriptor(&[1u8; 16], &["internal".into()]), descriptor(&[2u8; 16], &[])];
        let o = serde_json::to_value(opciones_registro(
            &rp(),
            &[7u8; 32],
            &[9u8; 32],
            "ana@example.mx",
            "Ana",
            excluir,
            false,
        ))
        .unwrap();
        assert_eq!(o["challenge"], "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
        assert_eq!(o["rp"], json!({"id": "localhost", "name": "Synthetic Capital"}));
        assert_eq!(o["user"]["displayName"], "Ana");
        assert_eq!(o["pubKeyCredParams"][0], json!({"type": "public-key", "alg": -7}));
        assert_eq!(o["pubKeyCredParams"].as_array().unwrap().len(), 3);
        assert_eq!(
            o["authenticatorSelection"],
            json!({"residentKey": "required", "requireResidentKey": true, "userVerification": "required"})
        );
        assert_eq!(o["attestation"], "none");
        assert_eq!(o["excludeCredentials"][0]["transports"], json!(["internal"]));
        assert!(o["excludeCredentials"][1].get("transports").is_none());

        let o = serde_json::to_value(opciones_uso(&rp(), &[7u8; 32], vec![])).unwrap();
        assert_eq!(o["rpId"], "localhost");
        assert_eq!(o["allowCredentials"], json!([]));
        assert_eq!(o["userVerification"], "required");
        assert_eq!(o["timeout"], 240_000);
    }

    #[test]
    fn base64url_sin_relleno_y_con_tope() {
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(de_b64url("-_8", "x", 10).unwrap(), [0xfb, 0xff]);
        assert_eq!(de_b64url("-_8=", "x", 10).unwrap(), [0xfb, 0xff], "con relleno también");
        assert!(de_b64url("+/8", "x", 10).is_err(), "base64 estándar, no");
        assert!(de_b64url("", "x", 10).is_err());
        assert!(de_b64url(&"A".repeat(40), "x", 10).is_err());
    }
}
