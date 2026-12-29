//! Rutas de operador: SPEI entrante, retenciones, KYC, crédito y el ISR
//! retenido de los mutuos (por enterar y sus enteros al SAT; 0033). El
//! operador no tiene acceso a PLD: la consola de cumplimiento vive en
//! `/api/v1/aml`.

use axum::{
    extract::State,
    http::StatusCode,
    routing::{get, post},
    Router,
};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::status_de;
use crate::{
    auth::{
        retiros::{self, SolicitudRetiro, VistaRetiro},
        Usuario,
    },
    avisos::{self, Cambio},
    error::{AppError, AppResult},
    kyc::{
        self,
        empresa::{self, CasoEmpresa, DictamenEmpresa, EmpresaEnRevision},
        representante::{self, VistaCambio},
        DictamenKyc,
    },
    ledger::{self, Movimiento},
    models::{
        kyc::ClienteVista,
        sofom::{Credito, TransaccionSofom},
    },
    oro::{
        fideicomisos::{self, ConsolaOro, ConstanciaNueva, DetalleFideicomiso, LoteNuevo, RetiroNuevo, Revision},
        registros::{self, SolicitudRegistro, VistaRegistro},
    },
    patrimonio::{
        aclaraciones::{self, AclaracionEnCola, AclaracionOperador, CasoAclaracion, EstadoAclaracion},
        notas::{self, Cambio as CambioCaso, NotaPorAprobar, Plantilla},
        reclamos::{self, CambioReclamo, CasoReclamo, ReclamoOperador},
    },
    routes::extraccion::{Json, Path, Query},
    sofom::{
        credito::{self, ResultadoCastigo, ResultadoCredito, ResultadoPago},
        isr::{self, CuentaIsr, ResultadoEntero, SolicitudEntero},
    },
    spei::{
        inbound::{
            self, Origen, PagoDistinto, ResultadoAbono, ResultadoAnulacion, ResultadoCorreccion, ResultadoDescarte,
            SiNoAcreditable, SolicitudAnulacion, SolicitudCorreccion, SolicitudDescarte,
        },
        outbound::{self, ResultadoResolucion, SolicitudResolucion},
        IdentidadSpei,
    },
    state::AppState,
};

/// Con `prototipo` (`MODULOS_PROTOTIPO`), además los créditos, el capital y el
/// ISR de la SOFOM.
pub fn rutas(prototipo: bool) -> Router<AppState> {
    let rutas = Router::new()
        .route("/operaciones/spei/recibidos/{id}/correccion", post(corregir_spei))
        .route("/operaciones/spei/recibidos/{id}/anulacion", post(anular_spei))
        .route("/operaciones/spei/enviados/{id}/reembolso", post(reembolsar_spei_enviado))
        .route("/operaciones/spei/en-revision/{id}/descarte", post(descartar_spei_retenido))
        .route("/operaciones/spei/aclaraciones", get(aclaraciones_activas))
        .route("/operaciones/spei/aclaraciones/{id}", get(caso_aclaracion).post(cambiar_aclaracion))
        .route("/operaciones/spei/reclamos-deposito", get(reclamos_activos))
        .route("/operaciones/spei/reclamos-deposito/{id}", get(caso_reclamo).post(cambiar_reclamo))
        .route("/operaciones/notas", get(notas_por_aprobar))
        .route("/operaciones/notas/plantillas", get(plantillas_de_nota))
        .route("/operaciones/notas/{id}/aprobar", post(aprobar_nota))
        .route("/operaciones/notas/{id}/rechazar", post(rechazar_nota))
        .route("/operaciones/factores", get(retiros_de_factores).post(solicitar_retiro_factores))
        .route("/operaciones/factores/{id}/decidir", post(decidir_retiro_factores))
        .route("/operaciones/factores/{id}/cancelar", post(cancelar_retiro_factores))
        .route("/operaciones/depositos", post(deposito))
        .route("/operaciones/retenciones", post(retencion))
        .route("/operaciones/kyc/pendientes", get(kyc_pendientes))
        .route("/operaciones/kyc/declaraciones-faltantes", get(declaraciones_faltantes))
        .route("/operaciones/kyc/{cliente_id}", get(caso_kyc).post(dictamen_kyc))
        .route("/operaciones/kyc/empresas/pendientes", get(empresas_pendientes))
        .route("/operaciones/kyc/empresas/{cliente_id}", get(caso_empresa).post(dictamen_empresa))
        .route("/operaciones/kyc/representantes", get(representantes_pendientes))
        .route("/operaciones/kyc/representantes/{id}/revisar", post(revisar_representante))
        .route("/operaciones/kyc/representantes/{id}/aprobar", post(aprobar_representante))
        .route("/operaciones/kyc/representantes/{id}/rechazar", post(rechazar_representante))
        .route("/operaciones/oro/solicitudes", get(registros_oro))
        .route("/operaciones/oro/solicitudes/{id}/aprobar", post(aprobar_registro_oro))
        .route("/operaciones/oro/solicitudes/{id}/rechazar", post(rechazar_registro_oro))
        .route("/operaciones/oro/solicitudes/{id}/cancelar", post(cancelar_registro_oro))
        .route("/operaciones/oro/fideicomisos/{id}/solicitudes", post(solicitar_registro_oro))
        .route("/operaciones/oro/fideicomisos", get(consola_oro))
        .route("/operaciones/oro/fideicomisos/{id}", get(fideicomiso_oro))
        .route("/operaciones/oro/fideicomisos/{id}/lingotes/revision", post(revisar_lingotes))
        .route("/operaciones/oro/fideicomisos/{id}/retiros/revision", post(revisar_retiro))
        .route("/operaciones/oro/fideicomisos/{id}/constancias/revision", post(revisar_constancia))
        .route("/operaciones/usuarios/{id}/revocar-sesiones", post(revocar_sesiones));
    if !prototipo {
        return rutas;
    }
    rutas
        .route("/operaciones/creditos", get(listar_creditos).post(originar_credito))
        .route("/operaciones/creditos/{id}/pagos", post(pagar_credito))
        .route("/operaciones/creditos/{id}/castigo", post(castigar_credito))
        .route("/operaciones/capital", post(aportar_capital))
        .route("/operaciones/isr", get(cuenta_isr))
        .route("/operaciones/isr/enteros", post(enterar_isr))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudDeposito {
    clabe: String,
    #[serde(with = "rust_decimal::serde::str")]
    monto: Decimal,
    /// Clave de participante SPEI del emisor (5 dígitos, p. ej. 40012).
    banco_emisor: String,
    /// Día de operación SPEI (AAAA-MM-DD).
    fecha_operacion: chrono::NaiveDate,
    /// Clave de rastreo: junto con emisor y fecha identifica el pago y hace
    /// la operación idempotente.
    clave_rastreo: String,
    concepto: Option<String>,
    /// Si el pago es la devolución de una orden nuestra: la clave de rastreo
    /// de la orden. Se aplica a la orden (reembolso único), nunca como abono.
    #[serde(default)]
    clave_rastreo_devolucion: Option<String>,
    /// Causa Banxico de la devolución (1 a 99).
    #[serde(default)]
    causa_devolucion: Option<i16>,
    /// Abono previo (transacción) del que este pago es distinto, cuando la
    /// captura recibió SPEI_POSIBLE_DUPLICADO. Requiere `motivo`.
    #[serde(default)]
    distinto_de: Option<Uuid>,
    #[serde(default)]
    motivo: Option<String>,
}

/// SPEI entrante capturado por el operador (conciliación manual). Pasa por el
/// mismo proceso que el webhook del proveedor: misma identidad de pago, así
/// que un pago capturado a mano y notificado por el proveedor se abona una
/// sola vez. Si la cuenta no puede recibir, se rechaza la captura (el operador
/// decide la devolución). Con `clave_rastreo_devolucion`, el pago se registra
/// como devolución de esa orden: solo una orden liquidada, que regresa a su
/// CLABE ordenante, que no es del operador y que el proveedor informa
/// devuelta en ese momento. Con `distinto_de` y `motivo`, el operador
/// confirma que el pago es distinto del abono previo que señaló la búsqueda
/// de posibles duplicados (auditado).
async fn deposito(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudDeposito>,
) -> AppResult<(StatusCode, Json<ResultadoAbono>)> {
    u.exigir_operador()?;
    // Mismo filtro que la notificación del proveedor.
    let rastreo_devuelto = match s.clave_rastreo_devolucion.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(r) => {
            let r = r.to_ascii_uppercase();
            if r.len() > 30 || !r.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(AppError::validacion(
                    "clave_rastreo_devolucion debe tener de 1 a 30 caracteres alfanuméricos",
                ));
            }
            Some(r)
        }
    };
    let causa_devolucion = match s.causa_devolucion {
        Some(c) if !(1..=99).contains(&c) => return Err(AppError::validacion("causa_devolucion debe ser de 1 a 99")),
        otra => otra,
    };
    let distinto = match (s.distinto_de, s.motivo.as_deref()) {
        (Some(transaccion_id), Some(motivo)) => Some(PagoDistinto { transaccion_id, motivo: motivo.to_owned() }),
        (None, None) => None,
        _ => return Err(AppError::validacion("distinto_de y motivo van juntos")),
    };
    if distinto.is_some() && rastreo_devuelto.is_some() {
        return Err(AppError::validacion("una devolución no se declara distinta de un abono"));
    }
    let raw_payload = serde_json::json!({
        "clabe": s.clabe,
        "monto": s.monto.to_string(),
        "banco_emisor": s.banco_emisor,
        "fecha_operacion": s.fecha_operacion,
        "clave_rastreo": s.clave_rastreo,
        "concepto": s.concepto,
        "claveRastreoDevolucion": rastreo_devuelto,
        "causa_devolucion": causa_devolucion,
        "distinto_de": s.distinto_de,
        "motivo": s.motivo,
    });
    let abono = inbound::Abono {
        identidad: IdentidadSpei::nueva(&s.banco_emisor, s.fecha_operacion, &s.clave_rastreo)?,
        institucion_receptora: None,
        receptor_clabe: s.clabe.trim().to_owned(),
        monto: s.monto,
        nombre_ordenante: None,
        cuenta_ordenante: None,
        rfc_curp_ordenante: None,
        referencia_numerica: None,
        concepto: s.concepto,
        tipo_pago: None,
        rastreo_devuelto,
        causa_devolucion,
        id_proveedor: None,
        raw_payload,
    };
    let r = match &distinto {
        None if abono.rastreo_devuelto.is_some() => {
            inbound::capturar_devolucion(&e.pool, &*e.pasarela, &e.config.pld, &e.config.spei, &abono, u.cliente_id)
                .await?
        }
        Some(d) => {
            inbound::abonar_pago_distinto(&e.pool, &e.config.pld, &e.config.spei, &abono, u.cliente_id, d).await?
        }
        None => {
            inbound::abonar(
                &e.pool,
                &e.config.pld,
                &e.config.spei,
                &abono,
                Origen::Operador(u.cliente_id),
                SiNoAcreditable::Rechazar,
            )
            .await?
        }
    };
    Ok((status_de(r.idempotente), Json(r)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudRetencion {
    cuenta_id: Uuid,
    #[serde(with = "rust_decimal::serde::str")]
    monto: Decimal,
    motivo: String,
    #[serde(default)]
    liberar: bool,
    clave_idempotencia: String,
}

async fn retencion(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudRetencion>,
) -> AppResult<(StatusCode, Json<Movimiento>)> {
    u.exigir_operador()?;
    let r = ledger::Retencion {
        cuenta_id: s.cuenta_id,
        monto: s.monto,
        motivo: s.motivo,
        liberar: s.liberar,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let m = ledger::retener(&e.pool, &r).await?;
    Ok((status_de(m.idempotente), Json(m)))
}

/// Los fideicomisos del oro, el inventario vivo y las tarifas de custodia (solo lectura).
async fn consola_oro(State(e): State<AppState>, u: Usuario) -> AppResult<Json<ConsolaOro>> {
    u.exigir_operador_o_auditor()?;
    Ok(Json(fideicomisos::consola(&e.pool, &e.config).await?))
}

/// Un fideicomiso con sus lingotes (con su ubicación) y sus constancias.
async fn fideicomiso_oro(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<DetalleFideicomiso>> {
    u.exigir_operador_o_auditor()?;
    Ok(Json(fideicomisos::detalle(&e.pool, &e.config, id).await?))
}

/// Revisa un lote de lingotes contra el inventario. No registra nada: devuelve
/// la sentencia para el DBA. Queda en el registro del servicio quién lo pidió.
async fn revisar_lingotes(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(lote): Json<LoteNuevo>,
) -> AppResult<Json<Revision>> {
    u.exigir_operador()?;
    let r = fideicomisos::revisar_lote(&e.pool, &e.config, id, &lote).await;
    registrar_revision("lote de lingotes", &u, id, &r);
    Ok(Json(r?))
}

/// Lo mismo con lingotes que salen de la bóveda.
async fn revisar_retiro(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(r): Json<RetiroNuevo>,
) -> AppResult<Json<Revision>> {
    u.exigir_operador()?;
    let r = fideicomisos::revisar_retiro(&e.pool, id, &r).await;
    registrar_revision("retiro de lingotes", &u, id, &r);
    Ok(Json(r?))
}

/// Lo mismo con una constancia de la fiduciaria.
async fn revisar_constancia(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(c): Json<ConstanciaNueva>,
) -> AppResult<Json<Revision>> {
    u.exigir_operador()?;
    let r = fideicomisos::revisar_constancia(&e.pool, &e.config, id, &c).await;
    registrar_revision("constancia", &u, id, &r);
    Ok(Json(r?))
}

/// Los registros pedidos, por decidir y decididos (0039): también los lee un auditor.
async fn registros_oro(
    State(e): State<AppState>,
    u: Usuario,
    Query(f): Query<FiltroPendientes>,
) -> AppResult<Json<Vec<VistaRegistro>>> {
    u.exigir_operador_o_auditor()?;
    Ok(Json(registros::lista(&e.pool, &u, f.limite.unwrap_or(50)).await?))
}

/// Pide un alta, un retiro o una constancia ya revisados: 201; 200 si repite la clave.
async fn solicitar_registro_oro(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudRegistro>,
) -> AppResult<(StatusCode, Json<VistaRegistro>)> {
    u.exigir_operador()?;
    let (vista, nueva) = registros::solicitar(&e.pool, &e.config, &u, id, &s).await?;
    Ok((status_de(!nueva), Json(vista)))
}

/// Lo que el operador tiene en pantalla al decidir.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Huella {
    huella: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Motivo {
    motivo: String,
}

/// Otro operador lo aprueba y queda registrado, con verificación reforzada (la
/// base de datos la exige con su sesión, después de comprobar que no lo pidió él).
async fn aprobar_registro_oro(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(h): Json<Huella>,
) -> AppResult<Json<VistaRegistro>> {
    Ok(Json(registros::aprobar(&e.pool, &u, id, &h.huella).await?))
}

async fn rechazar_registro_oro(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(m): Json<Motivo>,
) -> AppResult<Json<VistaRegistro>> {
    Ok(Json(registros::cerrar(&e.pool, &u, id, Some(&m.motivo)).await?))
}

async fn cancelar_registro_oro(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<VistaRegistro>> {
    Ok(Json(registros::cerrar(&e.pool, &u, id, None).await?))
}

/// Los cambios de representante que esperan a la mesa de KYC (0039).
async fn representantes_pendientes(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<VistaCambio>>> {
    u.exigir_operador()?;
    Ok(Json(representante::pendientes(&e.pool, u.cliente_id).await?))
}

async fn revisar_representante(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(h): Json<Huella>,
) -> AppResult<Json<VistaCambio>> {
    Ok(Json(representante::revisar(&e.pool, &u, id, &h.huella).await?))
}

/// Otro operador lo aprueba y se hace; a la empresa se le avisa por correo.
async fn aprobar_representante(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(h): Json<Huella>,
) -> AppResult<Json<VistaCambio>> {
    let vista = avisos::hasta_el_final(async move {
        let vista = representante::aprobar(&e.pool, &u, id, &h.huella).await?;
        avisos::cambio_de_cuenta(&e, vista.empresa_id, Cambio::RepresentanteCambiado, None).await;
        Ok(vista)
    })
    .await?;
    Ok(Json(vista))
}

async fn rechazar_representante(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(m): Json<Motivo>,
) -> AppResult<Json<VistaCambio>> {
    Ok(Json(representante::rechazar(&e.pool, &u, id, &m.motivo).await?))
}

fn registrar_revision(que: &str, u: &Usuario, fideicomiso: Uuid, r: &AppResult<Revision>) {
    let (resultado, hash) = match r {
        Ok(r) => ("cuadra", r.hash_inventario.as_str()),
        Err(e) => (e.codigo(), ""),
    };
    tracing::info!(target: "oro", operador = %u.cliente_id, sesion = %u.sesion_id, %fideicomiso, resultado, hash, "revisión de {que}");
}

async fn dictamen_kyc(
    State(e): State<AppState>,
    u: Usuario,
    Path(cliente_id): Path<Uuid>,
    Json(d): Json<DictamenKyc>,
) -> AppResult<Json<ClienteVista>> {
    u.exigir_operador()?;
    Ok(Json(kyc::dictaminar(&e.pool, u.cliente_id, cliente_id, &d).await?))
}

/// El expediente para el dictamen: la identidad, las declaraciones del cliente
/// (su PEP declarada incluida), los contratos, cada resultado del proveedor y
/// el historial; sin la determinación de cumplimiento.
async fn caso_kyc(
    State(e): State<AppState>,
    u: Usuario,
    Path(cliente_id): Path<Uuid>,
) -> AppResult<Json<kyc::dictamen::CasoKyc>> {
    u.exigir_operador()?;
    Ok(Json(kyc::dictamen::caso(&e.pool, cliente_id).await?))
}

/// La fila de revisión de los expedientes de empresa (0036).
async fn empresas_pendientes(
    State(e): State<AppState>,
    u: Usuario,
    Query(f): Query<FiltroPendientes>,
) -> AppResult<Json<Vec<EmpresaEnRevision>>> {
    u.exigir_operador()?;
    Ok(Json(empresa::pendientes(&e.pool, f.limite.unwrap_or(100)).await?))
}

/// El expediente de una empresa, su representante legal y sus papeles.
async fn caso_empresa(
    State(e): State<AppState>,
    u: Usuario,
    Path(cliente_id): Path<Uuid>,
) -> AppResult<Json<CasoEmpresa>> {
    u.exigir_operador()?;
    Ok(Json(empresa::caso(&e.pool, cliente_id, u.cliente_id).await?))
}

/// VERIFICADA o RECHAZADA (con motivo), sobre el envío que el operador revisó.
async fn dictamen_empresa(
    State(e): State<AppState>,
    u: Usuario,
    Path(cliente_id): Path<Uuid>,
    Json(d): Json<DictamenEmpresa>,
) -> AppResult<Json<CasoEmpresa>> {
    u.exigir_operador()?;
    Ok(Json(empresa::dictaminar(&e.pool, u.cliente_id, cliente_id, &d).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FiltroPendientes {
    limite: Option<i64>,
}

/// Expedientes EN_REVISION con el resultado del proveedor (la cola del
/// operador en la consola de operaciones), el envío más antiguo primero.
async fn kyc_pendientes(
    State(e): State<AppState>,
    u: Usuario,
    Query(f): Query<FiltroPendientes>,
) -> AppResult<Json<Vec<kyc::dictamen::PendienteRevision>>> {
    u.exigir_operador()?;
    Ok(Json(kyc::dictamen::pendientes(&e.pool, f.limite.unwrap_or(100)).await?))
}

/// `GET /operaciones/kyc/declaraciones-faltantes`.
#[derive(Serialize)]
struct DeclaracionesFaltantes {
    total: i64,
    clientes: Vec<kyc::expediente::SinDeclaraciones>,
}

/// Los clientes verificados antes de que se pidieran las declaraciones PLD
/// (0017), para pedírselas. Solo lectura.
async fn declaraciones_faltantes(
    State(e): State<AppState>,
    u: Usuario,
    Query(f): Query<FiltroPendientes>,
) -> AppResult<Json<DeclaracionesFaltantes>> {
    u.exigir_operador()?;
    let (clientes, total) = kyc::expediente::sin_declaraciones(&e.pool, f.limite.unwrap_or(100)).await?;
    Ok(Json(DeclaracionesFaltantes { total, clientes }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Limite {
    limite: Option<i64>,
}

async fn listar_creditos(
    State(e): State<AppState>,
    u: Usuario,
    Query(q): Query<Limite>,
) -> AppResult<Json<Vec<Credito>>> {
    u.exigir_operador()?;
    Ok(Json(credito::listar_creditos(&e.pool, q.limite.unwrap_or(100)).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudCreditoHttp {
    acreditado_id: Uuid,
    #[serde(with = "rust_decimal::serde::str")]
    principal: Decimal,
    #[serde(with = "rust_decimal::serde::str")]
    tasa_anual: Decimal,
    plazo_dias: i32,
    destino: Option<String>,
    clabe_destino: String,
    clave_idempotencia: String,
}

async fn originar_credito(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudCreditoHttp>,
) -> AppResult<(StatusCode, Json<ResultadoCredito>)> {
    u.exigir_operador()?;
    let solicitud = credito::SolicitudCredito {
        acreditado_id: s.acreditado_id,
        principal: s.principal,
        tasa_anual: s.tasa_anual,
        plazo_dias: s.plazo_dias,
        destino: s.destino,
        clabe_destino: s.clabe_destino,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = credito::originar(&e.pool, &e.config.pld, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudPago {
    #[serde(with = "rust_decimal::serde::str")]
    principal: Decimal,
    #[serde(with = "rust_decimal::serde::str")]
    interes: Decimal,
    clave_idempotencia: String,
}

async fn pagar_credito(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudPago>,
) -> AppResult<(StatusCode, Json<ResultadoPago>)> {
    u.exigir_operador()?;
    let p = credito::PagoCredito {
        credito_id: id,
        principal: s.principal,
        interes: s.interes,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = credito::pagar(&e.pool, &p).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudCapital {
    #[serde(with = "rust_decimal::serde::str")]
    monto: Decimal,
    referencia: Option<String>,
    clave_idempotencia: String,
}

#[derive(Serialize)]
struct RespuestaCapital {
    transaccion: TransaccionSofom,
    idempotente: bool,
}

async fn aportar_capital(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudCapital>,
) -> AppResult<(StatusCode, Json<RespuestaCapital>)> {
    u.exigir_operador()?;
    let (transaccion, idempotente) =
        credito::aportar_capital(&e.pool, s.monto, s.referencia, u.clave(&s.clave_idempotencia)?).await?;
    Ok((status_de(idempotente), Json(RespuestaCapital { transaccion, idempotente })))
}

/// El ISR retenido de los mutuos, enterado y por enterar, por periodo.
async fn cuenta_isr(State(e): State<AppState>, u: Usuario) -> AppResult<Json<CuentaIsr>> {
    u.exigir_operador()?;
    Ok(Json(isr::cuenta(&e.pool).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudEnteroHttp {
    /// "AAAA-MM": el mes de las retenciones que se enteran.
    periodo: String,
    #[serde(with = "rust_decimal::serde::str")]
    monto: Decimal,
    /// La línea de captura o la operación bancaria del pago al SAT.
    referencia_sat: String,
    clave_idempotencia: String,
}

/// Registra el entero al SAT del ISR retenido de un periodo (LISR art. 54):
/// sale de la caja y queda en la cuenta por pagar con el operador que lo hizo.
async fn enterar_isr(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudEnteroHttp>,
) -> AppResult<(StatusCode, Json<ResultadoEntero>)> {
    u.exigir_operador()?;
    let solicitud = SolicitudEntero {
        periodo: s.periodo,
        monto: s.monto,
        referencia_sat: s.referencia_sat,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = isr::enterar(&e.pool, u.cliente_id, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

/// Castigo de un crédito vencido: la pérdida la absorbe el capital de la SOFOM.
async fn castigar_credito(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<ResultadoCastigo>> {
    u.exigir_operador()?;
    Ok(Json(credito::castigar(&e.pool, id).await?))
}

/// Invalida de inmediato todos los JWT de una persona (baja de un operador,
/// credenciales comprometidas, etc.).
async fn revocar_sesiones(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<StatusCode> {
    u.exigir_operador()?;
    crate::auth::revocar_sesiones(&e.pool, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudCorreccionHttp {
    #[serde(with = "rust_decimal::serde::str")]
    monto: Decimal,
    motivo: String,
    clave_idempotencia: String,
}

/// Corrige (total o parcialmente) un SPEI recibido que se abonó por error:
/// cargo al cliente y a la reserva ligado al abono original, nunca más que su
/// monto. Requiere saldo disponible (si el cliente ya lo gastó, primero se
/// gestiona la recuperación).
async fn corregir_spei(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudCorreccionHttp>,
) -> AppResult<(StatusCode, Json<ResultadoCorreccion>)> {
    u.exigir_operador()?;
    let solicitud = SolicitudCorreccion {
        spei_inbound_id: id,
        monto: s.monto,
        motivo: s.motivo,
        operador_id: u.cliente_id,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = inbound::corregir(&e.pool, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SolicitudMotivoHttp {
    motivo: String,
    clave_idempotencia: String,
}

/// Anula una captura manual errónea (CLABE o monto equivocados): corrige lo
/// que falte del abono y libera su identidad, para que el pago real (webhook
/// o nueva captura) se abone a la cuenta correcta. Solo capturas del operador.
async fn anular_spei(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudMotivoHttp>,
) -> AppResult<(StatusCode, Json<ResultadoAnulacion>)> {
    u.exigir_operador()?;
    let solicitud = SolicitudAnulacion {
        spei_inbound_id: id,
        motivo: s.motivo,
        operador_id: u.cliente_id,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = inbound::anular(&e.pool, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

/// Las aclaraciones SPEI activas de los clientes (0025), la más antigua
/// primero, con el monto, el cliente, quién la revisa y la fecha objetivo.
async fn aclaraciones_activas(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<AclaracionEnCola>>> {
    u.exigir_operador()?;
    Ok(Json(aclaraciones::cola(&e.pool).await?))
}

/// Una aclaración (abierta o cerrada), con el SPEI como lo ve su cliente y la
/// bitácora del personal (0032).
async fn caso_aclaracion(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<CasoAclaracion>> {
    u.exigir_operador()?;
    Ok(Json(aclaraciones::caso(&e.pool, super::patrimonio::pasarela_simulada(&e), id).await?))
}

/// A dónde pasa una aclaración: en revisión, resuelta o rechazada.
#[derive(Deserialize)]
enum EstadoAclaracionHttp {
    #[serde(rename = "EN_REVISION")]
    EnRevision,
    #[serde(rename = "RESUELTA")]
    Resuelta,
    #[serde(rename = "RECHAZADA")]
    Rechazada,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CambioAclaracionHttp {
    estado: EstadoAclaracionHttp,
    /// Para el cliente, obligatoria al cerrarla: el código de una plantilla aprobada...
    #[serde(default)]
    plantilla: Option<String>,
    /// ...o un texto libre (10 a 500 caracteres, sin nombrar la prevención de lavado de
    /// dinero), que otro operador aprueba antes de que cambie nada (0040).
    #[serde(default)]
    nota: Option<String>,
}

/// 200 con el caso cambiado; 202 con la nota que espera a otro operador.
fn respuesta_de_caso<T>(c: CambioCaso<T>) -> (StatusCode, Json<CambioCaso<T>>) {
    let status = if matches!(c, CambioCaso::Hecho(_)) { StatusCode::OK } else { StatusCode::ACCEPTED };
    (status, Json(c))
}

/// Pasa una aclaración SPEI a EN_REVISION, RESUELTA o RECHAZADA, en nombre del
/// operador (la bitácora del personal, 0032). Cerrada no cambia más (409); el
/// cliente ve el paso en su bitácora.
async fn cambiar_aclaracion(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<CambioAclaracionHttp>,
) -> AppResult<(StatusCode, Json<CambioCaso<AclaracionOperador>>)> {
    u.exigir_operador()?;
    let estado = match s.estado {
        EstadoAclaracionHttp::EnRevision => EstadoAclaracion::EnRevision,
        EstadoAclaracionHttp::Resuelta => EstadoAclaracion::Resuelta,
        EstadoAclaracionHttp::Rechazada => EstadoAclaracion::Rechazada,
    };
    let (plantilla, nota) = (s.plantilla.as_deref(), s.nota.as_deref());
    Ok(respuesta_de_caso(aclaraciones::cambiar_estado(&e.pool, &u, id, estado, plantilla, nota).await?))
}

/// Los reclamos activos de depósitos que no llegaron (0040), el más antiguo primero.
async fn reclamos_activos(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<ReclamoOperador>>> {
    u.exigir_operador()?;
    Ok(Json(reclamos::cola(&e.pool).await?))
}

/// Un reclamo con los depósitos del cliente que coinciden y su bitácora.
async fn caso_reclamo(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<Json<CasoReclamo>> {
    u.exigir_operador()?;
    Ok(Json(reclamos::caso(&e.pool, id).await?))
}

/// Lo pasa a EN_REVISION, LOCALIZADO o NO_LOCALIZADO, con las mismas reglas de la nota.
async fn cambiar_reclamo(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<CambioReclamo>,
) -> AppResult<(StatusCode, Json<CambioCaso<CasoReclamo>>)> {
    u.exigir_operador()?;
    Ok(respuesta_de_caso(reclamos::cambiar(&e.pool, &u, id, &s).await?))
}

/// Las notas de texto libre que esperan a un segundo operador (0040).
async fn notas_por_aprobar(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<NotaPorAprobar>>> {
    u.exigir_operador()?;
    Ok(Json(notas::por_aprobar(&e.pool, u.cliente_id).await?))
}

/// Los textos que aprobó cumplimiento.
async fn plantillas_de_nota(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<Plantilla>>> {
    u.exigir_operador()?;
    Ok(Json(notas::plantillas(&e.pool).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AprobacionNotaHttp {
    /// La de la nota que el operador tiene en pantalla.
    huella: String,
}

/// Aprueba la nota de otro operador: el caso cambia y el cliente la lee.
async fn aprobar_nota(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<AprobacionNotaHttp>,
) -> AppResult<StatusCode> {
    u.exigir_operador()?;
    notas::decidir(&e.pool, &u, id, Some(&s.huella)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Rechaza la nota de otro operador, o retira la propia. El caso sigue como estaba.
async fn rechazar_nota(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<StatusCode> {
    u.exigir_operador()?;
    notas::decidir(&e.pool, &u, id, None).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Los retiros de factores perdidos (0040), los abiertos primero.
async fn retiros_de_factores(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Vec<VistaRetiro>>> {
    u.exigir_operador()?;
    Ok(Json(retiros::listar(&e.pool, &u).await?))
}

/// Pide retirar los factores que un cliente perdió. Pide verificación reforzada.
async fn solicitar_retiro_factores(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudRetiro>,
) -> AppResult<(StatusCode, Json<VistaRetiro>)> {
    u.exigir_operador()?;
    u.exigir_step_up()?;
    Ok((StatusCode::CREATED, Json(retiros::solicitar(&e, &u, &s).await?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DecisionRetiroHttp {
    aprobar: bool,
    huella: String,
}

/// Lo decide otro operador; aprobado, se ejecuta 24 horas después. Pide verificación reforzada.
async fn decidir_retiro_factores(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<DecisionRetiroHttp>,
) -> AppResult<Json<VistaRetiro>> {
    u.exigir_operador()?;
    u.exigir_step_up()?;
    Ok(Json(retiros::decidir(&e, &u, id, s.aprobar, &s.huella).await?))
}

/// Lo cancela cualquier operador, hasta que se ejecuta.
async fn cancelar_retiro_factores(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
) -> AppResult<Json<VistaRetiro>> {
    u.exigir_operador()?;
    Ok(Json(retiros::cancelar_como_operador(&e, &u, id).await?))
}

/// Descarta como duplicado una notificación retenida (`/spei/en-revision`)
/// que el operador confirmó como un pago ya abonado. No mueve dinero; queda
/// auditado en `ifpe.spei_descartes`.
async fn descartar_spei_retenido(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudMotivoHttp>,
) -> AppResult<(StatusCode, Json<ResultadoDescarte>)> {
    u.exigir_operador()?;
    let solicitud = SolicitudDescarte {
        cuarentena_id: id,
        motivo: s.motivo,
        operador_id: u.cliente_id,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = inbound::descartar(&e.pool, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}

/// Reembolsa una orden SPEI en revisión manual que el proveedor nunca
/// recibió (se consulta al proveedor en ese momento). Auditado en
/// `ifpe.spei_resoluciones`.
async fn reembolsar_spei_enviado(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudMotivoHttp>,
) -> AppResult<(StatusCode, Json<ResultadoResolucion>)> {
    u.exigir_operador()?;
    let solicitud = SolicitudResolucion {
        orden_id: id,
        motivo: s.motivo,
        operador_id: u.cliente_id,
        clave_idempotencia: u.clave(&s.clave_idempotencia)?,
    };
    let r = outbound::reembolsar_revision(&e.pool, &*e.pasarela, &e.config.spei, &solicitud).await?;
    Ok((status_de(r.idempotente), Json(r)))
}
