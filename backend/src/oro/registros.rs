//! Registrar el oro en custodia con cuatro ojos (migración 0039, riesgo 62).
//!
//! Un operador pide un alta de lingotes, un retiro o una constancia de la
//! fiduciaria ([`solicitar`]) y **otro** operador, con su propia sesión y
//! verificación reforzada, lo aprueba sobre lo que tiene en pantalla
//! ([`aprobar`]). Aprobar y registrar son una sola transacción.
//!
//! La base de datos no confía en este módulo: exige dos operadores y dos
//! sesiones distintas, arma el registro solo con la copia guardada, bloquea el
//! inventario y el fideicomiso (una compra espera, o el retiro la espera), y solo
//! confirma si el inventario que queda es el que se revisó
//! (`ifpe.aprobar_custodia_oro`). El rol `sc_custodia` ejecuta esas funciones y
//! nada más: no lee ni escribe los lingotes.
//!
//! Una solicitud vence a las 72 horas. Si el inventario cambió entretanto, ya no
//! se aprueba: se revisa y se pide otra vez.

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{types::Json, FromRow, PgPool};
use uuid::Uuid;

use super::fideicomisos::{self, Cambio};
use crate::{
    auth::Usuario,
    config::Config,
    db::{self, Rol},
    dinero,
    error::{AppError, AppResult},
    kyc::aprobaciones::Quien,
    texto,
};

/// `POST /operaciones/oro/fideicomisos/{id}/solicitudes`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudRegistro {
    pub cambio: Cambio,
    /// El hash del inventario que dio la revisión que el operador confirmó.
    pub hash_inventario: String,
    pub clave_idempotencia: String,
}

/// Un lingote de una solicitud, que entra o que sale.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LingotePedido {
    pub numero_serie: String,
    pub refinador: String,
    #[serde(with = "rust_decimal::serde::str")]
    pub peso_fino_mg: Decimal,
    pub ubicacion_boveda: String,
}

/// La constancia de una solicitud.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConstanciaPedida {
    pub fecha_constancia: NaiveDate,
    pub num_lingotes: i64,
    #[serde(with = "rust_decimal::serde::str")]
    pub peso_fino_total_mg: Decimal,
    pub hash_inventario: Option<String>,
    pub documento_sha256: String,
    pub referencia_documento: String,
}

/// Un paso de una solicitud de cuatro ojos (`nucleo.pasos_cuatro_ojos`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Paso {
    pub paso: String,
    pub persona: Option<String>,
    pub ocurrido_en: DateTime<Utc>,
}

/// Una solicitud, para el personal.
#[derive(Debug, Clone, Serialize)]
pub struct VistaRegistro {
    pub id: Uuid,
    pub fideicomiso_id: Uuid,
    pub institucion_fiduciaria: String,
    pub folio_fideicomiso: String,
    pub es_demostracion: bool,
    /// `ALTA_LINGOTES`, `RETIRO_LINGOTES` o `CONSTANCIA`.
    pub tipo: String,
    pub lingotes: Vec<LingotePedido>,
    pub peso_fino_total_mg: Decimal,
    pub constancia: Option<ConstanciaPedida>,
    /// El inventario completo con el cambio hecho.
    pub hash_inventario: String,
    /// SHA-256 de lo que se registra: aprobar pide la que se tiene en pantalla.
    pub huella: String,
    /// `PENDIENTE`, `EJECUTADA`, `RECHAZADA`, `CANCELADA` o `VENCIDA` (nadie la decidió a tiempo).
    pub estado: String,
    pub creada_por: Quien,
    pub creada_en: DateTime<Utc>,
    pub expira_en: DateTime<Utc>,
    pub cerrada_por: Option<Quien>,
    pub cerrada_en: Option<DateTime<Utc>>,
    pub motivo: Option<String>,
    pub pasos: Vec<Paso>,
    /// Lo que puede hacer quien pregunta.
    pub puede_decidir: bool,
    pub puede_cancelar: bool,
}

#[derive(FromRow)]
struct Fila {
    id: Uuid,
    reserva_oro_id: Uuid,
    institucion_fiduciaria: String,
    folio_fideicomiso: String,
    es_demostracion: bool,
    tipo: String,
    carga: Json<Value>,
    lingotes: Json<Vec<LingotePedido>>,
    hash_inventario: String,
    huella: String,
    estado: String,
    creada_por: Uuid,
    creada_por_email: String,
    creada_por_nombre: String,
    creada_en: DateTime<Utc>,
    expira_en: DateTime<Utc>,
    cerrada_por_email: Option<String>,
    cerrada_por_nombre: Option<String>,
    cerrada_en: Option<DateTime<Utc>>,
    motivo: Option<String>,
    pasos: Json<Vec<Paso>>,
}

/// De un retiro se guardan los ids: sus datos salen del inventario, que no los borra.
const FILAS: &str = "\
    SELECT s.id, s.reserva_oro_id, r.institucion_fiduciaria, r.folio_fideicomiso, r.es_demostracion, s.tipo, s.carga, \
           CASE s.tipo WHEN 'ALTA_LINGOTES' THEN s.carga -> 'lingotes' \
                       WHEN 'RETIRO_LINGOTES' THEN (\
                    SELECT coalesce(jsonb_agg(jsonb_build_object('numero_serie', l.numero_serie, 'refinador', l.refinador, \
                                    'peso_fino_mg', l.peso_fino_mg::text, 'ubicacion_boveda', l.ubicacion_boveda) \
                                    ORDER BY l.refinador, l.numero_serie), '[]') \
                      FROM jsonb_array_elements(s.carga -> 'lingotes') x \
                      JOIN ifpe.lingotes_fideicomiso l ON l.id = (x ->> 'id')::uuid) \
                       ELSE '[]' END AS lingotes, \
           s.hash_inventario::text AS hash_inventario, s.huella::text AS huella, \
           CASE WHEN s.estado = 'PENDIENTE' AND s.expira_en <= clock_timestamp() THEN 'VENCIDA' ELSE s.estado END AS estado, \
           s.creada_por, m.email AS creada_por_email, concat_ws(' ', m.nombre, m.apellido_paterno) AS creada_por_nombre, \
           s.creada_en, s.expira_en, c.email AS cerrada_por_email, \
           CASE WHEN c.id IS NOT NULL THEN concat_ws(' ', c.nombre, c.apellido_paterno) END AS cerrada_por_nombre, \
           s.cerrada_en, s.motivo, \
           (SELECT coalesce(jsonb_agg(jsonb_build_object('paso', p.paso, 'persona', q.email, 'ocurrido_en', p.ocurrido_en) \
                                      ORDER BY p.id), '[]') \
              FROM nucleo.pasos_cuatro_ojos p LEFT JOIN kyc.clientes q ON q.id = p.persona_id \
             WHERE p.solicitud_id = s.id) AS pasos \
      FROM ifpe.solicitudes_custodia_oro s JOIN ifpe.reserva_oro r ON r.id = s.reserva_oro_id \
      JOIN kyc.clientes m ON m.id = s.creada_por LEFT JOIN kyc.clientes c ON c.id = s.cerrada_por ";

fn vista(f: Fila, u: &Usuario) -> AppResult<VistaRegistro> {
    let constancia: Option<ConstanciaPedida> = if f.tipo == "CONSTANCIA" {
        Some(serde_json::from_value(f.carga.0).map_err(|e| AppError::Interno(e.into()))?)
    } else {
        None
    };
    let pendiente = f.estado == "PENDIENTE";
    let (operador, propia) = (u.exigir_operador().is_ok(), f.creada_por == u.cliente_id);
    let suma: Decimal = f.lingotes.0.iter().map(|l| l.peso_fino_mg).sum();
    Ok(VistaRegistro {
        id: f.id,
        fideicomiso_id: f.reserva_oro_id,
        institucion_fiduciaria: f.institucion_fiduciaria,
        folio_fideicomiso: f.folio_fideicomiso,
        es_demostracion: f.es_demostracion,
        tipo: f.tipo,
        peso_fino_total_mg: dinero::con_escala(constancia.as_ref().map_or(suma, |c| c.peso_fino_total_mg)),
        lingotes: f.lingotes.0,
        constancia,
        hash_inventario: f.hash_inventario,
        huella: f.huella,
        estado: f.estado,
        creada_por: Quien { email: f.creada_por_email, nombre: f.creada_por_nombre },
        creada_en: f.creada_en,
        expira_en: f.expira_en,
        cerrada_por: f.cerrada_por_email.map(|email| Quien { email, nombre: f.cerrada_por_nombre.unwrap_or_default() }),
        cerrada_en: f.cerrada_en,
        motivo: f.motivo,
        pasos: f.pasos.0,
        puede_decidir: pendiente && operador && !propia,
        puede_cancelar: pendiente && operador && propia,
    })
}

/// `GET /operaciones/oro/solicitudes`: las pendientes primero, y la historia después.
pub async fn lista(pool: &PgPool, u: &Usuario, limite: i64) -> AppResult<Vec<VistaRegistro>> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let filas: Vec<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT * FROM ({FILAS}) x ORDER BY x.estado = 'PENDIENTE' DESC, x.creada_en DESC LIMIT $1"
    )))
    .bind(limite.clamp(1, 200))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    filas.into_iter().map(|f| vista(f, u)).collect()
}

async fn una(pool: &PgPool, columna: &'static str, valor: &str) -> AppResult<Option<Fila>> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let fila = sqlx::query_as(sqlx::AssertSqlSafe(format!("{FILAS} WHERE s.{columna}::text = $1")))
        .bind(valor)
        .fetch_optional(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(fila)
}

async fn ver(pool: &PgPool, u: &Usuario, id: Uuid) -> AppResult<VistaRegistro> {
    let fila =
        una(pool, "id", &id.to_string()).await?.ok_or_else(|| AppError::no_encontrado("la solicitud no existe"))?;
    vista(fila, u)
}

/// Deja pendiente un cambio, revisado otra vez contra el inventario de ahora.
/// `true`: es nueva; la misma clave con lo mismo devuelve la que ya había.
pub async fn solicitar(
    pool: &PgPool,
    config: &Config,
    u: &Usuario,
    fideicomiso: Uuid,
    s: &SolicitudRegistro,
) -> AppResult<(VistaRegistro, bool)> {
    u.exigir_operador()?;
    let clave = u.clave(&s.clave_idempotencia)?;
    let carga = s.cambio.carga()?;
    // Una repetición no se revisa otra vez: ya hecha, sus lingotes estarían repetidos.
    if let Some(previa) = una(pool, "clave_idempotencia", &clave).await? {
        if (previa.reserva_oro_id, previa.tipo.as_str(), &previa.carga.0) != (fideicomiso, s.cambio.tipo(), &carga) {
            return Err(AppError::conflicto(
                "CLAVE_IDEMPOTENCIA_REUTILIZADA",
                "la clave de idempotencia ya se usó para otro registro",
            ));
        }
        return Ok((vista(previa, u)?, false));
    }
    let revision = fideicomisos::revisar(pool, config, fideicomiso, &s.cambio).await?;
    if revision.hash_inventario != s.hash_inventario.trim() {
        return Err(AppError::conflicto(
            "CUSTODIA_ORO_DESACTUALIZADA",
            "el inventario cambió desde tu revisión; revisa el cambio otra vez",
        ));
    }
    let mut tx = db::begin(pool, Rol::Custodia).await?;
    let (id, nueva): (Uuid, bool) =
        sqlx::query_as("SELECT solicitud_id, nueva FROM ifpe.solicitar_custodia_oro($1, $2, $3, $4, $5, $6, $7)")
            .bind(fideicomiso)
            .bind(s.cambio.tipo())
            .bind(&carga)
            .bind(&revision.hash_inventario)
            .bind(&clave)
            .bind(u.cliente_id)
            .bind(u.sesion_id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    tracing::info!(target: "oro", solicitud = %id, tipo = s.cambio.tipo(), operador = %u.cliente_id, "registro del oro pedido");
    Ok((ver(pool, u, id).await?, nueva))
}

/// La aprueba otro operador, sobre lo que tiene en pantalla (`huella`), y queda registrada.
pub async fn aprobar(pool: &PgPool, u: &Usuario, id: Uuid, huella: &str) -> AppResult<VistaRegistro> {
    u.exigir_operador()?;
    db::con_reintentos(|| async {
        let mut tx = db::begin(pool, Rol::Custodia).await?;
        sqlx::query("SELECT ifpe.aprobar_custodia_oro($1, $2, $3, $4)")
            .bind(id)
            .bind(u.cliente_id)
            .bind(u.sesion_id)
            .bind(huella)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    })
    .await?;
    tracing::info!(target: "oro", solicitud = %id, operador = %u.cliente_id, "registro del oro aprobado y hecho");
    ver(pool, u, id).await
}

/// La rechaza otro operador, con su motivo; la cancela quien la pidió, sin él.
pub async fn cerrar(pool: &PgPool, u: &Usuario, id: Uuid, motivo: Option<&str>) -> AppResult<VistaRegistro> {
    u.exigir_operador()?;
    let motivo = motivo.map(str::trim);
    if let Some(m) = motivo {
        if !(3..=300).contains(&m.chars().count()) || !texto::es_legible(m, false) {
            return Err(AppError::validacion("motivo: de 3 a 300 caracteres, en una sola línea"));
        }
    }
    let mut tx = db::begin(pool, Rol::Custodia).await?;
    sqlx::query("SELECT ifpe.cerrar_custodia_oro($1, $2, $3, $4)")
        .bind(id)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .bind(motivo)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    ver(pool, u, id).await
}
