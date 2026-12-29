//! Patrimonio: las cuentas vinculadas del cliente y los retiros a ellas, el
//! buzón, el Centro Fiscal, el rastreador SPEI con sus aclaraciones, la
//! actividad financiera (`crate::patrimonio`) y el centro de notificaciones
//! (`crate::notificaciones`). Solo el cliente; rutas del grupo `api` del límite
//! por IP (limites.rs), con los nombres en inglés del frontend
//! (`frontend/src/types/wealth.ts`, `frontend/src/types/transfers.ts`).

use axum::{
    extract::State,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use chrono::Utc;
use rust_decimal::Decimal;
use serde::Deserialize;
use uuid::Uuid;

use super::{por_aprobar, status_de, RespuestaPago};
use crate::{
    auth::{sesiones::Origen, Usuario},
    avisos, db,
    error::{AppError, AppResult},
    kyc::{
        aprobaciones::{self, Pedido},
        beneficiarios::Autor,
        contratos,
    },
    notificaciones::{self, Categoria, Lectura, Notificaciones, SolicitudLectura},
    oro::pago_spei::{self, DestinoPago, ReciboPagoOro, SolicitudPagoOro, VistaPreviaPagoOro},
    patrimonio::{
        self,
        aclaraciones::{self, Aclaraciones, Motivo, SolicitudAclaracion, VistaAclaracion},
        actividad::{self, Actividad, Filtro},
        deposito_faltante::{self, ResultadoDepositoFaltante, SolicitudDepositoFaltante},
        documentos::{self, Documento, Documentos},
        impuestos::{self, CentroFiscal, Constancia, EstadoW8ben, SolicitudW8ben},
        modelos::{CuentaRetirada, CuentasVinculadas, ReciboRetiro, RespuestaVinculacion},
        pdf::{self, ArchivoPdf},
        reclamos::{self, ResultadoReclamo},
        transferencias::{self, Direccion, Transferencia, Transferencias},
        verificacion::{self, SolicitudBaja, SolicitudVinculacion},
        SolicitudRetiro,
    },
    routes::extraccion::{Cuerpo, Json, Path, Query},
    state::AppState,
};

/// Con `prototipo` (`MODULOS_PROTOTIPO`), además el W-8BEN (valores de EE. UU.).
pub fn rutas(prototipo: bool) -> Router<AppState> {
    let rutas = Router::new()
        .route("/wealth/linked-accounts", get(cuentas_vinculadas))
        .route("/wealth/linked-accounts/link", post(vincular_cuenta))
        .route("/wealth/linked-accounts/{id}/retire", post(retirar_cuenta_vinculada))
        .route("/wealth/withdraw", post(retirar))
        .route("/wealth/gold/pay-spei", post(pagar_con_oro))
        .route("/wealth/gold/pay-spei/preview", get(vista_previa_pago_con_oro))
        .route("/wealth/documentos", get(listar_documentos))
        .route("/wealth/documentos/{id}", get(ver_documento))
        .route("/wealth/documentos/{id}/pdf", get(descargar_documento))
        .route("/wealth/impuestos", get(ver_impuestos))
        .route("/wealth/impuestos/export.csv", get(exportar_impuestos))
        .route("/wealth/impuestos/constancia", get(ver_constancia))
        .route("/wealth/impuestos/constancia.pdf", get(descargar_constancia))
        .route("/wealth/spei/transfers", get(transferencias_spei))
        .route("/wealth/spei/transfers/{id}", get(transferencia_spei))
        .route("/wealth/spei/disputes", get(aclaraciones_spei).post(abrir_aclaracion))
        .route("/wealth/spei/missing-deposits", post(buscar_deposito_faltante))
        .route("/wealth/spei/deposit-claims", get(listar_reclamos).post(abrir_reclamo))
        .route("/wealth/activity", get(ver_actividad))
        .route("/wealth/notifications", get(notificaciones))
        .route("/wealth/notifications/read", post(marcar_notificaciones));
    if !prototipo {
        return rutas;
    }
    rutas.route("/wealth/impuestos/w8ben", post(certificar_w8ben))
}

/// `?category=&limit=&cursor=` del centro de notificaciones.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaNotificaciones {
    #[serde(default)]
    category: Option<Categoria>,
    limit: Option<i64>,
    cursor: Option<String>,
}

/// `MissingDepositRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudDepositoFaltanteHttp {
    /// La clave de rastreo que da el banco de quien envió.
    tracking_key: String,
    /// La fecha en que lo envió (AAAA-MM-DD).
    sent_on: chrono::NaiveDate,
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
    /// La clave de 3 dígitos del banco de origen.
    sender_bank: String,
}

/// Busca un depósito que el cliente no ve (`MissingDepositResult`). No abre un
/// caso ni lo promete ([`deposito_faltante`]).
async fn buscar_deposito_faltante(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudDepositoFaltanteHttp>,
) -> AppResult<Json<ResultadoDepositoFaltante>> {
    u.exigir_cliente()?;
    let solicitud = SolicitudDepositoFaltante {
        cliente_id: u.cliente_id,
        clave_rastreo: s.tracking_key,
        enviado_el: s.sent_on,
        monto: s.amount,
        banco_emisor: s.sender_bank,
    };
    Ok(Json(deposito_faltante::buscar(&e.pool, &solicitud, u.sesion_id).await?))
}

/// `DepositClaims`: los reclamos del cliente, el más reciente primero (0040).
async fn listar_reclamos(State(e): State<AppState>, u: Usuario) -> AppResult<Json<serde_json::Value>> {
    u.exigir_cliente()?;
    Ok(Json(serde_json::json!({ "claims": reclamos::listar(&e.pool, u.cliente_id).await? })))
}

/// `DepositClaimRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudReclamoHttp {
    tracking_key: String,
    sent_on: chrono::NaiveDate,
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
    sender_bank: String,
    idempotency_key: String,
}

/// Busca el depósito entre los del cliente y, si no está, abre un reclamo (0040): 201 con
/// el nuevo; 200 si se encontró o si repite la clave.
async fn abrir_reclamo(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(s): Json<SolicitudReclamoHttp>,
) -> AppResult<(StatusCode, Json<ResultadoReclamo>)> {
    u.exigir_cliente()?;
    let clave = u.clave(&s.idempotency_key)?;
    let solicitud = SolicitudDepositoFaltante {
        cliente_id: u.cliente_id,
        clave_rastreo: s.tracking_key,
        enviado_el: s.sent_on,
        monto: s.amount,
        banco_emisor: s.sender_bank,
    };
    let r = reclamos::abrir(&e.pool, &solicitud, &clave, u.sesion_id, origen.ip, &origen.dispositivo).await?;
    Ok((status_de(!r.nuevo), Json(r)))
}

/// `?category=&limit=&cursor=` de la actividad financiera.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaActividad {
    #[serde(default)]
    category: Option<Filtro>,
    limit: Option<i64>,
    cursor: Option<String>,
}

/// La actividad financiera del cliente (`Activity`): una página, de lo más
/// reciente a lo más antiguo, con los totales por categoría de la misma foto.
async fn ver_actividad(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaActividad>,
) -> AppResult<Json<Actividad>> {
    u.exigir_cliente()?;
    let filtro = q.category.unwrap_or_default();
    Ok(Json(actividad::listar(&e.pool, u.cliente_id, filtro, q.limit, q.cursor.as_deref()).await?))
}

/// Las notificaciones del cliente (`Notifications`), de la más reciente a la
/// más antigua, con cuántas faltan por leer.
async fn notificaciones(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaNotificaciones>,
) -> AppResult<Json<Notificaciones>> {
    u.exigir_cliente()?;
    let categoria = q.category.unwrap_or_default();
    Ok(Json(notificaciones::listar(&e.pool, u.cliente_id, categoria, q.limit, q.cursor.as_deref()).await?))
}

/// Marca una notificación como leída, o todas (`MarkReadRequest`). Un cuerpo
/// vacío son todas, como el interruptor de la lista de seguimiento; campos
/// desconocidos: 400.
async fn marcar_notificaciones(
    State(e): State<AppState>,
    u: Usuario,
    Cuerpo(cuerpo): Cuerpo,
) -> AppResult<Json<Lectura>> {
    u.exigir_cliente()?;
    let solicitud: SolicitudLectura = if cuerpo.iter().all(u8::is_ascii_whitespace) {
        SolicitudLectura::default()
    } else {
        serde_json::from_slice(&cuerpo).map_err(|e| AppError::validacion(format!("el cuerpo no es válido: {e}")))?
    };
    Ok(Json(notificaciones::marcar(&e.pool, u.cliente_id, &solicitud).await?))
}

/// `?limit=&cursor=` del rastreador SPEI.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaTransferencias {
    limit: Option<i64>,
    cursor: Option<String>,
}

/// Con la pasarela simulada (`MODO_DEMO`), los SPEI salientes no pasan por
/// Banxico: no tienen CEP.
pub(super) fn pasarela_simulada(e: &AppState) -> bool {
    e.pasarela.nombre() == "simulada"
}

/// Los SPEI del cliente (`SpeiTransfers`), del más reciente al más antiguo.
async fn transferencias_spei(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaTransferencias>,
) -> AppResult<Json<Transferencias>> {
    u.exigir_cliente()?;
    let simulada = pasarela_simulada(&e);
    Ok(Json(transferencias::listar(&e.pool, u.cliente_id, simulada, q.limit, q.cursor.as_deref()).await?))
}

/// Un SPEI del cliente (`TrackedTransfer`), por su id o por el de un movimiento
/// del ledger que hizo. 404 si no es suyo.
async fn transferencia_spei(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Transferencia>> {
    u.exigir_cliente()?;
    Ok(Json(transferencias::obtener(&e.pool, u.cliente_id, pasarela_simulada(&e), id).await?))
}

/// Las aclaraciones SPEI del cliente (`SpeiClarifications`).
async fn aclaraciones_spei(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Aclaraciones>> {
    u.exigir_cliente()?;
    Ok(Json(aclaraciones::listar(&e.pool, u.cliente_id).await?))
}

/// `SpeiClarificationRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudAclaracionHttp {
    transfer_id: Uuid,
    direction: Direccion,
    reason: Motivo,
    #[serde(default)]
    description: Option<String>,
    idempotency_key: String,
}

/// Abre una aclaración sobre un SPEI del cliente: 201 con ella; 200 si repite
/// la clave de la misma.
async fn abrir_aclaracion(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(s): Json<SolicitudAclaracionHttp>,
) -> AppResult<(StatusCode, Json<VistaAclaracion>)> {
    u.exigir_cliente()?;
    let solicitud = SolicitudAclaracion {
        cliente_id: u.cliente_id,
        transferencia_id: s.transfer_id,
        direccion: s.direction,
        motivo: s.reason,
        descripcion: s.description,
        clave_idempotencia: u.clave(&s.idempotency_key)?,
        sesion_id: Some(u.sesion_id),
        ip: origen.ip,
        dispositivo: Some(origen.dispositivo.clone()),
    };
    let r = aclaraciones::abrir(&e.pool, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r.aclaracion)))
}

/// `?year=`: el ejercicio (el actual si no viene).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaEjercicio {
    year: Option<i32>,
}

/// El Centro Fiscal (`TaxCenter`): el perfil fiscal, el W-8BEN y el resumen
/// del ejercicio pedido.
async fn ver_impuestos(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaEjercicio>,
) -> AppResult<Json<CentroFiscal>> {
    u.exigir_cliente()?;
    Ok(Json(impuestos::consultar(&e.pool, u.cliente_id, q.year, Utc::now()).await?))
}

/// Certifica (o renueva) el W-8BEN: una versión nueva (201) con el estado
/// que resulta (`W8benState`).
async fn certificar_w8ben(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(s): Json<SolicitudW8ben>,
) -> AppResult<(StatusCode, Json<EstadoW8ben>)> {
    u.exigir_cliente()?;
    let autor = Autor { sesion_id: Some(u.sesion_id), ip: origen.ip, dispositivo: Some(&origen.dispositivo) };
    let estado = impuestos::certificar_w8ben(&e.pool, u.cliente_id, &s, &autor, Utc::now()).await?;
    Ok((StatusCode::CREATED, Json(estado)))
}

/// La exportación contable del ejercicio: CSV (RFC 4180) para descargar.
async fn exportar_impuestos(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaEjercicio>,
) -> AppResult<Response> {
    u.exigir_cliente()?;
    let (nombre, contenido) = impuestos::exportar_csv(&e.pool, u.cliente_id, q.year, Utc::now()).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8; header=present".to_owned()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{nombre}\"")),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        contenido,
    )
        .into_response())
}

/// La constancia de retenciones del ejercicio (`TaxCertificate`) en JSON: lo
/// que dibuja `constancia.pdf`, y contra lo que se verifica su resumen.
async fn ver_constancia(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaEjercicio>,
) -> AppResult<Json<Constancia>> {
    u.exigir_cliente()?;
    Ok(Json(impuestos::constancia(&e.pool, u.cliente_id, q.year, Utc::now()).await?))
}

/// La constancia de retenciones del ejercicio en PDF, escrita en el servidor.
async fn descargar_constancia(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaEjercicio>,
) -> AppResult<Response> {
    u.exigir_cliente()?;
    Ok(respuesta_pdf(pdf::constancia(&e.pool, u.cliente_id, q.year, Utc::now()).await?))
}

/// Un PDF para descargar: sin caché (es del cliente y lleva sus datos) y con
/// el resumen SHA-256 del JSON que dibuja en `X-Document-Digest`.
fn respuesta_pdf(a: ArchivoPdf) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/pdf".to_owned()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", a.nombre)),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static(pdf::CABECERA_RESUMEN), a.resumen),
        ],
        a.bytes,
    )
        .into_response()
}

/// `?before=AAAA-MM` del buzón: los meses anteriores a ese.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaDocumentos {
    before: Option<String>,
}

/// El buzón (`Documents`): estados de cuenta de cada mes con actividad y
/// comprobantes de operación, el más reciente primero, por ventanas de
/// [`documentos::MESES_EN_LISTA`] meses.
async fn listar_documentos(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaDocumentos>,
) -> AppResult<Json<Documentos>> {
    u.exigir_cliente()?;
    Ok(Json(documentos::listar(&e.pool, u.cliente_id, q.before.as_deref()).await?))
}

/// Un documento completo (`Document`): `co_<orden>` o `ec_<AAAA-MM>`. 404 si
/// no existe o no es del cliente.
async fn ver_documento(State(e): State<AppState>, u: Usuario, Path(id): Path<String>) -> AppResult<Json<Documento>> {
    u.exigir_cliente()?;
    Ok(Json(documentos::obtener(&e.pool, u.cliente_id, &id).await?))
}

/// El mismo documento en PDF, escrito en el servidor: cifras exactas, el
/// resumen SHA-256 de su JSON y el sello de Proof of Reserve.
async fn descargar_documento(State(e): State<AppState>, u: Usuario, Path(id): Path<String>) -> AppResult<Response> {
    u.exigir_cliente()?;
    Ok(respuesta_pdf(pdf::documento(&e.pool, u.cliente_id, &id).await?))
}

/// Las cuentas vinculadas activas del cliente (`LinkedAccounts`): a dónde
/// puede retirar, con sus verificaciones en curso o recientes y sus máximos.
/// Con `MODO_DEMO`, la primera consulta vincula la de demostración.
async fn cuentas_vinculadas(State(e): State<AppState>, u: Usuario) -> AppResult<Json<CuentasVinculadas>> {
    u.exigir_cliente()?;
    Ok(Json(patrimonio::cuentas_vinculadas(&e.pool, &e.config, &*e.pasarela, u.cliente_id).await?))
}

/// `LinkRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudVinculacionHttp {
    /// 18 dígitos con el dígito verificador de Banxico.
    clabe: String,
}

/// Vincula una cuenta propia: verifica la CLABE con un centavo SPEI y el
/// titular de su CEP (`LinkResponse`). 201 con la verificación nueva; 200 si
/// esa CLABE ya estaba en verificación (la misma). Pide verificación
/// reforzada: agrega un destino de retiros.
async fn vincular_cuenta(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(s): Json<SolicitudVinculacionHttp>,
) -> AppResult<(StatusCode, Json<RespuestaVinculacion>)> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    let solicitud = SolicitudVinculacion {
        cliente_id: u.cliente_id,
        clabe: s.clabe,
        sesion_id: u.sesion_id,
        ip: origen.ip,
        dispositivo: origen.dispositivo,
    };
    let r = verificacion::iniciar(&e.pool, &e.config, &*e.pasarela, &solicitud).await?;
    if r.creada {
        avisos::despachar_ya(&e);
    }
    Ok((status_de(!r.creada), Json(RespuestaVinculacion { verificacion: r.verificacion })))
}

/// Da de baja, para siempre, una cuenta vinculada del cliente
/// (`RetiredLinkedAccount`). Pide verificación reforzada. Repetirla responde
/// lo mismo; una ajena o inexistente, 404.
async fn retirar_cuenta_vinculada(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Path(id): Path<Uuid>,
) -> AppResult<Json<CuentaRetirada>> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    let solicitud = SolicitudBaja {
        cliente_id: u.cliente_id,
        cuenta_vinculada_id: id,
        sesion_id: u.sesion_id,
        ip: origen.ip,
        dispositivo: origen.dispositivo,
    };
    let baja = verificacion::retirar_cuenta(&e.pool, &solicitud).await?;
    if baja.nueva {
        avisos::despachar_ya(&e);
    }
    Ok(Json(baja.cuenta))
}

/// `WithdrawalRequest`. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudRetiroHttp {
    linked_account_id: Uuid,
    /// MXN con a lo más 2 decimales (SPEI liquida en centavos).
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
    idempotency_key: String,
}

/// Retira efectivo disponible a una cuenta vinculada: 201 con el recibo
/// (`WithdrawalReceipt`, en proceso); 200 si repite una clave ya usada para
/// el mismo retiro, con su estado actual.
async fn retirar(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudRetiroHttp>,
) -> AppResult<RespuestaPago<ReciboRetiro>> {
    u.exigir_cliente()?;
    super::exigir_contratos(&e, &u, contratos::PARA_PESOS).await?;
    super::exigir_spei(&e)?;
    // El dinero sale de la cuenta: verificación reforzada (0022).
    u.exigir_step_up()?;
    let solicitud = SolicitudRetiro {
        cliente_id: u.cliente_id,
        cuenta_vinculada_id: s.linked_account_id,
        monto: s.amount,
        clave_idempotencia: u.clave(&s.idempotency_key)?,
    };
    if aprobaciones::es_de_empresa(&e.pool, &u).await? {
        let (_, orden) = patrimonio::orden_de_retiro(&e.pool, &e.config, &solicitud).await?;
        let s = aprobaciones::solicitar(&e, &u, solicitud.clave_idempotencia, Pedido::Spei(orden)).await?;
        return Ok(RespuestaPago::PorAprobar(Box::new(s)));
    }
    let r = db::con_sesion(u.sesion_id, patrimonio::retirar(&e.pool, &e.config, &solicitud)).await?;
    Ok(RespuestaPago::Hecho(status_de(r.idempotente), r.recibo))
}

/// El tercero de un pago con oro (`GoldSpeiBeneficiary`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BeneficiarioPagoHttp {
    clabe: String,
    name: String,
    #[serde(default)]
    rfc_curp: Option<String>,
}

/// `GoldSpeiPaymentRequest`: a una cuenta vinculada (`linked_account_id`) o a
/// un tercero (`beneficiary`), uno solo. Campos desconocidos: 400.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudPagoOroHttp {
    quote_id: Uuid,
    /// MXN con a lo más 2 decimales: lo que recibe el destino.
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
    /// El oro que el cliente vio que se vende (mg, a lo más 3 decimales).
    #[serde(with = "rust_decimal::serde::str")]
    expected_gold_mg: Decimal,
    #[serde(default)]
    linked_account_id: Option<Uuid>,
    #[serde(default)]
    beneficiary: Option<BeneficiarioPagoHttp>,
    #[serde(default)]
    concept: Option<String>,
    #[serde(default)]
    numeric_reference: Option<i32>,
    idempotency_key: String,
}

/// Paga pesos por SPEI con oro asignado: en una transacción vende el oro
/// exacto a la compra (con su diferencial), registra la enajenación en los
/// lotes fiscales, abona los pesos y deja la orden SPEI en proceso. 201 con
/// el recibo (`GoldSpeiPaymentReceipt`); 200 si repite la clave del mismo pago.
async fn pagar_con_oro(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudPagoOroHttp>,
) -> AppResult<RespuestaPago<ReciboPagoOro>> {
    u.exigir_cliente()?;
    super::exigir_contratos(&e, &u, contratos::PARA_ORO).await?;
    let destino = match (s.linked_account_id, s.beneficiary) {
        (Some(id), None) => DestinoPago::Vinculada(id),
        (None, Some(b)) => DestinoPago::Tercero { clabe: b.clabe, nombre: b.name, rfc_curp: b.rfc_curp },
        _ => {
            return Err(AppError::validacion(
                "indica a dónde va el pago: una cuenta vinculada (linked_account_id) o un beneficiario, no los dos",
            ))
        }
    };
    super::exigir_spei(&e)?;
    // El oro y el dinero salen de la bóveda: verificación reforzada (0022).
    u.exigir_step_up()?;
    let solicitud = SolicitudPagoOro {
        cliente_id: u.cliente_id,
        cotizacion_id: s.quote_id,
        monto: s.amount,
        esperado_mg: s.expected_gold_mg,
        destino,
        concepto: s.concept,
        referencia_numerica: s.numeric_reference,
        clave_idempotencia: u.clave(&s.idempotency_key)?,
    };
    if let Some(r) = por_aprobar(&e, &u, &solicitud.clave_idempotencia, || Pedido::OroSpei(solicitud.clone())).await? {
        return Ok(r);
    }
    let r = db::con_sesion(u.sesion_id, pago_spei::pagar(&e.pool, &e.config, &solicitud)).await?;
    Ok(RespuestaPago::Hecho(status_de(r.idempotente), r.recibo))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaPagoOro {
    quote_id: Uuid,
    #[serde(with = "rust_decimal::serde::str")]
    amount: Decimal,
}

/// Lo que haría el pago con esta cotización (`GoldSpeiPaymentPreview`): el
/// oro que se vende, su diferencial y la enajenación (contraprestación, costo
/// promedio liberado y ganancia o pérdida nominal). No escribe nada.
async fn vista_previa_pago_con_oro(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<ConsultaPagoOro>,
) -> AppResult<Json<VistaPreviaPagoOro>> {
    u.exigir_cliente()?;
    Ok(Json(pago_spei::vista_previa(&e.pool, &e.config, u.cliente_id, q.quote_id, q.amount).await?))
}
