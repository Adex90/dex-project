//! Onboarding digital y KYC biométrico.
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | GET  | `/kyc/expediente` | cliente: estado, intentos, bloqueo y último resultado |
//! | POST | `/kyc/perfil` | cliente: datos personales y domicilio (paso 1) |
//! | POST | `/kyc/verificar` | cliente: INE + selfie (pasos 2 y 3) |
//! | POST | `/kyc/webhook` | proveedor biométrico (firma HMAC `X-Kyc-Firma`) |
//! | GET  | `/kyc/beneficiarios` | cliente: designación vigente, historial y cadena comprobada |
//! | POST | `/kyc/beneficiarios` | cliente verificado, con verificación reforzada (0022): guarda una versión nueva, completa (0020) |
//! | GET  | `/kyc/investor-profile` | solo con `MODULOS_PROTOTIPO`; cliente: perfil de inversionista vigente, historial, cadena comprobada y guía por clase de activo (0029) |
//! | POST | `/kyc/investor-profile` | solo con `MODULOS_PROTOTIPO`; cliente verificado: responde el cuestionario; 201 con una versión nueva, 200 si son las mismas respuestas |
//! | GET  | `/kyc/empresa` | persona moral: el expediente de su empresa (0036), su estado y su representante legal |
//! | POST | `/kyc/empresa` | persona moral: captura (201) o corrige (200) el expediente; vuelve a la fila de revisión de la mesa de KYC |
//! | GET  | `/kyc/empresa/beneficiarios-controladores` | persona moral (o quien actúa por ella, 0037): sus beneficiarios controladores, vigentes y dados de baja |
//! | POST | `/kyc/empresa/beneficiarios-controladores` | persona moral o su ADMIN_TESORERIA, con verificación reforzada: registra uno (201) |
//! | POST | `/kyc/empresa/beneficiarios-controladores/{id}/baja` | lo mismo: lo da de baja con su motivo |

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, StatusCode},
    routing::{get, post},
    Router,
};
use std::convert::Infallible;

use tower::limit::ConcurrencyLimitLayer;
use uuid::Uuid;

use crate::{
    auth::{sesiones::Origen, Usuario},
    avisos,
    error::AppResult,
    kyc::{
        self,
        beneficiarios::{self, Autor, SolicitudDesignacion, VistaBeneficiarios},
        biometria,
        controladores::{
            self, BeneficiarioControlador, SolicitudBaja, SolicitudBeneficiario,
            VistaBeneficiarios as VistaControladores,
        },
        empresa::{self, DatosEmpresa, VistaEmpresa},
        expediente::{
            self, DatosGuardados, DatosPersonales, Declaraciones, OrigenEnvio, SolicitudVerificacion, VistaExpediente,
        },
        perfil_inversionista::{self, Respuestas, VistaPerfil},
        verificacion::{self, ResultadoVerificacion},
        EnvioVerificacion,
    },
    routes::{
        extraccion::{Cuerpo, IpCliente, Json, Path},
        limites::{self, Limitadores},
    },
    spei,
    state::AppState,
};

/// INE (2 imágenes) + hasta 8 cuadros de la selfie en base64. El resto de la
/// API conserva su límite de 64 KB.
const MAX_CUERPO_VERIFICACION: usize = 12 * 1024 * 1024;

/// Verificaciones simultáneas: acota la memoria (cuerpos de hasta 12 MB más
/// sus imágenes decodificadas). Las demás esperan sin leer su cuerpo.
const VERIFICACIONES_SIMULTANEAS: usize = 8;

/// Con `prototipo` (`MODULOS_PROTOTIPO`), además el perfil de inversionista.
pub fn rutas(limites: &Limitadores, prototipo: bool) -> Router<AppState> {
    let verificar = Router::new().route(
        "/kyc/verificar",
        post(verificar)
            .layer::<_, Infallible>(DefaultBodyLimit::max(MAX_CUERPO_VERIFICACION))
            .layer::<_, Infallible>(ConcurrencyLimitLayer::new(VERIFICACIONES_SIMULTANEAS)),
    );
    let rutas = Router::new()
        .route("/kyc/expediente", get(ver_expediente))
        .route("/kyc/perfil", post(guardar_perfil))
        .route("/kyc/declaraciones", post(declarar_faltantes))
        .route("/kyc/beneficiarios", get(ver_beneficiarios).post(designar_beneficiarios))
        .route("/kyc/empresa", get(ver_empresa).post(guardar_empresa))
        .route("/kyc/empresa/beneficiarios-controladores", get(ver_controladores).post(registrar_controlador))
        .route("/kyc/empresa/beneficiarios-controladores/{id}/baja", post(baja_controlador))
        .merge(limites::aplicar(verificar, &limites.kyc));
    if !prototipo {
        return rutas;
    }
    rutas.route("/kyc/investor-profile", get(ver_perfil_inversionista).post(responder_perfil_inversionista))
}

/// Resultados del proveedor biométrico: su propio límite por IP, fuera del
/// general (ver [`super::limites`]).
pub fn webhooks() -> Router<AppState> {
    Router::new().route("/kyc/webhook", post(webhook))
}

async fn ver_expediente(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaExpediente>> {
    u.exigir_cliente()?;
    Ok(Json(expediente::vista(&e.pool, u.cliente_id).await?.para_cliente()))
}

/// La designación vigente, su historial y si la cadena cuadra.
async fn ver_beneficiarios(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaBeneficiarios>> {
    u.exigir_cliente()?;
    Ok(Json(beneficiarios::consultar(&e.pool, u.cliente_id).await?))
}

/// Las declaraciones que le faltan a quien se verificó antes de que se pidieran (0040): una
/// sola vez y sin reabrir su expediente. 201 con el expediente; 409 si no le falta ninguna.
async fn declarar_faltantes(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(d): Json<Declaraciones>,
) -> AppResult<(StatusCode, Json<VistaExpediente>)> {
    u.exigir_cliente()?;
    let v = expediente::declarar_faltantes(&e.pool, u.cliente_id, u.sesion_id, &origen, &d).await?;
    Ok((StatusCode::CREATED, Json(v.para_cliente())))
}

/// Guarda la designación completa como una versión nueva (201). La suma de
/// 100% y lo demás también lo comprueba la base de datos al COMMIT.
async fn designar_beneficiarios(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(s): Json<SolicitudDesignacion>,
) -> AppResult<(StatusCode, Json<VistaBeneficiarios>)> {
    u.exigir_cliente()?;
    // Verificación reforzada (0022); la base de datos la exige de nuevo a la
    // sesión que guarda la versión.
    u.exigir_step_up()?;
    let autor = Autor { sesion_id: Some(u.sesion_id), ip: origen.ip, dispositivo: Some(&origen.dispositivo) };
    let vista = beneficiarios::designar(&e.pool, u.cliente_id, &s, &autor, spei::hoy_cdmx()).await?;
    avisos::despachar_ya(&e);
    Ok((StatusCode::CREATED, Json(vista)))
}

/// El perfil de inversionista (`InvestorProfile`): la versión vigente, el
/// historial, la cadena recalculada y lo que admite de cada clase de activo.
async fn ver_perfil_inversionista(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaPerfil>> {
    u.exigir_cliente()?;
    Ok(Json(perfil_inversionista::consultar(&e.pool, u.cliente_id).await?))
}

/// Responde el cuestionario (`InvestorProfileAnswers`): 201 con la versión
/// nueva; 200 si son las respuestas de la vigente (no crea otra). El puntaje
/// y el perfil los calcula la base de datos.
async fn responder_perfil_inversionista(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(respuestas): Json<Respuestas>,
) -> AppResult<(StatusCode, Json<VistaPerfil>)> {
    u.exigir_cliente()?;
    let autor = Autor { sesion_id: Some(u.sesion_id), ip: origen.ip, dispositivo: Some(&origen.dispositivo) };
    let r = perfil_inversionista::responder(&e.pool, u.cliente_id, &respuestas, &autor).await?;
    Ok((if r.nueva { StatusCode::CREATED } else { StatusCode::OK }, Json(r.vista)))
}

/// El expediente de la empresa de la sesión (persona moral, 0036).
async fn ver_empresa(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaEmpresa>> {
    u.exigir_cliente()?;
    Ok(Json(empresa::ver(&e.pool, u.cliente_id).await?))
}

/// Los beneficiarios controladores de la empresa (0037).
async fn ver_controladores(State(e): State<AppState>, u: Usuario) -> AppResult<Json<VistaControladores>> {
    u.exigir_cliente()?;
    Ok(Json(controladores::ver(&e.pool, u.cliente_id).await?))
}

/// Registrar uno pide verificación reforzada (la base de datos la repite con la sesión).
async fn registrar_controlador(
    State(e): State<AppState>,
    u: Usuario,
    Json(s): Json<SolicitudBeneficiario>,
) -> AppResult<(StatusCode, Json<BeneficiarioControlador>)> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok((StatusCode::CREATED, Json(controladores::registrar(&e.pool, u.cliente_id, u.sesion_id, &s).await?)))
}

async fn baja_controlador(
    State(e): State<AppState>,
    u: Usuario,
    Path(id): Path<Uuid>,
    Json(s): Json<SolicitudBaja>,
) -> AppResult<Json<BeneficiarioControlador>> {
    u.exigir_cliente()?;
    u.exigir_step_up()?;
    Ok(Json(controladores::dar_de_baja(&e.pool, u.cliente_id, u.sesion_id, id, &s).await?))
}

/// Captura (201) o corrige (200) el expediente de la empresa de la sesión.
async fn guardar_empresa(
    State(e): State<AppState>,
    u: Usuario,
    Json(d): Json<DatosEmpresa>,
) -> AppResult<(StatusCode, Json<VistaEmpresa>)> {
    u.exigir_cliente()?;
    let r = empresa::guardar(&e.pool, u.cliente_id, &d, spei::hoy_cdmx()).await?;
    Ok((if r.creado { StatusCode::CREATED } else { StatusCode::OK }, Json(r.vista)))
}

async fn guardar_perfil(
    State(e): State<AppState>,
    u: Usuario,
    Json(d): Json<DatosPersonales>,
) -> AppResult<Json<DatosGuardados>> {
    u.exigir_cliente()?;
    Ok(Json(expediente::guardar_datos(&e.pool, u.cliente_id, &d, spei::hoy_cdmx()).await?))
}

/// 200 con el dictamen si el proveedor respondió de inmediato; 202 si el
/// resultado llegará por el webhook (el expediente queda EN_REVISION).
async fn verificar(
    State(e): State<AppState>,
    u: Usuario,
    IpCliente(ip): IpCliente,
    cabeceras: HeaderMap,
    Json(s): Json<SolicitudVerificacion>,
) -> AppResult<(StatusCode, Json<EnvioVerificacion>)> {
    u.exigir_cliente()?;
    let origen = OrigenEnvio {
        ip,
        user_agent: cabeceras.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).map(str::to_owned),
    };
    let mut r =
        kyc::verificar_identidad(&e.pool, &e.config.kyc, e.biometria.as_ref(), u.cliente_id, &s, &origen).await?;
    let status = if r.resultado.is_some() { StatusCode::OK } else { StatusCode::ACCEPTED };
    // El score exacto no se muestra al cliente: serviría para ajustar una
    // suplantación hasta pasar el umbral. Lo ven cumplimiento y la bitácora.
    if let Some(v) = r.resultado.as_mut() {
        v.score_similitud = None;
    }
    Ok((status, Json(r)))
}

/// Resultado asíncrono del proveedor. Se autentica por la firma del cuerpo
/// crudo; repetirlo es idempotente.
async fn webhook(
    State(e): State<AppState>,
    cabeceras: HeaderMap,
    Cuerpo(cuerpo): Cuerpo,
) -> AppResult<Json<ResultadoVerificacion>> {
    let firma = cabeceras.get(biometria::CABECERA).and_then(|v| v.to_str().ok());
    Ok(Json(verificacion::procesar(&e.pool, &e.config.kyc, firma, &cuerpo).await?))
}
