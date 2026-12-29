//! API HTTP (Axum). Todas las rutas de negocio viven bajo `/api/v1`.
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | GET  | `/salud` | público: preparado (consulta la base de datos; balanceador) |
//! | GET  | `/vivo` | público: vivo (no consulta la base de datos; salud del contenedor) |
//! | POST | `/api/v1/auth/registro` | público |
//! | POST | `/api/v1/auth/login` | público: `OK`, `2FA_REQUIRED` (desafío) o `MFA_ENROLLMENT_REQUIRED` (personal sin segundo factor) |
//! | POST | `/api/v1/auth/verify-mfa` | desafío de `login` + código TOTP: la sesión |
//! | POST | `/api/v1/auth/mfa/passkey` | desafío de `login`: ceremonia de llave para el segundo paso (0040); se responde en `verify-mfa` |
//! | POST | `/api/v1/auth/mfa/setup` | token de inscripción o sesión: secreto TOTP, URL otpauth y QR |
//! | POST | `/api/v1/auth/mfa/enable` | token de inscripción o sesión: primer código; activa el segundo factor |
//! | POST | `/api/v1/auth/password/forgot` | público: enlace de restablecimiento (siempre 202) |
//! | POST | `/api/v1/auth/password/reset` | público: token del enlace + contraseña nueva; revoca las sesiones |
//! | GET  | `/api/v1/auth/password/status` | cualquier sesión: si un operador debe cambiar su contraseña inicial antes de escribir (hasta entonces, sus escrituras fuera de `/auth/*` responden 403 `CAMBIO_CONTRASENA_REQUERIDO`) |
//! | GET  | `/api/v1/auth/step-up` | cualquier sesión: con qué se verifica (código TOTP o contraseña) y si tiene una ventana abierta |
//! | POST | `/api/v1/auth/step-up` | cualquier sesión: verificación reforzada (0022), abre una ventana de 5 minutos; cuenta en el bloqueo del inicio de sesión |
//! | GET  | `/api/v1/auth/factor-recovery` | cliente: el retiro abierto de sus factores perdidos (0040), o null |
//! | POST | `/api/v1/auth/factor-recovery/{id}/cancel` | cliente: lo cancela |
//! | GET  | `/api/v1/yo` | cualquier rol (sin nivel de riesgo PLD) |
//! | GET  | `/api/v1/kyc/expediente` | cliente: estado del onboarding |
//! | POST | `/api/v1/kyc/perfil` | cliente: datos personales (paso 1) |
//! | POST | `/api/v1/kyc/verificar` | cliente: INE + selfie (pasos 2 y 3) |
//! | POST | `/api/v1/kyc/webhook` | proveedor biométrico (firma HMAC) |
//! | GET  | `/api/v1/tablero` | cliente |
//! | GET  | `/api/v1/ifpe/cuenta` | cliente |
//! | GET  | `/api/v1/ifpe/movimientos` | cliente |
//! | POST | `/api/v1/ifpe/transferencias` | cliente con verificación reforzada |
//! | POST | `/api/v1/ifpe/retiros` | cliente con verificación reforzada: retiro a cuenta propia, solo a una CLABE vinculada |
//! | POST | `/api/v1/ifpe/depositos/simulados` | cliente (solo `MODO_DEMO`) |
//! | GET  | `/api/v1/sofom/tasas` | público |
//! | GET  | `/api/v1/sofom/posicion` | cliente |
//! | POST | `/api/v1/sofom/mutuos` | cliente — **puente IFPE -> SOFOM** |
//! | GET  | `/api/v1/sofom/mutuos/{id}/terminos` | cliente |
//! | POST | `/api/v1/sofom/mutuos/{id}/liquidar` | cliente dueño u operador |
//! | GET  | `/api/v1/reserva/estado` | público |
//! | GET  | `/api/v1/reserva/cortes/ultimo` | público |
//! | GET  | `/api/v1/reserva/cortes`, `/api/v1/reserva/cortes/{id}` | público (historial de anclas) |
//! | POST | `/api/v1/reserva/verificar` | público |
//! | GET  | `/api/v1/reserva/prueba` | cliente |
//! | POST | `/api/v1/reserva/cortes` | operador / auditor |
//! | GET  | `/api/v1/operaciones/oro/fideicomisos`, `/api/v1/operaciones/oro/fideicomisos/{id}` | operador / auditor: los fideicomisos del oro, sus lingotes, constancias y tarifas |
//! | POST | `/api/v1/operaciones/oro/fideicomisos/{id}/lingotes/revision`, `.../retiros/revision`, `.../constancias/revision` | operador: revisa un registro sin hacerlo; devuelve la sentencia para el DBA |
//! | POST | `/api/v1/operaciones/oro/fideicomisos/{id}/solicitudes` | operador: pide el alta, el retiro o la constancia que revisó (0039) |
//! | GET  | `/api/v1/operaciones/oro/solicitudes` | operador / auditor: lo pedido, por decidir y decidido |
//! | POST | `/api/v1/operaciones/oro/solicitudes/{id}/aprobar`, `/rechazar` | otro operador: lo registra (con verificación reforzada) o lo rechaza |
//! | POST | `/api/v1/operaciones/oro/solicitudes/{id}/cancelar` | quien lo pidió, mientras espera |
//! | GET  | `/api/v1/auditoria/ledger/{ifpe,sofom,mercado,divisas,oro}` | operador / auditor |
//! | GET  | `/api/v1/market/assets` | cualquier sesión: el catálogo que hoy se cotiza y se opera |
//! | GET  | `/api/v1/market/quote/{ticker}` | cualquier sesión: el activo y su historial de precios |
//! | POST | `/api/v1/market/order` | cliente: orden de mercado (ejecutada al precio vigente), límite o stop (pendiente, con su efectivo o sus títulos comprometidos), o plan de ahorro (`savings_plan`: la misma compra cada semana, quincena o mes; la primera en seguida) |
//! | GET  | `/api/v1/market/orders/pending` | cliente: sus órdenes límite y stop que esperan |
//! | POST | `/api/v1/market/orders/{id}/cancel` | cliente: cancela una orden pendiente y devuelve lo comprometido |
//! | GET  | `/api/v1/market/savings-plans` | cliente: sus planes de ahorro activos y pausados, con sus próximas compras |
//! | POST | `/api/v1/market/savings-plans/{id}/pause` | cliente: pausa un plan de ahorro |
//! | POST | `/api/v1/market/savings-plans/{id}/resume` | cliente: reanuda un plan pausado en su siguiente fecha |
//! | POST | `/api/v1/market/savings-plans/{id}/cancel` | cliente: cancela un plan de ahorro (definitivo) |
//! | GET  | `/api/v1/market/orders/history?limit=&cursor=` | cliente: cada orden ejecutada, cancelada o rechazada, de la más reciente a la más antigua, por páginas |
//! | GET  | `/api/v1/market/watchlist` | cliente: los activos que sigue, con su ficha |
//! | POST | `/api/v1/market/watchlist/{ticker}/toggle` | cliente: sigue o deja de seguir un activo (`{"watched": bool}`; sin cuerpo, alterna) |
//! | GET  | `/api/v1/market/corporate-events?scope=ALL\|MY_PORTFOLIO` | cliente: las fechas del mercado a seis meses y los vencimientos de sus inversiones a plazo |
//! | GET  | `/api/v1/market/alerts` | cliente: sus alertas de precio activas y las disparadas en los últimos 30 días |
//! | POST | `/api/v1/market/alerts` | cliente: una alerta cuando el precio suba o baje a un objetivo |
//! | POST | `/api/v1/market/alerts/{id}/cancel` | cliente: cancela una alerta activa |
//! | GET  | `/api/v1/wealth/linked-accounts` | cliente: sus cuentas vinculadas, a dónde puede retirar, sus verificaciones de CLABE y sus límites (con `MODO_DEMO`, vincula la de demostración) |
//! | POST | `/api/v1/wealth/linked-accounts/link` | cliente con verificación reforzada: vincula una CLABE a su nombre con el centavo SPEI de la cuenta operativa y el titular del CEP (0034; 503 sin cuenta operativa o con la pasarela simulada fuera de `MODO_DEMO`) |
//! | POST | `/api/v1/wealth/linked-accounts/{id}/retire` | cliente con verificación reforzada: da de baja, para siempre, una cuenta vinculada |
//! | POST | `/api/v1/wealth/withdraw` | cliente con verificación reforzada: retira efectivo disponible a una cuenta vinculada (SPEI a cuenta propia, en proceso hasta liquidarse) |
//! | GET  | `/api/v1/wealth/spei/transfers?limit=&cursor=` | cliente: sus SPEI entrantes y salientes con su liquidación y los datos de su CEP, por páginas |
//! | GET  | `/api/v1/wealth/spei/transfers/{id}` | cliente: un SPEI suyo, por su id o por el de un movimiento del ledger que hizo |
//! | GET  | `/api/v1/wealth/spei/disputes` | cliente: sus aclaraciones SPEI, con su historia |
//! | POST | `/api/v1/wealth/spei/disputes` | cliente con KYC verificado: abre una aclaración sobre un SPEI suyo (una activa por SPEI) |
//! | GET  | `/api/v1/wealth/fx/quote` | cliente: su cotización del USD/MXN (media, compra, venta, diferencial y vigencia); no mueve dinero |
//! | POST | `/api/v1/wealth/fx/convert` | cliente con KYC verificado: pesos a dólares o de regreso, al centavo, con la cotización y solo por el abono que vio |
//! | GET  | `/api/v1/ifpe/oro/cuenta` | cliente: su oro asignado en miligramos, su valor a la media, el precio y la comisión de custodia (0036) |
//! | GET  | `/api/v1/ifpe/oro/movimientos?limit=&before=` | cliente: los movimientos de su cuenta en oro, del más reciente al más viejo |
//! | GET  | `/api/v1/ifpe/oro/cotizacion` | cliente: su cotización del oro (media, compra, venta por gramo, diferencial y vigencia); no mueve nada |
//! | POST | `/api/v1/ifpe/oro/convertir` | cliente con KYC verificado: pesos o dólares a oro y de regreso, al µg o al centavo, con la cotización y solo por el abono que vio |
//! | POST | `/api/v1/ifpe/oro/transferencias` | cliente con verificación reforzada: oro a otro cliente de la bóveda por su CLABE, sin comisión |
//! | GET  | `/api/v1/kyc/expediente` | cliente: estado, intentos, bloqueo y último resultado |
//! | POST | `/api/v1/kyc/perfil` | cliente: datos personales y domicilio |
//! | POST | `/api/v1/kyc/declaraciones` | cliente verificado antes de 0017: las declaraciones que faltan en su expediente, una vez |
//! | POST | `/api/v1/kyc/verificar` | cliente: INE + selfie (hasta 12 MB) |
//! | POST | `/api/v1/kyc/webhook` | proveedor biométrico (firma HMAC `X-Kyc-Firma`) |
//! | GET  | `/api/v1/kyc/empresa` | persona moral: el expediente de su empresa, su estado y su representante legal (0036) |
//! | POST | `/api/v1/kyc/empresa` | persona moral: captura (201) o corrige (200) su expediente; vuelve a la fila de revisión |
//! | GET  | `/api/v1/empresa/usuarios` | cliente: los papeles de su empresa (persona moral) o los suyos en empresas (persona física) |
//! | POST | `/api/v1/empresa/usuarios` | persona moral verificada, con verificación reforzada: otorga un papel de tesorería a una persona física registrada |
//! | POST | `/api/v1/empresa/usuarios/{id}/aceptar`, `/rechazar` | persona física: responde a un papel pendiente (aceptar exige su KYC) |
//! | POST | `/api/v1/empresa/usuarios/{id}/revocar` | persona moral, con verificación reforzada: revoca un papel (no el del representante legal) |
//! | POST | `/api/v1/operaciones/depositos` | operador (SPEI entrante) |
//! | POST | `/api/v1/operaciones/retenciones` | operador |
//! | GET  | `/api/v1/operaciones/kyc/pendientes` | operador |
//! | GET  | `/api/v1/operaciones/kyc/{cliente_id}` | operador: el expediente para el dictamen (identidad, declaraciones, resultados del proveedor, historial; sin PLD) |
//! | POST | `/api/v1/operaciones/kyc/{cliente_id}` | operador |
//! | GET  | `/api/v1/operaciones/kyc/empresas/pendientes` | operador: expedientes de empresa en revisión (0036) |
//! | GET  | `/api/v1/operaciones/kyc/empresas/{cliente_id}` | operador: el expediente de la empresa, su representante legal y sus papeles |
//! | POST | `/api/v1/operaciones/kyc/empresas/{cliente_id}` | operador: VERIFICADA o RECHAZADA (con motivo), sobre el envío revisado |
//! | GET  | `/api/v1/operaciones/kyc/representantes` | operador: los cambios de representante legal ya aceptados por la persona nombrada (0039) |
//! | POST | `/api/v1/operaciones/kyc/representantes/{id}/revisar`, `/aprobar`, `/rechazar` | operador, con verificación reforzada para revisar y aprobar: uno revisa y otro aprueba |
//! | GET, POST | `/api/v1/kyc/empresa/documentos` | persona moral o quien actúa por ella: los datos de sus documentos, nunca los archivos (0039) |
//! | GET, POST | `/api/v1/kyc/empresa/representante` | persona moral o su ADMIN_TESORERIA: los cambios de su representante legal; pide uno |
//! | POST | `/api/v1/kyc/empresa/representante/{id}/cancelar` | la empresa, mientras espera |
//! | GET  | `/api/v1/empresa/representaciones` | persona física: los cambios que la nombran representante |
//! | POST | `/api/v1/empresa/representaciones/{id}/aceptar`, `/declinar` | esa persona, desde su propia sesión |
//! | GET  | `/api/v1/legal/contratos/pendientes` | cliente: los contratos vigentes que faltan por aceptar para operar |
//! | GET/POST | `/api/v1/operaciones/creditos` | operador |
//! | POST | `/api/v1/operaciones/creditos/{id}/pagos` | operador |
//! | POST | `/api/v1/operaciones/capital` | operador |
//! | POST | `/api/v1/spei/webhook/inbound`, `/api/v1/spei/webhook/estado`, `/api/v1/spei/webhook/cep` | proveedor SPEI (firma HMAC; `cep`: el titular del centavo de una verificación de CLABE) |
//! | POST | `/api/v1/spei/transfer` | cliente con verificación reforzada: SPEI a un tercero, solo con `SPEI_TRANSFERENCIAS_TERCEROS` (apagado por omisión) |
//! | GET  | `/api/v1/spei/transferencias`, `/api/v1/spei/recibidos` | cliente |
//! | GET  | `/api/v1/spei/conciliacion`, `/api/v1/spei/en-revision` | operador / auditor |
//! | POST | `/api/v1/operaciones/spei/recibidos/{id}/correccion` | operador: revierte un abono SPEI erróneo |
//! | POST | `/api/v1/operaciones/spei/recibidos/{id}/anulacion` | operador: anula una captura manual errónea |
//! | POST | `/api/v1/operaciones/spei/enviados/{id}/reembolso` | operador: reembolsa una orden en revisión que el proveedor no tiene |
//! | POST | `/api/v1/operaciones/spei/en-revision/{id}/descarte` | operador: descarta como duplicado una notificación retenida |
//! | GET  | `/api/v1/operaciones/spei/aclaraciones` | operador: las aclaraciones SPEI activas, la más antigua primero (monto, cliente, revisor, fecha objetivo) |
//! | GET  | `/api/v1/operaciones/spei/aclaraciones/{id}` | operador: una aclaración con su SPEI y la bitácora del personal |
//! | POST | `/api/v1/operaciones/spei/aclaraciones/{id}` | operador: pasa una aclaración a EN_REVISION, RESUELTA o RECHAZADA (con nota para el cliente) |
//! | GET  | `/api/v1/operaciones/spei/reclamos-deposito` | operador: los reclamos activos de depósitos que no llegaron |
//! | GET, POST | `/api/v1/operaciones/spei/reclamos-deposito/{id}` | operador: un reclamo; lo pasa a EN_REVISION, LOCALIZADO o NO_LOCALIZADO |
//! | GET  | `/api/v1/operaciones/notas`, `…/notas/plantillas` | operador: notas por aprobar; textos aprobados por cumplimiento |
//! | POST | `/api/v1/operaciones/notas/{id}/aprobar`, `…/rechazar` | otro operador aprueba la nota tal como se escribió; o se rechaza |
//! | GET, POST | `/api/v1/operaciones/factores` | operador: retiros de factores perdidos; pide uno (verificación reforzada) |
//! | POST | `/api/v1/operaciones/factores/{id}/decidir`, `…/cancelar` | otro operador decide (verificación reforzada); cualquiera cancela |
//!
//! El personal interno (operador, auditor, cumplimiento) solo opera con una
//! sesión que verificó el segundo factor (`MFA_REQUERIDO` si no).
//!
//! | Método | Ruta | Acceso |
//! |---|---|---|
//! | GET  | `/api/v1/aml/resumen` | cumplimiento / auditor: contadores de la consola PLD |
//! | GET  | `/api/v1/aml/alertas` | cumplimiento / auditor: bandeja de alertas PLD (filtros, cursor, sondeo) |
//! | GET  | `/api/v1/aml/alertas/{id}` | cumplimiento / auditor: expediente de la alerta (queda en la bitácora) |
//! | POST | `/api/v1/aml/alertas/{id}/resolver` | cumplimiento: tomar, liberar, escalar, confirmar o falso positivo |
//! | POST | `/api/v1/aml/alertas/{id}/reporte-uif` | cumplimiento: folio UIF de una alerta confirmada |
//! | GET  | `/api/v1/aml/clientes/{id}` | cumplimiento / auditor: revisión PLD del cliente (queda en la bitácora) |
//! | POST | `/api/v1/aml/clientes/{id}/congelar` | cumplimiento: congelamiento preventivo manual |
//! | GET  | `/api/v1/aml/congelamientos` | cumplimiento / auditor: congelamientos (ACTIVO por omisión) |
//! | POST | `/api/v1/aml/congelamientos/{id}/solicitudes` | cumplimiento: pide levantar o liberar retenciones (cuatro ojos) |
//! | GET  | `/api/v1/aml/solicitudes` | cumplimiento / auditor: cola de cuatro ojos |
//! | POST | `/api/v1/aml/solicitudes/{id}/decision` | cumplimiento, distinto del solicitante: aprueba o rechaza |
//! | GET  | `/api/v1/aml/notificaciones` | cumplimiento / auditor: bandeja de salida de avisos PLD |
//! | GET  | `/api/v1/aml/reglas` | cumplimiento / auditor: parámetros, matriz de riesgo y propuestas pendientes |
//! | GET, POST | `/api/v1/aml/notas/plantillas` | cumplimiento: textos para clientes; el oficial aprueba uno (verificación reforzada) |
//! | POST | `/api/v1/aml/notas/plantillas/{codigo}/retirar` | oficial: retira un texto (verificación reforzada) |
//! | GET/POST | `/api/v1/aml/propuestas` | cumplimiento / auditor (GET); cumplimiento propone cambios (POST) |
//! | POST | `/api/v1/aml/propuestas/{id}/decision` | cumplimiento, distinto del proponente: aprueba o rechaza |
//! | GET  | `/api/v1/aml/relevantes` | cumplimiento / auditor: registro trimestral de operaciones relevantes |
//! | GET  | `/api/v1/aml/bitacora/verificacion` | cumplimiento / auditor: verifica hashes y sellos de la bitácora PLD |
//!
//! Los créditos, el capital y el ISR de la SOFOM, `/sofom/*`, `/market/*`,
//! `/wealth/fx/*` y `/wealth/impuestos/w8ben` solo se montan con
//! `MODULOS_PROTOTIPO` (apagado por omisión; `tests/modulos.rs`).

pub mod actuacion;
mod aml;
mod auth;
mod boveda;
mod divisas;
mod empresa;
mod extraccion;
mod ifpe;
mod kyc;
mod legal;
pub mod limites;
mod mercado;
mod operaciones;
mod oro;
mod patrimonio;
mod reserva;
mod sofom;
mod spei;

use std::time::Duration;

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::json;
use tower_http::{cors::CorsLayer, timeout::RequestBodyTimeoutLayer, trace::TraceLayer};

use self::limites::Limitadores;
use crate::{
    auth::Usuario,
    error::AppError,
    kyc::aprobaciones::{self, Pedido},
    state::AppState,
};

/// Ninguna petición legítima se acerca a esto (una prueba de inclusión con
/// 64 niveles ocupa unos 10 KB).
const MAX_CUERPO: usize = 64 * 1024;

pub fn router(estado: AppState) -> Router {
    let cors = match estado.config.frontend_origin.parse::<HeaderValue>() {
        Ok(origen) => CorsLayer::new()
            .allow_origin(origen)
            .allow_methods([Method::GET, Method::POST])
            // La cookie de sesión, cuando el frontend y la API no comparten origen (desarrollo).
            .allow_credentials(true)
            // X-Sesion-Id: de qué sesión es la petición (`auth::cookie`).
            // X-Empresa-Id: actuar por una persona moral (0037, `actuacion`).
            .allow_headers([
                header::AUTHORIZATION,
                header::CONTENT_TYPE,
                crate::auth::cookie::CABECERA_SESION,
                actuacion::CABECERA,
            ])
            // Las descargas (CSV y PDF): el nombre del archivo y el resumen
            // SHA-256 del documento que dibuja el PDF.
            .expose_headers([
                header::CONTENT_DISPOSITION,
                header::HeaderName::from_static(crate::patrimonio::pdf::CABECERA_RESUMEN),
            ]),
        Err(_) => CorsLayer::new(),
    };

    // Límites por IP (limites.rs): estricto para auth y kyc, general para el
    // resto de la API y aparte para los webhooks de los proveedores.
    let por_ip = Limitadores::nuevos(&estado.config.http);
    // Los módulos fuera de la Ruta A solo existen con MODULOS_PROTOTIPO.
    let prototipo = estado.config.modulos_prototipo;
    let mut api = Router::new()
        .merge(auth::rutas(&por_ip))
        .merge(ifpe::rutas())
        .merge(kyc::rutas(&por_ip, prototipo))
        .merge(reserva::rutas())
        .merge(operaciones::rutas(prototipo))
        .merge(spei::rutas())
        .merge(aml::rutas(estado.clone()))
        .merge(boveda::rutas())
        .merge(patrimonio::rutas(prototipo))
        .merge(oro::rutas())
        .merge(empresa::rutas())
        .merge(legal::rutas());
    if prototipo {
        api = api.merge(sofom::rutas()).merge(mercado::rutas()).merge(divisas::rutas());
    }
    let api = api
        // Actuar por una persona moral (0037): con `X-Empresa-Id`, solo las
        // rutas de su lista, con el papel de la persona en la empresa.
        .route_layer(middleware::from_fn_with_state(estado.clone(), actuacion::capa));
    let api = limites::aplicar(api, &por_ip.api)
        .merge(limites::aplicar(spei::webhooks().merge(kyc::webhooks()), &por_ip.webhook));

    let limites = &estado.config.http;
    let peticion = Duration::from_secs(limites.peticion_seg);
    let cuerpo = Duration::from_secs(limites.cuerpo_seg);
    Router::new()
        .route("/salud", get(salud))
        .route("/vivo", get(vivo))
        .nest("/api/v1", api)
        .fallback(ruta_inexistente)
        .method_not_allowed_fallback(metodo_no_permitido)
        .layer(DefaultBodyLimit::max(MAX_CUERPO))
        .layer(RequestBodyTimeoutLayer::new(cuerpo))
        .layer(middleware::from_fn_with_state(peticion, tiempo_maximo))
        .layer(TraceLayer::new_for_http())
        .layer(cors)
        .layer(middleware::map_response(politica_de_contenido))
        .with_state(estado)
}

/// La política de una respuesta que nunca es una página: no carga nada ni se
/// deja enmarcar. Los bordes (nginx, ALB) ya no ponen la suya encima: la de las
/// páginas es la del frontend, con su nonce.
pub const CSP_API: &str = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async fn politica_de_contenido(mut respuesta: Response) -> Response {
    respuesta.headers_mut().entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(CSP_API));
    respuesta
}

async fn ruta_inexistente() -> AppError {
    AppError::peticion(StatusCode::NOT_FOUND, "RUTA_INEXISTENTE", "la ruta no existe")
}

async fn metodo_no_permitido() -> AppError {
    AppError::peticion(StatusCode::METHOD_NOT_ALLOWED, "METODO_NO_PERMITIDO", "método no permitido en esta ruta")
}

/// Tope de tiempo por petición completa (cuerpo + handler). Al vencer se
/// abandona el handler: la transacción en curso se revierte al soltar la
/// conexión.
async fn tiempo_maximo(State(limite): State<Duration>, peticion: Request, siguiente: Next) -> Response {
    let ruta = peticion.uri().path().to_owned();
    match tokio::time::timeout(limite, siguiente.run(peticion)).await {
        Ok(respuesta) => respuesta,
        Err(_) => {
            tracing::warn!(%ruta, segundos = limite.as_secs(), "petición abandonada por tiempo máximo");
            AppError::peticion(
                StatusCode::SERVICE_UNAVAILABLE,
                "TIEMPO_AGOTADO",
                "la operación tardó demasiado; reintenta con la misma clave de idempotencia",
            )
            .into_response()
        }
    }
}

/// Preparado: el servicio puede atender peticiones (la base de datos responde).
/// La usan el balanceador y el proxy inverso.
async fn salud(State(e): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    match sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&e.pool).await {
        Ok(_) => (StatusCode::OK, Json(json!({ "estado": "ok", "base_de_datos": "ok" }))),
        Err(_) => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "estado": "degradado", "base_de_datos": "error" }))),
    }
}

/// Vivo: el proceso atiende HTTP. No toca la base de datos, así una caída de
/// PostgreSQL no hace que el orquestador reinicie el contenedor
/// (`synthetic-capital salud vivo`).
async fn vivo() -> Json<serde_json::Value> {
    Json(json!({ "estado": "ok" }))
}

/// Sin participante liquidador (fuera de `MODO_DEMO` y sin `STP_*`, ver
/// `AppState::nuevo`) ningún SPEI sale: 503 `SPEI_NO_DISPONIBLE` antes de
/// tocar dinero, PLD o la verificación reforzada. La misma respuesta para
/// todos los clientes.
pub(crate) fn exigir_spei(e: &AppState) -> Result<(), AppError> {
    if e.pasarela.operativa() {
        return Ok(());
    }
    Err(AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "SPEI_NO_DISPONIBLE",
        "los envíos SPEI no están disponibles por ahora; tu dinero sigue en tu bóveda",
    ))
}

/// Antes de mover dinero u oro o de operar (riesgo 72): el cliente aceptó la
/// versión vigente de esos contratos, si se exigen (`kyc::contratos::exigir`).
pub(crate) async fn exigir_contratos(
    e: &AppState,
    u: &crate::auth::Usuario,
    codigos: &[crate::kyc::contratos::CodigoContrato],
) -> Result<(), AppError> {
    crate::kyc::contratos::exigir(&e.pool, &e.config, u.cliente_id, codigos).await
}

/// La respuesta de una ruta que saca dinero: el recibo del pago o, a nombre de
/// una empresa, 202 con la solicitud que espera a una segunda persona (0038).
pub(crate) enum RespuestaPago<T> {
    Hecho(StatusCode, T),
    PorAprobar(Box<aprobaciones::Solicitada>),
}

impl<T: serde::Serialize> IntoResponse for RespuestaPago<T> {
    fn into_response(self) -> Response {
        match self {
            Self::Hecho(status, recibo) => (status, axum::Json(recibo)).into_response(),
            Self::PorAprobar(s) => (StatusCode::ACCEPTED, axum::Json(s)).into_response(),
        }
    }
}

/// Si el dinero es de una empresa, deja `pedido` por aprobar en vez de pagarlo.
pub(crate) async fn por_aprobar<T>(
    e: &AppState,
    u: &Usuario,
    clave: &str,
    pedido: impl FnOnce() -> Pedido,
) -> Result<Option<RespuestaPago<T>>, AppError> {
    if !aprobaciones::es_de_empresa(&e.pool, u).await? {
        return Ok(None);
    }
    let s = aprobaciones::solicitar(e, u, clave.to_owned(), pedido()).await?;
    Ok(Some(RespuestaPago::PorAprobar(Box::new(s))))
}

/// 201 si la operación es nueva, 200 si es una repetición idempotente.
pub(crate) fn status_de(idempotente: bool) -> StatusCode {
    if idempotente {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    }
}
