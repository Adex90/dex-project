//! Lo que escribe el personal y lee el cliente (riesgo 44, migración 0040): la nota de
//! una aclaración SPEI o de un reclamo de depósito.
//!
//! - **De una plantilla** que aprobó un oficial de cumplimiento
//!   (`ifpe.plantillas_nota`): se usa tal cual y el caso cambia en ese momento.
//! - **De texto libre**: el caso no cambia. La nota queda por aprobar
//!   (`ifpe.notas_por_aprobar`) y el cliente no la ve hasta que **otro** operador la
//!   aprueba; aprobarla cambia el caso en la misma transacción.
//!
//! La base de datos lo exige por sí sola (`ifpe.exigir_nota_aprobada`). Las plantillas
//! nacen vacías: sin ninguna, toda nota pasa por dos personas. Los operadores no saben
//! si un cliente está en revisión, así que la regla es la misma para todos: que una
//! nota necesite una segunda persona no dice nada de él.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::aclaraciones::{es_nota_neutral, MAXIMO_TEXTO};
use crate::{
    auth::Usuario,
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    ledger, texto,
};

// -----------------------------------------------------------------------------
// Las plantillas
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Plantilla {
    pub codigo: String,
    pub texto: String,
    pub aprobada_en: DateTime<Utc>,
}

/// Las vigentes, por código.
pub async fn plantillas(pool: &PgPool) -> AppResult<Vec<Plantilla>> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let filas = sqlx::query_as(
        "SELECT codigo, texto, aprobada_en FROM ifpe.plantillas_nota WHERE retirada_en IS NULL ORDER BY codigo",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}

/// `POST /aml/notas/plantillas`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlantillaNueva {
    /// De 3 a 40 letras mayúsculas y guiones bajos.
    pub codigo: String,
    pub texto: String,
}

/// La aprueba un oficial de cumplimiento.
pub async fn aprobar_plantilla(pool: &PgPool, u: &Usuario, p: &PlantillaNueva) -> AppResult<Vec<Plantilla>> {
    let codigo = p.codigo.trim();
    if !(3..=40).contains(&codigo.len()) || !codigo.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') {
        return Err(AppError::validacion("codigo: de 3 a 40 letras mayúsculas y guiones bajos"));
    }
    let texto = validar(pool, &p.texto).await?;
    let mut tx = db::begin(pool, Rol::Spei).await?;
    sqlx::query("SELECT ifpe.aprobar_plantilla_nota($1, $2, $3, $4)")
        .bind(codigo)
        .bind(&texto)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    plantillas(pool).await
}

pub async fn retirar_plantilla(pool: &PgPool, u: &Usuario, codigo: &str) -> AppResult<Vec<Plantilla>> {
    let mut tx = db::begin(pool, Rol::Spei).await?;
    sqlx::query("SELECT ifpe.retirar_plantilla_nota($1, $2, $3)")
        .bind(codigo)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    plantillas(pool).await
}

// -----------------------------------------------------------------------------
// La nota de un caso
// -----------------------------------------------------------------------------

/// La nota limpia y neutral: el mismo filtro para una plantilla y para un texto libre.
async fn validar(pool: &PgPool, nota: &str) -> AppResult<String> {
    let nota =
        texto::nota_para_cliente("la nota para el cliente", nota, 10, MAXIMO_TEXTO).map_err(AppError::validacion)?;
    if !es_nota_neutral(pool, &nota).await? {
        return Err(AppError::negocio(
            "ACLARACION_NOTA",
            "la nota la lee el cliente: no puede nombrar revisiones internas; usa una redacción neutral",
        ));
    }
    Ok(nota)
}

/// De dónde sale la nota de un cambio.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Nota {
    Ninguna,
    /// El código y el texto de una plantilla vigente.
    Plantilla {
        codigo: String,
        texto: String,
    },
    /// Texto libre: la aprueba otro operador.
    Libre(String),
}

impl Nota {
    /// De lo que manda la consola: una plantilla o un texto, no los dos.
    pub async fn leer(pool: &PgPool, plantilla: Option<&str>, nota: Option<&str>) -> AppResult<Self> {
        let no_vacio = |t: Option<&str>| t.map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned);
        match (no_vacio(plantilla), no_vacio(nota)) {
            (None, None) => Ok(Nota::Ninguna),
            (Some(_), Some(_)) => Err(AppError::validacion("envía una plantilla o una nota, no las dos")),
            (None, Some(nota)) => Ok(Nota::Libre(validar(pool, &nota).await?)),
            (Some(codigo), None) => match plantillas(pool).await?.into_iter().find(|p| p.codigo == codigo) {
                Some(p) => Ok(Nota::Plantilla { codigo: p.codigo, texto: p.texto }),
                None => Err(AppError::no_encontrado("no hay una plantilla vigente con ese código")),
            },
        }
    }
}

/// El caso al que va una nota.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Caso {
    Aclaracion(Uuid),
    Reclamo(Uuid),
}

/// Una nota por aprobar, en la consola.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct NotaPorAprobar {
    pub id: Uuid,
    pub aclaracion_id: Option<Uuid>,
    pub reclamo_id: Option<Uuid>,
    /// El folio del caso.
    pub numero: i32,
    pub estado_final: String,
    pub nota: String,
    pub huella: String,
    pub propuesta_por: String,
    pub propuesta_en: DateTime<Utc>,
    /// Es de otro operador: el que pregunta puede aprobarla.
    pub puede_aprobar: bool,
}

const POR_APROBAR: &str = "\
    SELECT n.id, n.aclaracion_id, n.reclamo_id, coalesce(a.numero, r.numero) AS numero, n.estado_final, n.nota, \
           n.huella::text AS huella, p.email AS propuesta_por, n.propuesta_en, n.propuesta_por <> $1 AS puede_aprobar \
      FROM ifpe.notas_por_aprobar n JOIN kyc.clientes p ON p.id = n.propuesta_por \
      LEFT JOIN ifpe.aclaraciones_spei a ON a.id = n.aclaracion_id \
      LEFT JOIN ifpe.reclamos_deposito r ON r.id = n.reclamo_id \
     WHERE n.decidida_por IS NULL";

/// Las que esperan a un segundo operador, la más antigua primero.
pub async fn por_aprobar(pool: &PgPool, operador_id: Uuid) -> AppResult<Vec<NotaPorAprobar>> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let filas = sqlx::query_as(sqlx::AssertSqlSafe(format!("{POR_APROBAR} ORDER BY n.propuesta_en LIMIT 500")))
        .bind(operador_id)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(filas)
}

/// Deja una nota de texto libre a la espera de otro operador. El caso no cambia.
pub async fn proponer(
    pool: &PgPool,
    u: &Usuario,
    caso: Caso,
    estado_final: &str,
    deposito: Option<Uuid>,
    nota: &str,
) -> AppResult<NotaPorAprobar> {
    let (aclaracion, reclamo) = match caso {
        Caso::Aclaracion(id) => (Some(id), None),
        Caso::Reclamo(id) => (None, Some(id)),
    };
    let mut tx = db::begin(pool, Rol::Spei).await?;
    let id: Uuid = sqlx::query_scalar("SELECT ifpe.proponer_nota($1, $2, $3, $4, $5, $6, $7)")
        .bind(aclaracion)
        .bind(reclamo)
        .bind(estado_final)
        .bind(deposito)
        .bind(nota)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .fetch_one(&mut *tx)
        .await?;
    let propuesta = sqlx::query_as(sqlx::AssertSqlSafe(format!("{POR_APROBAR} AND n.id = $2")))
        .bind(u.cliente_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(propuesta)
}

/// El orden global de candados: la cuenta del cliente antes que su caso.
pub(super) async fn bloquear_cuenta(tx: &mut Tx, cliente_id: Uuid) -> AppResult<()> {
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(tx, cliente_id).await?;
    ledger::bloquear_cuenta_ifpe(tx, cuenta_id).await?;
    Ok(())
}

/// La aprueba (con su huella) o la rechaza otro operador; quien la propuso puede retirarla.
pub async fn decidir(pool: &PgPool, u: &Usuario, id: Uuid, huella: Option<&str>) -> AppResult<()> {
    db::con_reintentos(|| async move {
        let mut tx = db::begin(pool, Rol::Spei).await?;
        let cliente_id: Option<Uuid> = sqlx::query_scalar(
            "SELECT coalesce(a.cliente_id, r.cliente_id) FROM ifpe.notas_por_aprobar n \
               LEFT JOIN ifpe.aclaraciones_spei a ON a.id = n.aclaracion_id \
               LEFT JOIN ifpe.reclamos_deposito r ON r.id = n.reclamo_id WHERE n.id = $1",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(cliente_id) = cliente_id else { return Err(AppError::no_encontrado("la nota no existe")) };
        bloquear_cuenta(&mut tx, cliente_id).await?;
        sqlx::query("SELECT ifpe.decidir_nota($1, $2, $3, $4, $5)")
            .bind(id)
            .bind(u.cliente_id)
            .bind(u.sesion_id)
            .bind(huella.is_some())
            .bind(huella)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    })
    .await
}

/// Lo que responde cambiar un caso: el caso (200) o, con texto libre, la nota que
/// espera a otro operador (202).
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum Cambio<T> {
    Hecho(T),
    PorAprobar { nota_por_aprobar: NotaPorAprobar },
}
