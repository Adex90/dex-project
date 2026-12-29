//! Un depósito que el cliente no ve (riesgo 46): «me mandaron un SPEI y no
//! aparece».
//!
//! Una aclaración (0025) es de un SPEI que tenemos; de uno que nunca llegó se abre un
//! reclamo ([`super::reclamos`], 0040), que empieza por esta búsqueda.
//! `POST /wealth/spei/missing-deposits` solo busca:
//!
//! - valida lo que el banco de origen da para rastrearlo: la clave de rastreo, la
//!   fecha (no futura, a lo más [`aclaraciones::PLAZO_DIAS`] días), el monto en
//!   centavos y la clave del banco;
//! - lo busca **entre los del propio cliente** (con su rol y RLS). Si está,
//!   devuelve cuál, y sobre él ya se puede abrir una aclaración;
//! - si no, lo dice, sin más: no confirma ni niega que otra cuenta lo haya
//!   recibido ni que esté retenido para revisión (aviso indebido). Que esté
//!   retenido queda en la bitácora del servicio, para el operador;
//! - **no abre un caso** (`case_opened` es siempre `false`). La referencia es la
//!   misma para los mismos datos, así que repetirlo no crea nada: sirve para
//!   encontrarlo en la bitácora.
//!
//! No escribe en la base de datos ni mueve dinero.

use chrono::{Days, NaiveDate};
use rust_decimal::Decimal;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use super::aclaraciones;
use crate::{
    db::{self, Rol},
    error::{AppError, AppResult},
    spei,
};

/// Días entre la fecha que da el cliente y la de operación (fines de semana e inhábiles).
const MARGEN_DIAS: u64 = 5;

#[derive(Debug, Clone)]
pub struct SolicitudDepositoFaltante {
    pub cliente_id: Uuid,
    pub clave_rastreo: String,
    pub enviado_el: NaiveDate,
    pub monto: Decimal,
    pub banco_emisor: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EstadoDeposito {
    /// Está abonado en su cuenta.
    Credited,
    /// Llegó y se devolvió al banco que lo envió.
    Returned,
    /// No está entre los suyos.
    NotFound,
}

/// `MissingDepositResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ResultadoDepositoFaltante {
    pub status: EstadoDeposito,
    /// El SPEI, si está: con él se abre una aclaración.
    pub transfer_id: Option<Uuid>,
    /// Siempre la misma para los mismos datos.
    pub reference: String,
    /// Esto no abre un caso: si no aparece, se abre un reclamo (`/wealth/spei/deposit-claims`).
    pub case_opened: bool,
}

struct Datos {
    clave_rastreo: String,
    monto: Decimal,
    banco: String,
}

fn validar(s: &SolicitudDepositoFaltante, hoy: NaiveDate) -> AppResult<Datos> {
    let clave_rastreo = s.clave_rastreo.trim().to_ascii_uppercase();
    if clave_rastreo.is_empty() || clave_rastreo.len() > 30 || !clave_rastreo.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err(AppError::validacion("tracking_key: de 1 a 30 letras y números, como la da el banco"));
    }
    let banco = s.banco_emisor.trim().to_owned();
    if banco.len() != 3 || !banco.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AppError::validacion("sender_bank: la clave de 3 dígitos del banco que envió"));
    }
    let monto = s.monto.normalize();
    if monto <= Decimal::ZERO || monto.scale() > 2 || monto >= Decimal::from(1_000_000_000_000_i64) {
        return Err(AppError::validacion("amount: pesos mayores que cero, con a lo más 2 decimales"));
    }
    if s.enviado_el > hoy {
        return Err(AppError::validacion("sent_on: la fecha no puede ser futura"));
    }
    if (hoy - s.enviado_el).num_days() > aclaraciones::PLAZO_DIAS {
        return Err(AppError::negocio(
            "ACLARACION_VENCIDA",
            format!("se puede buscar un depósito de los últimos {} días", aclaraciones::PLAZO_DIAS),
        ));
    }
    Ok(Datos { clave_rastreo, monto, banco })
}

/// La clave de rastreo, el banco y el monto, ya validados (para guardarlos en un reclamo).
pub(super) fn normalizar(s: &SolicitudDepositoFaltante) -> AppResult<(String, String, Decimal)> {
    validar(s, spei::hoy_cdmx()).map(|d| (d.clave_rastreo, d.banco, d.monto))
}

/// `DF-` y 12 dígitos hexadecimales: ni la cuenta ni el monto se leen en ella.
fn referencia(s: &SolicitudDepositoFaltante, d: &Datos) -> String {
    let datos =
        format!("deposito-faltante|{}|{}|{}|{}|{}", s.cliente_id, d.clave_rastreo, s.enviado_el, d.monto, d.banco);
    format!("DF-{}", hex::encode_upper(&Sha256::digest(datos)[..6]))
}

pub async fn buscar(
    pool: &PgPool,
    s: &SolicitudDepositoFaltante,
    sesion_id: Uuid,
) -> AppResult<ResultadoDepositoFaltante> {
    let d = validar(s, spei::hoy_cdmx())?;
    let reference = referencia(s, &d);
    let (desde, hasta) = (s.enviado_el - Days::new(1), s.enviado_el + Days::new(MARGEN_DIAS));
    let mut tx = db::begin_lectura_cliente(pool, s.cliente_id).await?;
    let hallado: Option<(Uuid, String)> = sqlx::query_as(
        "SELECT i.id, i.estado FROM ifpe.spei_inbound i JOIN ifpe.cuentas c ON c.id = i.cuenta_id \
          WHERE c.cliente_id = $1 AND i.clave_rastreo = $2 AND i.monto = $3 \
            AND right(i.institucion_emisora::text, 3) = $4 AND i.fecha_operacion BETWEEN $5 AND $6 \
            AND i.estado IN ('ABONADO', 'DEVUELTO') \
          ORDER BY i.estado, i.recibido_en DESC LIMIT 1",
    )
    .bind(s.cliente_id)
    .bind(&d.clave_rastreo)
    .bind(d.monto)
    .bind(&d.banco)
    .bind(desde)
    .bind(hasta)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let (status, transfer_id) = match hallado {
        Some((id, estado)) if estado == "ABONADO" => (EstadoDeposito::Credited, Some(id)),
        Some((id, _)) => (EstadoDeposito::Returned, Some(id)),
        None => (EstadoDeposito::NotFound, None),
    };
    // Solo para el operador: la respuesta al cliente es la misma.
    let retenido = status == EstadoDeposito::NotFound && esta_retenido(pool, &d.clave_rastreo).await?;
    tracing::info!(
        target: "aclaraciones", cliente_id = %s.cliente_id, %sesion_id, %reference, ?status, retenido,
        "búsqueda de un depósito que el cliente no ve"
    );
    Ok(ResultadoDepositoFaltante { status, transfer_id, reference, case_opened: false })
}

/// ¿Hay una notificación con esa clave en la cola de revisión del operador?
async fn esta_retenido(pool: &PgPool, clave_rastreo: &str) -> AppResult<bool> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let retenido = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM ifpe.v_spei_en_revision WHERE split_part(identidad, ':', 3) = $1)",
    )
    .bind(clave_rastreo)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(retenido)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn hoy() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 23).unwrap()
    }

    fn solicitud() -> SolicitudDepositoFaltante {
        SolicitudDepositoFaltante {
            cliente_id: Uuid::nil(),
            clave_rastreo: " bbva123 ".into(),
            enviado_el: hoy(),
            monto: "1500.50".parse().unwrap(),
            banco_emisor: "012".into(),
        }
    }

    #[test]
    fn valida_lo_que_sirve_para_rastrearlo() {
        assert_eq!(validar(&solicitud(), hoy()).unwrap().clave_rastreo, "BBVA123");
        let s = solicitud;
        for mala in [
            SolicitudDepositoFaltante { clave_rastreo: "".into(), ..s() },
            SolicitudDepositoFaltante { clave_rastreo: "A".repeat(31), ..s() },
            SolicitudDepositoFaltante { clave_rastreo: "ABC-1".into(), ..s() },
            SolicitudDepositoFaltante { clave_rastreo: "AB\u{200B}C".into(), ..s() },
            SolicitudDepositoFaltante { banco_emisor: "40012".into(), ..s() },
            SolicitudDepositoFaltante { banco_emisor: "BBV".into(), ..s() },
            SolicitudDepositoFaltante { monto: Decimal::ZERO, ..s() },
            SolicitudDepositoFaltante { monto: "-1".parse().unwrap(), ..s() },
            SolicitudDepositoFaltante { monto: "1.005".parse().unwrap(), ..s() },
            SolicitudDepositoFaltante { enviado_el: hoy() + Days::new(1), ..s() },
            SolicitudDepositoFaltante { enviado_el: hoy() - Days::new(91), ..s() },
        ] {
            assert!(validar(&mala, hoy()).is_err(), "{mala:?}");
        }
        assert!(validar(&SolicitudDepositoFaltante { enviado_el: hoy() - Days::new(90), ..s() }, hoy()).is_ok());
    }

    #[test]
    fn los_mismos_datos_dan_la_misma_referencia() {
        let r = |s: SolicitudDepositoFaltante| referencia(&s, &validar(&s, hoy()).unwrap());
        let base = r(solicitud());
        assert_eq!(base.len(), 15);
        assert_eq!(
            base,
            r(SolicitudDepositoFaltante {
                clave_rastreo: "BBVA123".into(),
                monto: "1500.500".parse().unwrap(),
                ..solicitud()
            })
        );
        assert_ne!(base, r(SolicitudDepositoFaltante { cliente_id: Uuid::max(), ..solicitud() }));
        assert_ne!(base, r(SolicitudDepositoFaltante { monto: "1500.51".parse().unwrap(), ..solicitud() }));
    }
}
