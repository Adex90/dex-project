//! Rutas SPEI.
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | POST | `/spei/webhook/inbound` | proveedor (firma HMAC): SPEI recibido |
//! | POST | `/spei/webhook/estado` | proveedor (firma HMAC): cambio de estado de una orden o del centavo de una verificación de CLABE |
//! | POST | `/spei/webhook/cep` | proveedor (firma HMAC): titular del CEP del centavo de una verificación de CLABE |
//! | POST | `/spei/transfer` | cliente: enviar un SPEI |
//! | GET  | `/spei/transferencias` | cliente: sus órdenes |
//! | GET  | `/spei/recibidos` | cliente: sus SPEI recibidos |
//! | GET  | `/spei/conciliacion` | operador / auditor |
//! | GET  | `/spei/en-revision` | operador / auditor: notificaciones retenidas sin resolver |

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Router,
};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{json, Value};

use super::status_de;
use crate::{
    auth::Usuario,
    error::{AppError, AppResult},
    patrimonio::verificacion::{self, VerificacionClabe},
    routes::extraccion::{Cuerpo, Json, Query},
    spei::{
        firma,
        inbound::{self, Origen, ResultadoAbono, Retenida, SiNoAcreditable, SpeiInbound},
        outbound::{self, Conciliacion, Evento, ResultadoOrden, SolicitudSpei, SpeiOutbound},
        CausaDevolucion,
    },
    state::AppState,
};

pub fn rutas() -> Router<AppState> {
    Router::new()
        .route("/spei/transfer", post(transferir))
        .route("/spei/transferencias", get(transferencias))
        .route("/spei/recibidos", get(recibidos))
        .route("/spei/conciliacion", get(conciliacion))
        .route("/spei/en-revision", get(en_revision))
}

/// Notificaciones del proveedor: su propio límite por IP, fuera del general
/// (el proveedor manda ráfagas desde pocas direcciones; ver [`super::limites`]).
pub fn webhooks() -> Router<AppState> {
    Router::new()
        .route("/spei/webhook/inbound", post(webhook_inbound))
        .route("/spei/webhook/estado", post(webhook_estado))
        .route("/spei/webhook/cep", post(webhook_cep))
}

/// Autentica la notificación del proveedor antes de leerla.
fn verificar_firma(e: &AppState, cabeceras: &HeaderMap, cuerpo: &[u8]) -> AppResult<()> {
    let secretos: Vec<&[u8]> = e.config.spei.webhook_secretos.iter().map(|s| s.as_bytes()).collect();
    if secretos.is_empty() {
        return Err(AppError::peticion(
            StatusCode::SERVICE_UNAVAILABLE,
            "SPEI_NO_CONFIGURADO",
            "los webhooks SPEI no tienen secreto configurado",
        ));
    }
    let cabecera = cabeceras.get(firma::CABECERA).and_then(|v| v.to_str().ok());
    firma::verificar(&secretos, cabecera, cuerpo, chrono::Utc::now().timestamp(), e.config.spei.tolerancia_firma_seg)
        .map_err(|err| {
            tracing::warn!(error = %err, "webhook SPEI rechazado por firma");
            AppError::peticion(StatusCode::UNAUTHORIZED, "FIRMA_INVALIDA", err.to_string())
        })
}

/// SPEI recibido. Responde `{"mensaje":"confirmar"}` si se abonó (también
/// ante una repetición) o `{"mensaje":"devolver","id":<causa>}` si la cuenta
/// no puede recibir. Un error transitorio responde 503 para que el proveedor
/// reintente. Una notificación autenticada nunca recibe un 409 sin dejar
/// registro:
/// - una devolución (de cualquier tipo) que no corresponde a ninguna orden (o
///   cuyo reverso es imposible porque la cuenta está cerrada: la orden queda
///   en revisión manual) va a cuarentena y se confirma (`CUARENTENA`): SPEI no
///   permite devolver una devolución;
/// - un posible duplicado con otra identidad o una identidad ya registrada
///   con otro monto o CLABE se retiene sin abonar y se confirma
///   (`EN_REVISION`): devolverlo dejaría la reserva corta si el pago ya se
///   abonó con la identidad equivocada. También una devolución repetida que
///   dice devolver otra orden. El operador lo resuelve (captura con
///   `distinto_de`, anulación de la captura errónea o descarte como
///   duplicado).
///
/// Si no se puede guardar el registro, el error se propaga y el proveedor
/// reintenta: nunca se confirma sin registro.
async fn webhook_inbound(
    State(e): State<AppState>,
    cabeceras: HeaderMap,
    Cuerpo(cuerpo): Cuerpo,
) -> AppResult<Json<Value>> {
    verificar_firma(&e, &cabeceras, &cuerpo)?;
    let abono = match inbound::interpretar_notificacion(&cuerpo) {
        Ok(a) => a,
        // Autenticada pero inutilizable (sin identidad válida, monto con más de
        // 2 decimales...): se guarda para revisión y se pide devolverla, en vez
        // de dejar el dinero en el custodio sin dueño.
        Err(err) => {
            inbound::cuarentena(&e.pool, "ABONO", &cuerpo, &err.to_string()).await?;
            return Ok(Json(json!({
                "mensaje": "devolver",
                "id": CausaDevolucion::FaltaInformacion.codigo(),
                "estado": "CUARENTENA",
            })));
        }
    };
    let r: ResultadoAbono = match inbound::abonar(
        &e.pool,
        &e.config.pld,
        &e.config.spei,
        &abono,
        Origen::Webhook,
        SiNoAcreditable::Devolver,
    )
    .await
    {
        Ok(r) => r,
        Err(err) if err.codigo() == inbound::DEVOLUCION_SIN_ORDEN => {
            inbound::cuarentena(&e.pool, "ABONO", &cuerpo, &format!("{}: {err}", err.codigo())).await?;
            return Ok(Json(json!({
                "mensaje": "confirmar",
                "estado": "CUARENTENA",
                "identidad": abono.identidad.canonica(),
            })));
        }
        Err(err) if err.codigo() == inbound::POSIBLE_DUPLICADO || err.codigo() == inbound::IDENTIDAD_REUTILIZADA => {
            let tipo = err.codigo().trim_start_matches("SPEI_").to_owned();
            inbound::retener(&e.pool, &tipo, &abono, &cuerpo, &format!("{}: {err}", err.codigo())).await?;
            return Ok(Json(json!({
                "mensaje": "confirmar",
                "estado": "EN_REVISION",
                "motivo": tipo,
                "identidad": abono.identidad.canonica(),
            })));
        }
        Err(err) => return Err(err),
    };
    Ok(Json(r.respuesta_proveedor()))
}

/// Cambio de estado de una orden enviada (`LIQUIDADA`/`Exito`, `CANCELADA`,
/// `DEVUELTA`). Se identifica por el id del proveedor o por la clave de
/// rastreo (y fecha de operación). También el del centavo de una
/// verificación de CLABE (0034), que al liquidarse puede traer el titular de
/// la cuenta según el banco receptor (`nombreBeneficiario`, el del CEP).
///
/// Acepta campos desconocidos a propósito, como `NotificacionAbono`: llega
/// firmada por el proveedor (HMAC verificado antes de leerla), que puede
/// agregar campos sin aviso, y ningún campo de más llega a la base de datos.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificacionEstado {
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    clave_rastreo: Option<String>,
    #[serde(default)]
    fecha_operacion: Option<Value>,
    estado: String,
    #[serde(default)]
    causa_devolucion: Option<i16>,
    #[serde(default)]
    nombre_beneficiario: Option<String>,
}

/// `fechaOperacion` como AAAAMMDD (texto o número) o AAAA-MM-DD.
fn fecha_operacion(valor: &Option<Value>) -> AppResult<Option<chrono::NaiveDate>> {
    let Some(v) = valor else {
        return Ok(None);
    };
    let texto = match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return Err(AppError::validacion("fechaOperacion inválida")),
    };
    Ok(chrono::NaiveDate::parse_from_str(&texto, "%Y%m%d")
        .or_else(|_| chrono::NaiveDate::parse_from_str(&texto, "%Y-%m-%d"))
        .ok())
}

async fn webhook_estado(
    State(e): State<AppState>,
    cabeceras: HeaderMap,
    Cuerpo(cuerpo): Cuerpo,
) -> AppResult<Json<Value>> {
    verificar_firma(&e, &cabeceras, &cuerpo)?;
    let n: NotificacionEstado = match serde_json::from_slice(&cuerpo) {
        Ok(n) => n,
        Err(err) => {
            inbound::cuarentena(&e.pool, "ESTADO", &cuerpo, &err.to_string()).await?;
            return Err(AppError::validacion(format!("notificación de estado ilegible: {err}")));
        }
    };
    let fecha = fecha_operacion(&n.fecha_operacion)?;
    let id_proveedor = match &n.id {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(_) => return Err(AppError::validacion("id inválido")),
    };
    let buscada = match (&n.clave_rastreo, &id_proveedor) {
        (Some(rastreo), _) => outbound::buscar_por_rastreo(&e.pool, rastreo).await,
        (None, Some(id)) => outbound::buscar_por_id_proveedor(&e.pool, id).await,
        (None, None) => return Err(AppError::validacion("la notificación debe traer claveRastreo o id")),
    };
    let orden: SpeiOutbound = match buscada {
        Ok(orden) => orden,
        // ¿El centavo de una verificación de CLABE?
        Err(AppError::NoEncontrado(mensaje)) => {
            let v = match (&n.clave_rastreo, &id_proveedor) {
                (Some(rastreo), _) => verificacion::buscar_por_rastreo(&e.pool, rastreo).await?,
                (None, Some(id)) => verificacion::buscar_por_id_proveedor(&e.pool, id).await?,
                (None, None) => None,
            };
            return match v {
                Some(v) => estado_de_verificacion(&e, &n, fecha, &v).await,
                None => Err(AppError::NoEncontrado(mensaje)),
            };
        }
        Err(err) => return Err(err),
    };
    let causa = n.causa_devolucion.unwrap_or(0);
    let evento = match n.estado.trim().to_ascii_uppercase().as_str() {
        "LIQUIDADA" | "LIQUIDADO" | "EXITO" | "ÉXITO" | "LQ" => Evento::Liquidada { fecha_operacion: fecha },
        "CANCELADA" | "CANCELADO" | "RECHAZADA" | "CN" => Evento::Rechazada {
            causa: if causa > 0 { causa } else { 99 },
            motivo: format!("{} por el proveedor", n.estado),
        },
        "DEVUELTA" | "DEVUELTO" | "D" => Evento::Devuelta {
            causa: if causa > 0 { causa } else { 99 },
            motivo: "devuelta por el banco receptor".into(),
        },
        otro => return Err(AppError::validacion(format!("estado SPEI desconocido: {otro}"))),
    };
    let t = outbound::aplicar(&e.pool, &e.config.spei, orden.id, &evento).await?;
    Ok(Json(json!({ "mensaje": "recibido", "estado": t.orden.estado, "cambio": t.cambio })))
}

/// El estado del centavo de una verificación de CLABE: liquidado (con el
/// titular, si lo trae, decide la verificación; sin él, se espera el CEP),
/// cancelado o devuelto (la verificación falla).
async fn estado_de_verificacion(
    e: &AppState,
    n: &NotificacionEstado,
    fecha: Option<chrono::NaiveDate>,
    v: &VerificacionClabe,
) -> AppResult<Json<Value>> {
    let causa = n.causa_devolucion.filter(|c| *c > 0);
    let evento = match n.estado.trim().to_ascii_uppercase().as_str() {
        "LIQUIDADA" | "LIQUIDADO" | "EXITO" | "ÉXITO" | "LQ" => {
            verificacion::Evento::Liquidada { fecha_operacion: fecha, titular: n.nombre_beneficiario.clone() }
        }
        "CANCELADA" | "CANCELADO" | "RECHAZADA" | "CN" => verificacion::Evento::Fallida {
            causa,
            motivo: format!("el centavo fue {} por el proveedor", n.estado.trim().to_lowercase()),
        },
        "DEVUELTA" | "DEVUELTO" | "D" => {
            verificacion::Evento::Fallida { causa, motivo: "el banco receptor devolvió el centavo".into() }
        }
        otro => return Err(AppError::validacion(format!("estado SPEI desconocido: {otro}"))),
    };
    let t = verificacion::aplicar(&e.pool, &e.config.spei, v.id, &evento).await?;
    Ok(Json(json!({ "mensaje": "recibido", "estado": t.verificacion.estado, "cambio": t.cambio })))
}

/// El CEP del centavo de una verificación de CLABE: el titular de la cuenta
/// según el banco receptor (`nombreBeneficiario`). Si trae la cuenta o el
/// monto, deben ser los del centavo. Acepta campos desconocidos, como las
/// demás notificaciones firmadas.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificacionCep {
    clave_rastreo: String,
    nombre_beneficiario: String,
    #[serde(default)]
    cuenta_beneficiario: Option<String>,
    #[serde(default)]
    fecha_operacion: Option<Value>,
    #[serde(default)]
    monto: Option<Value>,
}

async fn webhook_cep(
    State(e): State<AppState>,
    cabeceras: HeaderMap,
    Cuerpo(cuerpo): Cuerpo,
) -> AppResult<Json<Value>> {
    verificar_firma(&e, &cabeceras, &cuerpo)?;
    let n: NotificacionCep = match serde_json::from_slice(&cuerpo) {
        Ok(n) => n,
        Err(err) => {
            inbound::cuarentena(&e.pool, "ESTADO", &cuerpo, &format!("CEP: {err}")).await?;
            return Err(AppError::validacion(format!("notificación de CEP ilegible: {err}")));
        }
    };
    let fecha = fecha_operacion(&n.fecha_operacion)?;
    let v = verificacion::buscar_por_rastreo(&e.pool, &n.clave_rastreo)
        .await?
        .ok_or_else(|| AppError::no_encontrado("verificación de CLABE no encontrada"))?;
    // Un CEP de otra cuenta o de otro monto no decide nada.
    let cuenta_distinta = n.cuenta_beneficiario.as_deref().is_some_and(|c| c.trim() != v.clabe.trim());
    let monto_distinto = match &n.monto {
        None => false,
        Some(Value::String(m)) => m.trim().parse::<Decimal>().ok() != Some(Decimal::new(1, 2)),
        Some(Value::Number(m)) => m.to_string().parse::<Decimal>().ok() != Some(Decimal::new(1, 2)),
        Some(_) => true,
    };
    if cuenta_distinta || monto_distinto {
        tracing::warn!(rastreo = %v.clave_rastreo, cuenta_distinta, monto_distinto, "CEP inconsistente con el centavo: no se aplica");
        return Err(AppError::negocio("CEP_INCONSISTENTE", "el CEP no corresponde a la cuenta o al monto del centavo"));
    }
    let evento = verificacion::Evento::Liquidada { fecha_operacion: fecha, titular: Some(n.nombre_beneficiario) };
    let t = verificacion::aplicar(&e.pool, &e.config.spei, v.id, &evento).await?;
    Ok(Json(json!({ "mensaje": "recibido", "estado": t.verificacion.estado, "cambio": t.cambio })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudTransferencia {
    clabe_destino: String,
    beneficiario_nombre: String,
    #[serde(default)]
    beneficiario_rfc_curp: Option<String>,
    #[serde(with = "rust_decimal::serde::str")]
    monto: Decimal,
    #[serde(default)]
    concepto: Option<String>,
    #[serde(default)]
    referencia_numerica: Option<i32>,
    clave_idempotencia: String,
}

/// Envía un SPEI a un tercero: el saldo y la reserva bajan al instante y la
/// orden queda PENDIENTE para el despachador. 201 si es nueva, 200 si es
/// repetición. Solo con `SPEI_TRANSFERENCIAS_TERCEROS`: por omisión, 422
/// `TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES` antes de tocar dinero o PLD (la
/// misma respuesta para todos, así que no delata nada).
async fn transferir(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudTransferencia>,
) -> AppResult<(StatusCode, Json<ResultadoOrden>)> {
    u.exigir_cliente()?;
    if !e.config.spei.transferencias_terceros {
        return Err(AppError::negocio(
            "TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES",
            "los pagos SPEI a terceros no están disponibles; tu dinero sale solo a una cuenta vinculada a tu nombre",
        ));
    }
    super::exigir_spei(&e)?;
    // El dinero sale de la cuenta: verificación reforzada (0022).
    u.exigir_step_up()?;
    let solicitud = SolicitudSpei {
        cliente_id: u.cliente_id,
        clabe_destino: s.clabe_destino,
        beneficiario_nombre: Some(s.beneficiario_nombre),
        beneficiario_rfc_curp: s.beneficiario_rfc_curp,
        monto: s.monto,
        concepto: s.concepto,
        referencia_numerica: s.referencia_numerica,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
        cuenta_vinculada_id: None,
    };
    let r = outbound::solicitar(&e.pool, &e.config.pld, &e.config.spei, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Limite {
    limite: Option<i64>,
}

/// Las órdenes SPEI del cliente, sin el motivo ni el último error del
/// proveedor: son texto interno, que el operador escribe a mano en un
/// reembolso y que podría nombrar la prevención de lavado de dinero (aviso
/// indebido). El rastreador (`/wealth/spei/transfers`) dice cada paso con
/// palabras neutrales.
async fn transferencias(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<Limite>,
) -> AppResult<Json<Vec<SpeiOutbound>>> {
    u.exigir_cliente()?;
    let mut ordenes = outbound::de_cliente(&e.pool, u.cliente_id, q.limite.unwrap_or(50)).await?;
    for o in &mut ordenes {
        o.motivo = None;
        o.ultimo_error = None;
    }
    Ok(Json(ordenes))
}

/// Los SPEI recibidos del cliente, sin la causa ni el motivo de una
/// devolución al emisor: pueden nombrar la Lista de Personas Bloqueadas
/// (aviso indebido, como en el rastreador).
async fn recibidos(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<Limite>,
) -> AppResult<Json<Vec<SpeiInbound>>> {
    u.exigir_cliente()?;
    let mut recibidos = inbound::de_cliente(&e.pool, u.cliente_id, q.limite.unwrap_or(50)).await?;
    for r in &mut recibidos {
        r.motivo = None;
        r.causa_devolucion = None;
    }
    Ok(Json(recibidos))
}

async fn conciliacion(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<Conciliacion>>> {
    u.exigir_operador_o_auditor()?;
    Ok(Json(outbound::conciliacion(&e.pool).await?))
}

/// Cola de revisión: notificaciones autenticadas que se confirmaron al
/// proveedor y se retuvieron sin abonar (posible duplicado, identidad
/// reutilizada) y que aún no resuelve una captura del operador.
async fn en_revision(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<Retenida>>> {
    u.exigir_operador_o_auditor()?;
    Ok(Json(inbound::en_revision(&e.pool).await?))
}
