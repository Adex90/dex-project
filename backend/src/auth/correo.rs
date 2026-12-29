//! Correo saliente: el enlace para restablecer la contraseña y el código para
//! inscribir el primer factor de seguridad ([`super::primer_factor`]).
//!
//! [`ProveedorCorreo`] es la frontera y [`Correo`] (en el estado de la
//! aplicación) la usa. El proveedor sale de la configuración:
//! - [`CorreoHttp`]: un proveedor de correo transaccional por HTTPS (hyper +
//!   rustls, [`crate::https`]), con `CORREO_API_URL`, `CORREO_API_KEY_FILE` y
//!   `CORREO_REMITENTE`. Habla el contrato de envío de Resend, verificado en su
//!   SDK oficial (resend 2.57.0): `POST` con `Authorization: Bearer`, la cabecera
//!   `Idempotency-Key` y el cuerpo `{from, to, subject, text, html}`; responde
//!   `{"id": ...}`. Sirve Resend directamente u otro proveedor detrás de un
//!   relevo que hable ese contrato;
//! - [`CorreoSimulado`]: solo con `MODO_DEMO`. Guarda los correos en memoria (los
//!   últimos [`CAPACIDAD`], para las pruebas) y no envía nada;
//! - [`CorreoNoConfigurado`]: fuera de `MODO_DEMO` sin `CORREO_*`. No envía nada,
//!   y pedir un enlace responde 503 `CORREO_NO_DISPONIBLE` antes de buscar la
//!   cuenta (falla cerrado; la respuesta no depende del email).
//!
//! El token de restablecimiento viaja solo en el fragmento del enlace
//! (`#token=`) y solo dentro del correo. Nada de esto lo escribe en la bitácora
//! (tampoco el simulado), y la base de datos guarda solo su hash
//! ([`super::restablecimiento`]). El `Debug` de [`CorreoSaliente`] no muestra la
//! dirección, el enlace ni el cuerpo; la bitácora nombra al cliente por su id.
//!
//! El envío no hace esperar a quien pidió el enlace: [`CorreoHttp`] lo manda en
//! una tarea aparte (a lo más [`MAX_EN_VUELO`] a la vez), con reintentos que
//! repiten la clave de idempotencia. Así el 202 tarda lo mismo exista o no la
//! cuenta, y un proveedor lento o caído no retiene la petición.

use std::{
    collections::VecDeque,
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::bail;
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use uuid::Uuid;

use super::{primer_factor, restablecimiento::MINUTOS_VIGENCIA};
use crate::https::{ClienteHttps, Destino, ErrorHttps, Limites, Metodo, Peticion, Transporte, UrlHttps};

pub type FuturoCorreo<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Correos que guarda el buzón simulado.
pub const CAPACIDAD: usize = 100;

/// Envíos por HTTPS en curso a la vez; más allá, el correo no se envía (y la
/// bitácora lo dice): un proveedor caído no acumula tareas sin límite.
pub const MAX_EN_VUELO: usize = 64;

/// Esperas entre intentos de [`CorreoHttp`] (tres intentos en total).
pub const ESPERAS_REINTENTO: [Duration; 2] = [Duration::from_secs(2), Duration::from_secs(8)];

/// Lo más que se lee de la respuesta del proveedor (un `{"id": ...}`).
const MAX_RESPUESTA: usize = 64 * 1024;

/// Un correo por enviar. Su `Debug` no muestra la dirección, el enlace ni el
/// cuerpo (llevan el token).
#[derive(Clone)]
pub struct CorreoSaliente {
    /// Clave de idempotencia ante el proveedor: los reintentos la repiten.
    pub id: Uuid,
    /// De quién es (bitácora): nunca la dirección.
    pub cliente_id: Uuid,
    pub para: String,
    pub asunto: String,
    /// El enlace del correo (lleva el token); vacío si lleva un código.
    pub enlace: String,
    pub texto: String,
    pub html: String,
}

impl fmt::Debug for CorreoSaliente {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CorreoSaliente")
            .field("id", &self.id)
            .field("cliente_id", &self.cliente_id)
            .field("para", &"<oculto>")
            .field("asunto", &self.asunto)
            .field("enlace", &"<oculto>")
            .field("cuerpo_bytes", &(self.texto.len() + self.html.len()))
            .finish()
    }
}

/// `&`, `<`, `>`, `"` y `'` como entidades HTML.
pub(crate) fn escapar_html(texto: &str) -> String {
    let mut s = String::with_capacity(texto.len());
    for c in texto.chars() {
        match c {
            '&' => s.push_str("&amp;"),
            '<' => s.push_str("&lt;"),
            '>' => s.push_str("&gt;"),
            '"' => s.push_str("&quot;"),
            '\'' => s.push_str("&#39;"),
            c => s.push(c),
        }
    }
    s
}

impl CorreoSaliente {
    /// El correo con el enlace para restablecer la contraseña (en inglés, como
    /// las pantallas del cliente).
    pub fn restablecimiento(cliente_id: Uuid, para: &str, enlace: String) -> Self {
        let asunto = "Reset your Synthetic Capital password".to_owned();
        let texto = format!(
            "Hello,\n\n\
             We received a request to reset the password of your Synthetic Capital account. \
             Choose a new password with this link:\n\n\
             {enlace}\n\n\
             The link works once and expires in {MINUTOS_VIGENCIA} minutes. Resetting your password signs you out \
             on every device; two-step verification stays on.\n\n\
             If you didn't ask for this, you can ignore this email: your password hasn't changed.\n\n\
             Synthetic Capital\n\
             Custody Vault & Treasury (Bóveda de Custodia Patrimonial y Tesorería)\n"
        );
        let e = escapar_html(&enlace);
        let html = format!(
            "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>{asunto}</title></head>\
             <body style=\"font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111827;\
             line-height:1.5\">\
             <p>Hello,</p>\
             <p>We received a request to reset the password of your Synthetic Capital account.</p>\
             <p><a href=\"{e}\" style=\"display:inline-block;padding:10px 16px;background:#111827;color:#ffffff;\
             text-decoration:none;border-radius:6px\">Choose a new password</a></p>\
             <p>The link works once and expires in {MINUTOS_VIGENCIA} minutes. Resetting your password signs you \
             out on every device; two-step verification stays on.</p>\
             <p>If the button doesn't work, copy this link into your browser:<br>\
             <span style=\"word-break:break-all\">{e}</span></p>\
             <p>If you didn't ask for this, you can ignore this email: your password hasn't changed.</p>\
             <p>Synthetic Capital<br>\
             <span style=\"color:#6b7280\">Custody Vault &amp; Treasury (Bóveda de Custodia Patrimonial y \
             Tesorería)</span></p></body></html>\n"
        );
        Self { id: Uuid::new_v4(), cliente_id, para: para.to_owned(), asunto, enlace, texto, html }
    }
}

impl CorreoSaliente {
    /// El correo con el código para inscribir el primer factor. Dice qué hacer si
    /// no lo pidió: alguien tiene su contraseña.
    pub fn codigo_de_inscripcion(cliente_id: Uuid, para: &str, codigo: &str) -> Self {
        let minutos = primer_factor::MINUTOS_VIGENCIA;
        let asunto = "Your Synthetic Capital security code".to_owned();
        let texto = format!(
            "Hello,\n\n\
             Someone signed in to your Synthetic Capital account is setting up its first passkey or two-step \
             verification. If it's you, enter this code to continue:\n\n\
             {codigo}\n\n\
             It expires in {minutos} minutes. Never share it: we won't ask you for it.\n\n\
             If it wasn't you, someone knows your password. Change it now and contact support.\n\n\
             Synthetic Capital\n\
             Custody Vault & Treasury (Bóveda de Custodia Patrimonial y Tesorería)\n"
        );
        let html = format!(
            "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>{asunto}</title></head>\
             <body style=\"font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111827;\
             line-height:1.5\">\
             <p>Hello,</p>\
             <p>Someone signed in to your Synthetic Capital account is setting up its first passkey or two-step \
             verification. If it's you, enter this code to continue:</p>\
             <p style=\"font-size:24px;font-weight:600;letter-spacing:4px\">{}</p>\
             <p>It expires in {minutos} minutes. Never share it: we won't ask you for it.</p>\
             <p>If it wasn't you, someone knows your password. Change it now and contact support.</p>\
             <p>Synthetic Capital<br>\
             <span style=\"color:#6b7280\">Custody Vault &amp; Treasury (Bóveda de Custodia Patrimonial y \
             Tesorería)</span></p></body></html>\n",
            escapar_html(codigo)
        );
        Self { id: Uuid::new_v4(), cliente_id, para: para.to_owned(), asunto, enlace: String::new(), texto, html }
    }
}

/// Un proveedor de correo transaccional.
pub trait ProveedorCorreo: Send + Sync {
    /// `http`, `simulado` o `no_configurado` (bitácora).
    fn nombre(&self) -> &'static str;

    /// `false` solo sin proveedor: pedir un enlace responde 503.
    fn operativo(&self) -> bool {
        true
    }

    /// Entrega el correo sin hacer esperar a quien lo pidió. Nunca escribe en
    /// la bitácora la dirección, el enlace ni el cuerpo.
    fn entregar(&self, correo: CorreoSaliente);

    /// Un intento, y si el proveedor lo recibió: para quien guarda el envío y lo repite
    /// (la bandeja de salida, 0040). La misma `id` se entrega una sola vez.
    fn enviar(&self, correo: CorreoSaliente) -> FuturoCorreo<'_, bool>;

    /// Espera, a lo más `plazo`, a que terminen los envíos en curso (al
    /// apagar). `false` si alguno sigue en curso.
    fn esperar(&self, _plazo: Duration) -> FuturoCorreo<'_, bool> {
        Box::pin(async { true })
    }
}

/// El correo saliente de la aplicación.
#[derive(Clone)]
pub struct Correo {
    proveedor: Arc<dyn ProveedorCorreo>,
    /// El mismo proveedor cuando es el simulado: su buzón en memoria.
    buzon: Option<Arc<CorreoSimulado>>,
}

impl Correo {
    /// El buzón simulado (MODO_DEMO y pruebas).
    pub fn simulado() -> Self {
        let buzon = Arc::new(CorreoSimulado::default());
        Self { proveedor: buzon.clone(), buzon: Some(buzon) }
    }

    pub fn con_proveedor(proveedor: Arc<dyn ProveedorCorreo>) -> Self {
        Self { proveedor, buzon: None }
    }

    pub fn nombre(&self) -> &'static str {
        self.proveedor.nombre()
    }

    pub fn operativo(&self) -> bool {
        self.proveedor.operativo()
    }

    /// El enlace de restablecimiento para `para` (cliente `cliente_id`).
    pub fn restablecimiento(&self, cliente_id: Uuid, para: &str, enlace: String) {
        self.proveedor.entregar(CorreoSaliente::restablecimiento(cliente_id, para, enlace));
    }

    /// El código para inscribir el primer factor, para `para`.
    pub fn codigo_de_inscripcion(&self, cliente_id: Uuid, para: &str, codigo: &str) {
        self.proveedor.entregar(CorreoSaliente::codigo_de_inscripcion(cliente_id, para, codigo));
    }

    /// Un correo ya compuesto ([`crate::avisos`]).
    pub fn entregar(&self, correo: CorreoSaliente) {
        self.proveedor.entregar(correo);
    }

    /// Un intento de enviarlo; `false` si el proveedor no lo recibió.
    pub async fn enviar(&self, correo: CorreoSaliente) -> bool {
        self.proveedor.enviar(correo).await
    }

    /// El buzón en memoria, que no envía nada: solo existe con MODO_DEMO.
    pub fn es_simulado(&self) -> bool {
        self.buzon.is_some()
    }

    /// Espera los envíos en curso, a lo más `plazo` (al apagar).
    pub async fn esperar(&self, plazo: Duration) -> bool {
        self.proveedor.esperar(plazo).await
    }

    /// Último correo del buzón simulado para `para` (pruebas).
    pub fn ultimo_para(&self, para: &str) -> Option<CorreoSaliente> {
        self.buzon.as_ref().and_then(|b| b.ultimo_para(para))
    }

    /// Correos del buzón simulado para `para` (pruebas).
    pub fn cuantos_para(&self, para: &str) -> usize {
        self.buzon.as_ref().map_or(0, |b| b.cuantos_para(para))
    }
}

/// Solo MODO_DEMO: guarda los correos en memoria y no envía nada. Tampoco
/// escribe el enlace en la bitácora.
#[derive(Debug, Default)]
pub struct CorreoSimulado {
    enviados: Mutex<VecDeque<CorreoSaliente>>,
}

impl CorreoSimulado {
    fn enviados(&self) -> std::sync::MutexGuard<'_, VecDeque<CorreoSaliente>> {
        self.enviados.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Último correo para `para`.
    pub fn ultimo_para(&self, para: &str) -> Option<CorreoSaliente> {
        self.enviados().iter().rev().find(|c| c.para.eq_ignore_ascii_case(para)).cloned()
    }

    /// Correos para `para`.
    pub fn cuantos_para(&self, para: &str) -> usize {
        self.enviados().iter().filter(|c| c.para.eq_ignore_ascii_case(para)).count()
    }
}

impl ProveedorCorreo for CorreoSimulado {
    fn nombre(&self) -> &'static str {
        "simulado"
    }

    fn entregar(&self, correo: CorreoSaliente) {
        tracing::info!(
            target: "correo",
            cliente_id = %correo.cliente_id,
            correo = %correo.id,
            "SIMULADO: correo en el buzón en memoria (no se envía ni se escribe su contenido)"
        );
        let mut enviados = self.enviados();
        if enviados.len() == CAPACIDAD {
            enviados.pop_front();
        }
        enviados.push_back(correo);
    }

    fn enviar(&self, correo: CorreoSaliente) -> FuturoCorreo<'_, bool> {
        self.entregar(correo);
        Box::pin(async { true })
    }
}

/// Fuera de MODO_DEMO sin `CORREO_*`: no envía nada.
#[derive(Debug, Default)]
pub struct CorreoNoConfigurado;

impl ProveedorCorreo for CorreoNoConfigurado {
    fn nombre(&self) -> &'static str {
        "no_configurado"
    }

    fn operativo(&self) -> bool {
        false
    }

    fn entregar(&self, correo: CorreoSaliente) {
        tracing::warn!(
            target: "correo",
            cliente_id = %correo.cliente_id,
            "no hay proveedor de correo (CORREO_*): el correo no se envió"
        );
    }

    fn enviar(&self, correo: CorreoSaliente) -> FuturoCorreo<'_, bool> {
        self.entregar(correo);
        Box::pin(async { false })
    }
}

/// La llave de la API del proveedor (`CORREO_API_KEY_FILE`): la de [`crate::https`].
pub use crate::https::LlaveApi;

/// `correo@dominio` o `Nombre <correo@dominio>`: el remitente
/// (`CORREO_REMITENTE`), de un dominio verificado ante el proveedor.
pub fn validar_remitente(texto: &str) -> anyhow::Result<String> {
    let texto = texto.trim();
    if texto.is_empty() || texto.chars().count() > 254 || texto.chars().any(char::is_control) {
        bail!("CORREO_REMITENTE debe ser correo@dominio o \"Nombre <correo@dominio>\", en una línea");
    }
    let direccion = match texto.strip_suffix('>') {
        Some(resto) => {
            let (nombre, direccion) = resto
                .rsplit_once('<')
                .ok_or_else(|| anyhow::anyhow!("CORREO_REMITENTE: falta el '<' de \"Nombre <correo@dominio>\""))?;
            let nombre = nombre.trim();
            if nombre.is_empty() || nombre.contains(['<', '>', '"', '\\']) {
                bail!("CORREO_REMITENTE: el nombre no puede ir vacío ni llevar <, >, comillas o \\");
            }
            direccion
        }
        None => texto,
    };
    let (local, dominio) = direccion
        .split_once('@')
        .ok_or_else(|| anyhow::anyhow!("CORREO_REMITENTE: la dirección no tiene '@' ({direccion:?})"))?;
    let local_ok = !local.is_empty()
        && local.len() <= 64
        && local.bytes().all(|b| b.is_ascii_alphanumeric() || b"._%+-".contains(&b))
        && !local.starts_with('.')
        && !local.ends_with('.');
    let etiquetas: Vec<&str> = dominio.split('.').collect();
    let dominio_ok = etiquetas.len() >= 2
        && etiquetas.iter().all(|e| {
            !e.is_empty()
                && e.len() <= 63
                && !e.starts_with('-')
                && !e.ends_with('-')
                && e.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && etiquetas.last().is_some_and(|tld| tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic()));
    if !local_ok || !dominio_ok {
        bail!("CORREO_REMITENTE: dirección inválida ({direccion:?})");
    }
    Ok(texto.to_owned())
}

/// `CORREO_*`: el proveedor de correo transaccional, todo junto o nada.
#[derive(Clone)]
pub struct ConfigCorreo {
    /// El recurso de envío, p. ej. `https://api.resend.com/emails`.
    pub url: UrlHttps,
    pub llave_api: LlaveApi,
    /// Validado con [`validar_remitente`].
    pub remitente: String,
}

impl fmt::Debug for ConfigCorreo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConfigCorreo")
            .field("url", &self.url)
            .field("llave_api", &self.llave_api)
            .field("remitente", &self.remitente)
            .finish()
    }
}

/// Por qué no se envió un correo. Nunca lleva la dirección, el enlace ni el
/// cuerpo (de la petición o de la respuesta).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ErrorCorreo {
    /// Vale la pena reintentar (con la misma clave de idempotencia): no se
    /// envió, no hubo respuesta, 429 o 5xx.
    #[error("{0}")]
    Transitorio(String),
    /// Reintentar no cambia nada: la llave, el remitente o la dirección (4xx).
    #[error("{0}")]
    Definitivo(String),
}

/// El `name` del error del proveedor (`validation_error`...), solo si es un
/// identificador corto: el `message` puede repetir la dirección.
fn nombre_de_error(cuerpo: &[u8]) -> Option<String> {
    let v: Value = serde_json::from_slice(cuerpo).ok()?;
    let nombre = v.get("name")?.as_str()?;
    (!nombre.is_empty() && nombre.len() <= 64 && nombre.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        .then(|| nombre.to_owned())
}

/// El `id` del correo según el proveedor, si es un identificador corto.
fn id_del_proveedor(cuerpo: &[u8]) -> Option<String> {
    let v: Value = serde_json::from_slice(cuerpo).ok()?;
    let id = v.get("id")?.as_str()?;
    (!id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
        .then(|| id.to_owned())
}

/// El proveedor de correo transaccional por HTTPS.
pub struct CorreoHttp {
    envio: Arc<EnvioHttp>,
    en_vuelo: Arc<Semaphore>,
    tope: usize,
}

struct EnvioHttp {
    transporte: Arc<dyn Transporte>,
    destino: Destino,
    llave_api: LlaveApi,
    remitente: String,
    esperas: Vec<Duration>,
}

impl fmt::Debug for CorreoHttp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CorreoHttp")
            .field("destino", &self.envio.destino)
            .field("remitente", &self.envio.remitente)
            .field("en_vuelo", &(self.tope - self.en_vuelo.available_permits()))
            .finish_non_exhaustive()
    }
}

impl CorreoHttp {
    /// Con el cliente HTTPS real (raíces públicas de Mozilla, sin certificado de cliente).
    pub fn nuevo(config: &ConfigCorreo) -> anyhow::Result<Self> {
        let limites = Limites { max_respuesta: MAX_RESPUESTA, ..Limites::default() };
        Ok(Self::con_transporte(config, Arc::new(ClienteHttps::nuevo(None, limites)?)))
    }

    /// Con otro transporte (pruebas).
    pub fn con_transporte(config: &ConfigCorreo, transporte: Arc<dyn Transporte>) -> Self {
        Self::con_reintentos(config, transporte, ESPERAS_REINTENTO.to_vec(), MAX_EN_VUELO)
    }

    /// Con otro transporte, otras esperas entre intentos y otro tope de envíos
    /// en curso (pruebas).
    pub fn con_reintentos(
        config: &ConfigCorreo,
        transporte: Arc<dyn Transporte>,
        esperas: Vec<Duration>,
        tope: usize,
    ) -> Self {
        let mut destino = config.url.destino("");
        if destino.ruta.is_empty() {
            destino.ruta = "/".into();
        }
        Self {
            envio: Arc::new(EnvioHttp {
                transporte,
                destino,
                llave_api: config.llave_api.clone(),
                remitente: config.remitente.clone(),
                esperas,
            }),
            en_vuelo: Arc::new(Semaphore::new(tope)),
            tope,
        }
    }

    /// Un intento: el `id` que asignó el proveedor, si lo dio.
    pub async fn enviar(&self, correo: &CorreoSaliente) -> Result<Option<String>, ErrorCorreo> {
        self.envio.enviar(correo).await
    }
}

impl EnvioHttp {
    fn peticion(&self, correo: &CorreoSaliente) -> Peticion {
        let cuerpo = json!({
            "from": self.remitente,
            "to": [correo.para],
            "subject": correo.asunto,
            "text": correo.texto,
            "html": correo.html,
        });
        Peticion::json(Metodo::Post, self.destino.clone(), cuerpo.to_string().into_bytes())
            .con_cabecera("authorization", self.llave_api.portador())
            .con_cabecera("idempotency-key", format!("correo-{}", correo.id))
    }

    async fn enviar(&self, correo: &CorreoSaliente) -> Result<Option<String>, ErrorCorreo> {
        let respuesta = self.transporte.enviar(self.peticion(correo)).await.map_err(|e| match e {
            ErrorHttps::NoEnviada(_) | ErrorHttps::Tiempo | ErrorHttps::Comunicacion(_) => {
                ErrorCorreo::Transitorio(e.to_string())
            }
        })?;
        if respuesta.exitosa() {
            return Ok(id_del_proveedor(&respuesta.cuerpo));
        }
        let detalle = match nombre_de_error(&respuesta.cuerpo) {
            Some(nombre) => format!("el proveedor de correo respondió {} ({nombre})", respuesta.estado),
            None => format!("el proveedor de correo respondió {}", respuesta.estado),
        };
        if respuesta.estado == 429 || respuesta.estado >= 500 {
            Err(ErrorCorreo::Transitorio(detalle))
        } else {
            Err(ErrorCorreo::Definitivo(detalle))
        }
    }

    /// Hasta `1 + esperas.len()` intentos, con la misma clave de idempotencia.
    async fn enviar_con_reintentos(&self, correo: &CorreoSaliente) {
        let mut intento = 1;
        loop {
            match self.enviar(correo).await {
                Ok(proveedor_id) => {
                    tracing::info!(
                        target: "correo",
                        cliente_id = %correo.cliente_id,
                        correo = %correo.id,
                        proveedor_id = proveedor_id.as_deref().unwrap_or("-"),
                        intento,
                        "correo de restablecimiento enviado"
                    );
                    return;
                }
                Err(ErrorCorreo::Transitorio(error)) if intento <= self.esperas.len() => {
                    tracing::warn!(
                        target: "correo",
                        cliente_id = %correo.cliente_id,
                        correo = %correo.id,
                        intento,
                        %error,
                        "el proveedor de correo no lo recibió; se reintenta"
                    );
                    tokio::time::sleep(self.esperas[intento - 1]).await;
                    intento += 1;
                }
                Err(e) => {
                    tracing::error!(
                        target: "correo",
                        cliente_id = %correo.cliente_id,
                        correo = %correo.id,
                        intento,
                        error = %e,
                        "el correo de restablecimiento no se pudo enviar"
                    );
                    return;
                }
            }
        }
    }
}

impl ProveedorCorreo for CorreoHttp {
    fn nombre(&self) -> &'static str {
        "http"
    }

    fn entregar(&self, correo: CorreoSaliente) {
        let Ok(permiso) = self.en_vuelo.clone().try_acquire_owned() else {
            tracing::error!(
                target: "correo",
                cliente_id = %correo.cliente_id,
                correo = %correo.id,
                en_vuelo = self.tope,
                "demasiados correos en curso: este no se envió"
            );
            return;
        };
        let envio = Arc::clone(&self.envio);
        tokio::spawn(async move {
            envio.enviar_con_reintentos(&correo).await;
            drop(permiso);
        });
    }

    fn enviar(&self, correo: CorreoSaliente) -> FuturoCorreo<'_, bool> {
        Box::pin(async move {
            match self.envio.enviar(&correo).await {
                Ok(proveedor_id) => {
                    tracing::info!(target: "correo", cliente_id = %correo.cliente_id, correo = %correo.id,
                        proveedor_id = proveedor_id.as_deref().unwrap_or("-"), "correo enviado");
                    true
                }
                Err(error) => {
                    tracing::warn!(target: "correo", cliente_id = %correo.cliente_id, correo = %correo.id, %error,
                        "el proveedor de correo no lo recibió");
                    false
                }
            }
        })
    }

    fn esperar(&self, plazo: Duration) -> FuturoCorreo<'_, bool> {
        Box::pin(async move {
            let todos = u32::try_from(self.tope).unwrap_or(u32::MAX);
            matches!(tokio::time::timeout(plazo, self.en_vuelo.acquire_many(todos)).await, Ok(Ok(_)))
        })
    }
}

#[cfg(test)]
mod pruebas {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::https::{FuturoHttps, Respuesta, TransporteEnMemoria};

    /// 43 caracteres, como un token real (256 bits en base64url).
    const TOKEN: &str = "tokenDePrueba-0123456789-abcdefghij_KLMNOPQ";
    const LLAVE: &str = "llave-de-pruebas-K7q2Wm9xT4vB8nR3";

    fn enlace() -> String {
        format!("https://app.example.mx/auth/reset-password#token={TOKEN}")
    }

    fn config() -> ConfigCorreo {
        ConfigCorreo {
            url: UrlHttps::nueva("CORREO_API_URL", "https://api.resend.com/emails").unwrap(),
            llave_api: LlaveApi::nueva("CORREO_API_KEY", LLAVE).unwrap(),
            remitente: validar_remitente("Synthetic Capital <no-reply@mail.example.mx>").unwrap(),
        }
    }

    fn correo() -> CorreoSaliente {
        CorreoSaliente::restablecimiento(Uuid::new_v4(), "rosa@example.mx", enlace())
    }

    #[test]
    fn el_enlace_va_solo_en_el_cuerpo_del_correo() {
        let c = correo();
        assert_eq!(c.asunto, "Reset your Synthetic Capital password");
        assert!(c.texto.contains(&enlace()) && c.texto.contains("expires in 30 minutes"), "{}", c.texto);
        assert_eq!(c.html.matches(&enlace()).count(), 2, "el botón y el enlace a la vista");
        let depuracion = format!("{c:?}");
        for oculto in [TOKEN, "rosa@example.mx", "reset-password"] {
            assert!(!depuracion.contains(oculto), "{depuracion}");
        }
        assert!(depuracion.contains(&c.cliente_id.to_string()));
        // Un enlace con caracteres de HTML no rompe el marcado.
        let raro = CorreoSaliente::restablecimiento(Uuid::nil(), "a@b.mx", "https://x.mx/\"><script>&'".into());
        assert!(raro.html.contains("https://x.mx/&quot;&gt;&lt;script&gt;&amp;&#39;"), "{}", raro.html);
        assert!(!raro.html.contains("<script>"));
    }

    #[test]
    fn el_remitente_y_la_llave_se_validan() {
        for bueno in ["no-reply@mail.example.mx", "Synthetic Capital <no-reply@mail.example.mx>", "a.b+c@x.io"] {
            assert_eq!(validar_remitente(&format!(" {bueno} ")).unwrap(), bueno);
        }
        for malo in [
            "",
            "sin-arroba",
            "a@localhost",
            "a@x.c0m",
            "Nombre <a@x.mx",
            "<a@x.mx>",
            "Nom\"bre <a@x.mx>",
            "a@x.mx\r\nBcc: otro@x.mx",
            ".a@x.mx",
            "a@-x.mx",
            "a b@x.mx",
        ] {
            let e = validar_remitente(malo).unwrap_err().to_string();
            assert!(e.contains("CORREO_REMITENTE"), "{malo:?}: {e}");
        }
        assert!(LlaveApi::nueva("CORREO_API_KEY", LLAVE).is_ok());
        for mala in
            ["corta", "re_change-me-0123456789abcdef", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "re_con espacios 0123456789"]
        {
            let e = LlaveApi::nueva("CORREO_API_KEY", mala).unwrap_err().to_string();
            assert!(e.contains("CORREO_API_KEY") && !e.contains(mala), "{mala}: {e}");
        }
        let depuracion = format!("{:?}", config());
        assert!(!depuracion.contains(LLAVE) && depuracion.contains("https://api.resend.com/emails"), "{depuracion}");
    }

    #[tokio::test]
    async fn habla_el_contrato_de_envio_del_proveedor() {
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| {
            Ok(Respuesta::json(200, &json!({ "id": "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" })))
        }));
        let http = CorreoHttp::con_transporte(&config(), transporte.clone());
        let c = correo();
        assert_eq!(http.enviar(&c).await.unwrap().as_deref(), Some("49a3999c-0ce1-4ea6-ab68-afcd6dc2e794"));

        let recibidas = transporte.recibidas();
        let p = &recibidas[0];
        assert_eq!((p.metodo, p.destino.to_string().as_str()), (Metodo::Post, "https://api.resend.com/emails"));
        assert_eq!(p.cabecera("authorization"), Some(format!("Bearer {LLAVE}").as_str()));
        assert_eq!(p.cabecera("idempotency-key"), Some(format!("correo-{}", c.id).as_str()));
        assert_eq!(p.cabecera("content-type"), Some("application/json"));
        let cuerpo: Value = serde_json::from_slice(&p.cuerpo).unwrap();
        assert_eq!(
            cuerpo,
            json!({
                "from": "Synthetic Capital <no-reply@mail.example.mx>",
                "to": ["rosa@example.mx"],
                "subject": c.asunto,
                "text": c.texto,
                "html": c.html,
            })
        );
        // Ni la llave ni el enlace en el `Debug` de la petición.
        let depuracion = format!("{p:?}");
        assert!(!depuracion.contains(LLAVE) && !depuracion.contains(TOKEN), "{depuracion}");
    }

    #[tokio::test]
    async fn sin_ruta_envia_a_la_raiz() {
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| Ok(Respuesta::json(202, &json!({})))));
        let cfg =
            ConfigCorreo { url: UrlHttps::nueva("CORREO_API_URL", "https://relevo.example.mx").unwrap(), ..config() };
        let http = CorreoHttp::con_transporte(&cfg, transporte.clone());
        assert_eq!(http.enviar(&correo()).await, Ok(None));
        assert_eq!(transporte.recibidas()[0].destino.ruta, "/");
    }

    #[tokio::test]
    async fn lo_transitorio_se_reintenta_y_lo_definitivo_no() {
        let casos: [(u16, &str, bool); 6] = [
            (429, "rate_limit_exceeded", true),
            (500, "application_error", true),
            (503, "", true),
            (401, "missing_api_key", false),
            (403, "invalid_api_key", false),
            (422, "validation_error", false),
        ];
        for (estado, nombre, transitorio) in casos {
            let transporte = Arc::new(TransporteEnMemoria::nuevo(move |_| {
                Ok(Respuesta::json(
                    estado,
                    &json!({ "statusCode": estado, "name": nombre, "message": "rosa@example.mx no es válido" }),
                ))
            }));
            let http = CorreoHttp::con_transporte(&config(), transporte);
            let e = http.enviar(&correo()).await.unwrap_err();
            assert_eq!(matches!(e, ErrorCorreo::Transitorio(_)), transitorio, "{estado}: {e:?}");
            let texto = e.to_string();
            assert!(texto.contains(&estado.to_string()) && !texto.contains("rosa@"), "{texto}");
            if !nombre.is_empty() {
                assert!(texto.contains(nombre), "{texto}");
            }
        }
        for error in [ErrorHttps::NoEnviada("x".into()), ErrorHttps::Tiempo, ErrorHttps::Comunicacion("y".into())] {
            let transporte = Arc::new(TransporteEnMemoria::nuevo(move |_| Err(error.clone())));
            let http = CorreoHttp::con_transporte(&config(), transporte);
            assert!(matches!(http.enviar(&correo()).await, Err(ErrorCorreo::Transitorio(_))));
        }
    }

    /// Dos reintentos sin esperar.
    fn rapido() -> Vec<Duration> {
        vec![Duration::from_millis(1); 2]
    }

    /// Espera (a lo más 5 s) a que el transporte haya recibido `n` peticiones.
    async fn hasta_recibir(transporte: &TransporteEnMemoria, n: usize) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while transporte.recibidas().len() < n {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("el transporte no recibió las peticiones a tiempo");
    }

    #[tokio::test]
    async fn entregar_no_espera_y_reintenta_con_la_misma_clave() {
        let llamadas = Arc::new(AtomicUsize::new(0));
        let l = llamadas.clone();
        let transporte = Arc::new(TransporteEnMemoria::nuevo(move |_| match l.fetch_add(1, Ordering::SeqCst) {
            0 => Err(ErrorHttps::NoEnviada("conexión rechazada".into())),
            1 => Ok(Respuesta::json(500, &json!({ "name": "application_error" }))),
            _ => Ok(Respuesta::json(200, &json!({ "id": "abc" }))),
        }));
        let http = CorreoHttp::con_reintentos(&config(), transporte.clone(), rapido(), 4);
        let c = correo();
        http.entregar(c.clone());
        hasta_recibir(&transporte, 3).await;
        assert!(http.esperar(Duration::from_secs(5)).await);
        let claves: Vec<_> =
            transporte.recibidas().iter().map(|p| p.cabecera("idempotency-key").unwrap().to_owned()).collect();
        assert_eq!(claves, vec![format!("correo-{}", c.id); 3]);

        // Un 422 no se reintenta: una sola petición.
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| Ok(Respuesta::json(422, &json!({})))));
        let http = CorreoHttp::con_reintentos(&config(), transporte.clone(), rapido(), 4);
        http.entregar(correo());
        hasta_recibir(&transporte, 1).await;
        assert!(http.esperar(Duration::from_secs(5)).await);
        assert_eq!(transporte.recibidas().len(), 1);

        // Tres transitorios seguidos: tres intentos y se rinde.
        let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| Err(ErrorHttps::Tiempo)));
        let http = CorreoHttp::con_reintentos(&config(), transporte.clone(), rapido(), 4);
        http.entregar(correo());
        hasta_recibir(&transporte, 3).await;
        assert!(http.esperar(Duration::from_secs(5)).await);
        assert_eq!(transporte.recibidas().len(), 3);
    }

    /// Un proveedor que no contesta hasta que se le avisa.
    struct Retenido {
        recibidas: AtomicUsize,
        soltar: Semaphore,
    }

    impl Transporte for Retenido {
        fn enviar(&self, _: Peticion) -> FuturoHttps<'_, Result<Respuesta, ErrorHttps>> {
            self.recibidas.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                let _soltado = self.soltar.acquire().await;
                Ok(Respuesta::json(200, &json!({ "id": "x" })))
            })
        }
    }

    #[tokio::test]
    async fn los_envios_en_curso_tienen_tope() {
        let retenido = Arc::new(Retenido { recibidas: AtomicUsize::new(0), soltar: Semaphore::new(0) });
        let http = CorreoHttp::con_reintentos(&config(), retenido.clone(), Vec::new(), 2);
        for _ in 0..3 {
            http.entregar(correo());
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while retenido.recibidas.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!http.esperar(Duration::from_millis(50)).await, "dos siguen en curso");
        retenido.soltar.add_permits(10);
        assert!(http.esperar(Duration::from_secs(5)).await);
        assert_eq!(retenido.recibidas.load(Ordering::SeqCst), 2, "el tercero no se envió: no había lugar");
    }

    #[test]
    fn el_simulado_guarda_y_el_no_configurado_no() {
        let correo_app = Correo::simulado();
        assert!(correo_app.operativo() && correo_app.nombre() == "simulado");
        for i in 0..CAPACIDAD + 5 {
            correo_app.restablecimiento(Uuid::nil(), &format!("c{i}@example.mx"), enlace());
        }
        assert_eq!(correo_app.cuantos_para("c0@example.mx"), 0, "solo guarda los últimos {CAPACIDAD}");
        assert_eq!(correo_app.ultimo_para("C104@Example.mx").unwrap().enlace, enlace());

        let sin = Correo::con_proveedor(Arc::new(CorreoNoConfigurado));
        assert!(!sin.operativo() && sin.nombre() == "no_configurado");
        sin.restablecimiento(Uuid::nil(), "rosa@example.mx", enlace());
        assert!(sin.ultimo_para("rosa@example.mx").is_none());
    }
}
