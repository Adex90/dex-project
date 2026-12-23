//! Códigos de recuperación (migración 0027): ocho códigos de un solo uso para
//! cuando la persona no tiene a la mano su llave de acceso ni su app
//! autenticadora.
//!
//! - Se generan de ocho en ocho con la verificación reforzada abierta
//!   (`POST /auth/recovery-codes/generate`) y se muestran **una sola vez**: la
//!   base de datos guarda solo el SHA-256 de cada uno. Una generación nueva
//!   reemplaza a la anterior y sus códigos dejan de valer.
//! - Cada código tiene 16 caracteres del alfabeto base32 de Crockford (80
//!   bits) y se muestra en cuatro grupos (`7K3M-Q9XA-2B8C-PD4F`). Al teclearlo
//!   se toleran minúsculas, espacios y guiones, y las letras que se confunden
//!   (I y L valen 1; O vale 0).
//! - Sirven en el segundo paso del inicio de sesión (en lugar del código TOTP,
//!   [`super::mfa::verificar_inicio`]) y en la verificación reforzada (en
//!   lugar de la llave de acceso o del código TOTP, [`super::step_up`]). Un
//!   código incorrecto cuenta en el mismo cupo que las contraseñas (5 fallos
//!   bloquean la cuenta 15 minutos); uno correcto queda usado con la sesión que
//!   abrió o verificó, y la base de datos deja CODIGO_RECUPERACION_USADO en la
//!   bitácora con los que quedan.
//! - Son de los clientes: el personal interno entra con su TOTP obligatorio.

use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use super::{sesiones::Origen, step_up, Usuario};
use crate::{
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    state::AppState,
};

/// Base32 de Crockford: sin I, L, O ni U.
const ALFABETO: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Caracteres de un código (16 × 5 = 80 bits).
pub const CARACTERES: usize = 16;
/// Códigos por generación (`kyc.codigos_por_lote()`).
pub const POR_GENERACION: usize = 8;
/// Lo que se acepta teclear (con espacios y guiones de sobra).
const MAX_TECLEADO: usize = 64;

/// Un código nuevo, sin guiones.
pub fn generar() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes[6..]);
    en_base32(u128::from_be_bytes(bytes), CARACTERES)
}

/// Los últimos `5 * caracteres` bits de `n`.
pub(crate) fn en_base32(n: u128, caracteres: usize) -> String {
    (0..caracteres).map(|i| char::from(ALFABETO[((n >> (5 * (caracteres - 1 - i))) & 31) as usize])).collect()
}

/// `7K3MQ9XA2B8CPD4F` → `7K3M-Q9XA-2B8C-PD4F`.
pub fn mostrar(codigo: &str) -> String {
    codigo.as_bytes().chunks(4).map(|g| String::from_utf8_lossy(g).into_owned()).collect::<Vec<_>>().join("-")
}

/// El código tal como lo teclea la persona, en su forma canónica.
pub fn normalizar(tecleado: &str) -> Option<String> {
    normalizar_de(tecleado, CARACTERES)
}

/// Como [`normalizar`], para un código de `caracteres`.
pub(crate) fn normalizar_de(tecleado: &str, caracteres: usize) -> Option<String> {
    if tecleado.len() > MAX_TECLEADO {
        return None;
    }
    let mut codigo = String::with_capacity(caracteres);
    for c in tecleado.chars() {
        if c.is_whitespace() || c == '-' {
            continue;
        }
        let c = match c.to_ascii_uppercase() {
            'I' | 'L' => '1',
            'O' => '0',
            otro => otro,
        };
        if !c.is_ascii() || !ALFABETO.contains(&(c as u8)) {
            return None;
        }
        codigo.push(c);
    }
    (codigo.len() == caracteres).then_some(codigo)
}

/// Lo que guarda la base de datos: SHA-256 con un prefijo de dominio. Un
/// código de 80 bits aleatorios no se adivina por fuerza bruta (no hace falta
/// un hash lento como el de las contraseñas).
pub fn hash(codigo: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"synthetic-capital/recuperacion/v1\0");
    h.update(codigo.as_bytes());
    h.finalize().into()
}

/// `GET /auth/recovery-codes`: si hay una generación vigente y cuántos le quedan.
#[derive(Debug, Clone, Serialize)]
pub struct EstadoCodigos {
    /// Los de una generación (8).
    pub total: usize,
    /// Los que siguen sin usar (0 sin generación).
    #[serde(rename = "remaining")]
    pub restantes: i64,
    #[serde(rename = "generated_at")]
    pub generados_en: Option<DateTime<Utc>>,
}

/// `POST /auth/recovery-codes/generate`: los códigos nuevos, que no se
/// vuelven a mostrar.
#[derive(Debug, Clone, Serialize)]
pub struct CodigosNuevos {
    #[serde(rename = "codes")]
    pub codigos: Vec<String>,
    pub total: usize,
    #[serde(rename = "remaining")]
    pub restantes: i64,
    #[serde(rename = "generated_at")]
    pub generados_en: DateTime<Utc>,
}

/// La generación vigente de quien pregunta (lectura con su rol y RLS).
pub async fn estado(pool: &PgPool, u: &Usuario) -> AppResult<EstadoCodigos> {
    u.exigir_cliente()?;
    let mut tx = db::begin_lectura_cliente(pool, u.cliente_id).await?;
    let fila: Option<(DateTime<Utc>, i64)> = sqlx::query_as(
        "SELECT l.creado_en, count(*) FILTER (WHERE c.usado_en IS NULL) \
         FROM kyc.lotes_recuperacion l JOIN kyc.codigos_recuperacion c ON c.lote_id = l.id \
         WHERE l.cliente_id = $1 AND l.reemplazado_en IS NULL \
         GROUP BY l.id, l.creado_en",
    )
    .bind(u.cliente_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(EstadoCodigos {
        total: POR_GENERACION,
        restantes: fila.as_ref().map_or(0, |f| f.1),
        generados_en: fila.map(|f| f.0),
    })
}

/// Genera ocho códigos nuevos (reemplazan a los anteriores). Pide la ventana
/// de verificación reforzada: la base de datos la vuelve a exigir, y registra
/// CODIGOS_RECUPERACION_GENERADOS con la sesión, la IP y el dispositivo.
///
/// Un código sustituye a una llave o al TOTP: sin ninguno no se generan. Si no,
/// quien solo tiene la contraseña guardaría unos hoy y pasaría con ellos el
/// segundo factor que su dueño active mañana.
pub async fn generar_para(estado: &AppState, u: &Usuario, origen: &Origen) -> AppResult<CodigosNuevos> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    let mut codigos: Vec<String> = Vec::with_capacity(POR_GENERACION);
    while codigos.len() < POR_GENERACION {
        let c = generar();
        if !codigos.contains(&c) {
            codigos.push(c);
        }
    }
    let hashes: Vec<Vec<u8>> = codigos.iter().map(|c| hash(c).to_vec()).collect();
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    if !step_up::factores(&mut tx, u.cliente_id, u.rol).await?.alguno_fuerte() {
        return Err(AppError::negocio(
            "SIN_FACTOR_FUERTE",
            "los códigos sustituyen a una llave de acceso o a tu app autenticadora: agrega una primero",
        ));
    }
    let (lote, generados_en): (Uuid, DateTime<Utc>) = sqlx::query_as(
        "INSERT INTO kyc.lotes_recuperacion (cliente_id, sesion_id, ip, dispositivo) \
         VALUES ($1, $2, $3::inet, $4) RETURNING id, creado_en",
    )
    .bind(u.cliente_id)
    .bind(u.sesion_id)
    .bind(origen.ip.map(|ip| ip.to_string()))
    .bind(&origen.dispositivo)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO kyc.codigos_recuperacion (lote_id, cliente_id, hash) SELECT $1, $2, h FROM unnest($3::bytea[]) h",
    )
    .bind(lote)
    .bind(u.cliente_id)
    .bind(&hashes)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!(target: "auth", cliente_id = %u.cliente_id, sid = %u.sesion_id, "códigos de recuperación generados");
    Ok(CodigosNuevos {
        codigos: codigos.iter().map(|c| mostrar(c)).collect(),
        total: POR_GENERACION,
        restantes: POR_GENERACION as i64,
        generados_en,
    })
}

/// Retira los códigos vigentes al inscribir el primer factor fuerte: se
/// generaron con la contraseña y no pueden valer por él.
pub(crate) async fn retirar_vigentes(tx: &mut Tx, cliente_id: Uuid) -> AppResult<()> {
    sqlx::query(
        "UPDATE kyc.lotes_recuperacion SET reemplazado_en = now() WHERE cliente_id = $1 AND reemplazado_en IS NULL",
    )
    .bind(cliente_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// El código vigente y sin usar de la persona con ese texto (ya
/// normalizado), bloqueado hasta el final de la transacción (rol sc_auth).
pub(crate) async fn buscar(tx: &mut Tx, cliente_id: Uuid, codigo: &str) -> AppResult<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT c.id FROM kyc.codigos_recuperacion c JOIN kyc.lotes_recuperacion l ON l.id = c.lote_id \
         WHERE c.cliente_id = $1 AND c.hash = $2 AND c.usado_en IS NULL AND l.reemplazado_en IS NULL \
         FOR UPDATE OF c",
    )
    .bind(cliente_id)
    .bind(&hash(codigo)[..])
    .fetch_optional(&mut **tx)
    .await?)
}

/// Marca usado el código `id` de la persona en la sesión que abrió o
/// verificó (la fecha y el evento los pone la base de datos). Devuelve
/// cuántos quedan.
pub(crate) async fn marcar_usado(
    tx: &mut Tx,
    id: Uuid,
    cliente_id: Uuid,
    sesion_id: Uuid,
    origen: &Origen,
) -> AppResult<i64> {
    let n = sqlx::query(
        "UPDATE kyc.codigos_recuperacion SET usado_en = now(), usado_sesion_id = $2, usado_ip = $3::inet, \
           usado_dispositivo = $4 \
         WHERE id = $1 AND cliente_id = $5 AND usado_en IS NULL",
    )
    .bind(id)
    .bind(sesion_id)
    .bind(origen.ip.map(|ip| ip.to_string()))
    .bind(&origen.dispositivo)
    .bind(cliente_id)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if n != 1 {
        return Err(AppError::Integridad(format!("el código de recuperación {id} ya estaba usado")));
    }
    restantes(tx, cliente_id).await
}

/// Los códigos sin usar de la generación vigente de la persona (rol sc_auth).
pub(crate) async fn restantes(tx: &mut Tx, cliente_id: Uuid) -> AppResult<i64> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM kyc.codigos_recuperacion c JOIN kyc.lotes_recuperacion l ON l.id = c.lote_id \
         WHERE l.cliente_id = $1 AND l.reemplazado_en IS NULL AND c.usado_en IS NULL",
    )
    .bind(cliente_id)
    .fetch_one(&mut **tx)
    .await?)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn un_codigo_tiene_16_caracteres_de_crockford_y_se_muestra_en_cuatro_grupos() {
        let c = generar();
        assert_eq!(c.len(), CARACTERES);
        assert!(c.bytes().all(|b| ALFABETO.contains(&b)), "{c}");
        let visto = mostrar(&c);
        assert_eq!(visto.len(), 19);
        assert_eq!(visto.matches('-').count(), 3);
        assert_eq!(normalizar(&visto).as_deref(), Some(c.as_str()));
        // 1000 códigos: ninguno repetido (80 bits).
        let muchos: std::collections::HashSet<String> = (0..1000).map(|_| generar()).collect();
        assert_eq!(muchos.len(), 1000);
    }

    #[test]
    fn al_teclearlo_tolera_minusculas_espacios_y_letras_confundibles() {
        assert_eq!(normalizar("7k3m-q9xa 2b8c-pd4f").as_deref(), Some("7K3MQ9XA2B8CPD4F"));
        assert_eq!(normalizar(" 7K3M Q9XA 2B8C PD4F ").as_deref(), Some("7K3MQ9XA2B8CPD4F"));
        assert_eq!(normalizar("IL0O-0000-0000-0000").as_deref(), Some("1100000000000000"));
        assert_eq!(normalizar("7K3M-Q9XA-2B8C-PD4"), None, "15 caracteres");
        assert_eq!(normalizar("7K3M-Q9XA-2B8C-PD4FF"), None, "17 caracteres");
        assert_eq!(normalizar("7K3M-Q9XA-2B8C-PD4U"), None, "U no está en el alfabeto");
        assert_eq!(normalizar("7K3M-Q9XA-2B8C-PD4\u{00d1}"), None);
        assert_eq!(normalizar(&format!("{}7K3MQ9XA2B8CPD4F", " ".repeat(60))), None, "demasiado largo");
    }

    #[test]
    fn el_hash_no_es_el_sha256_del_codigo_a_secas() {
        let c = "7K3MQ9XA2B8CPD4F";
        assert_ne!(hash(c).to_vec(), Sha256::digest(c.as_bytes()).to_vec());
        assert_eq!(hash(c), hash(&normalizar("7k3m-q9xa-2b8c-pd4f").unwrap()));
        assert_ne!(hash(c), hash("7K3MQ9XA2B8CPD4G"));
    }
}
