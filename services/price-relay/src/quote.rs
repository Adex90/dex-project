//! Revisar una lectura del proveedor, con aritmética decimal exacta. Las
//! reglas son las del backend (`oraculo::interpretar`) y las de la base de
//! datos (migración 0037), para no servir lo que allá se va a rechazar.

use chrono::{DateTime, SecondsFormat, Utc};
use rust_decimal::{Decimal, RoundingStrategy};

use crate::upstream::Reading;

/// Holgura entre relojes: hasta 5 s "del futuro".
pub(crate) const CLOCK_SKEW_SECONDS: i64 = 5;
/// Mientras el último precio publicado tenga menos de esto, un salto de más
/// del 10 % se detiene: la `antiguedad_maxima_seg` por omisión de la base de
/// datos. Después se acepta, para no quedar atorado tras un movimiento real.
pub const JUMP_WINDOW_SECONDS: i64 = 300;

/// 0.5 %: lo que pueden diferir XAU/MXN y XAU/USD × USD/MXN.
const CROSS_TOLERANCE: Decimal = Decimal::from_parts(5, 0, 0, false, 3);
/// 10 %.
const MAX_JUMP: Decimal = Decimal::from_parts(1, 0, 0, false, 1);
/// Gramos de oro fino en una onza troy (31.1034768).
const GRAMS_PER_TROY_OUNCE: Decimal = Decimal::from_parts(311_034_768, 0, 0, false, 7);
/// 10^10: a lo más 10 enteros.
const INTEGER_LIMIT: Decimal = Decimal::from_parts(1_410_065_408, 2, 0, false, 0);
const DECIMALS: u32 = 8;
const MAX_SOURCE: usize = 100;

/// Lo que el relevo publica.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Published {
    pub xau_usd: Decimal,
    pub usd_mxn: Decimal,
    pub xau_mxn: Decimal,
    pub observed_at: DateTime<Utc>,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Rejection {
    #[error("{0}: debe ser positivo, con 10 enteros y 8 decimales como máximo")]
    Value(&'static str),
    #[error("la observación tiene {0} s")]
    Stale(i64),
    #[error("la observación es del futuro ({0} s)")]
    Future(i64),
    #[error("la observación es anterior a la última publicada")]
    OutOfOrder,
    #[error("XAU/MXN no cuadra con XAU/USD × USD/MXN")]
    Cross,
    #[error("{0} saltaría más del 10 % frente al precio vigente")]
    Jump(&'static str),
}

fn check(pair: &'static str, value: Decimal) -> Result<Decimal, Rejection> {
    let value = value.normalize();
    if value <= Decimal::ZERO || value >= INTEGER_LIMIT || value.scale() > DECIMALS {
        return Err(Rejection::Value(pair));
    }
    Ok(value)
}

/// Como `round(x, 4)` de PostgreSQL.
fn round4(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero)
}

fn jumps(before: Decimal, after: Decimal) -> bool {
    (after - before).abs() > before * MAX_JUMP
}

/// La lectura, revisada frente a `now` y al último precio publicado.
pub fn validate(
    reading: Reading,
    now: DateTime<Utc>,
    max_age_seconds: u32,
    previous: Option<&Published>,
) -> Result<Published, Rejection> {
    let xau_usd = check("XAU/USD", reading.xau_usd)?;
    let usd_mxn = check("USD/MXN", reading.usd_mxn)?;
    let age = now.signed_duration_since(reading.observed_at);
    if age < chrono::Duration::seconds(-CLOCK_SKEW_SECONDS) {
        return Err(Rejection::Future(-age.num_seconds()));
    }
    if age > chrono::Duration::seconds(i64::from(max_age_seconds)) {
        return Err(Rejection::Stale(age.num_seconds()));
    }
    let product = xau_usd.checked_mul(usd_mxn).ok_or(Rejection::Value("XAU/MXN"))?;
    let xau_mxn = check("XAU/MXN", product.round_dp_with_strategy(DECIMALS, RoundingStrategy::MidpointNearestEven))?;
    if let Some(reference) = reading.xau_mxn_reference {
        let reference = check("XAU/MXN", reference)?;
        if (reference - xau_mxn).abs() > reference * CROSS_TOLERANCE {
            return Err(Rejection::Cross);
        }
    }
    if let Some(previous) = previous {
        if reading.observed_at < previous.observed_at {
            return Err(Rejection::OutOfOrder);
        }
        // La misma observación: lo ya publicado, sin cambiarle nada.
        if reading.observed_at == previous.observed_at {
            return Ok(previous.clone());
        }
        if now.signed_duration_since(previous.observed_at) <= chrono::Duration::seconds(JUMP_WINDOW_SECONDS) {
            // Como la base de datos: el precio por gramo y el tipo de cambio.
            if jumps(round4(previous.xau_mxn / GRAMS_PER_TROY_OUNCE), round4(xau_mxn / GRAMS_PER_TROY_OUNCE)) {
                return Err(Rejection::Jump("el oro"));
            }
            if jumps(round4(previous.usd_mxn), round4(usd_mxn)) {
                return Err(Rejection::Jump("el dólar"));
            }
        }
    }
    let source = reading.source.chars().filter(|c| !c.is_control()).take(MAX_SOURCE).collect();
    Ok(Published { xau_usd, usd_mxn, xau_mxn, observed_at: reading.observed_at, source })
}

impl Published {
    pub fn to_json(&self) -> String {
        serde_json::json!({
            "source": self.source,
            "observed_at": self.observed_at.to_rfc3339_opts(SecondsFormat::AutoSi, true),
            "quotes": {
                "XAU/USD": self.xau_usd.to_string(),
                "USD/MXN": self.usd_mxn.to_string(),
                "XAU/MXN": self.xau_mxn.to_string(),
            }
        })
        .to_string()
    }
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn now() -> DateTime<Utc> {
        "2026-12-16T17:00:00Z".parse().unwrap()
    }

    fn reading(xau_usd: &str, usd_mxn: &str, seconds_ago: i64) -> Reading {
        Reading {
            xau_usd: d(xau_usd),
            usd_mxn: d(usd_mxn),
            xau_mxn_reference: None,
            observed_at: now() - chrono::Duration::seconds(seconds_ago),
            source: "prueba".into(),
        }
    }

    fn check_one(r: Reading, previous: Option<&Published>) -> Result<Published, Rejection> {
        validate(r, now(), 120, previous)
    }

    #[test]
    fn derives_the_peso_price_exactly() {
        let p = check_one(reading("2650.1250", "18.4512", 1), None).unwrap();
        assert_eq!(p.xau_mxn, d("48897.9864"));
        let p = check_one(reading("1.00000001", "1.00000001", 0), None).unwrap();
        assert_eq!(p.xau_mxn, d("1.00000002"), "8 decimals, half to even");
    }

    #[test]
    fn rejects_values_outside_the_contract() {
        for (xau, usd) in [("0", "18"), ("-1", "18"), ("2650", "0"), ("10000000000", "1"), ("2650.000000001", "18")] {
            assert!(matches!(check_one(reading(xau, usd, 0), None), Err(Rejection::Value(_))), "{xau} {usd}");
        }
        // Cada uno cabe, pero su producto no.
        assert_eq!(check_one(reading("9999999999", "18", 0), None), Err(Rejection::Value("XAU/MXN")));
    }

    #[test]
    fn stale_and_future_observations_are_refused() {
        assert!(check_one(reading("2650", "18", 120), None).is_ok());
        assert_eq!(check_one(reading("2650", "18", 121), None), Err(Rejection::Stale(121)));
        assert!(check_one(reading("2650", "18", -5), None).is_ok());
        assert_eq!(check_one(reading("2650", "18", -6), None), Err(Rejection::Future(6)));
    }

    #[test]
    fn a_reference_quote_must_agree_within_half_a_percent() {
        let mut r = reading("2000", "20", 0);
        r.xau_mxn_reference = Some(d("40200"));
        assert!(check_one(r.clone(), None).is_ok());
        r.xau_mxn_reference = Some(d("40202"));
        assert_eq!(check_one(r, None), Err(Rejection::Cross));
    }

    #[test]
    fn a_jump_over_ten_percent_waits_until_the_last_price_expires() {
        let first = check_one(reading("2000", "20", 60), None).unwrap();
        assert!(check_one(reading("2200", "20", 0), Some(&first)).is_ok(), "exactly 10 %");
        assert_eq!(check_one(reading("2201", "20", 0), Some(&first)), Err(Rejection::Jump("el oro")));
        assert_eq!(check_one(reading("1799", "20", 0), Some(&first)), Err(Rejection::Jump("el oro")));
        assert_eq!(check_one(reading("2000", "22.1", 0), Some(&first)), Err(Rejection::Jump("el oro")));
        // El dólar salta aunque el oro en pesos no.
        assert_eq!(check_one(reading("1700", "23.5", 0), Some(&first)), Err(Rejection::Jump("el dólar")));
        let old = check_one(reading("2000", "20", 0), None).unwrap();
        let later = now() + chrono::Duration::seconds(JUMP_WINDOW_SECONDS + 1);
        let mut moved = reading("2500", "20", 0);
        moved.observed_at = later;
        assert!(validate(moved, later, 120, Some(&old)).is_ok());
    }

    #[test]
    fn older_readings_are_refused_and_the_same_one_is_not_restamped() {
        let first = check_one(reading("2000", "20", 10), None).unwrap();
        assert_eq!(check_one(reading("2000", "20", 11), Some(&first)), Err(Rejection::OutOfOrder));
        assert_eq!(check_one(reading("2001", "20", 10), Some(&first)).unwrap(), first);
    }
}
