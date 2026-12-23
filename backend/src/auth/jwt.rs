//! Tokens JWT (HS256) de vida corta.
//!
//! Tres usos, separados por audiencia (`aud`) y, los dos últimos, por una clave
//! derivada distinta (defensa en profundidad: un desafío nunca valida como
//! token de acceso aunque fallara la comprobación de audiencia):
//!
//! - **Acceso** (`aud` = [`AUD_ACCESO`]): autoriza la API. El claim `mfa` dice
//!   si la sesión verificó el segundo factor y `sid`, a qué sesión de
//!   `kyc.sesiones` pertenece (migración 0019; ver [`super::sesiones`]). Vida:
//!   `JWT_TTL_MINUTOS`; el personal interno, como mucho `JWT_TTL_PERSONAL_MINUTOS`.
//! - **Desafío MFA** ([`Desafio::Mfa`]): la contraseña fue correcta y falta el
//!   código TOTP. Solo lo acepta `POST /auth/verify-mfa`. 5 minutos.
//! - **Inscripción** ([`Desafio::Inscripcion`]): personal interno sin segundo
//!   factor todavía. Solo lo aceptan `/auth/mfa/email-code`, `/auth/mfa/setup` y
//!   `/auth/mfa/enable`. 15 minutos.
//!
//! Aparte, [`ClavesJwt::emitir_codigo_correo`] firma lo que ata un código enviado
//! al correo a quien inscribe su primer factor. 10 minutos.

use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use uuid::Uuid;

use crate::{error::AppError, models::kyc::RolUsuario};

pub const EMISOR: &str = "synthetic-capital";
pub const AUD_ACCESO: &str = "synthetic-capital/acceso";
pub const AUD_MFA: &str = "synthetic-capital/mfa";
pub const AUD_INSCRIPCION: &str = "synthetic-capital/mfa-inscripcion";

/// Etiqueta de derivación de la clave de los desafíos (HMAC-SHA256 con `JWT_SECRET`).
const DERIVACION_DESAFIOS: &[u8] = b"synthetic-capital/jwt/desafios/v1";

/// El token que ata un código enviado por correo a quien inscribe su primer
/// factor ([`super::primer_factor`]).
const AUD_CORREO: &str = "synthetic-capital/codigo-correo";
/// Clave del HMAC de esos códigos: distinta de las que firman tokens.
const DERIVACION_CORREO: &[u8] = b"synthetic-capital/codigo-correo/v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: Uuid,
    pub rol: RolUsuario,
    pub iss: String,
    pub aud: String,
    pub iat: i64,
    pub exp: i64,
    pub jti: Uuid,
    /// La sesión verificó el segundo factor (siempre `false` en un desafío).
    pub mfa: bool,
    /// Sesión (`kyc.sesiones.id`) del token de acceso; un desafío no tiene.
    /// Opcional al leer: un token emitido antes de 0019 se decodifica, y la
    /// validación contra la base de datos lo rechaza por no tener sesión.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sid: Option<Uuid>,
}

/// Para quién es un código enviado por correo.
#[derive(Debug, Clone, Copy)]
pub struct DestinoCodigo<'a> {
    pub cliente_id: Uuid,
    /// La sesión que lo pidió; el personal sin segundo factor todavía no tiene.
    pub sesion_id: Option<Uuid>,
    pub email: &'a str,
}

#[derive(Serialize, Deserialize)]
struct ClaimsCorreo {
    sub: Uuid,
    iss: String,
    aud: String,
    iat: i64,
    exp: i64,
    jti: Uuid,
    /// HMAC-SHA256 (hex) del código y su destino: quien tiene el token no lo
    /// puede adivinar sin la clave del servidor.
    mac: String,
}

/// Token parcial: la persona está a medio autenticar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Desafio {
    /// Falta el código TOTP (`POST /auth/verify-mfa`).
    Mfa,
    /// Falta inscribir el segundo factor (`/auth/mfa/setup`, `/auth/mfa/enable`).
    Inscripcion,
}

impl Desafio {
    fn audiencia(self) -> &'static str {
        match self {
            Desafio::Mfa => AUD_MFA,
            Desafio::Inscripcion => AUD_INSCRIPCION,
        }
    }

    fn vida(self) -> Duration {
        match self {
            Desafio::Mfa => Duration::minutes(5),
            Desafio::Inscripcion => Duration::minutes(15),
        }
    }
}

struct Par {
    codificar: EncodingKey,
    decodificar: DecodingKey,
}

impl Par {
    fn de(secreto: &[u8]) -> Self {
        Self { codificar: EncodingKey::from_secret(secreto), decodificar: DecodingKey::from_secret(secreto) }
    }
}

pub struct ClavesJwt {
    acceso: Par,
    desafios: Par,
    /// Clave del HMAC de los códigos enviados por correo.
    correo: Hmac<Sha256>,
    ttl: Duration,
    ttl_personal: Duration,
}

fn validacion(audiencia: &str) -> Validation {
    let mut v = Validation::new(Algorithm::HS256);
    v.set_issuer(&[EMISOR]);
    v.set_audience(&[audiencia]);
    v.set_required_spec_claims(&["exp", "iss", "sub", "aud"]);
    v.leeway = 30;
    v
}

impl ClavesJwt {
    pub fn nuevas(secreto: &str, ttl_minutos: i64, ttl_personal_minutos: i64) -> Self {
        let con_clave =
            |clave: &[u8]| Hmac::<Sha256>::new_from_slice(clave).expect("HMAC acepta claves de cualquier largo");
        let derivar = |etiqueta: &[u8]| con_clave(secreto.as_bytes()).chain_update(etiqueta).finalize().into_bytes();
        Self {
            acceso: Par::de(secreto.as_bytes()),
            desafios: Par::de(&derivar(DERIVACION_DESAFIOS)),
            correo: con_clave(&derivar(DERIVACION_CORREO)),
            ttl: Duration::minutes(ttl_minutos),
            ttl_personal: Duration::minutes(ttl_minutos.min(ttl_personal_minutos)),
        }
    }

    fn mac_de_codigo(&self, d: &DestinoCodigo<'_>, jti: Uuid, codigo: &str) -> Hmac<Sha256> {
        let sesion = d.sesion_id.map(|s| s.to_string()).unwrap_or_default();
        self.correo.clone().chain_update(format!("{}|{sesion}|{jti}|{codigo}|{}", d.cliente_id, d.email))
    }

    /// Token que ata `codigo`, enviado por correo, a su destino.
    pub fn emitir_codigo_correo(
        &self,
        d: &DestinoCodigo<'_>,
        codigo: &str,
    ) -> Result<(String, DateTime<Utc>), AppError> {
        let ahora = Utc::now();
        let expira = ahora + Duration::minutes(super::primer_factor::MINUTOS_VIGENCIA);
        let jti = Uuid::new_v4();
        let claims = ClaimsCorreo {
            sub: d.cliente_id,
            iss: EMISOR.into(),
            aud: AUD_CORREO.into(),
            iat: ahora.timestamp(),
            exp: expira.timestamp(),
            jti,
            mac: hex::encode(self.mac_de_codigo(d, jti, codigo).finalize().into_bytes()),
        };
        let token = encode(&Header::new(Algorithm::HS256), &claims, &self.desafios.codificar)
            .map_err(|e| AppError::Interno(e.into()))?;
        Ok((token, expira))
    }

    /// ¿El código es el que se envió a este destino? Devuelve cuándo (`iat`).
    pub fn validar_codigo_correo(&self, token: &str, d: &DestinoCodigo<'_>, codigo: &str) -> Option<i64> {
        let claims = decode::<ClaimsCorreo>(token, &self.desafios.decodificar, &validacion(AUD_CORREO)).ok()?.claims;
        let mac = hex::decode(&claims.mac).ok()?;
        self.mac_de_codigo(d, claims.jti, codigo).verify_slice(&mac).ok()?;
        (claims.sub == d.cliente_id).then_some(claims.iat)
    }

    /// Vida de una sesión de acceso: el personal interno, la más corta.
    pub fn ttl_de(&self, rol: RolUsuario) -> Duration {
        if rol == RolUsuario::Cliente {
            self.ttl
        } else {
            self.ttl_personal
        }
    }

    /// Token de acceso de la sesión `sid`, emitido ahora. Solo lo llama
    /// [`super::sesiones`], que registra la sesión: un token sin su fila no vale.
    pub fn emitir(
        &self,
        cliente_id: Uuid,
        rol: RolUsuario,
        mfa: bool,
        sid: Uuid,
    ) -> Result<(String, DateTime<Utc>), AppError> {
        self.emitir_desde(cliente_id, rol, mfa, sid, Utc::now().timestamp())
    }

    /// Token de acceso con `iat` dado: tras revocar las sesiones con el reloj de
    /// la base de datos, el nuevo token se emite en ese mismo segundo, así un
    /// desfase de reloj entre servidor y base de datos no lo invalida.
    pub fn emitir_desde(
        &self,
        cliente_id: Uuid,
        rol: RolUsuario,
        mfa: bool,
        sid: Uuid,
        iat: i64,
    ) -> Result<(String, DateTime<Utc>), AppError> {
        let iat = iat.max(Utc::now().timestamp());
        let expira = DateTime::<Utc>::from_timestamp(iat, 0).unwrap_or_else(Utc::now) + self.ttl_de(rol);
        let claims = Claims {
            sub: cliente_id,
            rol,
            iss: EMISOR.into(),
            aud: AUD_ACCESO.into(),
            iat,
            exp: expira.timestamp(),
            jti: Uuid::new_v4(),
            mfa,
            sid: Some(sid),
        };
        firmar(&claims, &self.acceso).map(|t| (t, expira))
    }

    pub fn emitir_desafio(
        &self,
        cliente_id: Uuid,
        rol: RolUsuario,
        desafio: Desafio,
    ) -> Result<(String, DateTime<Utc>), AppError> {
        let ahora = Utc::now();
        let expira = ahora + desafio.vida();
        let claims = Claims {
            sub: cliente_id,
            rol,
            iss: EMISOR.into(),
            aud: desafio.audiencia().into(),
            iat: ahora.timestamp(),
            exp: expira.timestamp(),
            jti: Uuid::new_v4(),
            mfa: false,
            sid: None,
        };
        firmar(&claims, &self.desafios).map(|t| (t, expira))
    }

    /// Token de acceso (firma, emisor, audiencia y vigencia).
    pub fn validar(&self, token: &str) -> Result<Claims, AppError> {
        decode::<Claims>(token, &self.acceso.decodificar, &validacion(AUD_ACCESO))
            .map(|d| d.claims)
            .map_err(|_| AppError::NoAutenticado)
    }

    /// Token parcial del uso indicado.
    pub fn validar_desafio(&self, token: &str, desafio: Desafio) -> Result<Claims, AppError> {
        decode::<Claims>(token, &self.desafios.decodificar, &validacion(desafio.audiencia()))
            .map(|d| d.claims)
            .map_err(|_| AppError::DesafioVencido)
    }
}

fn firmar(claims: &Claims, par: &Par) -> Result<String, AppError> {
    encode(&Header::new(Algorithm::HS256), claims, &par.codificar)
        .map_err(|e| AppError::Interno(anyhow::anyhow!("no se pudo firmar el JWT: {e}")))
}

#[cfg(test)]
mod pruebas {
    use super::*;

    const SECRETO: &str = "secreto-de-pruebas-con-al-menos-32-caracteres";

    #[test]
    fn emite_y_valida() {
        let claves = ClavesJwt::nuevas(SECRETO, 5, 5);
        let id = Uuid::new_v4();
        let sid = Uuid::new_v4();
        let (token, _) = claves.emitir(id, RolUsuario::Cliente, false, sid).unwrap();
        let c = claves.validar(&token).unwrap();
        assert_eq!(c.sub, id);
        assert_eq!(c.rol, RolUsuario::Cliente);
        assert!(!c.mfa);
        assert_eq!(c.sid, Some(sid), "el token lleva su sesión");
        let (token, _) = claves.emitir(id, RolUsuario::Cumplimiento, true, Uuid::new_v4()).unwrap();
        assert!(claves.validar(&token).unwrap().mfa);
    }

    #[test]
    fn rechaza_firma_ajena_y_alg_none() {
        let a = ClavesJwt::nuevas("secreto-a-secreto-a-secreto-a-secreto-a", 5, 5);
        let b = ClavesJwt::nuevas("secreto-b-secreto-b-secreto-b-secreto-b", 5, 5);
        let (token, _) = a.emitir(Uuid::new_v4(), RolUsuario::Operador, true, Uuid::new_v4()).unwrap();
        assert!(b.validar(&token).is_err());
        // Token sin firma (alg=none) con rol OPERADOR.
        let partes: Vec<&str> = token.split('.').collect();
        let sin_firma = format!("eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.{}.", partes[1]);
        assert!(a.validar(&sin_firma).is_err());
    }

    #[test]
    fn rechaza_token_expirado() {
        let claves = ClavesJwt::nuevas(SECRETO, -10, -10);
        let (token, _) = claves.emitir(Uuid::new_v4(), RolUsuario::Cliente, false, Uuid::new_v4()).unwrap();
        assert!(claves.validar(&token).is_err());
    }

    #[test]
    fn un_desafio_nunca_es_un_token_de_acceso_ni_otro_desafio() {
        let claves = ClavesJwt::nuevas(SECRETO, 60, 30);
        let id = Uuid::new_v4();
        let (mfa, _) = claves.emitir_desafio(id, RolUsuario::Cumplimiento, Desafio::Mfa).unwrap();
        let (inscripcion, _) = claves.emitir_desafio(id, RolUsuario::Cumplimiento, Desafio::Inscripcion).unwrap();
        let (acceso, _) = claves.emitir(id, RolUsuario::Cliente, false, Uuid::new_v4()).unwrap();
        assert!(matches!(claves.validar(&mfa), Err(AppError::NoAutenticado)));
        assert!(matches!(claves.validar(&inscripcion), Err(AppError::NoAutenticado)));
        assert!(claves.validar_desafio(&mfa, Desafio::Mfa).is_ok());
        assert!(claves.validar_desafio(&mfa, Desafio::Inscripcion).is_err());
        assert!(claves.validar_desafio(&inscripcion, Desafio::Mfa).is_err());
        assert!(claves.validar_desafio(&acceso, Desafio::Mfa).is_err());
        assert!(claves.validar_desafio(&acceso, Desafio::Inscripcion).is_err());
        // Un desafío no pertenece a ninguna sesión.
        assert_eq!(claves.validar_desafio(&mfa, Desafio::Mfa).unwrap().sid, None);
    }

    #[test]
    fn un_token_anterior_a_las_sesiones_se_lee_sin_sid() {
        // Firmado como antes de 0019 (sin `sid`): se decodifica, y la
        // validación contra la base de datos lo rechaza (ver auth::validar_contra_bd).
        let claves = ClavesJwt::nuevas(SECRETO, 60, 30);
        let ahora = Utc::now().timestamp();
        let viejo = serde_json::json!({
            "sub": Uuid::new_v4(), "rol": "CLIENTE", "iss": EMISOR, "aud": AUD_ACCESO,
            "iat": ahora, "exp": ahora + 600, "jti": Uuid::new_v4(), "mfa": false
        });
        let token = encode(&Header::new(Algorithm::HS256), &viejo, &claves.acceso.codificar).unwrap();
        assert_eq!(claves.validar(&token).unwrap().sid, None);
    }

    #[test]
    fn el_personal_vive_menos() {
        let claves = ClavesJwt::nuevas(SECRETO, 60, 30);
        assert_eq!(claves.ttl_de(RolUsuario::Cliente), Duration::minutes(60));
        for rol in [RolUsuario::Operador, RolUsuario::Auditor, RolUsuario::Cumplimiento] {
            assert_eq!(claves.ttl_de(rol), Duration::minutes(30));
        }
        // Nunca más que la vida general.
        assert_eq!(ClavesJwt::nuevas(SECRETO, 15, 30).ttl_de(RolUsuario::Cumplimiento), Duration::minutes(15));
    }
}
