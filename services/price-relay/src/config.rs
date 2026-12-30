//! La configuración, del entorno (cada secreto también como `NOMBRE_FILE`).

use std::{net::SocketAddr, path::PathBuf, str::FromStr};

use anyhow::{bail, Context};
use rust_decimal::Decimal;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

/// La llave que presenta el backend. Solo se guarda su huella.
#[derive(Clone)]
pub struct ApiKey([u8; 32]);

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(<oculta>)")
    }
}

impl ApiKey {
    /// Las mismas reglas que `ORACULO_PRECIOS_API_KEY` en el backend: de 20 a
    /// 1024 caracteres ASCII visibles, con variedad y sin valores de ejemplo.
    pub fn new(value: &str) -> anyhow::Result<Self> {
        let value = value.trim();
        if !(20..=1024).contains(&value.len()) || !value.bytes().all(|b| b.is_ascii_graphic()) {
            bail!("PRICE_RELAY_API_KEY debe tener de 20 a 1024 caracteres ASCII visibles, sin espacios");
        }
        let lower = value.to_ascii_lowercase();
        if ["change-me", "changeme", "cambiame", "example", "xxxxxxxx"].iter().any(|p| lower.contains(p)) {
            bail!("PRICE_RELAY_API_KEY parece un valor de ejemplo");
        }
        if value.bytes().collect::<std::collections::HashSet<_>>().len() < 10 {
            bail!("PRICE_RELAY_API_KEY tiene muy poca variedad de caracteres");
        }
        Ok(Self(Sha256::digest(value.as_bytes()).into()))
    }

    /// ¿La cabecera `Authorization` trae esta llave? En tiempo constante: se
    /// comparan las huellas, del mismo largo.
    pub fn authorizes(&self, header: Option<&[u8]>) -> bool {
        let Some(token) = header.and_then(|h| h.strip_prefix(b"Bearer ")) else {
            return false;
        };
        let given: [u8; 32] = Sha256::digest(token).into();
        given.ct_eq(&self.0).into()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MockPrices {
    pub xau_usd: Decimal,
    pub usd_mxn: Decimal,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub api_key: ApiKey,
    /// Certificado y llave (PEM). Sin ellos solo escucha en la máquina local,
    /// detrás de quien termine el TLS.
    pub tls: Option<(PathBuf, PathBuf)>,
    pub max_age_seconds: u32,
    /// Peticiones con llave por minuto, en total.
    pub max_per_minute: u32,
    /// `PRICE_RELAY_DEV_MOCK=true`: precios fijos de desarrollo.
    pub mock: Option<MockPrices>,
}

impl Config {
    /// `read` da el valor de una variable (`None`: no está o está vacía).
    pub fn from_vars(read: impl Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        let read = |name: &str| read(name).filter(|v| !v.trim().is_empty());
        let api_key = match (read("PRICE_RELAY_API_KEY"), read("PRICE_RELAY_API_KEY_FILE")) {
            (Some(_), Some(_)) => bail!("define PRICE_RELAY_API_KEY o PRICE_RELAY_API_KEY_FILE, no las dos"),
            (Some(value), None) => Zeroizing::new(value),
            (None, Some(path)) => Zeroizing::new(
                std::fs::read_to_string(path.trim()).context("no se pudo leer PRICE_RELAY_API_KEY_FILE")?,
            ),
            (None, None) => bail!("falta PRICE_RELAY_API_KEY_FILE"),
        };
        let bind: SocketAddr = read("PRICE_RELAY_BIND")
            .unwrap_or_else(|| "127.0.0.1:8090".into())
            .parse()
            .context("PRICE_RELAY_BIND debe ser ip:puerto")?;
        let tls = match (read("PRICE_RELAY_TLS_CERT_FILE"), read("PRICE_RELAY_TLS_KEY_FILE")) {
            (Some(cert), Some(key)) => Some((PathBuf::from(cert), PathBuf::from(key))),
            (None, None) => None,
            _ => bail!("PRICE_RELAY_TLS_CERT_FILE y PRICE_RELAY_TLS_KEY_FILE van juntas"),
        };
        if tls.is_none() && !bind.ip().is_loopback() {
            bail!("sin TLS, PRICE_RELAY_BIND debe ser una dirección local (127.0.0.1)");
        }
        let number = |name: &str, default: u32, range: std::ops::RangeInclusive<u32>| match read(name) {
            None => Ok(default),
            Some(v) => v
                .trim()
                .parse()
                .ok()
                .filter(|n| range.contains(n))
                .with_context(|| format!("{name} debe ser de {} a {}", range.start(), range.end())),
        };
        let max_age_seconds = number("PRICE_RELAY_MAX_AGE_SECONDS", 120, 10..=3600)?;
        // Cada tarea del backend pregunta a lo más cada 5 s: 240 alcanzan para 20.
        let max_per_minute = number("PRICE_RELAY_MAX_PER_MINUTE", 240, 10..=6000)?;
        let mock = match read("PRICE_RELAY_DEV_MOCK").as_deref() {
            None | Some("false") => None,
            Some("true") => {
                if !bind.ip().is_loopback() {
                    bail!("PRICE_RELAY_DEV_MOCK solo escucha en la máquina local");
                }
                // Sin valores por omisión: ningún precio viene con el programa.
                let price = |name: &str| {
                    let value = read(name).with_context(|| format!("falta {name}"))?;
                    Decimal::from_str(value.trim()).with_context(|| format!("{name} no es un decimal"))
                };
                Some(MockPrices {
                    xau_usd: price("PRICE_RELAY_DEV_MOCK_XAU_USD")?,
                    usd_mxn: price("PRICE_RELAY_DEV_MOCK_USD_MXN")?,
                })
            }
            Some(_) => bail!("PRICE_RELAY_DEV_MOCK debe ser true o false"),
        };
        Ok(Self { bind, api_key: ApiKey::new(&api_key)?, tls, max_age_seconds, max_per_minute, mock })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    const KEY: &str = "k3Jx9-Qa7Lm2Zp5Rt8Vw1Yb4";

    fn config(extra: &[(&str, &str)]) -> anyhow::Result<Config> {
        let mut vars: HashMap<&str, &str> = HashMap::from([("PRICE_RELAY_API_KEY", KEY)]);
        vars.extend(extra.iter().copied());
        Config::from_vars(|name| vars.get(name).map(|v| (*v).to_owned()))
    }

    #[test]
    fn by_default_it_listens_locally_with_no_mock() {
        let c = config(&[]).unwrap();
        assert!(c.bind.ip().is_loopback() && c.mock.is_none() && c.tls.is_none());
        assert_eq!((c.max_age_seconds, c.max_per_minute), (120, 240));
    }

    #[test]
    fn the_network_needs_tls_and_the_mock_stays_local_and_without_built_in_prices() {
        assert!(config(&[("PRICE_RELAY_BIND", "0.0.0.0:8090")]).is_err());
        assert!(config(&[("PRICE_RELAY_DEV_MOCK", "true")]).is_err(), "no built-in prices");
        let tls = [("PRICE_RELAY_TLS_CERT_FILE", "c.pem"), ("PRICE_RELAY_TLS_KEY_FILE", "k.pem")];
        assert!(config(&[tls[0], tls[1], ("PRICE_RELAY_BIND", "0.0.0.0:8090")]).is_ok());
        assert!(
            config(&[tls[0], tls[1], ("PRICE_RELAY_BIND", "0.0.0.0:8090"), ("PRICE_RELAY_DEV_MOCK", "true")]).is_err()
        );
        assert!(config(&[tls[0]]).is_err());
        assert!(config(&[("PRICE_RELAY_MAX_AGE_SECONDS", "9")]).is_err());
        assert!(config(&[("PRICE_RELAY_MAX_PER_MINUTE", "0")]).is_err());
    }

    #[test]
    fn only_the_right_bearer_key_passes() {
        let key = ApiKey::new(KEY).unwrap();
        assert!(key.authorizes(Some(format!("Bearer {KEY}").as_bytes())));
        for header in [None, Some(&b"Bearer "[..]), Some(KEY.as_bytes()), Some(&b"Bearer nope"[..])] {
            assert!(!key.authorizes(header));
        }
        assert!(!key.authorizes(Some(format!("Bearer {KEY}x").as_bytes())));
        for weak in ["short", "change-me-change-me-change", "aaaaaaaaaaaaaaaaaaaaaaaa"] {
            assert!(ApiKey::new(weak).is_err(), "{weak}");
        }
    }
}
