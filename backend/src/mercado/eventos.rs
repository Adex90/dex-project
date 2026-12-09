//! El calendario de eventos corporativos (roadmap 12, migración 0031):
//! `GET /api/v1/market/corporate-events?scope=ALL|MY_PORTFOLIO`.
//!
//! Dos fuentes, en orden cronológico, de hoy (Ciudad de México) a
//! [`HORIZONTE_DIAS`]:
//!
//! - el catálogo `mercado.eventos_corporativos`: dividendos, reportes
//!   trimestrales, vencimientos y cortes de cupón de los activos que hoy se
//!   ofrecen (fuera de MODO_DEMO, los de precio real, como el catálogo del
//!   explorador), cada uno marcado si el cliente lo tiene o lo sigue;
//! - los vencimientos de las inversiones a plazo del propio cliente
//!   (`sofom.contratos_mutuo` VIGENTE), proyectados de sus contratos: la
//!   fecha de su contrato, su tasa y lo que le regresa (principal más interés
//!   ACT/360 menos el ISR que se retendrá, LISR art. 54, como lo pagará la
//!   liquidación).
//!
//! `MY_PORTFOLIO` deja los eventos de los activos que el cliente tiene o sigue
//! y sus inversiones a plazo; `ALL`, todo el catálogo y sus inversiones. Se
//! lee como el cliente (`sc_cliente`, RLS): sus posiciones, su lista de
//! seguimiento y sus contratos, nunca los de otro. Un cliente congelado lo ve
//! como cualquiera: no mueve dinero.

use std::collections::HashMap;

use chrono::{DateTime, Duration, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{
    config::Config,
    db, dinero,
    error::AppResult,
    sofom::{isr, tasas},
    spei,
};

/// Cuántos días hacia adelante muestra el calendario (seis meses).
pub const HORIZONTE_DIAS: i64 = 183;

/// Qué eventos (`?scope=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Alcance {
    /// Todo el catálogo y las inversiones a plazo del cliente.
    #[default]
    #[serde(rename = "ALL")]
    Todo,
    /// Los activos que el cliente tiene o sigue, y sus inversiones a plazo.
    #[serde(rename = "MY_PORTFOLIO")]
    MiPortafolio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum TipoEvento {
    #[serde(rename = "DIVIDEND")]
    Dividendo,
    #[serde(rename = "QUARTERLY_REPORT")]
    ReporteTrimestral,
    #[serde(rename = "MATURITY")]
    Vencimiento,
    #[serde(rename = "COUPON")]
    CorteCupon,
}

impl TipoEvento {
    fn de_bd(tipo: &str) -> Option<Self> {
        Some(match tipo {
            "DIVIDENDO" => TipoEvento::Dividendo,
            "REPORTE_TRIMESTRAL" => TipoEvento::ReporteTrimestral,
            "VENCIMIENTO" => TipoEvento::Vencimiento,
            "CORTE_CUPON" => TipoEvento::CorteCupon,
            _ => return None,
        })
    }
}

/// De dónde sale el evento.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Origen {
    /// El catálogo del mercado.
    #[serde(rename = "market")]
    Mercado,
    /// Una inversión a plazo del cliente.
    #[serde(rename = "fixed_term")]
    Plazo,
}

/// Un evento del calendario (`CorporateEvent`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Evento {
    /// El del catálogo, o `fixed-term-<folio>`.
    pub id: String,
    pub date: NaiveDate,
    #[serde(rename = "type")]
    pub tipo: TipoEvento,
    pub ticker: Option<String>,
    pub asset_name: Option<String>,
    pub title: String,
    pub detail: String,
    /// Rendimiento anual estimado, en por ciento (4 decimales).
    pub estimated_yield_pct: Option<Decimal>,
    /// Un monto estimado en MXN: por título (un dividendo, un cupón) o lo que
    /// regresa una inversión a plazo.
    pub estimated_amount_mxn: Option<Decimal>,
    /// La fecha la fijó el emisor (o el contrato); si no, es estimada.
    pub confirmed: bool,
    pub source: Origen,
    /// El cliente tiene el activo (o es su inversión).
    pub held: bool,
    /// El cliente sigue el activo.
    pub watched: bool,
    pub contract_folio: Option<i64>,
}

/// `GET /api/v1/market/corporate-events` (`CorporateCalendar`).
#[derive(Debug, Clone, Serialize)]
pub struct Calendario {
    pub scope: Alcance,
    pub from: NaiveDate,
    pub until: NaiveDate,
    pub events: Vec<Evento>,
    pub as_of: DateTime<Utc>,
}

#[derive(FromRow)]
struct FilaEvento {
    id: Uuid,
    ticker: String,
    nombre: String,
    tipo: String,
    fecha: NaiveDate,
    titulo: String,
    detalle: String,
    rendimiento_estimado: Option<Decimal>,
    monto_estimado: Option<Decimal>,
    confirmado: bool,
    tenido: bool,
    seguido: bool,
}

#[derive(FromRow)]
struct FilaPlazo {
    id: Uuid,
    folio: i64,
    principal: Decimal,
    tasa_anual: Decimal,
    plazo_dias: i32,
    fecha_vencimiento: NaiveDate,
}

/// Un por ciento a 4 decimales.
fn porcentaje(valor: Decimal) -> Decimal {
    let mut v = valor.round_dp(4);
    v.rescale(4);
    v
}

impl FilaPlazo {
    /// `tramos`: los del ISR del plazo (sin tasa estricta); lo que regresa a la
    /// bóveda es el principal y el interés menos el ISR que se retendrá
    /// (LISR art. 54; migración 0033).
    fn evento(self, tramos: &[isr::Tramo]) -> Evento {
        let tasa = porcentaje(self.tasa_anual * Decimal::ONE_HUNDRED);
        let interes = tasas::interes(self.principal, self.tasa_anual, self.plazo_dias);
        let proyeccion = isr::Proyeccion::de(self.principal, tramos, interes);
        let isr = if interes > Decimal::ZERO { proyeccion.isr } else { Decimal::ZERO };
        let nota = if proyeccion.tasa_publicada { "" } else { " The ISR uses the latest published rate." };
        Evento {
            id: format!("fixed-term-{}", self.folio),
            date: self.fecha_vencimiento,
            tipo: TipoEvento::Vencimiento,
            ticker: None,
            asset_name: None,
            title: format!("Fixed-term #{} matures", self.folio),
            detail: format!(
                "{} days at {}% a year on {} MXN: the principal and {} MXN of interest, less {} MXN of ISR, \
                 return to your vault.{nota}",
                self.plazo_dias,
                tasa.normalize(),
                dinero::con_escala(self.principal).round_dp(2),
                interes.round_dp(2),
                isr.round_dp(2)
            ),
            estimated_yield_pct: Some(tasa),
            estimated_amount_mxn: Some(dinero::con_escala(self.principal + interes - isr)),
            confirmed: true,
            source: Origen::Plazo,
            held: true,
            watched: false,
            contract_folio: Some(self.folio),
        }
    }
}

pub async fn calendario(pool: &PgPool, config: &Config, cliente_id: Uuid, alcance: Alcance) -> AppResult<Calendario> {
    let hoy = spei::hoy_cdmx();
    let hasta = hoy + Duration::days(HORIZONTE_DIAS);
    let mut tx = db::begin_lectura_instantanea_cliente(pool, cliente_id).await?;
    let as_of: DateTime<Utc> = sqlx::query_scalar("SELECT now()").fetch_one(&mut *tx).await?;
    let filas: Vec<FilaEvento> = sqlx::query_as(
        "SELECT e.id, e.ticker, a.nombre, e.tipo, e.fecha, e.titulo, e.detalle, e.rendimiento_estimado, \
                e.monto_estimado, e.confirmado, \
                EXISTS (SELECT 1 FROM mercado.posiciones p \
                         WHERE p.cliente_id = $1 AND p.ticker = e.ticker AND p.cantidad > 0) AS tenido, \
                EXISTS (SELECT 1 FROM mercado.watchlist w WHERE w.cliente_id = $1 AND w.ticker = e.ticker) AS seguido \
           FROM mercado.eventos_corporativos e JOIN mercado.activos a ON a.ticker = e.ticker \
          WHERE e.fecha BETWEEN $2 AND $3 AND (a.fuente_precio <> 'SIMULADO' OR $4) \
          ORDER BY e.fecha, e.ticker COLLATE \"C\", e.tipo",
    )
    .bind(cliente_id)
    .bind(hoy)
    .bind(hasta)
    .bind(config.modo_demo)
    .fetch_all(&mut *tx)
    .await?;
    let plazos: Vec<FilaPlazo> = sqlx::query_as(
        "SELECT id, folio, principal, tasa_anual, plazo_dias, fecha_vencimiento FROM sofom.contratos_mutuo \
          WHERE cliente_id = $1 AND estado = 'VIGENTE' AND fecha_vencimiento BETWEEN $2 AND $3 \
          ORDER BY fecha_vencimiento, folio",
    )
    .bind(cliente_id)
    .bind(hoy)
    .bind(hasta)
    .fetch_all(&mut *tx)
    .await?;
    let ids: Vec<Uuid> = plazos.iter().map(|p| p.id).collect();
    let tramos: HashMap<Uuid, Vec<isr::Tramo>> = isr::tramos_de_contratos(&mut tx, &ids).await?.into_iter().collect();
    tx.commit().await?;

    let mut events: Vec<Evento> = filas
        .into_iter()
        .filter(|f| alcance == Alcance::Todo || f.tenido || f.seguido)
        .filter_map(|f| {
            // Un tipo que la API no conoce no se inventa: no se muestra.
            let Some(tipo) = TipoEvento::de_bd(&f.tipo) else {
                tracing::error!(tipo = %f.tipo, "evento corporativo de un tipo que la API no conoce");
                return None;
            };
            Some(Evento {
                id: f.id.to_string(),
                date: f.fecha,
                tipo,
                ticker: Some(f.ticker),
                asset_name: Some(f.nombre),
                title: f.titulo,
                detail: f.detalle,
                estimated_yield_pct: f.rendimiento_estimado.map(porcentaje),
                estimated_amount_mxn: f.monto_estimado.map(dinero::con_escala),
                confirmed: f.confirmado,
                source: Origen::Mercado,
                held: f.tenido,
                watched: f.seguido,
                contract_folio: None,
            })
        })
        .collect();
    events.extend(plazos.into_iter().map(|p| {
        let t = tramos.get(&p.id).cloned().unwrap_or_default();
        p.evento(&t)
    }));
    // Cronológico; el mismo día, primero lo del cliente y después por activo.
    events.sort_by(|a, b| {
        (a.date, a.source != Origen::Plazo, a.ticker.as_deref(), a.contract_folio).cmp(&(
            b.date,
            b.source != Origen::Plazo,
            b.ticker.as_deref(),
            b.contract_folio,
        ))
    });
    Ok(Calendario { scope: alcance, from: hoy, until: hasta, events, as_of })
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use super::*;

    #[test]
    fn el_vencimiento_de_una_inversion_a_plazo() {
        let e = FilaPlazo {
            id: Uuid::nil(),
            folio: 12,
            principal: Decimal::from(5000),
            tasa_anual: Decimal::from_str("0.045000").unwrap(),
            plazo_dias: 28,
            fecha_vencimiento: NaiveDate::from_ymd_opt(2026, 12, 30).unwrap(),
        }
        .evento(&[isr::Tramo {
            ejercicio: 2026,
            dias: 28,
            tasa: Decimal::from_str("0.9000").unwrap(),
            publicada: true,
        }]);
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["id"], "fixed-term-12");
        assert_eq!(v["type"], "MATURITY");
        assert_eq!(v["source"], "fixed_term");
        assert_eq!(v["title"], "Fixed-term #12 matures");
        // 5 000 × 4.5 % × 28 / 360 = 17.50; ISR: 5 000 × 0.90 % × 28 / 365 = 3.45205479.
        assert_eq!(
            v["detail"],
            "28 days at 4.5% a year on 5000.00 MXN: the principal and 17.50 MXN of interest, less 3.45 MXN of ISR, \
             return to your vault."
        );
        assert_eq!(v["estimated_yield_pct"], "4.5000");
        assert_eq!(v["estimated_amount_mxn"], "5014.04794521");
        assert_eq!((v["confirmed"].as_bool(), v["held"].as_bool()), (Some(true), Some(true)));
        assert_eq!(v["ticker"], serde_json::Value::Null);
    }

    #[test]
    fn los_tipos_de_la_base_de_datos_y_ninguno_inventado() {
        for (bd, api) in [
            ("DIVIDENDO", "DIVIDEND"),
            ("REPORTE_TRIMESTRAL", "QUARTERLY_REPORT"),
            ("VENCIMIENTO", "MATURITY"),
            ("CORTE_CUPON", "COUPON"),
        ] {
            assert_eq!(serde_json::to_value(TipoEvento::de_bd(bd).unwrap()).unwrap(), api);
        }
        assert_eq!(TipoEvento::de_bd("SPLIT"), None);
        assert_eq!(serde_json::from_str::<Alcance>("\"MY_PORTFOLIO\"").unwrap(), Alcance::MiPortafolio);
        assert!(serde_json::from_str::<Alcance>("\"mine\"").is_err());
    }
}
