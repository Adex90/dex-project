//! Configuración desde variables de entorno.
//!
//! Toda variable admite la convención `_FILE` (secretos de Docker y
//! Kubernetes): con `NOMBRE_FILE`, el valor se lee de ese archivo y no pasa
//! por el entorno del proceso (ver `var`).

use std::{
    env, fmt,
    io::Read,
    net::{IpAddr, SocketAddr},
    str::FromStr,
    sync::Arc,
};

use anyhow::{bail, Context};
use rust_decimal::Decimal;

use zeroize::Zeroizing;

use crate::{
    auth::correo::{validar_remitente, ConfigCorreo},
    crypto::cifrado::Clave,
    db::Rol,
    https::{ClienteHttps, Limites, LlaveApi, UrlHttps},
    oraculo::ConfigOraculo,
    spei::{
        participantes,
        stp::{validar_empresa, ConfigStp, CredencialesStp},
    },
};

#[derive(Debug, Clone)]
pub struct Config {
    /// Usuario con el que corre la aplicación. En producción, un login sin
    /// privilegios propios, miembro de los roles `sc_*`.
    pub database_url: String,
    /// Dueño del esquema: migraciones y arranque. Si falta, se usa `database_url`.
    pub database_url_propietario: Option<String>,
    pub max_conexiones: u32,
    pub bind_addr: SocketAddr,
    pub jwt_secret: String,
    pub jwt_ttl_minutos: i64,
    /// Vida máxima de la sesión del personal interno (operador, auditor,
    /// cumplimiento): la menor entre esta y `jwt_ttl_minutos`.
    pub jwt_ttl_personal_minutos: i64,
    /// Cifrado de los secretos TOTP en reposo.
    pub mfa: ConfigMfa,
    pub frontend_origin: String,
    /// Llaves de acceso (WebAuthn, 0027).
    pub webauthn: ConfigWebauthn,
    /// Habilita depósitos simulados por el propio cliente (solo con KYC
    /// verificado). Nunca en producción.
    pub modo_demo: bool,
    /// `MODULOS_PROTOTIPO` (apagado por omisión): monta los módulos fuera de la
    /// Ruta A (mutuos SOFOM, mercado de valores, dólares, el W-8BEN y el perfil
    /// de inversionista) y sus tareas. Apagado, sus rutas no existen (404). Es solo para bases sin
    /// mutuos, posiciones ni saldos en dólares: no habría cómo sacarlos.
    pub modulos_prototipo: bool,
    pub migrar_al_inicio: bool,
    /// Tareas de arranque ([`crate::bootstrap::ejecutar`]) al iniciar el
    /// servidor. En producción las hace `synthetic-capital migrar` y el
    /// servicio arranca con `MIGRAR_AL_INICIO=false` y `ARRANQUE_AL_INICIO=false`,
    /// sin `DATABASE_URL_PROPIETARIO`.
    pub arranque_al_inicio: bool,
    /// Prefijo de las CLABEs propias: banco (3) + plaza (3) [+ hasta 4 dígitos].
    pub clabe_prefijo: String,
    pub pld: ConfigAml,
    /// Periodicidad de cortes automáticos de Proof of Reserve (0 = desactivado).
    pub corte_intervalo_seg: u64,
    /// Antigüedad mínima del último corte para que la petición de prueba de
    /// un cliente nuevo pueda disparar uno (acota el costo a 1 corte por intervalo).
    pub corte_min_intervalo_seg: u64,
    /// Periodicidad de liquidación automática de mutuos vencidos (0 = desactivado).
    pub liquidacion_intervalo_seg: u64,
    /// Periodicidad del motor de disparo de órdenes límite y stop, del
    /// programador de planes de ahorro y de las alertas de precio (0 = desactivado).
    pub mercado_disparo_intervalo_seg: u64,
    /// Periodicidad del cobro de la comisión de custodia del oro de los meses
    /// cerrados (0036; 0 = desactivado).
    pub custodia_oro_intervalo_seg: u64,
    /// Cada cuánto se revisan las aclaraciones por vencer
    /// ([`crate::avisos::recordar_aclaraciones`]); 0: nunca.
    pub aclaraciones_recordatorio_intervalo_seg: u64,
    pub reserva_institucion: String,
    pub reserva_cuenta: String,
    /// La custodia de los dólares de los clientes (migración 0030).
    pub reserva_usd_institucion: String,
    pub reserva_usd_cuenta: String,
    pub caja_institucion: String,
    pub caja_cuenta: String,
    pub operador_email: Option<String>,
    pub operador_password: Option<String>,
    pub http: LimitesHttp,
    pub spei: ConfigSpei,
    pub kyc: ConfigKyc,
    /// El proveedor de correo transaccional (`CORREO_*`, [`config_correo`]):
    /// sin él, el correo es el simulado con MODO_DEMO o ninguno (503).
    pub correo: Option<ConfigCorreo>,
    /// El relevo del oráculo de precios (`ORACULO_*`, [`config_oraculo`], 0037):
    /// sin él, el oro y el tipo de cambio son simulados y solo cotizan con
    /// MODO_DEMO (fuera de él, 503).
    pub oraculo: Option<ConfigOraculo>,
}

/// Segundo factor: claves AES-256-GCM de los secretos TOTP (fuera de la base
/// de datos). La vigente cifra y descifra; la anterior, durante una rotación,
/// solo descifra (`migrar` vuelve a cifrar con la vigente).
#[derive(Debug, Clone, Default)]
pub struct ConfigMfa {
    /// Obligatoria para el servidor (`MFA_CLAVE_CIFRADO`); `migrar` solo la
    /// usa para volver a cifrar durante una rotación.
    pub clave: Option<Clave>,
    pub clave_anterior: Option<Clave>,
}

/// Llaves de acceso (WebAuthn, migración 0027): el sitio al que pertenecen y
/// las páginas desde las que se usan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigWebauthn {
    /// RP ID: el dominio de las llaves (`WEBAUTHN_RP_ID`; por omisión, el host
    /// de `FRONTEND_ORIGIN`). Cada llave queda atada a él: cambiarlo deja
    /// inservibles las ya registradas.
    pub rp_id: String,
    /// El nombre del sitio que muestra el sistema al registrar una llave
    /// (`WEBAUTHN_RP_NOMBRE`).
    pub rp_nombre: String,
    /// Orígenes exactos de las páginas que registran y usan las llaves
    /// (`WEBAUTHN_ORIGENES`, separados por comas; por omisión,
    /// `FRONTEND_ORIGIN`). Su host es el RP ID o un subdominio suyo.
    pub origenes: Vec<String>,
}

impl ConfigWebauthn {
    /// Valida y completa lo que venga del entorno.
    pub fn nueva(
        frontend_origin: &str,
        rp_id: Option<&str>,
        origenes: Option<&str>,
        rp_nombre: Option<&str>,
    ) -> anyhow::Result<Self> {
        let origenes: Vec<String> = match origenes {
            Some(lista) => lista.split(',').map(str::trim).filter(|o| !o.is_empty()).map(String::from).collect(),
            None => vec![frontend_origin.trim().to_owned()],
        };
        if origenes.is_empty() {
            bail!("WEBAUTHN_ORIGENES no tiene ningún origen");
        }
        let mut normalizados = Vec::with_capacity(origenes.len());
        let mut hosts = Vec::with_capacity(origenes.len());
        for origen in &origenes {
            let (normalizado, host, seguro) = origen_web(origen)
                .with_context(|| format!("WEBAUTHN_ORIGENES (o FRONTEND_ORIGIN): {origen} no es un origen"))?;
            if !seguro {
                tracing::warn!(
                    origen = %normalizado,
                    "las llaves de acceso piden HTTPS (salvo en localhost): el navegador no las ofrecerá en este origen"
                );
            }
            normalizados.push(normalizado);
            hosts.push(host);
        }
        let rp_id = match rp_id.map(str::trim).filter(|r| !r.is_empty()) {
            Some(r) => r.to_ascii_lowercase(),
            None => hosts[0].clone(),
        };
        if !es_dominio(&rp_id) {
            bail!("WEBAUTHN_RP_ID debe ser un dominio (no una IP ni una URL): {rp_id}");
        }
        for (origen, host) in normalizados.iter().zip(&hosts) {
            if *host != rp_id && !host.ends_with(&format!(".{rp_id}")) {
                bail!("el origen {origen} no es del dominio WEBAUTHN_RP_ID ({rp_id}) ni de un subdominio suyo");
            }
        }
        let rp_nombre = rp_nombre.map(str::trim).filter(|n| !n.is_empty()).unwrap_or("Synthetic Capital");
        if rp_nombre.chars().count() > 64 || rp_nombre.chars().any(char::is_control) {
            bail!("WEBAUTHN_RP_NOMBRE: de 1 a 64 caracteres, sin caracteres de control");
        }
        Ok(Self { rp_id, rp_nombre: rp_nombre.to_owned(), origenes: normalizados })
    }
}

/// `esquema://host[:puerto]` como lo escribe el navegador en `clientDataJSON`
/// (minúsculas, sin `/` final): el origen normalizado, su host y si es un
/// contexto seguro (HTTPS, o HTTP en localhost).
fn origen_web(origen: &str) -> anyhow::Result<(String, String, bool)> {
    let origen = origen.trim().trim_end_matches('/').to_ascii_lowercase();
    let (esquema, resto) = origen.split_once("://").context("falta el esquema")?;
    if esquema != "https" && esquema != "http" {
        bail!("el esquema debe ser https (o http en localhost)");
    }
    if resto.is_empty() || resto.contains(['/', '?', '#', '@', ' ']) {
        bail!("solo esquema, host y puerto");
    }
    let (host, puerto) = match resto.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (h, Some(p)),
        Some(_) => bail!("una IP v6 no sirve de RP ID"),
        None => (resto, None),
    };
    if let Some(p) = puerto {
        if p.is_empty() || p.len() > 5 || !p.bytes().all(|b| b.is_ascii_digit()) {
            bail!("puerto inválido");
        }
    }
    let seguro = esquema == "https" || host == "localhost" || host.ends_with(".localhost");
    Ok((origen.clone(), host.to_owned(), seguro))
}

/// Un nombre de dominio (lo que admite un RP ID): etiquetas de letras,
/// dígitos y guiones, con al menos una letra (una IP no es un dominio).
fn es_dominio(texto: &str) -> bool {
    !texto.is_empty()
        && texto.len() <= 253
        && texto.bytes().any(|b| b.is_ascii_lowercase())
        && texto.split('.').all(|etiqueta| {
            (1..=63).contains(&etiqueta.len())
                && etiqueta.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !etiqueta.starts_with('-')
                && !etiqueta.ends_with('-')
        })
}

/// Onboarding y KYC biométrico.
#[derive(Debug, Clone)]
pub struct ConfigKyc {
    /// Secretos HMAC con que firma sus resultados el proveedor biométrico (el
    /// vigente y, durante una rotación, el anterior). Sin `KYC_WEBHOOK_SECRETO`
    /// se genera uno aleatorio al arrancar: solo el proveedor simulado de este
    /// proceso puede firmar y el webhook externo queda cerrado.
    pub webhook_secretos: Vec<String>,
    pub tolerancia_firma_seg: u64,
    /// Si se indican, el arranque los fija en `kyc.parametros` (la base de
    /// datos es la que los hace cumplir).
    pub score_minimo: Option<Decimal>,
    pub score_revision: Option<Decimal>,
    pub max_intentos: Option<i16>,
}

/// Integración SPEI.
#[derive(Debug, Clone)]
pub struct ConfigSpei {
    /// Secretos HMAC de los webhooks del proveedor (el vigente y, durante una
    /// rotación, el anterior). Sin secreto, los webhooks responden 503.
    pub webhook_secretos: Vec<String>,
    /// Antigüedad máxima de la firma de un webhook.
    pub tolerancia_firma_seg: u64,
    /// Prefijo de nuestras claves de rastreo (1 a 8 letras/dígitos).
    pub prefijo_rastreo: String,
    /// Periodicidad del despachador de órdenes salientes (0 = desactivado).
    pub despacho_intervalo_ms: u64,
    /// Espera entre consultas de estado de una orden enviada.
    pub consulta_intervalo_seg: u64,
    /// Intentos sin resultado definitivo antes de pedir revisión manual.
    pub max_intentos: i32,
    /// Órdenes por ciclo del despachador.
    pub lote: i64,
    /// Espera mínima antes de volver a consultar una orden de resultado
    /// desconocido (el proveedor puede tardar en mostrar una orden registrada).
    pub espera_incierto_seg: u64,
    /// Días después de liquidar durante los que se consulta si la orden fue
    /// devuelta por el banco receptor.
    pub ventana_devolucion_dias: i32,
    /// Reposo exigido (sin que el despachador toque la orden) antes de que el
    /// operador reembolse una orden en revisión manual. Debe exceder el
    /// arrendamiento del despachador (60 s) más el tiempo máximo de una
    /// llamada al proveedor: así ningún registro tardío sigue en vuelo.
    pub espera_resolucion_seg: u64,
    /// Hora (Ciudad de México) en que el proveedor cambia la fecha de
    /// operación (corte SPEI). Una orden de resultado desconocido no se
    /// reenvía si el día de operación pudo cambiar desde su creación: el
    /// proveedor solo rechaza como duplicada la clave de rastreo del mismo día.
    pub hora_corte: chrono::NaiveTime,
    /// Holgura alrededor del corte: desfase de relojes (nuestro, de la base de
    /// datos y del proveedor) más la duración máxima de una llamada al
    /// proveedor.
    pub margen_corte_seg: u64,
    /// Institución que lleva las CLABE de los clientes, como la ve el banco
    /// del ordenante (`SPEI_BANCO_NOMBRE`). La bóveda la muestra junto a la
    /// CLABE para depositar.
    pub banco_nombre: String,
    /// Pagos SPEI a terceros (`POST /api/v1/spei/transfer`,
    /// `SPEI_TRANSFERENCIAS_TERCEROS`). Apagados por omisión: un cliente de
    /// patrimonio solo saca su dinero a una cuenta vinculada a su nombre
    /// (0016), la postura que protege contra el vaciado de una cuenta robada.
    /// Encenderlos es una decisión de producto y de cumplimiento.
    pub transferencias_terceros: bool,
    /// Cuenta operativa de la institución de la que sale el centavo que
    /// verifica una CLABE antes de vincularla (0034): `SPEI_VERIFICACION_CLABE`,
    /// `SPEI_VERIFICACION_NOMBRE` y, opcional, `SPEI_VERIFICACION_RFC`. Nunca la
    /// de un cliente: ni su saldo ni la reserva cambian. Sin ella (fuera de
    /// MODO_DEMO, que usa [`CLABE_VERIFICACION_DEMO`]), vincular cuentas
    /// responde 503: falla cerrado.
    pub verificacion: Option<CuentaVerificacion>,
    /// Horas, desde el envío del centavo, para que el banco lo liquide e
    /// informe el titular (CEP); después la verificación falla
    /// (`SPEI_VERIFICACION_ESPERA_HORAS`, 1 a 240).
    pub verificacion_espera_horas: u64,
    /// STP, el participante liquidador de producción (`STP_*`, [`config_stp`]).
    /// Sin él y fuera de MODO_DEMO no hay pasarela: retirar y vincular cuentas
    /// responden 503 (state.rs).
    pub stp: Option<ConfigStp>,
}

/// La cuenta operativa que envía el centavo de verificación (ordenante).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CuentaVerificacion {
    pub clabe: String,
    /// Razón social en el juego de caracteres de SPEI (a lo más 40).
    pub nombre: String,
    pub rfc: Option<String>,
}

/// Los proveedores sin los que el servidor no arranca con `MODO_DEMO=false`.
/// El error los nombra todos, para corregirlos de una vez.
fn exigir_proveedores(stp: bool, verificacion: bool, correo: bool, oraculo: bool) -> anyhow::Result<()> {
    let faltan: Vec<&str> = [
        (stp, "STP_* (envío y liquidación SPEI)"),
        (verificacion, "SPEI_VERIFICACION_* (cuenta operativa del centavo de vinculación)"),
        (correo, "CORREO_* (correo para restablecer la contraseña)"),
        (oraculo, "ORACULO_* (precio del oro y tipo de cambio)"),
    ]
    .into_iter()
    .filter_map(|(hay, nombre)| (!hay).then_some(nombre))
    .collect();
    if faltan.is_empty() {
        return Ok(());
    }
    bail!(
        "MODO_DEMO=false exige credenciales reales y faltan: {}. Configúrelas, o use MODO_DEMO=true en una demostración",
        faltan.join("; ")
    )
}

/// La cuenta operativa de MODO_DEMO: STP (646), plaza 180. Fuera del rango
/// de los clientes por omisión (`CLABE_PREFIJO` 999180).
pub const CLABE_VERIFICACION_DEMO: &str = "646180110400000007";

impl CuentaVerificacion {
    /// La de MODO_DEMO ([`CLABE_VERIFICACION_DEMO`]).
    pub fn demo() -> Self {
        Self { clabe: CLABE_VERIFICACION_DEMO.to_owned(), nombre: "SYNTHETIC CAPITAL DEMO".to_owned(), rfc: None }
    }
}

/// `SPEI_VERIFICACION_*`: las dos primeras van juntas; sin ninguna, la de
/// demostración con MODO_DEMO y ninguna fuera de él.
fn cuenta_verificacion(
    clabe: Option<String>,
    nombre: Option<String>,
    rfc: Option<String>,
    modo_demo: bool,
    clabe_prefijo: &str,
) -> anyhow::Result<Option<CuentaVerificacion>> {
    let (clabe, nombre) = match (clabe, nombre) {
        (Some(c), Some(n)) => (c, n),
        (None, None) if rfc.is_none() => {
            if !modo_demo {
                return Ok(None);
            }
            // La de demostración, revisada como cualquier otra (CLABE_PREFIJO).
            let d = CuentaVerificacion::demo();
            (d.clabe, d.nombre)
        }
        _ => bail!("SPEI_VERIFICACION_CLABE y SPEI_VERIFICACION_NOMBRE van juntas (SPEI_VERIFICACION_RFC es opcional)"),
    };
    let clabe = clabe.trim().to_owned();
    crate::spei::clabe::Clabe::parse(&clabe).map_err(|e| anyhow::anyhow!("SPEI_VERIFICACION_CLABE: {e}"))?;
    if clabe.starts_with(clabe_prefijo) {
        bail!(
            "SPEI_VERIFICACION_CLABE está en el rango de las CLABE de los clientes (CLABE_PREFIJO {clabe_prefijo}): \
             el centavo sale de una cuenta operativa de la institución"
        );
    }
    let nombre = crate::spei::texto_spei("SPEI_VERIFICACION_NOMBRE", &nombre, 40)
        .map_err(|e| anyhow::anyhow!("{e}"))?
        .to_uppercase();
    let rfc = match rfc.map(|r| r.trim().to_uppercase()).filter(|r| !r.is_empty()) {
        None => None,
        Some(r) => {
            if !(12..=13).contains(&r.chars().count())
                || !r.chars().all(|c| c.is_ascii_alphanumeric() || c == '&' || c == 'Ñ')
            {
                bail!("SPEI_VERIFICACION_RFC debe ser un RFC de 12 o 13 caracteres");
            }
            Some(r)
        }
    };
    Ok(Some(CuentaVerificacion { clabe, nombre, rfc }))
}

/// `CORREO_*`: el proveedor de correo transaccional, todo junto o nada:
/// `CORREO_API_URL` (el recurso de envío, https), `CORREO_API_KEY` (en
/// producción con `_FILE`) y `CORREO_REMITENTE`. Falla al arrancar, nunca en el
/// primer correo: si falta alguna, si choca con MODO_DEMO, si un valor no es
/// válido, o si el enlace del correo no sería https (`FRONTEND_ORIGIN`).
fn config_correo(
    leer: impl Fn(&str) -> anyhow::Result<Option<String>>,
    modo_demo: bool,
    frontend_origin: &str,
) -> anyhow::Result<Option<ConfigCorreo>> {
    let url = leer("CORREO_API_URL")?;
    let llave = leer("CORREO_API_KEY")?.map(Zeroizing::new);
    let remitente = leer("CORREO_REMITENTE")?;
    if url.is_none() && llave.is_none() && remitente.is_none() {
        return Ok(None);
    }
    if modo_demo {
        bail!("CORREO_* no va con MODO_DEMO=true: la demostración usa el correo simulado y no escribe a nadie");
    }
    let faltan: Vec<&str> = [
        ("CORREO_API_URL", url.is_none()),
        ("CORREO_API_KEY_FILE", llave.is_none()),
        ("CORREO_REMITENTE", remitente.is_none()),
    ]
    .into_iter()
    .filter(|(_, falta)| *falta)
    .map(|(nombre, _)| nombre)
    .collect();
    let (Some(url), Some(llave), Some(remitente), true) = (url, llave, remitente, faltan.is_empty()) else {
        bail!("CORREO_* va completo o no va: falta {}", faltan.join(", "));
    };
    if !frontend_origin.trim().get(..8).is_some_and(|esquema| esquema.eq_ignore_ascii_case("https://")) {
        bail!(
            "con CORREO_*, FRONTEND_ORIGIN debe ser https://: el enlace del correo lleva el token de restablecimiento"
        );
    }
    Ok(Some(ConfigCorreo {
        url: UrlHttps::nueva("CORREO_API_URL", &url)?,
        llave_api: LlaveApi::nueva("CORREO_API_KEY", &llave)?,
        remitente: validar_remitente(&remitente)?,
    }))
}

/// `ORACULO_PRECIOS_URL` y `ORACULO_PRECIOS_API_KEY` (o `_FILE`) van juntos;
/// `ORACULO_MAX_ANTIGUEDAD_SEG` (de 10 a 3600, 120 por omisión) solo con ellos.
/// No van con MODO_DEMO: la demostración cotiza con los precios simulados.
fn config_oraculo(
    leer: impl Fn(&str) -> anyhow::Result<Option<String>>,
    modo_demo: bool,
) -> anyhow::Result<Option<ConfigOraculo>> {
    let url = leer("ORACULO_PRECIOS_URL")?;
    let llave = leer("ORACULO_PRECIOS_API_KEY")?.map(Zeroizing::new);
    let maxima = leer("ORACULO_MAX_ANTIGUEDAD_SEG")?;
    if url.is_none() && llave.is_none() && maxima.is_none() {
        return Ok(None);
    }
    if modo_demo {
        bail!("ORACULO_* no va con MODO_DEMO=true: la demostración cotiza con los precios simulados");
    }
    let faltan: Vec<&str> = [("ORACULO_PRECIOS_URL", url.is_none()), ("ORACULO_PRECIOS_API_KEY_FILE", llave.is_none())]
        .into_iter()
        .filter(|(_, falta)| *falta)
        .map(|(nombre, _)| nombre)
        .collect();
    let (Some(url), Some(llave), true) = (url, llave, faltan.is_empty()) else {
        bail!("ORACULO_* va completo o no va: falta {}", faltan.join(", "));
    };
    let max_antiguedad_seg = match maxima {
        None => crate::oraculo::MAX_ANTIGUEDAD_PREDETERMINADA,
        Some(v) => v.trim().parse::<u32>().ok().filter(|s| (10..=3600).contains(s)).with_context(|| {
            format!("ORACULO_MAX_ANTIGUEDAD_SEG debe ser un entero de 10 a 3600 segundos (es {v:?})")
        })?,
    };
    Ok(Some(ConfigOraculo {
        url: UrlHttps::nueva("ORACULO_PRECIOS_URL", &url)?,
        llave_api: LlaveApi::nueva("ORACULO_PRECIOS_API_KEY", &llave)?,
        max_antiguedad_seg,
    }))
}

/// Los secretos HMAC de los webhooks SPEI: el vigente (`SPEI_WEBHOOK_SECRETO`
/// o su otro nombre, `STP_WEBHOOK_SECRETO`; no los dos) y, durante una
/// rotación, `SPEI_WEBHOOK_SECRETO_ANTERIOR`. Con STP el vigente es
/// obligatorio: sin él ningún SPEI recibido ni estado de una orden se confirma.
fn secretos_webhook_spei(
    leer: impl Fn(&str) -> anyhow::Result<Option<String>>,
    con_stp: bool,
) -> anyhow::Result<Vec<String>> {
    let vigente = match (leer("SPEI_WEBHOOK_SECRETO")?, leer("STP_WEBHOOK_SECRETO")?) {
        (Some(_), Some(_)) => bail!(
            "SPEI_WEBHOOK_SECRETO y STP_WEBHOOK_SECRETO son el mismo secreto (el HMAC de los webhooks SPEI): define \
             solo uno"
        ),
        (Some(s), None) => Some(("SPEI_WEBHOOK_SECRETO", s)),
        (None, Some(s)) => Some(("STP_WEBHOOK_SECRETO", s)),
        (None, None) => None,
    };
    if con_stp && vigente.is_none() {
        bail!(
            "con STP_*, los webhooks SPEI necesitan su secreto HMAC (STP_WEBHOOK_SECRETO_FILE o \
             SPEI_WEBHOOK_SECRETO_FILE): sin él no se confirma ningún SPEI recibido"
        );
    }
    let anterior = leer("SPEI_WEBHOOK_SECRETO_ANTERIOR")?.map(|s| ("SPEI_WEBHOOK_SECRETO_ANTERIOR", s));
    let mut secretos = Vec::new();
    for (nombre, s) in vigente.into_iter().chain(anterior) {
        validar_secreto(nombre, &s)?;
        secretos.push(s);
    }
    Ok(secretos)
}

/// `STP_*`: el participante liquidador de producción, todo junto o nada.
/// `STP_URL_BASE`, `STP_EMPRESA` y las credenciales (`STP_LLAVE_PRIVADA_PEM`,
/// `STP_CERTIFICADO_PEM` y `STP_CLAVE_PRIVADA_PASS`, en producción con
/// `_FILE`); `STP_URL_CONSULTA` es opcional (por omisión, `STP_URL_BASE`).
/// Falla al arrancar, nunca en el primer retiro: si falta alguna, si choca con
/// MODO_DEMO, si una URL no es https, si la llave no se descifra o no es la
/// del certificado, o si las CLABE de los clientes o la cuenta operativa del
/// centavo no son de STP.
fn config_stp(
    leer: impl Fn(&str) -> anyhow::Result<Option<String>>,
    modo_demo: bool,
    clabe_prefijo: &str,
    verificacion: Option<&CuentaVerificacion>,
) -> anyhow::Result<Option<ConfigStp>> {
    let url_base = leer("STP_URL_BASE")?;
    let url_consulta = leer("STP_URL_CONSULTA")?;
    let empresa = leer("STP_EMPRESA")?;
    let llave = leer("STP_LLAVE_PRIVADA_PEM")?.map(Zeroizing::new);
    let certificado = leer("STP_CERTIFICADO_PEM")?;
    let clave = leer("STP_CLAVE_PRIVADA_PASS")?.map(Zeroizing::new);
    let ninguna = url_base.is_none()
        && url_consulta.is_none()
        && empresa.is_none()
        && llave.is_none()
        && certificado.is_none()
        && clave.is_none();
    if ninguna {
        return Ok(None);
    }
    if modo_demo {
        bail!("STP_* no va con MODO_DEMO=true: la demostración usa la pasarela simulada y nunca mueve dinero real");
    }
    let faltan: Vec<&str> = [
        ("STP_URL_BASE", url_base.is_none()),
        ("STP_EMPRESA", empresa.is_none()),
        ("STP_LLAVE_PRIVADA_PEM_FILE", llave.is_none()),
        ("STP_CERTIFICADO_PEM_FILE", certificado.is_none()),
        ("STP_CLAVE_PRIVADA_PASS_FILE", clave.is_none()),
    ]
    .into_iter()
    .filter(|(_, falta)| *falta)
    .map(|(nombre, _)| nombre)
    .collect();
    let (Some(url_base), Some(empresa), Some(llave), Some(certificado), Some(clave), true) =
        (url_base, empresa, llave, certificado, clave, faltan.is_empty())
    else {
        bail!("STP_* va completo o no va: falta {}", faltan.join(", "));
    };
    let url_base = UrlHttps::nueva("STP_URL_BASE", &url_base)?;
    let url_consulta = match url_consulta {
        Some(u) => UrlHttps::nueva("STP_URL_CONSULTA", &u)?,
        None => url_base.clone(),
    };
    let empresa = validar_empresa(&empresa)?;
    let credenciales = Arc::new(CredencialesStp::cargar(&llave, &clave, &certificado)?);
    // El cliente TLS con el certificado de la empresa (mTLS) también se arma al arrancar.
    ClienteHttps::nuevo(Some(credenciales.identidad_tls()), Limites::default())
        .context("no se pudo preparar el cliente TLS de STP con su certificado")?;
    // Las CLABE de los clientes las asigna STP y el centavo sale de una
    // cuenta de la institución en STP: las dos empiezan con 646.
    let de_stp = |clabe: &str| clabe.get(..3).and_then(participantes::participante) == Some(participantes::STP);
    if !de_stp(clabe_prefijo) {
        bail!("con STP_*, CLABE_PREFIJO debe ser de STP (646...): las CLABE de los clientes las asigna STP");
    }
    if verificacion.is_some_and(|c| !de_stp(&c.clabe)) {
        bail!(
            "con STP_*, SPEI_VERIFICACION_CLABE debe ser una cuenta de la institución en STP (646...): de ella sale \
             el centavo que verifica una CLABE"
        );
    }
    Ok(Some(ConfigStp { url_base, url_consulta, empresa, credenciales }))
}

impl Default for ConfigSpei {
    fn default() -> Self {
        Self {
            webhook_secretos: Vec::new(),
            tolerancia_firma_seg: 300,
            prefijo_rastreo: "SC".into(),
            despacho_intervalo_ms: 1_000,
            consulta_intervalo_seg: 5,
            max_intentos: 20,
            lote: 50,
            espera_incierto_seg: 60,
            ventana_devolucion_dias: 3,
            espera_resolucion_seg: 900,
            // Por confirmar contra el contrato con el participante liquidador.
            hora_corte: chrono::NaiveTime::from_hms_opt(17, 30, 0).expect("hora válida"),
            margen_corte_seg: 600,
            // El participante liquidador (state.rs): sus CLABE empiezan con 646.
            banco_nombre: "STP".into(),
            transferencias_terceros: false,
            verificacion: None,
            verificacion_espera_horas: 48,
            stp: None,
        }
    }
}

/// Límites del servidor HTTP. Sin ellos, conexiones ociosas o lentas agotan
/// los descriptores de archivo y un cliente lento retiene el apagado.
#[derive(Debug, Clone)]
pub struct LimitesHttp {
    /// Tiempo máximo para recibir las cabeceras de una petición (también entre
    /// peticiones de una conexión keep-alive ociosa).
    pub cabeceras_seg: u64,
    /// Tiempo máximo para recibir el cuerpo de una petición (408).
    pub cuerpo_seg: u64,
    /// Tiempo máximo de una petición completa, incluido el handler.
    pub peticion_seg: u64,
    /// Conexiones TCP simultáneas; al llegar al tope se deja de aceptar.
    pub max_conexiones: usize,
    /// Plazo para terminar las peticiones en curso al apagar.
    pub apagado_seg: u64,
    /// Detrás de un proxy inverso propio: la IP del cliente es la última de
    /// `X-Forwarded-For` (la que agregó el proxy). Sin proxy, nunca: cualquiera
    /// podría escribir esa cabecera.
    pub proxy_confiable: bool,
    /// Desde dónde se conecta ese proxy. `X-Forwarded-For` solo cuenta si la
    /// conexión viene de una de estas redes: quien llegue al servicio sin pasar
    /// por el proxy no puede escribir su propia IP. Por omisión
    /// ([`redes_internas`]), las direcciones que no se enrutan en internet.
    pub proxy_redes: Vec<RedIp>,
    /// Peticiones por IP de cliente ([`crate::routes::limites`]).
    pub por_ip: LimitesPorIp,
    /// `HTTP_LIMITE_REDIS_URL`: dónde las cuentan juntas todas las tareas. Sin
    /// él, cada proceso cuenta en su memoria.
    pub por_ip_redis: Option<UrlRedis>,
}

/// La dirección de un Redis. Puede llevar contraseña: nunca se imprime.
#[derive(Clone)]
pub struct UrlRedis(String);

impl std::fmt::Debug for UrlRedis {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("UrlRedis(<oculta>)")
    }
}

impl UrlRedis {
    /// `rediss://` (con TLS), o `redis://` para una red propia sin salida.
    pub fn nueva(url: &str) -> anyhow::Result<Self> {
        let url = url.trim();
        let servidor = url.strip_prefix("rediss://").or_else(|| url.strip_prefix("redis://"));
        if !servidor.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
            || url.contains('#')
            || redis::Client::open(url).is_err()
        {
            bail!("HTTP_LIMITE_REDIS_URL debe ser rediss://[usuario:contraseña@]servidor[:puerto]");
        }
        Ok(Self(url.to_owned()))
    }

    pub fn expuesta(&self) -> &str {
        &self.0
    }
}

impl Default for LimitesHttp {
    fn default() -> Self {
        Self {
            cabeceras_seg: 10,
            cuerpo_seg: 15,
            peticion_seg: 30,
            max_conexiones: 512,
            apagado_seg: 20,
            proxy_confiable: false,
            proxy_redes: redes_internas(),
            por_ip: LimitesPorIp::default(),
            por_ip_redis: None,
        }
    }
}

impl LimitesHttp {
    /// ¿La conexión viene del proxy propio?
    pub fn es_proxy(&self, ip: IpAddr) -> bool {
        self.proxy_confiable && self.proxy_redes.iter().any(|r| r.contiene(ip))
    }
}

/// Una red IP (`10.0.0.0/16`, `fd00::/8`) o una sola dirección.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RedIp {
    ip: IpAddr,
    prefijo: u8,
}

impl RedIp {
    pub fn contiene(&self, ip: IpAddr) -> bool {
        // Una IPv4 escrita como IPv6 (`::ffff:a.b.c.d`) es la IPv4.
        match (self.ip, ip.to_canonical()) {
            (IpAddr::V4(red), IpAddr::V4(ip)) => {
                let mascara = u32::MAX.checked_shl(32 - u32::from(self.prefijo)).unwrap_or(0);
                (u32::from(red) ^ u32::from(ip)) & mascara == 0
            }
            (IpAddr::V6(red), IpAddr::V6(ip)) => {
                let mascara = u128::MAX.checked_shl(128 - u32::from(self.prefijo)).unwrap_or(0);
                (u128::from(red) ^ u128::from(ip)) & mascara == 0
            }
            _ => false,
        }
    }
}

impl std::str::FromStr for RedIp {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> anyhow::Result<Self> {
        let (ip, prefijo) = s.split_once('/').map_or((s, None), |(ip, p)| (ip, Some(p)));
        let ip: IpAddr = ip.parse().map_err(|_| anyhow::anyhow!("{s:?} no es una red IP (p. ej. 10.0.0.0/16)"))?;
        let maximo = if ip.is_ipv4() { 32 } else { 128 };
        let prefijo = match prefijo {
            None => maximo,
            Some(p) => {
                p.parse().ok().filter(|p| *p <= maximo).ok_or_else(|| anyhow::anyhow!("{s:?}: prefijo inválido"))?
            }
        };
        // Todo internet no es un proxy: sería confiar en cualquiera.
        if prefijo == 0 {
            bail!("{s:?}: el proxy confiable no puede ser cualquier dirección");
        }
        Ok(Self { ip, prefijo })
    }
}

/// Las redes que no se enrutan en internet: privadas (RFC 1918, RFC 4193), de
/// operador (RFC 6598), locales y la propia máquina.
pub fn redes_internas() -> Vec<RedIp> {
    [
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "100.64.0.0/10",
        "169.254.0.0/16",
        "127.0.0.0/8",
        "::1/128",
        "fc00::/7",
        "fe80::/10",
    ]
    .iter()
    .map(|r| r.parse().expect("red interna válida"))
    .collect()
}

/// `HTTP_PROXY_REDES`: redes separadas por comas.
fn redes_de_proxy(texto: &str) -> anyhow::Result<Vec<RedIp>> {
    let redes = texto
        .split(',')
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(str::parse)
        .collect::<anyhow::Result<Vec<RedIp>>>()
        .map_err(|e| anyhow::anyhow!("HTTP_PROXY_REDES: {e}"))?;
    if redes.is_empty() {
        bail!("HTTP_PROXY_REDES no lista ninguna red; quítala para usar las redes internas");
    }
    Ok(redes)
}

/// Cuota de un grupo de rutas: ritmo sostenido y ráfaga, por IP de cliente.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cuota {
    pub por_minuto: u32,
    pub rafaga: u32,
}

/// Límites por IP del propio servicio, los mismos que el borde
/// (`nginx/snippets/rate-limits.conf`).
#[derive(Debug, Clone)]
pub struct LimitesPorIp {
    pub activo: bool,
    /// `/api/v1/auth/*`: registro, inicio de sesión, segundo factor, contraseña.
    pub auth: Cuota,
    /// `POST /api/v1/kyc/verificar` (hasta 12 MB y una llamada al proveedor).
    pub kyc: Cuota,
    /// El resto de `/api/v1` (auth y kyc también cuentan aquí).
    pub api: Cuota,
    /// Webhooks de los proveedores (fuera del límite general).
    pub webhook: Cuota,
}

impl Default for LimitesPorIp {
    fn default() -> Self {
        Self {
            activo: true,
            auth: Cuota { por_minuto: 5, rafaga: 10 },
            kyc: Cuota { por_minuto: 4, rafaga: 4 },
            api: Cuota { por_minuto: 600, rafaga: 50 },
            webhook: Cuota { por_minuto: 3_000, rafaga: 200 },
        }
    }
}

impl Cuota {
    /// Ni el ritmo ni la ráfaga pueden ser 0: no se atendería a nadie.
    fn validar(self, grupo: &str) -> anyhow::Result<Self> {
        if self.por_minuto == 0 || self.rafaga == 0 {
            bail!("HTTP_LIMITE_{grupo}_POR_MINUTO y HTTP_LIMITE_{grupo}_RAFAGA deben ser mayores que 0");
        }
        Ok(self)
    }
}

/// `HTTP_LIMITE_<GRUPO>_POR_MINUTO` y `HTTP_LIMITE_<GRUPO>_RAFAGA`.
fn cuota(grupo: &str, defecto: Cuota) -> anyhow::Result<Cuota> {
    Cuota {
        por_minuto: var_o(&format!("HTTP_LIMITE_{grupo}_POR_MINUTO"), defecto.por_minuto)?,
        rafaga: var_o(&format!("HTTP_LIMITE_{grupo}_RAFAGA"), defecto.rafaga)?,
    }
    .validar(grupo)
}

/// Monitoreo PLD/FT. Los umbrales y reglas viven en la base de datos (aml.reglas_riesgo,
/// aml.parametros) y solo cambian con aprobación de cuatro ojos; aquí solo hay operación.
#[derive(Debug, Clone)]
pub struct ConfigAml {
    /// Periodicidad del ciclo de monitoreo por lotes (0 = desactivado).
    pub monitoreo_intervalo_seg: u64,
    /// Movimientos del ledger (IFPE + SOFOM) que revisa cada ciclo.
    pub monitoreo_lote: i64,
    /// Solo MODO_DEMO: oficiales de cumplimiento creados al arrancar.
    pub bootstrap_emails: Vec<String>,
    pub bootstrap_password: Option<String>,
}

impl Default for ConfigAml {
    fn default() -> Self {
        Self {
            monitoreo_intervalo_seg: 300,
            monitoreo_lote: 5_000,
            bootstrap_emails: Vec::new(),
            bootstrap_password: None,
        }
    }
}

/// Tope de un archivo `NOMBRE_FILE`: un secreto o una URL, nunca más.
const MAX_ARCHIVO: u64 = 64 * 1024;

/// Valor de una variable de configuración; vacía o solo espacios = no definida.
///
/// Convención `_FILE`: si `NOMBRE_FILE` está definida, el valor se lee de ese
/// archivo, sin los saltos de línea finales. Definir `NOMBRE` y `NOMBRE_FILE`
/// a la vez es un error. Los mensajes de error nombran la variable y la ruta,
/// nunca el contenido.
fn var(nombre: &str) -> anyhow::Result<Option<String>> {
    valor(nombre, |n| env::var(n).ok())
}

fn valor(nombre: &str, entorno: impl Fn(&str) -> Option<String>) -> anyhow::Result<Option<String>> {
    let definida = |v: Option<String>| v.filter(|v| !v.trim().is_empty());
    let directo = definida(entorno(nombre));
    let Some(ruta) = definida(entorno(&format!("{nombre}_FILE"))) else {
        return Ok(directo);
    };
    if directo.is_some() {
        bail!("{nombre} y {nombre}_FILE están definidas; usa solo una");
    }
    let contenido = leer_archivo(&ruta).with_context(|| format!("no se pudo leer {nombre}_FILE ({ruta})"))?;
    Ok(definida(Some(contenido.trim_end_matches(['\n', '\r']).to_owned())))
}

fn leer_archivo(ruta: &str) -> anyhow::Result<String> {
    let mut contenido = String::new();
    std::fs::File::open(ruta)?.take(MAX_ARCHIVO + 1).read_to_string(&mut contenido)?;
    if contenido.len() as u64 > MAX_ARCHIVO {
        bail!("el archivo excede {MAX_ARCHIVO} bytes");
    }
    Ok(contenido)
}

fn var_o<T: FromStr>(nombre: &str, defecto: T) -> anyhow::Result<T>
where
    T::Err: std::fmt::Display,
{
    match var(nombre)? {
        None => Ok(defecto),
        Some(v) => v.parse().map_err(|e| anyhow::anyhow!("variable {nombre} inválida ({v}): {e}")),
    }
}

/// Dirección de escucha del servidor (`BIND_ADDR`, por omisión 0.0.0.0:8080).
/// También la usa `synthetic-capital salud` para sondear el puerto local.
pub fn direccion_de_escucha() -> anyhow::Result<SocketAddr> {
    var_o("BIND_ADDR", SocketAddr::from(([0, 0, 0, 0], 8080)))
}

/// Login con el que corre el servicio. `synthetic-capital migrar` lo crea o
/// actualiza con `DB_APP_USUARIO` (por omisión `sc_app`) y `DB_APP_PASSWORD`.
#[derive(Clone)]
pub struct LoginAplicacion {
    usuario: String,
    password: String,
}

impl fmt::Debug for LoginAplicacion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginAplicacion").field("usuario", &self.usuario).field("password", &"<oculta>").finish()
    }
}

impl LoginAplicacion {
    pub const USUARIO_POR_OMISION: &'static str = "sc_app";

    /// `None` sin `DB_APP_PASSWORD`: el login se administra por fuera (README).
    pub fn desde_entorno() -> anyhow::Result<Option<Self>> {
        let usuario = var("DB_APP_USUARIO")?;
        match var("DB_APP_PASSWORD")? {
            Some(password) => Self::nuevo(usuario.as_deref().unwrap_or(Self::USUARIO_POR_OMISION), &password).map(Some),
            None => {
                if let Some(usuario) = usuario {
                    tracing::warn!(%usuario, "DB_APP_USUARIO sin DB_APP_PASSWORD: no se aprovisiona el login de la aplicación");
                }
                Ok(None)
            }
        }
    }

    /// El usuario es un identificador de PostgreSQL en minúsculas, distinto
    /// de los roles del esquema. La contraseña sigue las reglas de cualquier
    /// secreto y es ASCII imprimible sin espacios (ver [`crate::crypto::scram`]).
    pub fn nuevo(usuario: &str, password: &str) -> anyhow::Result<Self> {
        validar_usuario_bd(usuario)?;
        validar_secreto("DB_APP_PASSWORD", password)?;
        if !password.bytes().all(|b| b.is_ascii_graphic()) {
            bail!("DB_APP_PASSWORD solo admite ASCII imprimible sin espacios (genera una con: openssl rand -hex 32)");
        }
        Ok(Self { usuario: usuario.to_owned(), password: password.to_owned() })
    }

    pub fn usuario(&self) -> &str {
        &self.usuario
    }

    pub fn password(&self) -> &str {
        &self.password
    }
}

/// Identificador sin comillas de PostgreSQL, en minúsculas y de hasta 63
/// bytes; nunca un rol del esquema (`sc_ifpe`...) ni uno reservado (`pg_*`).
fn validar_usuario_bd(usuario: &str) -> anyhow::Result<()> {
    let mut bytes = usuario.bytes();
    let valido = usuario.len() <= 63
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase() || b == b'_')
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if !valido {
        bail!("DB_APP_USUARIO debe ser un identificador en minúsculas ([a-z_][a-z0-9_]*, hasta 63 caracteres): {usuario:?}");
    }
    if usuario.starts_with("pg_") {
        bail!("DB_APP_USUARIO no puede empezar con pg_ (prefijo reservado de PostgreSQL)");
    }
    if usuario == "sc_auditor_pld" || Rol::TODOS.iter().any(|r| r.nombre() == usuario) {
        bail!("DB_APP_USUARIO no puede ser un rol del esquema ({usuario})");
    }
    Ok(())
}

/// El JWT es HS256: conocer el secreto equivale a poder firmar tokens de
/// operador. Se exige también en MODO_DEMO (un demo expuesto sigue siendo un
/// banco expuesto) y se rechazan valores de ejemplo o de baja entropía.
pub fn validar_secreto_jwt(secreto: &str) -> anyhow::Result<()> {
    validar_secreto("JWT_SECRET", secreto)
}

/// Mismas reglas para cualquier secreto HMAC (JWT, webhooks SPEI).
pub fn validar_secreto(nombre: &str, secreto: &str) -> anyhow::Result<()> {
    if secreto.len() < 32 {
        bail!("{nombre} debe tener al menos 32 caracteres (genera uno con: openssl rand -hex 64)");
    }
    let minusculas = secreto.to_lowercase();
    if ["change-me", "changeme", "cambiame", "secret", "password", "example"].iter().any(|p| minusculas.contains(p)) {
        bail!("{nombre} parece un valor de ejemplo; genera uno aleatorio con: openssl rand -hex 64");
    }
    let distintos = secreto.chars().collect::<std::collections::HashSet<_>>().len();
    if distintos < 10 {
        bail!("{nombre} tiene muy poca variedad de caracteres; genera uno aleatorio con: openssl rand -hex 64");
    }
    Ok(())
}

/// Para qué se lee la configuración.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Uso {
    /// Servidor HTTP: exige `DATABASE_URL` y `JWT_SECRET`.
    Servidor,
    /// `synthetic-capital migrar`: basta la URL del dueño del esquema.
    Migracion,
}

impl Config {
    /// Configuración del servidor HTTP.
    pub fn desde_entorno() -> anyhow::Result<Self> {
        Self::leer(Uso::Servidor)
    }

    /// Configuración de `synthetic-capital migrar` (migraciones y arranque
    /// con el dueño del esquema): no exige `JWT_SECRET`, que queda vacío
    /// porque `migrar` no firma tokens, ni `DATABASE_URL` si está
    /// `DATABASE_URL_PROPIETARIO`. Lee igual que el servidor lo que usa el
    /// arranque (MODO_DEMO, KYC_*, RESERVA_*, CAJA_*, BOOTSTRAP_*).
    pub fn para_migrar() -> anyhow::Result<Self> {
        Self::leer(Uso::Migracion)
    }

    fn leer(uso: Uso) -> anyhow::Result<Self> {
        let modo_demo = var_o("MODO_DEMO", false)?;
        let jwt_secret = match var("JWT_SECRET")? {
            Some(secreto) => {
                validar_secreto_jwt(&secreto)?;
                secreto
            }
            None if uso == Uso::Migracion => String::new(),
            None => bail!("JWT_SECRET es obligatoria"),
        };
        let clabe_prefijo = var("CLABE_PREFIJO")?.unwrap_or_else(|| "999180".into());
        crate::spei::clabe::validar_prefijo(&clabe_prefijo).map_err(|e| anyhow::anyhow!("CLABE_PREFIJO: {e}"))?;
        let verificacion = cuenta_verificacion(
            var("SPEI_VERIFICACION_CLABE")?,
            var("SPEI_VERIFICACION_NOMBRE")?,
            var("SPEI_VERIFICACION_RFC")?,
            modo_demo,
            &clabe_prefijo,
        )?;
        for nombre in ["PLD_UMBRAL_RELEVANTE", "PLD_UMBRAL_RIESGO_ALTO", "PLD_MULTIPLO_PERFIL"] {
            if var(nombre)?.is_some() {
                tracing::warn!(
                    "{nombre} ya no se usa: los umbrales PLD viven en aml.reglas_riesgo y cambian con aprobación de cuatro ojos"
                );
            }
        }
        let database_url_propietario = var("DATABASE_URL_PROPIETARIO")?;
        let frontend_origin = var("FRONTEND_ORIGIN")?.unwrap_or_else(|| "http://localhost:3000".into());
        let correo = match uso {
            Uso::Servidor => config_correo(var, modo_demo, &frontend_origin)?,
            // `migrar` no envía correos.
            Uso::Migracion => None,
        };
        let oraculo = match uso {
            Uso::Servidor => config_oraculo(var, modo_demo)?,
            // `migrar` no cotiza.
            Uso::Migracion => None,
        };
        let stp = match uso {
            Uso::Servidor => config_stp(var, modo_demo, &clabe_prefijo, verificacion.as_ref())?,
            // `migrar` no habla con STP.
            Uso::Migracion => None,
        };
        let database_url = match (var("DATABASE_URL")?, uso) {
            (Some(url), _) => url,
            (None, Uso::Migracion) => {
                database_url_propietario.clone().context("DATABASE_URL_PROPIETARIO (o DATABASE_URL) es obligatoria")?
            }
            (None, Uso::Servidor) => bail!("DATABASE_URL es obligatoria"),
        };
        let config = Self {
            database_url,
            database_url_propietario,
            max_conexiones: var_o("DB_MAX_CONEXIONES", 20)?,
            bind_addr: direccion_de_escucha()?,
            jwt_secret,
            // Una sesión vence después de abrirse (kyc.sesiones, 0019): al menos un minuto.
            jwt_ttl_minutos: var_o("JWT_TTL_MINUTOS", 60_i64)?.max(1),
            jwt_ttl_personal_minutos: var_o("JWT_TTL_PERSONAL_MINUTOS", 30_i64)?.max(1),
            mfa: {
                let leer_clave = |nombre: &str| -> anyhow::Result<Option<Clave>> {
                    var(nombre)?.map(|v| Clave::desde_hex(nombre, &v)).transpose()
                };
                let clave = leer_clave("MFA_CLAVE_CIFRADO")?;
                let clave_anterior = leer_clave("MFA_CLAVE_CIFRADO_ANTERIOR")?;
                if clave.is_none() && uso == Uso::Servidor {
                    bail!(
                        "MFA_CLAVE_CIFRADO es obligatoria: cifra los secretos del segundo factor \
                         (genera una con: openssl rand -hex 32)"
                    );
                }
                if clave.is_none() && clave_anterior.is_some() {
                    bail!("MFA_CLAVE_CIFRADO_ANTERIOR sin MFA_CLAVE_CIFRADO");
                }
                if clave.is_some() && clave == clave_anterior {
                    bail!("MFA_CLAVE_CIFRADO y MFA_CLAVE_CIFRADO_ANTERIOR son iguales");
                }
                ConfigMfa { clave, clave_anterior }
            },
            frontend_origin: frontend_origin.clone(),
            webauthn: ConfigWebauthn::nueva(
                &frontend_origin,
                var("WEBAUTHN_RP_ID")?.as_deref(),
                var("WEBAUTHN_ORIGENES")?.as_deref(),
                var("WEBAUTHN_RP_NOMBRE")?.as_deref(),
            )?,
            modo_demo,
            modulos_prototipo: var_o("MODULOS_PROTOTIPO", false)?,
            migrar_al_inicio: var_o("MIGRAR_AL_INICIO", true)?,
            arranque_al_inicio: var_o("ARRANQUE_AL_INICIO", true)?,
            clabe_prefijo,
            pld: ConfigAml {
                monitoreo_intervalo_seg: var_o("AML_MONITOREO_INTERVALO_SEG", 300)?,
                monitoreo_lote: var_o("AML_MONITOREO_LOTE", 5_000_i64)?.clamp(100, 100_000),
                bootstrap_emails: var("BOOTSTRAP_CUMPLIMIENTO_EMAILS")?
                    .map(|v| v.split(',').map(str::trim).filter(|e| !e.is_empty()).map(String::from).collect())
                    .unwrap_or_default(),
                bootstrap_password: var("BOOTSTRAP_CUMPLIMIENTO_PASSWORD")?,
            },
            corte_intervalo_seg: var_o("CORTE_INTERVALO_SEG", 300)?,
            corte_min_intervalo_seg: var_o("CORTE_MIN_INTERVALO_SEG", 60)?,
            liquidacion_intervalo_seg: var_o("LIQUIDACION_INTERVALO_SEG", 3600)?,
            mercado_disparo_intervalo_seg: var_o("MERCADO_DISPARO_INTERVALO_SEG", 5)?,
            custodia_oro_intervalo_seg: var_o("CUSTODIA_ORO_INTERVALO_SEG", 3600)?,
            aclaraciones_recordatorio_intervalo_seg: var_o("ACLARACIONES_RECORDATORIO_INTERVALO_SEG", 21_600)?,
            reserva_institucion: var("RESERVA_INSTITUCION")?.unwrap_or_else(|| "Banco de México".into()),
            reserva_cuenta: var("RESERVA_CUENTA")?.unwrap_or_else(|| "SC-IFPE-RESERVA-001".into()),
            reserva_usd_institucion: var("RESERVA_USD_INSTITUCION")?.unwrap_or_else(|| "Banco Custodio USD".into()),
            reserva_usd_cuenta: var("RESERVA_USD_CUENTA")?.unwrap_or_else(|| "SC-IFPE-USD-001".into()),
            caja_institucion: var("CAJA_INSTITUCION")?.unwrap_or_else(|| "Banco Custodio SOFOM".into()),
            caja_cuenta: var("CAJA_CUENTA")?.unwrap_or_else(|| "SC-SOFOM-CAJA-001".into()),
            operador_email: var("BOOTSTRAP_OPERADOR_EMAIL")?,
            operador_password: var("BOOTSTRAP_OPERADOR_PASSWORD")?,
            spei: {
                let d = ConfigSpei::default();
                let webhook_secretos = secretos_webhook_spei(var, stp.is_some())?;
                let prefijo_rastreo = var("SPEI_PREFIJO_RASTREO")?.unwrap_or(d.prefijo_rastreo).to_ascii_uppercase();
                if prefijo_rastreo.is_empty()
                    || prefijo_rastreo.len() > 8
                    || !prefijo_rastreo.bytes().all(|b| b.is_ascii_alphanumeric())
                {
                    bail!("SPEI_PREFIJO_RASTREO debe tener de 1 a 8 letras o dígitos");
                }
                ConfigSpei {
                    webhook_secretos,
                    tolerancia_firma_seg: var_o("SPEI_TOLERANCIA_FIRMA_SEG", d.tolerancia_firma_seg)?,
                    prefijo_rastreo,
                    despacho_intervalo_ms: var_o("SPEI_DESPACHO_INTERVALO_MS", d.despacho_intervalo_ms)?,
                    consulta_intervalo_seg: var_o("SPEI_CONSULTA_INTERVALO_SEG", d.consulta_intervalo_seg)?.max(1),
                    max_intentos: var_o("SPEI_MAX_INTENTOS", d.max_intentos)?.max(1),
                    lote: var_o("SPEI_LOTE", d.lote)?.clamp(1, 500),
                    espera_incierto_seg: var_o("SPEI_ESPERA_INCIERTO_SEG", d.espera_incierto_seg)?,
                    ventana_devolucion_dias: var_o("SPEI_VENTANA_DEVOLUCION_DIAS", d.ventana_devolucion_dias)?
                        .clamp(0, 60),
                    espera_resolucion_seg: var_o("SPEI_ESPERA_RESOLUCION_SEG", d.espera_resolucion_seg)?,
                    hora_corte: match var("SPEI_HORA_CORTE")? {
                        None => d.hora_corte,
                        Some(v) => chrono::NaiveTime::parse_from_str(v.trim(), "%H:%M")
                            .map_err(|e| anyhow::anyhow!("SPEI_HORA_CORTE debe ser HH:MM ({v}): {e}"))?,
                    },
                    margen_corte_seg: var_o("SPEI_MARGEN_CORTE_SEG", d.margen_corte_seg)?.max(60),
                    banco_nombre: match var("SPEI_BANCO_NOMBRE")? {
                        None => d.banco_nombre,
                        Some(v) => {
                            let nombre = v.trim().to_string();
                            if nombre.is_empty() || nombre.chars().count() > 60 {
                                bail!("SPEI_BANCO_NOMBRE debe tener de 1 a 60 caracteres");
                            }
                            nombre
                        }
                    },
                    transferencias_terceros: var_o("SPEI_TRANSFERENCIAS_TERCEROS", d.transferencias_terceros)?,
                    verificacion,
                    verificacion_espera_horas: var_o("SPEI_VERIFICACION_ESPERA_HORAS", d.verificacion_espera_horas)?
                        .clamp(1, 240),
                    stp,
                }
            },
            http: {
                let d = LimitesHttp::default();
                LimitesHttp {
                    cabeceras_seg: var_o("HTTP_CABECERAS_SEG", d.cabeceras_seg)?.max(1),
                    cuerpo_seg: var_o("HTTP_CUERPO_SEG", d.cuerpo_seg)?.max(1),
                    peticion_seg: var_o("HTTP_PETICION_SEG", d.peticion_seg)?.max(1),
                    max_conexiones: var_o("HTTP_MAX_CONEXIONES", d.max_conexiones)?.max(1),
                    apagado_seg: var_o("HTTP_APAGADO_SEG", d.apagado_seg)?,
                    proxy_confiable: var_o("HTTP_PROXY_CONFIABLE", d.proxy_confiable)?,
                    proxy_redes: match var("HTTP_PROXY_REDES")? {
                        Some(redes) => redes_de_proxy(&redes)?,
                        None => d.proxy_redes,
                    },
                    por_ip: LimitesPorIp {
                        activo: var_o("HTTP_LIMITE_IP", d.por_ip.activo)?,
                        auth: cuota("AUTH", d.por_ip.auth)?,
                        kyc: cuota("KYC", d.por_ip.kyc)?,
                        api: cuota("API", d.por_ip.api)?,
                        webhook: cuota("WEBHOOK", d.por_ip.webhook)?,
                    },
                    por_ip_redis: var("HTTP_LIMITE_REDIS_URL")?.map(|u| UrlRedis::nueva(&u)).transpose()?,
                }
            },
            kyc: {
                let mut webhook_secretos = Vec::new();
                for nombre in ["KYC_WEBHOOK_SECRETO", "KYC_WEBHOOK_SECRETO_ANTERIOR"] {
                    if let Some(s) = var(nombre)? {
                        validar_secreto(nombre, &s)?;
                        webhook_secretos.push(s);
                    }
                }
                if webhook_secretos.is_empty() {
                    let aleatorio: [u8; 32] = rand::random();
                    webhook_secretos.push(hex::encode(aleatorio));
                }
                let score = |nombre: &str| -> anyhow::Result<Option<Decimal>> {
                    let v: Option<Decimal> = var(nombre)?
                        .map(|v| v.parse())
                        .transpose()
                        .map_err(|e| anyhow::anyhow!("{nombre} inválida: {e}"))?;
                    if v.is_some_and(|s| s < Decimal::new(5, 1) || s >= Decimal::ONE) {
                        bail!("{nombre} debe estar entre 0.5 y 0.9999");
                    }
                    Ok(v)
                };
                ConfigKyc {
                    webhook_secretos,
                    tolerancia_firma_seg: var_o("KYC_TOLERANCIA_FIRMA_SEG", 300)?,
                    score_minimo: score("KYC_SCORE_MINIMO")?,
                    score_revision: score("KYC_SCORE_REVISION")?,
                    max_intentos: var("KYC_MAX_INTENTOS")?
                        .map(|v| v.parse::<i16>())
                        .transpose()
                        .map_err(|e| anyhow::anyhow!("KYC_MAX_INTENTOS inválida: {e}"))?,
                }
            },
            correo,
            oraculo,
        };
        // Lo último, con todo lo demás ya en orden: fuera de MODO_DEMO el servidor no
        // arranca a medias. Sin un proveedor, lo que depende de él respondería 503.
        if uso == Uso::Servidor && !modo_demo {
            exigir_proveedores(
                config.spei.stp.is_some(),
                config.spei.verificacion.is_some(),
                config.correo.is_some(),
                config.oraculo.is_some(),
            )?;
        }
        Ok(config)
    }

    /// Cada cuántos segundos corren las liquidaciones de mutuos; 0 (sin tarea)
    /// con los módulos prototipo apagados.
    pub fn liquidacion_seg_activa(&self) -> u64 {
        if self.modulos_prototipo {
            self.liquidacion_intervalo_seg
        } else {
            0
        }
    }

    /// Lo mismo para el motor del mercado: órdenes pendientes, planes de ahorro
    /// y alertas de precio.
    pub fn disparo_mercado_seg_activo(&self) -> u64 {
        if self.modulos_prototipo {
            self.mercado_disparo_intervalo_seg
        } else {
            0
        }
    }

    /// Configuración para pruebas: sin tareas de fondo, migraciones ni arranque al inicio.
    pub fn para_pruebas(database_url: impl Into<String>) -> Self {
        Self {
            database_url: database_url.into(),
            database_url_propietario: None,
            max_conexiones: 10,
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            jwt_secret: "secreto-de-pruebas-con-al-menos-32-caracteres".into(),
            jwt_ttl_minutos: 60,
            jwt_ttl_personal_minutos: 30,
            mfa: ConfigMfa { clave: Some(Clave(*b"clave-de-pruebas-mfa-32-bytes!!!")), clave_anterior: None },
            frontend_origin: "http://localhost:3000".into(),
            webauthn: ConfigWebauthn {
                rp_id: "localhost".into(),
                rp_nombre: "Synthetic Capital".into(),
                origenes: vec!["http://localhost:3000".into()],
            },
            modo_demo: true,
            // Las pruebas ejercen todos los módulos; tests/modulos.rs los apaga.
            modulos_prototipo: true,
            migrar_al_inicio: false,
            arranque_al_inicio: false,
            clabe_prefijo: "999180".into(),
            pld: ConfigAml { monitoreo_intervalo_seg: 0, ..ConfigAml::default() },
            corte_intervalo_seg: 0,
            corte_min_intervalo_seg: 0,
            liquidacion_intervalo_seg: 0,
            mercado_disparo_intervalo_seg: 0,
            custodia_oro_intervalo_seg: 0,
            aclaraciones_recordatorio_intervalo_seg: 0,
            reserva_institucion: "Banco de México".into(),
            reserva_cuenta: "SC-IFPE-RESERVA-001".into(),
            reserva_usd_institucion: "Banco Custodio USD".into(),
            reserva_usd_cuenta: "SC-IFPE-USD-001".into(),
            caja_institucion: "Banco Custodio SOFOM".into(),
            caja_cuenta: "SC-SOFOM-CAJA-001".into(),
            operador_email: None,
            operador_password: None,
            // Las pruebas llaman al router sin conexión TCP (sin IP): los límites
            // por IP se prueban aparte, encendidos (tests/limites.rs).
            http: LimitesHttp {
                por_ip: LimitesPorIp { activo: false, ..LimitesPorIp::default() },
                ..LimitesHttp::default()
            },
            spei: ConfigSpei {
                webhook_secretos: vec!["secreto-webhook-spei-de-pruebas-0123456789abcdef".into()],
                despacho_intervalo_ms: 0,
                // La cuenta operativa de MODO_DEMO: vincular cuentas está disponible.
                verificacion: Some(CuentaVerificacion::demo()),
                ..ConfigSpei::default()
            },
            kyc: ConfigKyc {
                webhook_secretos: vec!["secreto-resultados-kyc-de-pruebas-0123456789abcdef".into()],
                tolerancia_firma_seg: 300,
                score_minimo: None,
                score_revision: None,
                max_intentos: None,
            },
            // MODO_DEMO: el correo simulado.
            correo: None,
            // MODO_DEMO: los precios simulados.
            oraculo: None,
        }
    }
}

#[cfg(test)]
mod pruebas {
    use std::{collections::HashMap, path::PathBuf};

    use super::{
        config_correo, config_oraculo, config_stp, cuenta_verificacion, exigir_proveedores, secretos_webhook_spei,
        validar_secreto_jwt, valor, ConfigWebauthn, CuentaVerificacion, Cuota, LoginAplicacion,
        CLABE_VERIFICACION_DEMO, MAX_ARCHIVO,
    };

    #[test]
    fn las_llaves_de_acceso_toman_el_dominio_del_frontend() {
        let c = ConfigWebauthn::nueva("https://Bank.Example.mx/", None, None, None).unwrap();
        assert_eq!(c.rp_id, "bank.example.mx");
        assert_eq!(c.origenes, ["https://bank.example.mx"]);
        assert_eq!(c.rp_nombre, "Synthetic Capital");
        let c = ConfigWebauthn::nueva("http://localhost:3000", None, None, None).unwrap();
        assert_eq!((c.rp_id.as_str(), c.origenes[0].as_str()), ("localhost", "http://localhost:3000"));
        // Un dominio padre y dos orígenes suyos.
        let c = ConfigWebauthn::nueva(
            "https://app.example.mx",
            Some("example.mx"),
            Some("https://app.example.mx, https://example.mx:8443"),
            Some("Banco"),
        )
        .unwrap();
        assert_eq!(c.origenes, ["https://app.example.mx", "https://example.mx:8443"]);
        assert_eq!(c.rp_nombre, "Banco");
    }

    #[test]
    fn rechaza_un_rp_id_que_no_cubre_sus_origenes() {
        for (frontend, rp_id, origenes) in [
            ("https://bank.example.mx", Some("otro.mx"), None),
            ("https://bank.example.mx", Some("ample.mx"), None),
            ("https://bank.example.mx", None, Some("https://bank.example.mx,https://evil.example")),
            ("https://127.0.0.1", None, None),
            ("https://bank.example.mx/app", None, None),
            ("bank.example.mx", None, None),
            ("ftp://bank.example.mx", None, None),
            ("https://bank.example.mx", Some("https://bank.example.mx"), None),
            ("https://bank.example.mx", None, Some(" , ")),
        ] {
            assert!(
                ConfigWebauthn::nueva(frontend, rp_id, origenes, None).is_err(),
                "{frontend} {rp_id:?} {origenes:?}"
            );
        }
    }

    #[test]
    fn una_cuota_en_cero_se_rechaza() {
        assert!(Cuota { por_minuto: 5, rafaga: 10 }.validar("AUTH").is_ok());
        assert!(Cuota { por_minuto: 0, rafaga: 10 }.validar("AUTH").is_err());
        assert!(Cuota { por_minuto: 5, rafaga: 0 }.validar("AUTH").is_err());
    }

    #[test]
    fn rechaza_secretos_debiles() {
        assert!(validar_secreto_jwt("corto").is_err());
        assert!(validar_secreto_jwt("change-me-change-me-change-me-change-me").is_err());
        assert!(validar_secreto_jwt(&"a".repeat(64)).is_err());
        assert!(validar_secreto_jwt("my-jwt-secret-for-the-bank-0123456789").is_err());
        assert!(validar_secreto_jwt("9f2c1e7ab04d5b6c8e3f1a2b7c9d0e4f6a8b1c3d5e7f9a0b").is_ok());
    }

    /// Archivo temporal que se borra al salir de la prueba.
    struct Archivo(PathBuf);

    impl Archivo {
        fn nuevo(contenido: &[u8]) -> Self {
            let ruta = std::env::temp_dir().join(format!("sc-config-{}", uuid::Uuid::new_v4().simple()));
            std::fs::write(&ruta, contenido).unwrap();
            Self(ruta)
        }

        fn ruta(&self) -> String {
            self.0.display().to_string()
        }
    }

    impl Drop for Archivo {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    /// Entorno simulado: las pruebas no tocan las variables del proceso.
    #[test]
    fn sin_modo_demo_el_servidor_exige_todos_los_proveedores() {
        assert!(exigir_proveedores(true, true, true, true).is_ok());
        let error = exigir_proveedores(false, false, false, false).unwrap_err().to_string();
        for nombre in ["STP_*", "SPEI_VERIFICACION_*", "CORREO_*", "ORACULO_*", "MODO_DEMO=true"] {
            assert!(error.contains(nombre), "{error}");
        }
        // Solo nombra lo que falta.
        let error = exigir_proveedores(true, true, false, true).unwrap_err().to_string();
        assert!(error.contains("CORREO_*") && !error.contains("STP_*") && !error.contains("ORACULO_*"), "{error}");
    }

    fn entorno(pares: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let mapa: HashMap<String, String> = pares.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |nombre| mapa.get(nombre).cloned()
    }

    #[test]
    fn variable_directa_vacia_o_ausente() {
        assert_eq!(valor("X", entorno(&[("X", "abc")])).unwrap().as_deref(), Some("abc"));
        assert_eq!(valor("X", entorno(&[("X", "  ")])).unwrap(), None);
        assert_eq!(valor("X", entorno(&[])).unwrap(), None);
        assert_eq!(valor("X", entorno(&[("X", "abc"), ("X_FILE", "")])).unwrap().as_deref(), Some("abc"));
    }

    #[test]
    fn variable_desde_archivo() {
        let lf = Archivo::nuevo(b"valor-del-secreto\n");
        assert_eq!(valor("X", entorno(&[("X_FILE", &lf.ruta())])).unwrap().as_deref(), Some("valor-del-secreto"));
        let crlf = Archivo::nuevo(b"postgres://u:p@h/db\r\n");
        assert_eq!(valor("X", entorno(&[("X_FILE", &crlf.ruta())])).unwrap().as_deref(), Some("postgres://u:p@h/db"));
        // Solo se quitan los saltos de línea finales.
        let espacios = Archivo::nuevo(b" con espacios \n\n");
        assert_eq!(valor("X", entorno(&[("X_FILE", &espacios.ruta())])).unwrap().as_deref(), Some(" con espacios "));
        // Una línea `X=` vacía (plantilla .env) no choca con X_FILE.
        assert_eq!(
            valor("X", entorno(&[("X", ""), ("X_FILE", &lf.ruta())])).unwrap().as_deref(),
            Some("valor-del-secreto")
        );
        // Archivo vacío = no definida, igual que una variable vacía.
        let vacio = Archivo::nuevo(b"\n");
        assert_eq!(valor("X", entorno(&[("X_FILE", &vacio.ruta())])).unwrap(), None);
    }

    #[test]
    fn errores_de_la_convencion_file() {
        let a = Archivo::nuevo(b"valor-del-secreto\n");
        let e = valor("X", entorno(&[("X", "otro"), ("X_FILE", &a.ruta())])).unwrap_err().to_string();
        assert!(e.contains("X y X_FILE"), "{e}");
        assert!(!e.contains("valor-del-secreto") && !e.contains("otro"), "{e}");

        let e = format!("{:#}", valor("X", entorno(&[("X_FILE", "/no/existe/sc-config")])).unwrap_err());
        assert!(e.contains("X_FILE") && e.contains("/no/existe/sc-config"), "{e}");

        let binario = Archivo::nuevo(&[0xff, 0xfe, 0x00]);
        assert!(valor("X", entorno(&[("X_FILE", &binario.ruta())])).is_err());

        let grande = Archivo::nuevo(&vec![b'a'; MAX_ARCHIVO as usize + 1]);
        let e = format!("{:#}", valor("X", entorno(&[("X_FILE", &grande.ruta())])).unwrap_err());
        assert!(e.contains("excede") && !e.contains("aaaa"), "{e}");
        let al_limite = Archivo::nuevo(&vec![b'a'; MAX_ARCHIVO as usize]);
        assert!(valor("X", entorno(&[("X_FILE", &al_limite.ruta())])).unwrap().is_some());
    }

    #[test]
    fn login_de_aplicacion_valida_usuario_y_password() {
        let pw = "9f2c1e7ab04d5b6c8e3f1a2b7c9d0e4f6a8b1c3d";
        let login = LoginAplicacion::nuevo("sc_app", pw).unwrap();
        assert_eq!((login.usuario(), login.password()), ("sc_app", pw));
        assert!(LoginAplicacion::nuevo("_app_2", pw).is_ok());
        let largo = "a".repeat(64);
        for usuario in [
            "",
            "SC_APP",
            "1app",
            "sc-app",
            "sc app",
            "pg_app",
            "sc_ifpe",
            "sc_aml",
            "sc_auditor_pld",
            &largo,
            "a\"; DROP ROLE x; --",
        ] {
            assert!(LoginAplicacion::nuevo(usuario, pw).is_err(), "{usuario:?}");
        }
        for password in [
            "corta",
            "change-me-change-me-change-me-change-me",
            "con espacio 9f2c1e7ab04d5b6c8e3f1a2b7c9d",
            "contraseña-9f2c1e7ab04d5b6c8e3f1a2b7c9d0e",
        ] {
            assert!(LoginAplicacion::nuevo("sc_app", password).is_err(), "{password:?}");
        }
        assert!(!format!("{login:?}").contains(pw), "Debug no muestra la contraseña");
    }
    #[test]
    fn la_cuenta_operativa_del_centavo() {
        let s = |v: &str| Some(v.to_owned());
        // Sin variables: la de demostración solo con MODO_DEMO.
        assert_eq!(cuenta_verificacion(None, None, None, true, "999180").unwrap(), Some(CuentaVerificacion::demo()));
        assert_eq!(cuenta_verificacion(None, None, None, false, "999180").unwrap(), None);
        let c = cuenta_verificacion(
            s(" 646180110400000007 "),
            s("Operadora Synthetic"),
            s("sca2601011a1"),
            false,
            "999180",
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            (c.clabe.as_str(), c.nombre.as_str(), c.rfc.as_deref()),
            (CLABE_VERIFICACION_DEMO, "OPERADORA SYNTHETIC", Some("SCA2601011A1"))
        );
        for (clabe, nombre, rfc, prefijo) in [
            // Van juntas.
            (s(CLABE_VERIFICACION_DEMO), None, None, "999180"),
            (None, s("OPERADORA"), None, "999180"),
            (None, None, s("SCA2601011A1"), "999180"),
            // Dígito verificador de Banxico.
            (s("646180110400000008"), s("OPERADORA"), None, "999180"),
            // Nunca en el rango de las CLABE de los clientes (tampoco la de demostración).
            (s(CLABE_VERIFICACION_DEMO), s("OPERADORA"), None, "646180"),
            (None, None, None, "646180"),
            // El juego de caracteres de SPEI, a lo más 40.
            (s(CLABE_VERIFICACION_DEMO), s(&"A".repeat(41)), None, "999180"),
            (s(CLABE_VERIFICACION_DEMO), s("OPERADORA"), s("CORTO"), "999180"),
        ] {
            assert!(
                cuenta_verificacion(clabe.clone(), nombre.clone(), rfc.clone(), true, prefijo).is_err(),
                "{clabe:?} {nombre:?} {rfc:?} {prefijo}"
            );
        }
    }

    const LLAVE_CORREO: &str = "llave-de-pruebas-K7q2Wm9xT4vB8nR3";

    fn correo(
        pares: &[(&str, &str)],
        demo: bool,
        frontend: &str,
    ) -> anyhow::Result<Option<crate::auth::correo::ConfigCorreo>> {
        let env = entorno(pares);
        config_correo(|n| valor(n, &env), demo, frontend)
    }

    #[test]
    fn correo_completo_activa_el_proveedor_http() {
        let llave = Archivo::nuevo(format!("{LLAVE_CORREO}\n").as_bytes());
        let ruta = llave.ruta();
        let base = [
            ("CORREO_API_URL", "https://api.resend.com/emails"),
            ("CORREO_API_KEY_FILE", ruta.as_str()),
            ("CORREO_REMITENTE", "Synthetic Capital <no-reply@mail.example.mx>"),
        ];
        assert!(correo(&[], false, "https://app.example.mx").unwrap().is_none(), "sin CORREO_*, ninguno");
        assert!(correo(&[], true, "http://localhost:3000").unwrap().is_none());
        let c = correo(&base, false, "https://app.example.mx").unwrap().unwrap();
        assert_eq!(c.url.to_string(), "https://api.resend.com/emails");
        assert_eq!(c.remitente, "Synthetic Capital <no-reply@mail.example.mx>");
        let depurado = format!("{c:?}");
        assert!(!depurado.contains(LLAVE_CORREO) && depurado.contains("<oculta>"), "{depurado}");
        // También directa (fuera de producción) y con el origen en mayúsculas.
        let directa = [base[0], ("CORREO_API_KEY", LLAVE_CORREO), base[2]];
        assert!(correo(&directa, false, "HTTPS://App.Example.mx").unwrap().is_some());
    }

    #[test]
    fn correo_incompleto_o_incoherente_no_arranca() {
        let base = [
            ("CORREO_API_URL", "https://api.resend.com/emails"),
            ("CORREO_API_KEY", LLAVE_CORREO),
            ("CORREO_REMITENTE", "no-reply@mail.example.mx"),
        ];
        let error = |pares: &[(&str, &str)], demo: bool, frontend: &str| {
            format!("{:#}", correo(pares, demo, frontend).unwrap_err())
        };
        let e = error(&base[..1], false, "https://app.example.mx");
        assert!(e.contains("CORREO_API_KEY_FILE") && e.contains("CORREO_REMITENTE"), "{e}");
        assert!(error(&base[1..], false, "https://app.example.mx").contains("falta CORREO_API_URL"));
        assert!(error(&base, true, "https://app.example.mx").contains("MODO_DEMO"));
        assert!(error(&base, false, "http://localhost:3000").contains("FRONTEND_ORIGIN"));
        let mut http = base;
        http[0].1 = "http://api.resend.com/emails";
        assert!(error(&http, false, "https://app.example.mx").contains("CORREO_API_URL"));
        let mut corta = base;
        corta[1].1 = "corta";
        let e = error(&corta, false, "https://app.example.mx");
        assert!(e.contains("CORREO_API_KEY") && !e.contains("corta"), "{e}");
        let mut remitente = base;
        remitente[2].1 = "no-reply@mail.example.mx\r\nBcc: otro@example.mx";
        assert!(error(&remitente, false, "https://app.example.mx").contains("CORREO_REMITENTE"));
        let con_las_dos = [base[0], base[1], ("CORREO_API_KEY_FILE", "/run/secrets/correo"), base[2]];
        assert!(error(&con_las_dos, false, "https://app.example.mx").contains("usa solo una"));
    }

    fn oraculo(pares: &[(&str, &str)], demo: bool) -> anyhow::Result<Option<crate::oraculo::ConfigOraculo>> {
        let env = entorno(pares);
        config_oraculo(|n| valor(n, &env), demo)
    }

    #[test]
    fn oraculo_completo_o_nada_y_nunca_con_modo_demo() {
        let llave = Archivo::nuevo(format!("{LLAVE_CORREO}\n").as_bytes());
        let ruta = llave.ruta();
        let base = [
            ("ORACULO_PRECIOS_URL", "https://precios.example.mx/v1/actual"),
            ("ORACULO_PRECIOS_API_KEY_FILE", ruta.as_str()),
        ];
        assert!(oraculo(&[], false).unwrap().is_none(), "sin ORACULO_*, ninguno");
        assert!(oraculo(&[], true).unwrap().is_none());
        let o = oraculo(&base, false).unwrap().unwrap();
        assert_eq!(o.url.to_string(), "https://precios.example.mx/v1/actual");
        assert_eq!(o.max_antiguedad_seg, 120);
        assert!(!format!("{o:?}").contains(LLAVE_CORREO));
        let con_maxima = [base[0], base[1], ("ORACULO_MAX_ANTIGUEDAD_SEG", "60")];
        assert_eq!(oraculo(&con_maxima, false).unwrap().unwrap().max_antiguedad_seg, 60);
        let error = |pares: &[(&str, &str)], demo: bool| format!("{:#}", oraculo(pares, demo).unwrap_err());
        assert!(error(&base, true).contains("MODO_DEMO"));
        assert!(error(&base[..1], false).contains("falta ORACULO_PRECIOS_API_KEY_FILE"));
        assert!(error(&base[1..], false).contains("falta ORACULO_PRECIOS_URL"));
        assert!(error(&[("ORACULO_MAX_ANTIGUEDAD_SEG", "60")], false).contains("ORACULO_PRECIOS_URL"));
        for mala in ["5", "3601", "-1", "dos minutos"] {
            let pares = [base[0], base[1], ("ORACULO_MAX_ANTIGUEDAD_SEG", mala)];
            assert!(error(&pares, false).contains("ORACULO_MAX_ANTIGUEDAD_SEG"), "{mala}");
        }
        let http = [("ORACULO_PRECIOS_URL", "http://precios.example.mx"), base[1]];
        assert!(error(&http, false).contains("ORACULO_PRECIOS_URL"));
        let corta = [base[0], ("ORACULO_PRECIOS_API_KEY", "corta")];
        let e = error(&corta, false);
        assert!(e.contains("ORACULO_PRECIOS_API_KEY") && !e.contains("corta"), "{e}");
    }

    struct ArchivosStp {
        llave: Archivo,
        certificado: Archivo,
        clave: Archivo,
        otra_clave: Archivo,
        otro_certificado: Archivo,
    }

    fn archivos_stp() -> ArchivosStp {
        use crate::spei::stp::fixtures::*;
        ArchivosStp {
            llave: Archivo::nuevo(llave_pem(LLAVE_3DES).as_bytes()),
            certificado: Archivo::nuevo(certificado_pem(CERTIFICADO).as_bytes()),
            clave: Archivo::nuevo(format!("{CLAVE}\n").as_bytes()),
            otra_clave: Archivo::nuevo(b"clave-equivocada-87654321\n"),
            otro_certificado: Archivo::nuevo(certificado_pem(OTRO_CERTIFICADO).as_bytes()),
        }
    }

    /// Prefijo de las CLABE de los clientes en STP (banco 646, plaza 180).
    const PREFIJO_STP: &str = "6461801570";

    fn stp(
        pares: &[(&str, &str)],
        demo: bool,
        prefijo: &str,
        verificacion: Option<&CuentaVerificacion>,
    ) -> anyhow::Result<Option<crate::spei::stp::ConfigStp>> {
        let env = entorno(pares);
        config_stp(|n| valor(n, &env), demo, prefijo, verificacion)
    }

    #[test]
    fn stp_completo_activa_el_participante_liquidador() {
        let a = archivos_stp();
        let (llave, certificado, clave) = (a.llave.ruta(), a.certificado.ruta(), a.clave.ruta());
        let base = [
            ("STP_URL_BASE", "https://demo.stpmex.com:7024"),
            ("STP_EMPRESA", " TAMIZI "),
            ("STP_LLAVE_PRIVADA_PEM_FILE", llave.as_str()),
            ("STP_CERTIFICADO_PEM_FILE", certificado.as_str()),
            ("STP_CLAVE_PRIVADA_PASS_FILE", clave.as_str()),
        ];
        assert!(stp(&[], false, PREFIJO_STP, None).unwrap().is_none(), "sin STP_*, ninguno");
        assert!(stp(&[], true, "999180", None).unwrap().is_none(), "MODO_DEMO sin STP_*");
        let c = stp(&base, false, PREFIJO_STP, Some(&CuentaVerificacion::demo())).unwrap().unwrap();
        assert_eq!(c.empresa, "TAMIZI");
        assert_eq!(c.url_base.to_string(), "https://demo.stpmex.com:7024");
        assert_eq!(c.url_consulta, c.url_base, "la consulta, por omisión en la misma URL");
        assert_eq!(c.credenciales.bits(), 2048);
        let depurado = format!("{c:?}");
        assert!(!depurado.contains(crate::spei::stp::fixtures::CLAVE) && depurado.contains("<oculta>"), "{depurado}");
        let mut con_consulta = base.to_vec();
        con_consulta.push(("STP_URL_CONSULTA", "https://efws-dev.stpmex.com"));
        let c = stp(&con_consulta, false, PREFIJO_STP, None).unwrap().unwrap();
        assert_eq!(c.url_consulta.to_string(), "https://efws-dev.stpmex.com");
    }

    #[test]
    fn stp_incompleto_o_incoherente_no_arranca() {
        let a = archivos_stp();
        let (llave, certificado, clave) = (a.llave.ruta(), a.certificado.ruta(), a.clave.ruta());
        let (otra_clave, otro_certificado) = (a.otra_clave.ruta(), a.otro_certificado.ruta());
        let base = [
            ("STP_URL_BASE", "https://prod.stpmex.com"),
            ("STP_EMPRESA", "TAMIZI"),
            ("STP_LLAVE_PRIVADA_PEM_FILE", llave.as_str()),
            ("STP_CERTIFICADO_PEM_FILE", certificado.as_str()),
            ("STP_CLAVE_PRIVADA_PASS_FILE", clave.as_str()),
        ];
        let error = |pares: &[(&str, &str)], demo: bool, prefijo: &str, v: Option<&CuentaVerificacion>| {
            format!("{:#}", stp(pares, demo, prefijo, v).unwrap_err())
        };
        // Todo junto o nada, y el error nombra lo que falta.
        let e = error(&base[..2], false, PREFIJO_STP, None);
        assert!(e.contains("STP_LLAVE_PRIVADA_PEM_FILE") && e.contains("STP_CLAVE_PRIVADA_PASS_FILE"), "{e}");
        let e = error(&[("STP_URL_CONSULTA", "https://efws-dev.stpmex.com")], false, PREFIJO_STP, None);
        assert!(e.contains("falta STP_URL_BASE"), "{e}");
        // Nunca con MODO_DEMO.
        assert!(error(&base, true, PREFIJO_STP, None).contains("MODO_DEMO"));
        // Solo https.
        let mut http = base;
        http[0].1 = "http://prod.stpmex.com";
        assert!(error(&http, false, PREFIJO_STP, None).contains("STP_URL_BASE"));
        let mut empresa = base;
        empresa[1].1 = "TAM|IZI";
        assert!(error(&empresa, false, PREFIJO_STP, None).contains("STP_EMPRESA"));
        // Credenciales: la contraseña equivocada no descifra y no aparece en el error.
        let mut mala_clave = base;
        mala_clave[4].1 = otra_clave.as_str();
        let e = error(&mala_clave, false, PREFIJO_STP, None);
        assert!(e.contains("STP_CLAVE_PRIVADA_PASS") && !e.contains("clave-equivocada"), "{e}");
        let mut otro = base;
        otro[3].1 = otro_certificado.as_str();
        assert!(error(&otro, false, PREFIJO_STP, None).contains("no es el certificado"));
        // Las CLABE de los clientes y la cuenta operativa son de STP (646).
        assert!(error(&base, false, "999180", None).contains("CLABE_PREFIJO"));
        let ajena = CuentaVerificacion { clabe: "012180001234567899".into(), ..CuentaVerificacion::demo() };
        assert!(error(&base, false, PREFIJO_STP, Some(&ajena)).contains("SPEI_VERIFICACION_CLABE"));
        // Un archivo que no existe nombra la variable y la ruta.
        let mut sin_archivo = base;
        sin_archivo[2].1 = "/no/existe/llave.pem";
        assert!(error(&sin_archivo, false, PREFIJO_STP, None).contains("STP_LLAVE_PRIVADA_PEM_FILE"));
    }

    #[test]
    fn el_secreto_de_los_webhooks_spei_tiene_dos_nombres() {
        const S1: &str = "7f3a9c2e8b1d4f6a0c5e9b2d7a1f3c8e4b6d0a9f2c7e1b5d";
        const S2: &str = "c4e8a2f6b0d9e3a7f1c5b8d2e6a0f4c9b3d7e1a5f8c2b6d0";
        let secretos = |pares: &[(&str, &str)], con_stp: bool| {
            let env = entorno(pares);
            secretos_webhook_spei(|n| valor(n, &env), con_stp)
        };
        assert!(secretos(&[], false).unwrap().is_empty(), "sin STP, puede faltar (los webhooks responden 503)");
        assert_eq!(secretos(&[("SPEI_WEBHOOK_SECRETO", S1)], true).unwrap(), [S1]);
        assert_eq!(secretos(&[("STP_WEBHOOK_SECRETO", S1)], true).unwrap(), [S1]);
        assert_eq!(
            secretos(&[("STP_WEBHOOK_SECRETO", S1), ("SPEI_WEBHOOK_SECRETO_ANTERIOR", S2)], true).unwrap(),
            [S1, S2],
            "el vigente primero"
        );
        let e = secretos(&[("SPEI_WEBHOOK_SECRETO", S1), ("STP_WEBHOOK_SECRETO", S2)], false).unwrap_err();
        assert!(e.to_string().contains("solo uno"), "{e}");
        let e = secretos(&[], true).unwrap_err();
        assert!(e.to_string().contains("STP_WEBHOOK_SECRETO_FILE"), "{e}");
        let e = secretos(&[("STP_WEBHOOK_SECRETO", "corto")], true).unwrap_err();
        assert!(e.to_string().contains("STP_WEBHOOK_SECRETO"), "{e}");
    }
}
