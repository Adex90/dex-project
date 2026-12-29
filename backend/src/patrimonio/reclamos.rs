//! El reclamo de un depósito que no llegó (riesgo 46, migración 0040).
//!
//! `POST /wealth/spei/deposit-claims` busca primero entre los depósitos del cliente
//! ([`deposito_faltante`]): si está, dice cuál y no abre nada. Si no, abre un reclamo
//! con folio, que un operador lleva a `LOCALIZADO` (con el depósito que encontró, del
//! propio cliente) o a `NO_LOCALIZADO`. La nota que lee el cliente sigue las reglas de
//! [`super::notas`].
//!
//! Que el depósito esté retenido para revisión solo lo ve el operador, que ya lleva esa
//! cola: al cliente se le responde lo mismo en cualquier caso (aviso indebido).

use std::net::IpAddr;

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{
    deposito_faltante::{self, EstadoDeposito, ResultadoDepositoFaltante, SolicitudDepositoFaltante},
    notas::{self, Cambio, Caso, Nota},
};
use crate::{
    auth::Usuario,
    db::{self, Rol},
    dinero,
    error::{AppError, AppResult},
};

const MAXIMO_LISTA: i64 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EstadoReclamo {
    Abierto,
    EnRevision,
    Localizado,
    NoLocalizado,
}

impl EstadoReclamo {
    fn bd(self) -> &'static str {
        match self {
            Self::Abierto => "ABIERTO",
            Self::EnRevision => "EN_REVISION",
            Self::Localizado => "LOCALIZADO",
            Self::NoLocalizado => "NO_LOCALIZADO",
        }
    }

    fn para_cliente(self) -> &'static str {
        match self {
            Self::Abierto => "open",
            Self::EnRevision => "in_review",
            Self::Localizado => "found",
            Self::NoLocalizado => "not_found",
        }
    }
}

// -----------------------------------------------------------------------------
// El cliente
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow)]
struct Fila {
    id: Uuid,
    numero: i32,
    clave_rastreo: String,
    enviado_el: NaiveDate,
    monto: Decimal,
    banco_emisor: String,
    estado: EstadoReclamo,
    spei_inbound_id: Option<Uuid>,
    nota_resolucion: Option<String>,
    creado_en: DateTime<Utc>,
    cerrado_en: Option<DateTime<Utc>>,
}

const COLUMNAS: &str = "id, numero, clave_rastreo, enviado_el, monto, banco_emisor::text AS banco_emisor, estado, \
                        spei_inbound_id, nota_resolucion, creado_en, cerrado_en";

/// Un reclamo como lo ve su cliente (`DepositClaim`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VistaReclamo {
    pub claim_id: Uuid,
    /// Su folio.
    pub number: i32,
    pub tracking_key: String,
    pub sent_on: NaiveDate,
    pub amount: Decimal,
    pub sender_bank: String,
    pub sender_bank_name: Option<&'static str>,
    /// `open`, `in_review`, `found` o `not_found`.
    pub status: &'static str,
    /// El depósito que se encontró.
    pub transfer_id: Option<Uuid>,
    pub resolution_note: Option<String>,
    pub opened_at: DateTime<Utc>,
    pub closed_at: Option<DateTime<Utc>>,
}

impl From<Fila> for VistaReclamo {
    fn from(f: Fila) -> Self {
        Self {
            claim_id: f.id,
            number: f.numero,
            tracking_key: f.clave_rastreo,
            sent_on: f.enviado_el,
            amount: dinero::con_escala(f.monto),
            sender_bank_name: super::vinculadas::nombre_banco(&f.banco_emisor),
            sender_bank: f.banco_emisor,
            status: f.estado.para_cliente(),
            transfer_id: f.spei_inbound_id,
            resolution_note: f.nota_resolucion,
            opened_at: f.creado_en,
            closed_at: f.cerrado_en,
        }
    }
}

/// Los del cliente, el más reciente primero.
pub async fn listar(pool: &PgPool, cliente_id: Uuid) -> AppResult<Vec<VistaReclamo>> {
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let filas: Vec<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNAS} FROM ifpe.reclamos_deposito WHERE cliente_id = $1 ORDER BY numero DESC LIMIT $2"
    )))
    .bind(cliente_id)
    .bind(MAXIMO_LISTA)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas.into_iter().map(Into::into).collect())
}

/// `DepositClaimResult`: el depósito que sí está, o el reclamo que se abrió.
#[derive(Debug, Clone, Serialize)]
pub struct ResultadoReclamo {
    /// `credited`, `returned` (está: `transfer_id`) o `not_found`.
    pub status: EstadoDeposito,
    pub transfer_id: Option<Uuid>,
    pub claim: Option<VistaReclamo>,
    #[serde(skip)]
    pub nuevo: bool,
}

/// Lo busca y, si no está, abre el reclamo. Repetir la clave devuelve el mismo.
pub async fn abrir(
    pool: &PgPool,
    s: &SolicitudDepositoFaltante,
    clave: &str,
    sesion_id: Uuid,
    ip: Option<IpAddr>,
    dispositivo: &str,
) -> AppResult<ResultadoReclamo> {
    let ResultadoDepositoFaltante { status, transfer_id, .. } = deposito_faltante::buscar(pool, s, sesion_id).await?;
    if status != EstadoDeposito::NotFound {
        return Ok(ResultadoReclamo { status, transfer_id, claim: None, nuevo: false });
    }
    let (clave_rastreo, banco, monto) = deposito_faltante::normalizar(s)?;
    let mut tx = db::begin(pool, Rol::Ifpe).await?;
    let nuevo: Option<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO ifpe.reclamos_deposito (cliente_id, clave_rastreo, enviado_el, monto, banco_emisor, \
                                             clave_idempotencia, sesion_id, ip, dispositivo) \
         SELECT $1, $2, $3, $4, $5, $6, $7, $8::inet, $9 \
          WHERE NOT EXISTS (SELECT 1 FROM ifpe.reclamos_deposito WHERE clave_idempotencia = $6) RETURNING {COLUMNAS}"
    )))
    .bind(s.cliente_id)
    .bind(&clave_rastreo)
    .bind(s.enviado_el)
    .bind(monto)
    .bind(&banco)
    .bind(clave)
    .bind(sesion_id)
    .bind(ip.map(|i| i.to_string()))
    .bind(dispositivo)
    .fetch_optional(&mut *tx)
    .await?;
    let es_nuevo = nuevo.is_some();
    let fila = match nuevo {
        Some(f) => f,
        None => {
            let f: Fila = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT {COLUMNAS} FROM ifpe.reclamos_deposito WHERE clave_idempotencia = $1 AND cliente_id = $2"
            )))
            .bind(clave)
            .bind(s.cliente_id)
            .fetch_one(&mut *tx)
            .await?;
            if (f.clave_rastreo.as_str(), f.enviado_el, f.monto, f.banco_emisor.as_str())
                != (clave_rastreo.as_str(), s.enviado_el, monto, banco.as_str())
            {
                return Err(AppError::conflicto(
                    "CLAVE_IDEMPOTENCIA_REUTILIZADA",
                    "la clave de idempotencia ya se usó para otro depósito",
                ));
            }
            f
        }
    };
    tx.commit().await?;
    Ok(ResultadoReclamo { status, transfer_id: None, claim: Some(fila.into()), nuevo: es_nuevo })
}

// -----------------------------------------------------------------------------
// El operador SPEI
// -----------------------------------------------------------------------------

/// Un reclamo en la consola.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ReclamoOperador {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub cliente_nombre: String,
    pub cliente_email: String,
    pub numero: i32,
    pub clave_rastreo: String,
    pub enviado_el: NaiveDate,
    pub monto: Decimal,
    pub banco_emisor: String,
    pub estado: EstadoReclamo,
    pub spei_inbound_id: Option<Uuid>,
    pub nota_resolucion: Option<String>,
    pub creado_en: DateTime<Utc>,
    pub cerrado_en: Option<DateTime<Utc>>,
    /// Hay una notificación con esa clave en la cola de revisión. El cliente no lo sabe.
    pub en_cola_de_revision: bool,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct PasoReclamo {
    pub estado_anterior: Option<String>,
    pub estado_nuevo: String,
    pub nota: Option<String>,
    pub operador_email: Option<String>,
    pub ocurrido_en: DateTime<Utc>,
}

/// Un depósito del cliente con esa clave de rastreo y ese monto.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Coincidencia {
    pub id: Uuid,
    pub estado: String,
    pub monto: Decimal,
    pub recibido_en: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CasoReclamo {
    #[serde(flatten)]
    pub reclamo: ReclamoOperador,
    pub coincidencias: Vec<Coincidencia>,
    pub pasos: Vec<PasoReclamo>,
}

const EN_COLA: &str = "\
    SELECT r.id, r.cliente_id, concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno) AS cliente_nombre, \
           c.email AS cliente_email, r.numero, r.clave_rastreo, r.enviado_el, r.monto, r.banco_emisor::text AS banco_emisor, \
           r.estado, r.spei_inbound_id, r.nota_resolucion, r.creado_en, r.cerrado_en, \
           EXISTS (SELECT 1 FROM ifpe.v_spei_en_revision v WHERE upper(split_part(v.identidad, ':', 3)) = r.clave_rastreo) \
               AS en_cola_de_revision \
      FROM ifpe.reclamos_deposito r JOIN kyc.clientes c ON c.id = r.cliente_id";

/// Los activos, el más antiguo primero.
pub async fn cola(pool: &PgPool) -> AppResult<Vec<ReclamoOperador>> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let filas = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{EN_COLA} WHERE r.estado IN ('ABIERTO', 'EN_REVISION') ORDER BY r.creado_en, r.id LIMIT 500"
    )))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}

pub async fn caso(pool: &PgPool, id: Uuid) -> AppResult<CasoReclamo> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let reclamo: ReclamoOperador = sqlx::query_as(sqlx::AssertSqlSafe(format!("{EN_COLA} WHERE r.id = $1")))
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("el reclamo no existe"))?;
    let coincidencias = sqlx::query_as(
        "SELECT i.id, i.estado, i.monto, i.recibido_en FROM ifpe.spei_inbound i JOIN ifpe.cuentas c ON c.id = i.cuenta_id \
          WHERE c.cliente_id = $1 AND upper(i.clave_rastreo) = $2 AND i.monto = $3 AND i.estado IN ('ABONADO', 'DEVUELTO') \
          ORDER BY i.recibido_en DESC LIMIT 20",
    )
    .bind(reclamo.cliente_id)
    .bind(&reclamo.clave_rastreo)
    .bind(reclamo.monto)
    .fetch_all(&mut *tx)
    .await?;
    let pasos = sqlx::query_as(
        "SELECT p.estado_anterior, p.estado_nuevo, p.nota, o.email AS operador_email, p.ocurrido_en \
           FROM ifpe.reclamos_pasos p LEFT JOIN kyc.clientes o ON o.id = p.operador_id \
          WHERE p.reclamo_id = $1 ORDER BY p.id",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(CasoReclamo { reclamo, coincidencias, pasos })
}

/// `POST /operaciones/spei/reclamos-deposito/{id}`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CambioReclamo {
    pub estado: EstadoReclamo,
    /// El depósito encontrado: con LOCALIZADO, y solo con él.
    #[serde(default)]
    pub spei_inbound_id: Option<Uuid>,
    #[serde(default)]
    pub plantilla: Option<String>,
    #[serde(default)]
    pub nota: Option<String>,
}

pub async fn cambiar(pool: &PgPool, u: &Usuario, id: Uuid, c: &CambioReclamo) -> AppResult<Cambio<CasoReclamo>> {
    let cierra = matches!(c.estado, EstadoReclamo::Localizado | EstadoReclamo::NoLocalizado);
    if c.estado == EstadoReclamo::Abierto {
        return Err(AppError::validacion("un reclamo pasa a revisión o se cierra"));
    }
    if (c.estado == EstadoReclamo::Localizado) != c.spei_inbound_id.is_some() {
        return Err(AppError::validacion("spei_inbound_id: el depósito encontrado, solo con LOCALIZADO"));
    }
    let nota = Nota::leer(pool, c.plantilla.as_deref(), c.nota.as_deref()).await?;
    let (plantilla, texto) = match nota {
        Nota::Libre(nota) => {
            let nota_por_aprobar =
                notas::proponer(pool, u, Caso::Reclamo(id), c.estado.bd(), c.spei_inbound_id, &nota).await?;
            return Ok(Cambio::PorAprobar { nota_por_aprobar });
        }
        Nota::Ninguna if cierra => {
            return Err(AppError::validacion("cerrar un reclamo lleva una nota para el cliente (10 a 500 caracteres)"))
        }
        Nota::Ninguna => (None, None),
        Nota::Plantilla { codigo, texto } => (Some(codigo), Some(texto)),
    };
    let (plantilla, texto) = (&plantilla, &texto);
    db::con_reintentos(|| async move {
        let mut tx = db::begin(pool, Rol::Spei).await?;
        sqlx::query("SELECT set_config('sc.operador_id', $1, true)")
            .bind(u.cliente_id.to_string())
            .execute(&mut *tx)
            .await?;
        let cliente_id: Option<Uuid> = sqlx::query_scalar("SELECT cliente_id FROM ifpe.reclamos_deposito WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(cliente_id) = cliente_id else { return Err(AppError::no_encontrado("el reclamo no existe")) };
        notas::bloquear_cuenta(&mut tx, cliente_id).await?;
        sqlx::query(
            "UPDATE ifpe.reclamos_deposito SET estado = $2, spei_inbound_id = $3, plantilla_nota = coalesce($4, plantilla_nota), \
                    nota_resolucion = coalesce($5, nota_resolucion) WHERE id = $1",
        )
        .bind(id)
        .bind(c.estado)
        .bind(c.spei_inbound_id)
        .bind(plantilla)
        .bind(texto)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    })
    .await?;
    Ok(Cambio::Hecho(caso(pool, id).await?))
}
