//! SPEI recibidos que un operador captura a mano: los aprueba otro (0041).
//!
//! Capturar un pago ([`solicitar`]) lo deja pendiente y no toca ningún saldo.
//! Se abona cuando otro operador lo aprueba ([`decidir`]), en la misma
//! transacción que la aprobación y por el mismo camino que un pago que informa
//! el proveedor ([`inbound`]). La base de datos rechaza al COMMIT un abono del
//! operador sin esa aprobación.
//!
//! Si el proveedor informa el pago mientras espera, se abona por el proveedor y
//! la solicitud ya no se puede aprobar: el dinero entra una sola vez.
//!
//! La devolución de una orden nuestra no pasa por aquí: la confirma el
//! proveedor al capturarla ([`inbound::capturar_devolucion`]).

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{
    inbound::{self, Abono, Destino, PagoDistinto, ResultadoAbono, SpeiInbound},
    validar_monto_spei, IdentidadSpei,
};
use crate::{
    config::ConfigSpei,
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    models::ifpe::TransaccionIfpe,
};

/// Registro de `ifpe.solicitudes_deposito`.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct DepositoSolicitado {
    pub id: Uuid,
    pub institucion_emisora: String,
    pub clave_rastreo: String,
    pub fecha_operacion: NaiveDate,
    pub receptor_clabe: String,
    pub cuenta_id: Uuid,
    pub monto: Decimal,
    pub concepto: Option<String>,
    /// Abono previo parecido del que el operador lo declaró distinto, y por qué.
    pub distinto_de_tx: Option<Uuid>,
    pub motivo_distinto: Option<String>,
    pub solicitada_por: Uuid,
    pub solicitada_en: DateTime<Utc>,
    /// PENDIENTE, APROBADA, RECHAZADA o CANCELADA.
    pub estado: String,
    pub decidida_por: Option<Uuid>,
    pub decidida_en: Option<DateTime<Utc>>,
    pub motivo_rechazo: Option<String>,
    /// El abono que produjo, si se aprobó.
    pub spei_inbound_id: Option<Uuid>,
}

/// Una solicitud como la ve la consola de operaciones.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct DepositoEnCola {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub solicitud: DepositoSolicitado,
    pub cliente_nombre: String,
    pub solicitada_por_email: String,
    pub decidida_por_email: Option<String>,
    /// La pidió quien consulta: la puede cancelar, no aprobar.
    pub propia: bool,
    /// El pago ya se abonó por otro camino (lo informó el proveedor): ya no se
    /// puede aprobar.
    pub ya_registrado: bool,
}

/// Lo que resulta de capturar un pago o de decidir una solicitud.
#[derive(Debug, Clone, Serialize)]
pub struct ResultadoCaptura {
    /// La solicitud (ausente en la devolución de una orden y en un pago que ya
    /// estaba registrado).
    pub solicitud: Option<DepositoSolicitado>,
    /// El registro del pago, si ya se abonó o se aplicó.
    pub spei: Option<SpeiInbound>,
    /// El DEPOSITO del ledger, si ya se abonó.
    pub transaccion: Option<TransaccionIfpe>,
    /// `true` si no cambió nada: ya estaba pedido, registrado o decidido así.
    pub idempotente: bool,
}

impl From<ResultadoAbono> for ResultadoCaptura {
    fn from(r: ResultadoAbono) -> Self {
        Self { solicitud: None, spei: Some(r.spei), transaccion: r.transaccion, idempotente: r.idempotente }
    }
}

/// Qué hace un operador con una solicitud.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum Decision {
    /// Otro operador: se abona.
    #[serde(rename = "APROBAR")]
    Aprobar,
    /// Otro operador, con un motivo.
    #[serde(rename = "RECHAZAR")]
    Rechazar,
    /// Quien la pidió.
    #[serde(rename = "CANCELAR")]
    Cancelar,
}

/// La aprobación con la que [`inbound`] abona una captura.
#[derive(Debug, Clone, Copy)]
pub(super) struct Aprobacion {
    pub solicitud_id: Uuid,
    pub operador_id: Uuid,
}

fn cuatro_ojos() -> AppError {
    AppError::negocio(
        "DEPOSITO_CUATRO_OJOS",
        "quien captura un depósito solo puede cancelarlo; lo aprueba o lo rechaza otro operador",
    )
}

fn no_pendiente(estado: &str) -> AppError {
    AppError::conflicto("DEPOSITO_NO_PENDIENTE", format!("la solicitud ya no está pendiente ({estado})"))
}

/// Pide el abono de un SPEI recibido. No toca ningún saldo, pero revisa lo
/// mismo que el abono (la cuenta puede recibir, el pago no está registrado, no
/// parece un duplicado), para que quien captura vea el problema.
pub async fn solicitar(
    pool: &PgPool,
    abono: &Abono,
    distinto: Option<&PagoDistinto>,
    operador_id: Uuid,
) -> AppResult<ResultadoCaptura> {
    validar_monto_spei(abono.monto)?;
    if abono.es_devolucion() {
        return Err(AppError::validacion(
            "la devolución de una orden no se solicita: se captura con su clave de rastreo",
        ));
    }
    if abono.concepto.as_deref().is_some_and(|c| c.chars().count() > 210) {
        return Err(AppError::validacion("concepto: a lo más 210 caracteres"));
    }
    let distinto = distinto.map(PagoDistinto::validado).transpose()?;
    db::con_reintentos(|| solicitar_tx(pool, abono, distinto.as_ref(), operador_id)).await
}

async fn solicitar_tx(
    pool: &PgPool,
    abono: &Abono,
    distinto: Option<&PagoDistinto>,
    operador_id: Uuid,
) -> AppResult<ResultadoCaptura> {
    let identidad = abono.identidad.canonica();
    let mut tx = db::begin(pool, Rol::Spei).await?;
    inbound::bloquear_identidad(&mut tx, &identidad).await?;
    if let Some(vigente) = inbound::vigente(&mut tx, &abono.identidad).await? {
        return Ok(inbound::repeticion(&mut tx, vigente, abono, &identidad).await?.into());
    }
    let pendiente: Option<DepositoSolicitado> = sqlx::query_as(
        "SELECT * FROM ifpe.solicitudes_deposito \
          WHERE institucion_emisora = $1 AND clave_rastreo = $2 AND fecha_operacion = $3 AND estado = 'PENDIENTE'",
    )
    .bind(&abono.identidad.institucion_emisora)
    .bind(&abono.identidad.clave_rastreo)
    .bind(abono.identidad.fecha_operacion)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(p) = pendiente {
        if p.monto != abono.monto || p.receptor_clabe != abono.receptor_clabe {
            return Err(AppError::conflicto(
                "DEPOSITO_YA_SOLICITADO",
                "ese SPEI (emisor, fecha y clave de rastreo) ya espera aprobación con otro monto o cuenta",
            ));
        }
        return Ok(ResultadoCaptura { solicitud: Some(p), spei: None, transaccion: None, idempotente: true });
    }
    let cuenta_id = match inbound::resolver_destino(&mut tx, abono).await? {
        Destino::Acreditable { cuenta_id, .. } => cuenta_id,
        Destino::NoAcreditable { error, .. } => return Err(error),
    };
    inbound::exigir_sin_duplicado(&mut tx, abono, cuenta_id, &identidad, false, distinto.map(|d| d.transaccion_id))
        .await?;
    let solicitud: DepositoSolicitado = sqlx::query_as(
        "INSERT INTO ifpe.solicitudes_deposito \
         (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto, concepto, \
          distinto_de_tx, motivo_distinto, solicitada_por) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *",
    )
    .bind(&abono.identidad.institucion_emisora)
    .bind(&abono.identidad.clave_rastreo)
    .bind(abono.identidad.fecha_operacion)
    .bind(&abono.receptor_clabe)
    .bind(cuenta_id)
    .bind(abono.monto)
    .bind(&abono.concepto)
    .bind(distinto.map(|d| d.transaccion_id))
    .bind(distinto.map(|d| d.motivo.as_str()))
    .bind(operador_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!(solicitud = %solicitud.id, "depósito capturado: espera la aprobación de otro operador");
    Ok(ResultadoCaptura { solicitud: Some(solicitud), spei: None, transaccion: None, idempotente: false })
}

/// Aprueba (y abona), rechaza o cancela una solicitud pendiente. Repetir la
/// misma decisión devuelve el resultado original.
pub async fn decidir(
    pool: &PgPool,
    cfg: &ConfigSpei,
    operador_id: Uuid,
    solicitud_id: Uuid,
    decision: Decision,
    motivo: Option<&str>,
) -> AppResult<ResultadoCaptura> {
    let motivo = match (decision, motivo.map(str::trim)) {
        (Decision::Rechazar, Some(m))
            if (5..=200).contains(&m.chars().count()) && crate::texto::es_legible(m, false) =>
        {
            Some(m)
        }
        (Decision::Rechazar, _) => {
            return Err(AppError::validacion("para rechazar, el motivo debe tener de 5 a 200 caracteres"))
        }
        (_, None) => None,
        (_, Some(_)) => return Err(AppError::validacion("el motivo solo va al rechazar")),
    };
    if decision == Decision::Aprobar {
        // Lo pedido es inmutable: se lee antes, para tomar los candados en orden.
        let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
        let s = leer(&mut tx, solicitud_id, false).await?;
        tx.commit().await?;
        let r = inbound::abonar_aprobado(pool, cfg, &s, Aprobacion { solicitud_id, operador_id }).await?;
        let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
        let s = leer(&mut tx, solicitud_id, false).await?;
        tx.commit().await?;
        return Ok(ResultadoCaptura { solicitud: Some(s), ..r.into() });
    }
    db::con_reintentos(|| cerrar(pool, operador_id, solicitud_id, decision, motivo)).await
}

async fn cerrar(
    pool: &PgPool,
    operador_id: Uuid,
    solicitud_id: Uuid,
    decision: Decision,
    motivo: Option<&str>,
) -> AppResult<ResultadoCaptura> {
    let estado = if decision == Decision::Cancelar { "CANCELADA" } else { "RECHAZADA" };
    let mut tx = db::begin(pool, Rol::Spei).await?;
    let s = leer(&mut tx, solicitud_id, true).await?;
    if s.estado != "PENDIENTE" {
        if s.estado == estado && s.decidida_por == Some(operador_id) {
            return Ok(ResultadoCaptura { solicitud: Some(s), spei: None, transaccion: None, idempotente: true });
        }
        return Err(no_pendiente(&s.estado));
    }
    if (s.solicitada_por == operador_id) != (decision == Decision::Cancelar) {
        return Err(cuatro_ojos());
    }
    let s: DepositoSolicitado = sqlx::query_as(
        "UPDATE ifpe.solicitudes_deposito SET estado = $2, decidida_por = $3, motivo_rechazo = $4 \
          WHERE id = $1 RETURNING *",
    )
    .bind(solicitud_id)
    .bind(estado)
    .bind(operador_id)
    .bind(motivo)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!(solicitud = %s.id, %estado, "depósito capturado: cerrado sin abonar");
    Ok(ResultadoCaptura { solicitud: Some(s), spei: None, transaccion: None, idempotente: false })
}

async fn leer(tx: &mut Tx, id: Uuid, bloquear: bool) -> AppResult<DepositoSolicitado> {
    let sql = if bloquear {
        "SELECT * FROM ifpe.solicitudes_deposito WHERE id = $1 FOR UPDATE"
    } else {
        "SELECT * FROM ifpe.solicitudes_deposito WHERE id = $1"
    };
    sqlx::query_as(sql)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("la solicitud de depósito no existe"))
}

/// Bloquea la solicitud que se aprueba. `Some`: este operador ya la aprobó.
pub(super) async fn bloquear_para_aprobar(tx: &mut Tx, a: Aprobacion) -> AppResult<Option<ResultadoAbono>> {
    let s = leer(tx, a.solicitud_id, true).await?;
    if s.solicitada_por == a.operador_id {
        return Err(cuatro_ojos());
    }
    match (s.estado.as_str(), s.spei_inbound_id) {
        ("PENDIENTE", _) => Ok(None),
        ("APROBADA", Some(spei_id)) if s.decidida_por == Some(a.operador_id) => {
            let spei: SpeiInbound = sqlx::query_as("SELECT * FROM ifpe.spei_inbound WHERE id = $1")
                .bind(spei_id)
                .fetch_one(&mut **tx)
                .await?;
            let transaccion = sqlx::query_as("SELECT * FROM ifpe.transacciones WHERE id = $1")
                .bind(spei.transaccion_id)
                .fetch_optional(&mut **tx)
                .await?;
            Ok(Some(ResultadoAbono { spei, transaccion, idempotente: true }))
        }
        (estado, _) => Err(no_pendiente(estado)),
    }
}

/// Liga la solicitud a su abono, en la transacción que lo registró.
pub(super) async fn aprobar(tx: &mut Tx, a: Aprobacion, spei_inbound_id: Uuid) -> AppResult<()> {
    sqlx::query(
        "UPDATE ifpe.solicitudes_deposito SET estado = 'APROBADA', decidida_por = $2, spei_inbound_id = $3 WHERE id = $1",
    )
    .bind(a.solicitud_id)
    .bind(a.operador_id)
    .bind(spei_inbound_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

impl DepositoSolicitado {
    /// El pago que se abona al aprobarla.
    pub(super) fn abono(&self, aprobada_por: Uuid) -> AppResult<(Abono, Option<PagoDistinto>)> {
        let distinto = self
            .distinto_de_tx
            .zip(self.motivo_distinto.clone())
            .map(|(transaccion_id, motivo)| PagoDistinto { transaccion_id, motivo });
        let abono = Abono {
            identidad: IdentidadSpei::nueva(&self.institucion_emisora, self.fecha_operacion, &self.clave_rastreo)?,
            institucion_receptora: None,
            receptor_clabe: self.receptor_clabe.clone(),
            monto: self.monto,
            nombre_ordenante: None,
            cuenta_ordenante: None,
            rfc_curp_ordenante: None,
            referencia_numerica: None,
            concepto: self.concepto.clone(),
            tipo_pago: None,
            rastreo_devuelto: None,
            causa_devolucion: None,
            id_proveedor: None,
            raw_payload: json!({
                "clabe": self.receptor_clabe,
                "monto": self.monto.to_string(),
                "banco_emisor": self.institucion_emisora,
                "fecha_operacion": self.fecha_operacion,
                "clave_rastreo": self.clave_rastreo,
                "concepto": self.concepto,
                "distinto_de": self.distinto_de_tx,
                "motivo": self.motivo_distinto,
                "solicitud_id": self.id,
                "aprobada_por": aprobada_por,
            }),
        };
        Ok((abono, distinto))
    }
}

/// Las solicitudes por decidir, la más antigua primero, y después las últimas
/// decididas. `consulta`: quien las ve.
pub async fn cola(pool: &PgPool, consulta: Uuid, limite: i64) -> AppResult<Vec<DepositoEnCola>> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let filas = sqlx::query_as(
        "SELECT d.*, concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno) AS cliente_nombre, \
                s.email AS solicitada_por_email, q.email AS decidida_por_email, d.solicitada_por = $1 AS propia, \
                d.estado = 'PENDIENTE' AND EXISTS ( \
                    SELECT 1 FROM ifpe.spei_inbound i \
                     WHERE i.institucion_emisora = d.institucion_emisora AND i.clave_rastreo = d.clave_rastreo \
                       AND i.fecha_operacion = d.fecha_operacion \
                       AND NOT EXISTS (SELECT 1 FROM ifpe.spei_anulaciones a WHERE a.spei_inbound_id = i.id) \
                ) AS ya_registrado \
           FROM ifpe.solicitudes_deposito d \
           JOIN ifpe.cuentas k ON k.id = d.cuenta_id \
           JOIN kyc.clientes c ON c.id = k.cliente_id \
           JOIN kyc.clientes s ON s.id = d.solicitada_por \
           LEFT JOIN kyc.clientes q ON q.id = d.decidida_por \
          ORDER BY d.estado <> 'PENDIENTE', CASE WHEN d.estado = 'PENDIENTE' THEN d.solicitada_en END, \
                   d.decidida_en DESC, d.id \
          LIMIT $2",
    )
    .bind(consulta)
    .bind(limite.clamp(1, 500))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}
