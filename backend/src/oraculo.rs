//! Oráculo de precios (migración 0037): el oro y el dólar de mercado.
//!
//! Sin oráculo, el precio del oro (`ifpe.precios_oro`) y el tipo de cambio
//! (`ifpe.tasas_cambio`) son SIMULADO y solo cotizan con `MODO_DEMO`: fuera de
//! él, cotizar y convertir responden 503 (`ORO_NO_DISPONIBLE`,
//! `FX_NO_DISPONIBLE`). Con `ORACULO_PRECIOS_URL` y
//! `ORACULO_PRECIOS_API_KEY_FILE` (que no van con `MODO_DEMO`),
//! [`OraculoPreciosHttp`] pide cada [`ConfigOraculo::intervalo`] una
//! observación al relevo de precios de la institución, con este contrato
//! propio (el relevo traduce el de su proveedor de datos de mercado; no es el
//! formato de ningún proveedor en particular):
//!
//! ```text
//! GET <ORACULO_PRECIOS_URL>
//! Authorization: Bearer <ORACULO_PRECIOS_API_KEY>
//! Accept: application/json
//!
//! 200 {"source": "relevo-1",
//!      "observed_at": "2026-12-16T17:00:00Z",
//!      "quotes": {"XAU/USD": "2650.1250", "USD/MXN": "18.4512", "XAU/MXN": "48897.79"}}
//! ```
//!
//! XAU/USD y XAU/MXN, por onza troy de oro fino; USD/MXN, pesos por dólar; los
//! tres como texto decimal (sin signo ni exponente, a lo más 8 decimales);
//! `observed_at`, RFC 3339; `source` es opcional (una etiqueta para la
//! bitácora). [`interpretar`] rechaza la observación antes de escribirla si un
//! valor no es positivo, si las tres no cuadran (XAU/MXN ≈ XAU/USD × USD/MXN,
//! al 0.5 %), si es del futuro (más de 5 segundos) o si tiene más de
//! `ORACULO_MAX_ANTIGUEDAD_SEG`. [`publicar`] la escribe como `sc_oraculo` en
//! `ifpe.observaciones_oraculo`: la base de datos la vuelve a validar (también
//! frente a la anterior y contra un salto de más del 10 %), deriva el precio
//! por gramo (÷ 31.1034768) y el tipo de cambio, y los aplica con fuente
//! ORACULO. Dos réplicas que publican la misma observación no la duplican
//! ([`Publicacion::Repetida`]).
//!
//! Cotizar exige un precio del oráculo más joven que la menor de dos
//! antigüedades máximas, `ORACULO_MAX_ANTIGUEDAD_SEG` y la de la base de datos
//! ([`antiguedad_maxima`]): un relevo caído deja de cotizar (503), nunca con un
//! precio viejo. [`vigilar`] lo registra como ERROR (la alerta de frescura) y
//! lo repite cada [`REPETIR_ALERTA`] mientras dure.
//!
//! El `Debug` de la configuración no muestra la llave, y la bitácora nunca
//! lleva el cuerpo de una respuesta.

use std::{fmt, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Deserialize;
use sqlx::PgPool;

use crate::{
    config::Config,
    db::{self, Rol},
    error::{AppError, AppResult},
    https::{ClienteHttps, ErrorHttps, Limites, LlaveApi, Peticion, Transporte, UrlHttps},
};

/// `ORACULO_MAX_ANTIGUEDAD_SEG` por omisión.
pub const MAX_ANTIGUEDAD_PREDETERMINADA: u32 = 120;

/// Cada cuánto se repite la alerta de frescura mientras el precio siga viejo.
pub const REPETIR_ALERTA: Duration = Duration::from_secs(600);

/// Holgura entre relojes: una observación hasta 5 s "del futuro" se acepta.
const HOLGURA_RELOJ_SEG: i64 = 5;

/// Lo que pueden diferir XAU/MXN y XAU/USD × USD/MXN: 0.5 % (lo mismo que la base de datos).
const TOLERANCIA_CRUCE: Decimal = Decimal::from_parts(5, 0, 0, false, 3);

/// La respuesta del relevo cabe de sobra en esto.
const MAX_RESPUESTA: usize = 16 * 1024;

/// `ORACULO_*`: el relevo de precios, todo junto o nada.
#[derive(Clone)]
pub struct ConfigOraculo {
    /// El recurso que devuelve la observación vigente.
    pub url: UrlHttps,
    pub llave_api: LlaveApi,
    /// Lo más vieja que puede ser una observación para publicarse y un precio
    /// del oráculo para cotizar (de 10 a 3600 segundos).
    pub max_antiguedad_seg: u32,
}

impl fmt::Debug for ConfigOraculo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConfigOraculo")
            .field("url", &self.url)
            .field("llave_api", &self.llave_api)
            .field("max_antiguedad_seg", &self.max_antiguedad_seg)
            .finish()
    }
}

impl ConfigOraculo {
    /// Cada cuánto se pide una observación: la cuarta parte de la antigüedad
    /// máxima, entre 5 y 60 segundos.
    pub fn intervalo(&self) -> Duration {
        Duration::from_secs(u64::from((self.max_antiguedad_seg / 4).clamp(5, 60)))
    }
}

/// La antigüedad máxima de un precio del oráculo para cotizar: la de la base
/// de datos o, con `ORACULO_*`, la menor de las dos.
pub fn antiguedad_maxima(base_de_datos_seg: i32, config: &Config) -> i64 {
    let bd = i64::from(base_de_datos_seg);
    config.oraculo.as_ref().map_or(bd, |o| bd.min(i64::from(o.max_antiguedad_seg)))
}

/// Una observación de mercado, ya validada.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observacion {
    pub fuente: String,
    pub observado_en: DateTime<Utc>,
    /// Dólares por onza troy de oro fino.
    pub xau_usd: Decimal,
    /// Pesos por dólar.
    pub usd_mxn: Decimal,
    /// Pesos por onza troy de oro fino.
    pub xau_mxn: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ErrorOraculo {
    #[error("el relevo de precios no respondió: {0}")]
    Transporte(#[from] ErrorHttps),
    #[error("el relevo de precios respondió HTTP {0}")]
    Estado(u16),
    #[error("respuesta inválida del relevo de precios: {0}")]
    Invalida(String),
    #[error("la observación tiene {edad_seg} s (máximo {maximo_seg} s)")]
    Vencida { edad_seg: i64, maximo_seg: u32 },
    #[error("la observación es del futuro ({adelanto_seg} s)")]
    Futura { adelanto_seg: i64 },
    #[error("las cotizaciones no cuadran: XAU/MXN {xau_mxn} frente a XAU/USD × USD/MXN = {cruce}")]
    Incoherente { xau_mxn: Decimal, cruce: Decimal },
}

#[derive(Deserialize)]
struct Respuesta {
    #[serde(default)]
    source: Option<String>,
    observed_at: String,
    quotes: Cotizaciones,
}

#[derive(Deserialize)]
struct Cotizaciones {
    #[serde(rename = "XAU/USD")]
    xau_usd: serde_json::Value,
    #[serde(rename = "USD/MXN")]
    usd_mxn: serde_json::Value,
    #[serde(rename = "XAU/MXN")]
    xau_mxn: serde_json::Value,
}

/// Un valor positivo como texto decimal: hasta 10 enteros y 8 decimales (lo
/// que cabe en `NUMERIC(18,8)`), sin signo ni exponente.
fn decimal(par: &str, valor: &serde_json::Value) -> Result<Decimal, ErrorOraculo> {
    let invalido = || ErrorOraculo::Invalida(format!("{par} debe ser un decimal positivo como texto"));
    let texto = valor.as_str().ok_or_else(invalido)?;
    let (enteros, decimales) = texto.split_once('.').unwrap_or((texto, ""));
    let digitos = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if enteros.is_empty()
        || enteros.len() > 10
        || decimales.len() > 8
        || (texto.contains('.') && decimales.is_empty())
        || !digitos(enteros)
        || !digitos(decimales)
    {
        return Err(invalido());
    }
    let d: Decimal = texto.parse().map_err(|_| invalido())?;
    if d <= Decimal::ZERO {
        return Err(invalido());
    }
    Ok(d)
}

/// La etiqueta de origen para la bitácora: a lo más 100 caracteres, sin
/// caracteres de control (o el servidor del relevo, si no trae una).
fn etiqueta(source: Option<String>, por_omision: &str) -> String {
    let limpia: String = source.unwrap_or_default().chars().filter(|c| !c.is_control()).take(100).collect();
    let limpia = limpia.trim();
    if limpia.is_empty() {
        por_omision.chars().take(100).collect()
    } else {
        limpia.to_owned()
    }
}

/// Valida el cuerpo de una respuesta del relevo frente a `ahora`.
pub fn interpretar(
    cuerpo: &[u8],
    ahora: DateTime<Utc>,
    max_antiguedad_seg: u32,
    fuente_por_omision: &str,
) -> Result<Observacion, ErrorOraculo> {
    let r: Respuesta = serde_json::from_slice(cuerpo)
        // Sin el texto del error: puede citar un valor de la respuesta.
        .map_err(|e| {
            ErrorOraculo::Invalida(format!(
                "JSON inesperado ({:?}, línea {}, columna {})",
                e.classify(),
                e.line(),
                e.column()
            ))
        })?;
    let observado_en = DateTime::parse_from_rfc3339(r.observed_at.trim())
        .map_err(|_| ErrorOraculo::Invalida("observed_at debe ser una fecha RFC 3339".into()))?
        .with_timezone(&Utc);
    let xau_usd = decimal("XAU/USD", &r.quotes.xau_usd)?;
    let usd_mxn = decimal("USD/MXN", &r.quotes.usd_mxn)?;
    let xau_mxn = decimal("XAU/MXN", &r.quotes.xau_mxn)?;
    let edad_seg = ahora.signed_duration_since(observado_en).num_seconds();
    if edad_seg < -HOLGURA_RELOJ_SEG {
        return Err(ErrorOraculo::Futura { adelanto_seg: -edad_seg });
    }
    if edad_seg > i64::from(max_antiguedad_seg) {
        return Err(ErrorOraculo::Vencida { edad_seg, maximo_seg: max_antiguedad_seg });
    }
    let cruce = xau_usd * usd_mxn;
    if (xau_mxn - cruce).abs() > xau_mxn * TOLERANCIA_CRUCE {
        return Err(ErrorOraculo::Incoherente { xau_mxn, cruce: cruce.round_dp(4) });
    }
    Ok(Observacion { fuente: etiqueta(r.source, fuente_por_omision), observado_en, xau_usd, usd_mxn, xau_mxn })
}

/// El relevo de precios por HTTPS (hyper + rustls, [`crate::https`]).
pub struct OraculoPreciosHttp {
    config: ConfigOraculo,
    transporte: Arc<dyn Transporte>,
}

impl fmt::Debug for OraculoPreciosHttp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OraculoPreciosHttp").field("config", &self.config).finish_non_exhaustive()
    }
}

impl OraculoPreciosHttp {
    /// Con las raíces de confianza públicas, sin certificado de cliente.
    pub fn nuevo(config: &ConfigOraculo) -> anyhow::Result<Self> {
        let limites =
            Limites { conexion: Duration::from_secs(5), total: Duration::from_secs(10), max_respuesta: MAX_RESPUESTA };
        Ok(Self::con_transporte(config, Arc::new(ClienteHttps::nuevo(None, limites)?)))
    }

    /// Con otro transporte (pruebas).
    pub fn con_transporte(config: &ConfigOraculo, transporte: Arc<dyn Transporte>) -> Self {
        Self { config: config.clone(), transporte }
    }

    pub fn config(&self) -> &ConfigOraculo {
        &self.config
    }

    /// Pide la observación vigente y la valida.
    pub async fn observar(&self) -> Result<Observacion, ErrorOraculo> {
        let mut destino = self.config.url.destino("");
        if destino.ruta.is_empty() {
            destino.ruta = "/".into();
        }
        let peticion = Peticion::get(destino).con_cabecera("authorization", self.config.llave_api.portador());
        let respuesta = self.transporte.enviar(peticion).await?;
        if !respuesta.exitosa() {
            return Err(ErrorOraculo::Estado(respuesta.estado));
        }
        interpretar(&respuesta.cuerpo, Utc::now(), self.config.max_antiguedad_seg, self.config.url.host())
    }
}

/// Lo que pasó con una observación al publicarla.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Publicacion {
    /// Aplicada: el precio por gramo y el tipo de cambio que derivó la base de datos.
    Nueva { id: i64, precio_gramo: Decimal, tasa_media: Decimal },
    /// Esta observación (o una posterior) ya estaba publicada: otra réplica del backend.
    Repetida,
}

/// Escribe la observación como `sc_oraculo`; la base de datos la valida y la aplica.
pub async fn publicar(pool: &PgPool, o: &Observacion) -> AppResult<Publicacion> {
    let mut tx = db::begin(pool, Rol::Oraculo).await?;
    let fila: Result<(i64, Decimal, Decimal), sqlx::Error> = sqlx::query_as(
        "INSERT INTO ifpe.observaciones_oraculo (fuente, xau_usd, usd_mxn, xau_mxn, observado_en) \
         VALUES ($1, $2, $3, $4, $5) RETURNING id, precio_gramo, tasa_media",
    )
    .bind(&o.fuente)
    .bind(o.xau_usd)
    .bind(o.usd_mxn)
    .bind(o.xau_mxn)
    .bind(o.observado_en)
    .fetch_one(&mut *tx)
    .await;
    match fila {
        Ok((id, precio_gramo, tasa_media)) => {
            tx.commit().await?;
            Ok(Publicacion::Nueva { id, precio_gramo, tasa_media })
        }
        Err(e) => match AppError::from(e) {
            AppError::Conflicto { codigo, .. } if codigo == "ORACULO_REPETIDO" => Ok(Publicacion::Repetida),
            otro => Err(otro),
        },
    }
}

/// Cuántos segundos tienen el precio del oro y el tipo de cambio del oráculo
/// (`None`: no son del oráculo).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frescura {
    pub oro_seg: Option<i64>,
    pub dolar_seg: Option<i64>,
}

impl Frescura {
    /// ¿Alguno no cotiza por viejo (o por no ser del oráculo)?
    pub fn vencida(&self, maximo_seg: i64) -> bool {
        let vieja = |s: Option<i64>| match s {
            Some(s) => s > maximo_seg,
            None => true,
        };
        vieja(self.oro_seg) || vieja(self.dolar_seg)
    }
}

pub async fn frescura(pool: &PgPool) -> AppResult<Frescura> {
    let mut tx = db::begin_lectura(pool, Rol::Oraculo).await?;
    let (oro_seg, dolar_seg): (Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT CASE WHEN p.fuente = 'ORACULO' THEN floor(extract(epoch FROM clock_timestamp() - p.precio_en))::bigint END, \
                CASE WHEN t.fuente = 'ORACULO' THEN floor(extract(epoch FROM clock_timestamp() - t.tasa_en))::bigint END \
         FROM ifpe.precios_oro p, ifpe.tasas_cambio t WHERE p.metal = 'XAU' AND t.moneda = 'USD'",
    )
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Frescura { oro_seg, dolar_seg })
}

/// Una vuelta de la tarea: pide, valida y publica una observación.
pub async fn actualizar(oraculo: &OraculoPreciosHttp, pool: &PgPool) {
    match oraculo.observar().await {
        Ok(o) => match publicar(pool, &o).await {
            Ok(Publicacion::Nueva { id, precio_gramo, tasa_media }) => tracing::debug!(
                target: "oraculo",
                id,
                %precio_gramo,
                %tasa_media,
                fuente = %o.fuente,
                "precio del oráculo aplicado"
            ),
            Ok(Publicacion::Repetida) => {}
            Err(e) => tracing::warn!(
                target: "oraculo",
                codigo = e.codigo(),
                error = %e.detalle(),
                "la base de datos rechazó la observación del oráculo"
            ),
        },
        Err(e) => tracing::warn!(target: "oraculo", error = %e, "no se obtuvo una observación del oráculo"),
    }
}

/// La tarea del oráculo: una observación cada [`ConfigOraculo::intervalo`] y,
/// después de cada una, la alerta de frescura.
pub async fn vigilar(oraculo: Arc<OraculoPreciosHttp>, pool: PgPool) {
    let maximo = i64::from(oraculo.config.max_antiguedad_seg);
    let mut intervalo = tokio::time::interval(oraculo.config.intervalo());
    intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut ultima_alerta: Option<tokio::time::Instant> = None;
    loop {
        intervalo.tick().await;
        actualizar(&oraculo, &pool).await;
        match frescura(&pool).await {
            Ok(f) if f.vencida(maximo) => {
                let repetir = match ultima_alerta {
                    Some(a) => a.elapsed() >= REPETIR_ALERTA,
                    None => true,
                };
                if repetir {
                    tracing::error!(
                        target: "oraculo",
                        oro_seg = ?f.oro_seg,
                        dolar_seg = ?f.dolar_seg,
                        maximo_seg = maximo,
                        "ALERTA: sin precio fresco del oráculo; el oro y el tipo de cambio no cotizan (503) hasta la \
                         próxima observación"
                    );
                    ultima_alerta = Some(tokio::time::Instant::now());
                }
            }
            Ok(_) => {
                if ultima_alerta.take().is_some() {
                    tracing::info!(target: "oraculo", "el precio del oráculo volvió a estar fresco");
                }
            }
            Err(e) => tracing::error!(
                target: "oraculo",
                codigo = e.codigo(),
                error = %e.detalle(),
                "no se pudo revisar la frescura del precio del oráculo"
            ),
        }
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    const AHORA: &str = "2026-12-16T17:00:00Z";

    fn ahora() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(AHORA).unwrap().with_timezone(&Utc)
    }

    fn cuerpo(observado: &str, xau_usd: &str, usd_mxn: &str, xau_mxn: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "source": "relevo-1",
            "observed_at": observado,
            "quotes": { "XAU/USD": xau_usd, "USD/MXN": usd_mxn, "XAU/MXN": xau_mxn },
        }))
        .unwrap()
    }

    #[test]
    fn lee_el_contrato_del_relevo() {
        let o = interpretar(&cuerpo("2026-12-16T16:59:30Z", "2650.1250", "18.4512", "48897.79"), ahora(), 120, "x")
            .unwrap();
        assert_eq!(o.fuente, "relevo-1");
        assert_eq!(o.xau_usd, "2650.1250".parse().unwrap());
        assert_eq!(o.usd_mxn, "18.4512".parse().unwrap());
        assert_eq!(o.xau_mxn, "48897.79".parse().unwrap());
        assert_eq!(o.observado_en.to_rfc3339(), "2026-12-16T16:59:30+00:00");
        // Sin `source`, el servidor del relevo; con caracteres de control, limpia.
        let sin_fuente = serde_json::json!({
            "observed_at": "2026-12-16T17:00:00-06:00",
            "quotes": { "XAU/USD": "2650", "USD/MXN": "18.45", "XAU/MXN": "48892.5" },
        });
        let o = interpretar(
            &serde_json::to_vec(&sin_fuente).unwrap(),
            ahora() + chrono::Duration::hours(6),
            120,
            "precios.example.mx",
        )
        .unwrap();
        assert_eq!(o.fuente, "precios.example.mx");
        let sucia = serde_json::json!({
            "source": "relevo\n\u{7}-2", "observed_at": AHORA,
            "quotes": { "XAU/USD": "2650", "USD/MXN": "18.45", "XAU/MXN": "48892.5" },
        });
        assert_eq!(interpretar(&serde_json::to_vec(&sucia).unwrap(), ahora(), 120, "x").unwrap().fuente, "relevo-2");
    }

    #[test]
    fn rechaza_lo_viejo_lo_futuro_y_lo_que_no_cuadra() {
        let vieja = interpretar(&cuerpo("2026-12-16T16:57:59Z", "2650", "18.45", "48892.5"), ahora(), 120, "x");
        assert_eq!(vieja, Err(ErrorOraculo::Vencida { edad_seg: 121, maximo_seg: 120 }));
        let futura = interpretar(&cuerpo("2026-12-16T17:00:06Z", "2650", "18.45", "48892.5"), ahora(), 120, "x");
        assert_eq!(futura, Err(ErrorOraculo::Futura { adelanto_seg: 6 }));
        assert!(interpretar(&cuerpo("2026-12-16T17:00:05Z", "2650", "18.45", "48892.5"), ahora(), 120, "x").is_ok());
        // 2650 × 18.45 = 48 892.50: al 0.5 % caben de 48 648.04 a 49 136.96 (sobre XAU/MXN).
        assert!(interpretar(&cuerpo(AHORA, "2650", "18.45", "49130"), ahora(), 120, "x").is_ok());
        assert!(matches!(
            interpretar(&cuerpo(AHORA, "2650", "18.45", "50000"), ahora(), 120, "x"),
            Err(ErrorOraculo::Incoherente { .. })
        ));
    }

    #[test]
    fn rechaza_valores_que_no_son_decimales_positivos() {
        for malo in ["0", "0.0", "-1", "1e3", "1.", ".5", "1,5", " 1", "12345678901", "1.123456789", "NaN", ""] {
            let r = interpretar(&cuerpo(AHORA, malo, "18.45", "48892.5"), ahora(), 120, "x");
            assert!(matches!(r, Err(ErrorOraculo::Invalida(_))), "{malo:?}: {r:?}");
        }
        let numero = serde_json::json!({
            "observed_at": AHORA, "quotes": { "XAU/USD": 2650, "USD/MXN": "18.45", "XAU/MXN": "48892.5" },
        });
        assert!(matches!(
            interpretar(&serde_json::to_vec(&numero).unwrap(), ahora(), 120, "x"),
            Err(ErrorOraculo::Invalida(_))
        ));
        for malo in [&b"no es json"[..], br#"{"observed_at": "ayer", "quotes": {}}"#, br#"{"quotes": {}}"#] {
            assert!(matches!(interpretar(malo, ahora(), 120, "x"), Err(ErrorOraculo::Invalida(_))));
        }
        let sin_fecha = cuerpo("16/12/2026", "2650", "18.45", "48892.5");
        assert!(matches!(interpretar(&sin_fecha, ahora(), 120, "x"), Err(ErrorOraculo::Invalida(_))));
    }

    #[test]
    fn el_intervalo_sale_de_la_antiguedad_maxima() {
        let config = |max| ConfigOraculo {
            url: UrlHttps::nueva("ORACULO_PRECIOS_URL", "https://precios.example.mx/v1/actual").unwrap(),
            llave_api: LlaveApi::nueva("ORACULO_PRECIOS_API_KEY", "llave-de-pruebas-K7q2Wm9xT4vB8nR3").unwrap(),
            max_antiguedad_seg: max,
        };
        assert_eq!(config(10).intervalo(), Duration::from_secs(5));
        assert_eq!(config(120).intervalo(), Duration::from_secs(30));
        assert_eq!(config(3600).intervalo(), Duration::from_secs(60));
        let depurado = format!("{:?}", config(120));
        assert!(!depurado.contains("K7q2Wm9x") && depurado.contains("<oculta>"), "{depurado}");
        assert!(!Frescura { oro_seg: Some(30), dolar_seg: Some(30) }.vencida(120));
        assert!(Frescura { oro_seg: Some(121), dolar_seg: Some(30) }.vencida(120));
        assert!(Frescura { oro_seg: None, dolar_seg: Some(30) }.vencida(120));
    }
}
