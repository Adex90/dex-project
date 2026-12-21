//! La firma `X-Spei-Firma` que el backend exige a cada notificación SPEI.
//!
//! El formato es el de `backend/src/spei/firma.rs`:
//! `t=<unix>,v1=<hex de HMAC-SHA256(secreto, "<t>.<cuerpo crudo>")>`. Aquí se
//! calcula con ring; `tests/relay/paridad.rs` compara cada resultado, byte por
//! byte, con el `firmar` del backend y lo pasa por su `verificar`.

use std::{
    fmt,
    time::{SystemTime, UNIX_EPOCH},
};

use ring::hmac;

/// La cabecera, igual a `firma::CABECERA` del backend.
pub const CABECERA: &str = "x-spei-firma";

/// Firma notificaciones con el secreto que comparte con el backend. ring
/// guarda la clave ya derivada; su `Debug` no la muestra.
#[derive(Clone)]
pub struct Firmante(hmac::Key);

impl fmt::Debug for Firmante {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Firmante(<oculto>)")
    }
}

impl Firmante {
    pub fn nuevo(secreto: &[u8]) -> Self {
        Self(hmac::Key::new(hmac::HMAC_SHA256, secreto))
    }

    /// El valor de la cabecera para un cuerpo, con la marca de tiempo `marca`.
    pub fn firmar(&self, marca: i64, cuerpo: &[u8]) -> String {
        let mut contexto = hmac::Context::with_key(&self.0);
        contexto.update(marca.to_string().as_bytes());
        contexto.update(b".");
        contexto.update(cuerpo);
        let mut cabecera = format!("t={marca},v1=");
        for byte in contexto.sign().as_ref() {
            for medio in [byte >> 4, byte & 0x0f] {
                cabecera.push(char::from_digit(u32::from(medio), 16).expect("de 0 a 15"));
            }
        }
        cabecera
    }
}

/// Segundos desde 1970, la marca de la firma. El backend la rechaza si difiere
/// de su reloj más que su tolerancia (300 s por omisión).
pub fn ahora() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
        // Un reloj anterior a 1970: la firma sale vencida y el backend la rechaza.
        Err(_) => 0,
    }
}
