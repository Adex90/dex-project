//! Dictamen del oficial de cumplimiento (rol `sc_kyc_verificador`).
//!
//! El operador queda identificado en la transacción (`sc.operador_id`): la base
//! de datos lo registra en el historial, comprueba que sea un OPERADOR distinto
//! del cliente y, para verificar, exige un resultado biométrico con prueba de
//! vida, documento válido, identidad coincidente y score >= umbral de revisión.
//! Un operador no puede verificar a quien el proveedor no pudo identificar.
//!
//! El operador no tiene acceso a PLD: la respuesta es la proyección
//! [`ClienteVista`] (sin nivel de riesgo, fecha de evaluación ni PEP), así que
//! un dictamen no revela si cumplimiento confirmó una operación sospechosa. El
//! nivel de riesgo que fija el operador solo baja si el cliente no está bajo
//! revisión de PLD; si lo está, la base de datos conserva el nivel sin error
//! (un error delataría el caso) y deja el intento en `aml.bitacora`
//! (`trg_clientes_zz_aml_riesgo`, migración 0009). A un PEP (declarado o
//! determinado por cumplimiento) la base de datos le exige riesgo ALTO: el
//! dictamen no toca su nivel, también sin error.
//!
//! [`caso`] es la lectura del expediente para la consola de operaciones, con
//! el mismo límite: la identidad, las declaraciones del cliente (su PEP
//! declarada incluida), los resultados del proveedor y el historial, sin la
//! determinación de cumplimiento.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::expediente::{self, DeclaracionComplementaria, EstadoDeclaraciones, EstadoKyc, Expediente};
use crate::{
    db::{self, Rol},
    error::{AppError, AppResult},
    models::kyc::{Cliente, ClienteVista, EstatusKyc, NivelRiesgo, TipoPersona},
};

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DictamenKyc {
    /// VERIFICADO, RECHAZADO o PENDIENTE (reabrir o pedir un nuevo envío).
    #[serde(default)]
    pub estatus_kyc: Option<EstadoKyc>,
    /// Obligatorio para rechazar.
    #[serde(default)]
    pub motivo: Option<String>,
    /// Envío que el operador revisó (`verificacion_en_curso` de la cola).
    /// Obligatorio para verificar: si el cliente reenvió mientras tanto, el
    /// dictamen no se aplica a un envío que nadie revisó.
    #[serde(default)]
    pub verificacion_id: Option<Uuid>,
    /// Nivel de riesgo PLD (asignación del onboarding). No baja mientras el
    /// cliente está bajo revisión de PLD (ver el encabezado del módulo).
    #[serde(default)]
    pub nivel_riesgo_pld: Option<NivelRiesgo>,
    #[serde(default)]
    pub nivel_cuenta: Option<i16>,
}

/// El motivo lo lee el cliente: ni disfrazado (acentos, ancho completo) nombra
/// la prevención de lavado de dinero. La base de datos lo revisa tal cual.
pub(super) async fn exigir_motivo_neutral(pool: &PgPool, motivo: Option<&str>) -> AppResult<()> {
    let Some(motivo) = motivo else { return Ok(()) };
    if crate::patrimonio::aclaraciones::es_nota_neutral(pool, motivo).await? {
        return Ok(());
    }
    Err(AppError::negocio(
        "KYC_MOTIVO",
        "el motivo del rechazo lo lee el cliente y no puede nombrar la prevención de lavado de dinero",
    ))
}

pub async fn dictaminar(
    pool: &PgPool,
    operador_id: Uuid,
    cliente_id: Uuid,
    d: &DictamenKyc,
) -> AppResult<ClienteVista> {
    if d.estatus_kyc.is_none() && d.nivel_riesgo_pld.is_none() && d.nivel_cuenta.is_none() {
        // Un dictamen vacío no cambia nada: no sirve como lectura del cliente.
        return Err(AppError::validacion("el dictamen debe indicar estatus_kyc, nivel_riesgo_pld o nivel_cuenta"));
    }
    if d.nivel_cuenta.is_some_and(|n| !(1..=4).contains(&n)) {
        return Err(AppError::validacion("nivel_cuenta debe estar entre 1 y 4"));
    }
    if d.estatus_kyc == Some(EstadoKyc::EnRevision) {
        return Err(AppError::validacion("un expediente pasa a revisión solo cuando el cliente lo envía"));
    }
    // Lo lee el cliente: sin caracteres de control ni invisibles.
    let motivo = d
        .motivo
        .as_deref()
        .filter(|m| !m.trim().is_empty())
        .map(|m| crate::texto::nota_para_cliente("el motivo", m, 1, 500))
        .transpose()
        .map_err(AppError::validacion)?;
    let motivo = motivo.as_deref();
    if d.estatus_kyc == Some(EstadoKyc::Rechazado) && motivo.is_none() {
        return Err(AppError::validacion("para rechazar un expediente indica el motivo"));
    }
    if d.estatus_kyc == Some(EstadoKyc::Verificado) && d.verificacion_id.is_none() {
        return Err(AppError::validacion("para verificar indica verificacion_id (el envío que revisaste)"));
    }
    if operador_id == cliente_id {
        return Err(AppError::negocio("KYC_AUTODICTAMEN", "un operador no dictamina su propio expediente"));
    }

    exigir_motivo_neutral(pool, motivo).await?;

    let mut tx = db::begin(pool, Rol::KycVerificador).await?;
    sqlx::query("SELECT set_config('sc.operador_id', $1, true)")
        .bind(operador_id.to_string())
        .execute(&mut *tx)
        .await?;
    if let Some(estado) = d.estatus_kyc {
        let n = sqlx::query(
            "UPDATE kyc.kyc_perfiles SET estado_kyc = $2::kyc.estado_kyc, \
                    motivo_rechazo = CASE WHEN $2 = 'RECHAZADO' THEN $3 ELSE motivo_rechazo END \
             WHERE cliente_id = $1 AND ($4::uuid IS NULL OR verificacion_en_curso = $4)",
        )
        .bind(cliente_id)
        .bind(estado.como_texto())
        .bind(motivo)
        .bind(d.verificacion_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if n == 0 {
            let existe: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM kyc.kyc_perfiles WHERE cliente_id = $1)")
                    .bind(cliente_id)
                    .fetch_one(&mut *tx)
                    .await?;
            return Err(if existe {
                AppError::conflicto(
                    "KYC_DICTAMEN_DESACTUALIZADO",
                    "el expediente tiene un envío distinto del que revisaste; vuelve a cargar la cola",
                )
            } else {
                AppError::no_encontrado("cliente no encontrado")
            });
        }
    }
    if d.nivel_riesgo_pld.is_some() || d.nivel_cuenta.is_some() {
        // Un PEP queda en ALTO (ck_clientes_pep_riesgo_alto): su nivel no se
        // toca, sin error. El error de la restricción le diría al operador que
        // cumplimiento lo determinó PEP.
        sqlx::query(
            "UPDATE kyc.clientes SET \
               nivel_riesgo_pld = CASE WHEN es_pep THEN nivel_riesgo_pld ELSE coalesce($2, nivel_riesgo_pld) END, \
               riesgo_evaluado_en = CASE WHEN $2 IS NULL OR es_pep THEN riesgo_evaluado_en ELSE now() END, \
               nivel_cuenta = coalesce($3, nivel_cuenta) \
             WHERE id = $1",
        )
        .bind(cliente_id)
        .bind(d.nivel_riesgo_pld)
        .bind(d.nivel_cuenta)
        .execute(&mut *tx)
        .await?;
    }
    let cliente: Cliente = sqlx::query_as("SELECT * FROM kyc.clientes WHERE id = $1")
        .bind(cliente_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("cliente no encontrado"))?;
    tx.commit().await?;
    tracing::info!(operador = %operador_id, cliente = %cliente_id, estado = ?d.estatus_kyc, "dictamen KYC");
    Ok(cliente.into())
}

/// Expediente en espera de un operador, con el resultado del proveedor.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct PendienteRevision {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub expediente: Expediente,
    pub email: String,
    pub resultado: Option<String>,
    pub score_similitud: Option<Decimal>,
    pub prueba_vida_exitosa: Option<bool>,
    pub documento_valido: Option<bool>,
    pub coincide_identidad: Option<bool>,
    pub detalles_fallo: Option<serde_json::Value>,
    pub evaluado_en: Option<DateTime<Utc>>,
}

pub async fn pendientes(pool: &PgPool, limite: i64) -> AppResult<Vec<PendienteRevision>> {
    let columnas = expediente::COLUMNAS.split(", ").map(|c| format!("p.{}", c.trim())).collect::<Vec<_>>().join(", ");
    let mut tx = db::begin_lectura(pool, Rol::KycVerificador).await?;
    let filas = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {columnas}, c.email, a.resultado, a.score_similitud, a.prueba_vida_exitosa, a.documento_valido, \
                a.coincide_identidad, a.detalles_fallo, a.\"timestamp\" AS evaluado_en \
         FROM kyc.kyc_perfiles p \
         JOIN kyc.clientes c ON c.id = p.cliente_id \
         LEFT JOIN kyc.kyc_auditoria_biometrica a ON a.verificacion_id = p.verificacion_en_curso \
         WHERE p.estado_kyc = 'EN_REVISION' \
         ORDER BY p.enviado_en \
         LIMIT $1"
    )))
    .bind(limite.clamp(1, 500))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}

// -----------------------------------------------------------------------------
// El expediente para el dictamen (consola de operaciones)
// -----------------------------------------------------------------------------

/// Los umbrales del dictamen (`kyc.parametros`).
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Umbrales {
    /// Score de similitud para verificar sin intervención humana.
    pub umbral_score_minimo: Decimal,
    /// Score mínimo para que un operador pueda verificar; por debajo, nadie.
    pub umbral_revision: Decimal,
    pub max_intentos: i16,
}

/// Un resultado del proveedor biométrico (`kyc.kyc_auditoria_biometrica`), sin
/// la evidencia, la firma ni el resultado crudo.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ResultadoBiometrico {
    pub verificacion_id: Uuid,
    pub proveedor: String,
    pub referencia_proveedor: Option<String>,
    /// Null si no hubo rostro comparable.
    pub score_similitud: Option<Decimal>,
    pub prueba_vida_exitosa: bool,
    pub documento_valido: bool,
    /// Lo que leyó el OCR de la INE: la base de datos lo compara con lo declarado.
    pub curp_ocr: Option<String>,
    pub clave_elector_ocr: Option<String>,
    pub coincide_identidad: bool,
    /// APROBADO, REVISION o RECHAZADO.
    pub resultado: String,
    pub umbral_aplicado: Decimal,
    pub umbral_revision_aplicado: Decimal,
    pub evaluado_en: DateTime<Utc>,
    pub detalles_fallo: serde_json::Value,
    /// El del envío en curso: el que el dictamen revisa (`verificacion_id`).
    pub en_curso: bool,
}

/// Un paso del expediente (`kyc.kyc_historial`: lo escribe la base de datos).
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct PasoKyc {
    pub estado_anterior: Option<EstadoKyc>,
    pub estado_nuevo: EstadoKyc,
    pub verificacion_id: Option<Uuid>,
    pub intentos: i16,
    /// El rol de la base de datos: sc_kyc (el cliente), sc_kyc_verificador
    /// (el proveedor o un operador) o el usuario de la base de datos.
    pub rol: String,
    /// El OPERADOR que dictaminó (null: el cliente o el proveedor).
    pub operador_id: Option<Uuid>,
    pub operador_email: Option<String>,
    pub motivo: Option<String>,
    pub ocurrido_en: DateTime<Utc>,
}

/// `GET /api/v1/operaciones/kyc/{cliente_id}`: el expediente (la identidad
/// declarada: CURP, RFC, INE y domicilio; las declaraciones del cliente: su
/// ocupación, el origen de sus recursos y su declaración PEP; y los contratos
/// que aceptó), su cuenta, los umbrales, cada resultado del proveedor (el más
/// reciente primero) y su historial (el más antiguo primero). Sin la
/// determinación de cumplimiento: ni el nivel de riesgo, ni la marca PEP de
/// cumplimiento, ni alertas.
#[derive(Debug, Clone, Serialize)]
pub struct CasoKyc {
    #[serde(flatten)]
    pub expediente: Expediente,
    pub email: String,
    pub tipo_persona: TipoPersona,
    /// `kyc.clientes.estatus_kyc`: espejo del expediente, salvo SUSPENDIDO.
    pub estatus_cliente: EstatusKyc,
    pub nivel_cuenta: i16,
    pub umbrales: Umbrales,
    pub resultados: Vec<ResultadoBiometrico>,
    pub historial: Vec<PasoKyc>,
    /// Si se verificó sin declarar ocupación, origen de recursos y PEP (antes de 0017).
    pub declaraciones: EstadoDeclaraciones,
    /// Las que hizo después, sin reabrir el expediente (0040).
    pub declaraciones_complementarias: Option<DeclaracionComplementaria>,
}

/// Resultados del proveedor que muestra un expediente, a lo más.
pub const MAXIMO_RESULTADOS: i64 = 50;

pub async fn caso(pool: &PgPool, cliente_id: Uuid) -> AppResult<CasoKyc> {
    let mut tx = db::begin_lectura(pool, Rol::KycVerificador).await?;
    let expediente = expediente::cargar(&mut tx, cliente_id).await?;
    let (email, tipo_persona, estatus_cliente, nivel_cuenta): (String, TipoPersona, EstatusKyc, i16) =
        sqlx::query_as("SELECT email, tipo_persona, estatus_kyc, nivel_cuenta FROM kyc.clientes WHERE id = $1")
            .bind(cliente_id)
            .fetch_one(&mut *tx)
            .await?;
    let umbrales: Umbrales =
        sqlx::query_as("SELECT umbral_score_minimo, umbral_revision, max_intentos FROM kyc.parametros WHERE id")
            .fetch_one(&mut *tx)
            .await?;
    let resultados = sqlx::query_as(
        "SELECT verificacion_id, proveedor, referencia_proveedor, score_similitud, prueba_vida_exitosa, \
                documento_valido, curp_ocr, clave_elector_ocr, coincide_identidad, resultado, umbral_aplicado, \
                umbral_revision_aplicado, \"timestamp\" AS evaluado_en, detalles_fallo, \
                verificacion_id IS NOT DISTINCT FROM $2 AS en_curso \
           FROM kyc.kyc_auditoria_biometrica WHERE cliente_id = $1 ORDER BY id DESC LIMIT $3",
    )
    .bind(cliente_id)
    .bind(expediente.verificacion_en_curso)
    .bind(MAXIMO_RESULTADOS)
    .fetch_all(&mut *tx)
    .await?;
    let historial = sqlx::query_as(
        "SELECT h.estado_anterior::text AS estado_anterior, h.estado_nuevo::text AS estado_nuevo, h.verificacion_id, \
                h.intentos, h.rol, h.operador_id, o.email AS operador_email, h.motivo, h.ocurrido_en \
           FROM kyc.kyc_historial h LEFT JOIN kyc.clientes o ON o.id = h.operador_id \
          WHERE h.cliente_id = $1 ORDER BY h.id",
    )
    .bind(cliente_id)
    .fetch_all(&mut *tx)
    .await?;
    let (declaraciones, declaraciones_complementarias) =
        expediente::declaraciones_de(&mut tx, &expediente, tipo_persona).await?;
    tx.commit().await?;
    Ok(CasoKyc {
        declaraciones,
        declaraciones_complementarias,
        expediente,
        email,
        tipo_persona,
        estatus_cliente,
        nivel_cuenta,
        umbrales,
        resultados,
        historial,
    })
}
