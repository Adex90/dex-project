//! Rutas SPEI.
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | POST | `/spei/webhook/inbound` | proveedor (firma HMAC): SPEI recibido |
//! | POST | `/spei/webhook/estado` | proveedor (firma HMAC): cambio de estado de una orden o del centavo de una verificación de CLABE (palabra o código de STP) |
//! | POST | `/spei/webhook/cep` | proveedor (firma HMAC): titular del CEP (nombre y RFC o CURP) del centavo de una verificación de CLABE |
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

use super::{por_aprobar, status_de, RespuestaPago};
use crate::{
    auth::Usuario,
    avisos::{self, Cambio},
    db,
    error::{AppError, AppResult},
    kyc::{aprobaciones::Pedido, contratos},
    patrimonio::verificacion::{self, VerificacionClabe},
    routes::extraccion::{Cuerpo, Json, Query},
    spei::{
        self,
        cep::CepInformado,
        firma,
        inbound::{self, Origen, ResultadoAbono, Retenida, SiNoAcreditable, SpeiInbound},
        outbound::{self, Conciliacion, Evento, ResultadoOrden, SolicitudSpei, SpeiOutbound},
        pasarela::{EstadoProveedor, TitularCep},
        stp, CausaDevolucion,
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

/// Cambio de estado de una orden enviada: con palabra (`LIQUIDADA`/`Exito`,
/// `CANCELADA`, `DEVUELTA`) o con el código de STP (`LQ`, `CN`, `D`... ver
/// [`estado_notificado`]). Se identifica por el id del proveedor o por la
/// clave de rastreo (y fecha de operación). También el del centavo de una
/// verificación de CLABE (0034), que al liquidarse puede traer el titular de
/// la cuenta según el banco receptor (`nombreBeneficiario`, el del CEP) y su
/// RFC o CURP (`rfcCurpBeneficiario`, 0035).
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
    /// Número o texto numérico.
    #[serde(default)]
    causa_devolucion: Option<Value>,
    #[serde(default)]
    nombre_beneficiario: Option<String>,
    #[serde(default)]
    rfc_curp_beneficiario: Option<String>,
    /// Si trae el titular, también deben cuadrar con el centavo.
    #[serde(default)]
    cuenta_beneficiario: Option<String>,
    #[serde(default)]
    monto: Option<Value>,
}

/// Lo que significa el `estado` de una notificación.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EstadoNotificado {
    Liquidada,
    Cancelada,
    Devuelta,
    /// Un estado intermedio de STP (capturada, enviada, por devolver...): se
    /// acusa sin cambiar nada; el despachador sigue consultando.
    EnProceso,
}

/// Las palabras de siempre (en cualquier combinación de mayúsculas) o
/// cualquiera de los 34 códigos de STP, con su mapeo conservador
/// ([`stp::estado_de_orden`]). `None`: un estado que no se conoce (400).
fn estado_notificado(estado: &str) -> Option<EstadoNotificado> {
    let estado = estado.trim().to_uppercase();
    Some(match estado.as_str() {
        "LIQUIDADA" | "LIQUIDADO" | "EXITO" | "ÉXITO" => EstadoNotificado::Liquidada,
        "CANCELADA" | "CANCELADO" | "RECHAZADA" => EstadoNotificado::Cancelada,
        "DEVUELTA" | "DEVUELTO" => EstadoNotificado::Devuelta,
        codigo => match stp::estado_de_orden(codigo, None, None)? {
            EstadoProveedor::Liquidada { .. } => EstadoNotificado::Liquidada,
            EstadoProveedor::Cancelada { .. } => EstadoNotificado::Cancelada,
            EstadoProveedor::Devuelta { .. } => EstadoNotificado::Devuelta,
            EstadoProveedor::EnProceso { .. } | EstadoProveedor::NoExiste => EstadoNotificado::EnProceso,
        },
    })
}

/// `causaDevolucion`: un número o un texto numérico; 0 o ausente, ninguna.
fn causa_devolucion(valor: &Option<Value>) -> Result<Option<i16>, &'static str> {
    let causa = match valor {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Number(n)) => n.as_i64().and_then(|c| i16::try_from(c).ok()),
        Some(Value::String(s)) if s.trim().is_empty() => return Ok(None),
        Some(Value::String(s)) => s.trim().parse::<i16>().ok(),
        Some(_) => None,
    };
    match causa {
        Some(c) if c >= 0 => Ok(Some(c).filter(|c| *c > 0)),
        _ => Err("causaDevolucion inválida"),
    }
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
    let causa = match causa_devolucion(&n.causa_devolucion) {
        Ok(c) => c,
        Err(err) => {
            inbound::cuarentena(&e.pool, "ESTADO", &cuerpo, err).await?;
            return Err(AppError::validacion(err));
        }
    };
    let Some(estado) = estado_notificado(&n.estado) else {
        return Err(AppError::validacion(format!("estado SPEI desconocido: {}", n.estado.trim())));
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
                Some(v) => estado_de_verificacion(&e, &cuerpo, &n, estado, causa, fecha, &v).await,
                None => Err(AppError::NoEncontrado(mensaje)),
            };
        }
        Err(err) => return Err(err),
    };
    let causa = causa.unwrap_or(99);
    let evento = match estado {
        EstadoNotificado::Liquidada => Evento::Liquidada { fecha_operacion: fecha },
        EstadoNotificado::Cancelada => {
            Evento::Rechazada { causa, motivo: format!("{} por el proveedor", n.estado.trim()) }
        }
        EstadoNotificado::Devuelta => Evento::Devuelta { causa, motivo: "devuelta por el banco receptor".into() },
        EstadoNotificado::EnProceso => {
            return Ok(Json(json!({ "mensaje": "recibido", "estado": orden.estado, "cambio": false })));
        }
    };
    let t = outbound::aplicar(&e.pool, &e.config.spei, orden.id, &evento).await?;
    Ok(Json(json!({ "mensaje": "recibido", "estado": t.orden.estado, "cambio": t.cambio })))
}

/// El estado del centavo de una verificación de CLABE: liquidado (con el
/// titular, si lo trae, decide la verificación; sin él, se espera el CEP),
/// cancelado o devuelto (la verificación falla), o en proceso (sin cambio).
async fn estado_de_verificacion(
    e: &AppState,
    cuerpo: &[u8],
    n: &NotificacionEstado,
    estado: EstadoNotificado,
    causa: Option<i16>,
    fecha: Option<chrono::NaiveDate>,
    v: &VerificacionClabe,
) -> AppResult<Json<Value>> {
    if estado == EstadoNotificado::Liquidada && n.nombre_beneficiario.is_some() {
        // Trae el titular: es el CEP, y decide la verificación.
        cotejar_cep(
            v,
            &CepInformado {
                clave_rastreo: n.clave_rastreo.as_deref(),
                cuenta_beneficiario: n.cuenta_beneficiario.as_deref(),
                monto: n.monto.as_ref().map(monto_informado),
                fecha_operacion: n.fecha_operacion.as_ref().map(|_| fecha),
            },
        )?;
    }
    let evento = match estado {
        EstadoNotificado::Liquidada => verificacion::Evento::Liquidada {
            fecha_operacion: fecha,
            titular: n
                .nombre_beneficiario
                .as_ref()
                .map(|nombre| TitularCep { nombre: nombre.clone(), rfc_curp: n.rfc_curp_beneficiario.clone() }),
        },
        EstadoNotificado::Cancelada => verificacion::Evento::Fallida {
            causa,
            motivo: format!("el centavo fue {} por el proveedor", n.estado.trim().to_lowercase()),
        },
        EstadoNotificado::Devuelta => {
            verificacion::Evento::Fallida { causa, motivo: "el banco receptor devolvió el centavo".into() }
        }
        EstadoNotificado::EnProceso => {
            return Ok(Json(json!({ "mensaje": "recibido", "estado": v.estado, "cambio": false })));
        }
    };
    aplicar_a_verificacion(e, cuerpo, v, &evento).await
}

/// Aplica un evento a una verificación y responde como los demás webhooks.
/// Si el banco informó un RFC o CURP con formato inválido, la verificación
/// falla cerrado y la notificación queda en cuarentena como evidencia (una
/// vez: la transición), sin que el dato llegue a los logs.
async fn aplicar_a_verificacion(
    e: &AppState,
    cuerpo: &[u8],
    v: &VerificacionClabe,
    evento: &verificacion::Evento,
) -> AppResult<Json<Value>> {
    // Una repetición ya no cambia nada: el aviso va con el primer cambio, aunque el
    // proveedor cuelgue antes de la respuesta.
    let (estado, id, evento) = (e.clone(), v.id, evento.clone());
    let t = avisos::hasta_el_final(async move {
        let t = verificacion::aplicar(&estado.pool, &estado.config.spei, id, &evento).await?;
        if t.cambio && t.verificacion.estado == "VERIFICADA" {
            let cambio = Cambio::CuentaVinculada { terminacion: avisos::terminacion(&t.verificacion.clabe) };
            avisos::cambio_de_cuenta(&estado, t.verificacion.cliente_id, cambio, None).await;
        }
        Ok(t)
    })
    .await?;
    if t.cambio && t.verificacion.motivo_falla.as_deref() == Some(verificacion::MOTIVO_RFC_CURP_INVALIDO) {
        inbound::cuarentena(&e.pool, "ESTADO", cuerpo, "CEP: rfcCurpBeneficiario con formato inválido").await?;
    }
    Ok(Json(json!({ "mensaje": "recibido", "estado": t.verificacion.estado, "cambio": t.cambio })))
}

/// Un CEP de otra operación no decide nada: 422 y la verificación sigue como
/// estaba. A la bitácora van los campos que no cuadran, nunca sus valores.
fn cotejar_cep(v: &VerificacionClabe, cep: &CepInformado<'_>) -> AppResult<()> {
    let distintos = v.esperada_en_cep(spei::hoy_cdmx()).cotejar(cep);
    if distintos.is_empty() {
        return Ok(());
    }
    tracing::warn!(rastreo = %v.clave_rastreo, ?distintos, "CEP inconsistente con el centavo: no se aplica");
    Err(AppError::negocio("CEP_INCONSISTENTE", "el CEP no corresponde al centavo de la verificación"))
}

/// El monto de una notificación, número o texto; `None`: no es un monto.
fn monto_informado(valor: &Value) -> Option<Decimal> {
    match valor {
        Value::String(m) => m.trim().parse().ok(),
        Value::Number(m) => m.to_string().parse().ok(),
        _ => None,
    }
}

/// El CEP del centavo de una verificación de CLABE: el titular de la cuenta
/// según el banco receptor (`nombreBeneficiario`) y, si lo informa, su RFC o
/// CURP (`rfcCurpBeneficiario`; "ND" o vacío, no lo informó). Si trae la
/// cuenta o el monto, deben ser los del centavo. Acepta campos desconocidos,
/// como las demás notificaciones firmadas.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificacionCep {
    clave_rastreo: String,
    nombre_beneficiario: String,
    #[serde(default)]
    rfc_curp_beneficiario: Option<String>,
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
    cotejar_cep(
        &v,
        &CepInformado {
            clave_rastreo: Some(&n.clave_rastreo),
            cuenta_beneficiario: n.cuenta_beneficiario.as_deref(),
            monto: n.monto.as_ref().map(monto_informado),
            fecha_operacion: n.fecha_operacion.as_ref().map(|_| fecha),
        },
    )?;
    let titular = TitularCep { nombre: n.nombre_beneficiario, rfc_curp: n.rfc_curp_beneficiario };
    let evento = verificacion::Evento::Liquidada { fecha_operacion: fecha, titular: Some(titular) };
    aplicar_a_verificacion(&e, &cuerpo, &v, &evento).await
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
) -> AppResult<RespuestaPago<ResultadoOrden>> {
    u.exigir_cliente()?;
    super::exigir_contratos(&e, &u, contratos::PARA_PESOS).await?;
    if !e.config.spei.transferencias_terceros {
        return Err(outbound::terceros_no_disponibles());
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
    if let Some(r) = por_aprobar(&e, &u, &solicitud.clave_idempotencia, || Pedido::Spei(solicitud.clone())).await? {
        return Ok(r);
    }
    let r =
        db::con_sesion(u.sesion_id, outbound::solicitar(&e.pool, &e.config.pld, &e.config.spei, &solicitud)).await?;
    Ok(RespuestaPago::Hecho(status_de(r.idempotente), r))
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

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_estado_notificado_con_palabras_o_codigos_de_stp() {
        use EstadoNotificado::*;
        for (estado, esperado) in [
            ("LIQUIDADA", Some(Liquidada)),
            (" Exito ", Some(Liquidada)),
            ("éxito", Some(Liquidada)),
            ("lq", Some(Liquidada)),
            ("TLQ", Some(Liquidada)),
            ("cancelado", Some(Cancelada)),
            ("RECHAZADA", Some(Cancelada)),
            ("CN", Some(Cancelada)),
            ("RB", Some(Cancelada)),
            ("Devuelto", Some(Devuelta)),
            ("D", Some(Devuelta)),
            ("TD", Some(Devuelta)),
            ("XD", Some(EnProceso)),
            ("E", Some(EnProceso)),
            ("c", Some(EnProceso)),
            ("", None),
            ("ZZ", None),
            ("LIQUIDADAS", None),
            ("L Q", None),
        ] {
            assert_eq!(estado_notificado(estado), esperado, "{estado:?}");
        }
        // Los 34 códigos de STP significan algo, en cualquier combinación de mayúsculas.
        for codigo in stp::ESTADOS {
            assert!(estado_notificado(codigo).is_some(), "{codigo}");
            assert_eq!(estado_notificado(codigo), estado_notificado(&codigo.to_lowercase()), "{codigo}");
        }
    }

    #[test]
    fn la_causa_de_devolucion_como_numero_o_texto() {
        let causa = |v: Value| causa_devolucion(&Some(v));
        assert_eq!(causa_devolucion(&None), Ok(None));
        assert_eq!(causa(Value::Null), Ok(None));
        assert_eq!(causa(json!(1)), Ok(Some(1)));
        assert_eq!(causa(json!(" 14 ")), Ok(Some(14)));
        assert_eq!(causa(json!("")), Ok(None));
        assert_eq!(causa(json!(0)), Ok(None));
        assert_eq!(causa(json!("0")), Ok(None));
        for invalida in [json!(-1), json!("x"), json!(1.5), json!(70_000), json!(true), json!([1]), json!("1e2")] {
            assert!(causa(invalida.clone()).is_err(), "{invalida}");
        }
    }
}
