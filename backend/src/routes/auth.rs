use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    routing::{get, post},
    Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{
        self,
        cookie::{self, Navegador},
        llaves::{self, Ceremonia, ListaLlaves, LlaveVista},
        mfa::{self, SegundoPaso},
        password_inicial,
        primer_factor::{self, CodigoEnviado, PruebaCorreo},
        recuperacion::{self, CodigosNuevos, EstadoCodigos},
        restablecimiento,
        retiros::{self, MiRetiro},
        seguridad::{self, EventoVista, Preferencias},
        sesiones::{self, ListaSesiones, Origen},
        step_up::{self, Credencial, EstadoStepUp, VentanaStepUp},
        webauthn::{OpcionesRegistro, OpcionesUso, RespuestaCreacion, RespuestaUso},
        IdentidadMfa, ResultadoLogin, Sesion, Usuario,
    },
    error::AppError,
    error::AppResult,
    kyc::{self, CuentaAbierta, DatosRegistro},
    ledger,
    models::{
        ifpe::CuentaIfpe,
        kyc::{ClienteVista, RolUsuario},
    },
    reserva::{self, EstadoReservaVista},
    routes::{
        extraccion::{Json, JsonOpcional, Path, Query},
        limites::{self, Limitadores},
    },
    sofom::{self, Posicion},
    state::AppState,
};

pub fn rutas(limites: &Limitadores) -> Router<AppState> {
    // Las que prueban credenciales o crean cuentas: el límite por IP estricto.
    let acceso = Router::new()
        .route("/auth/registro", post(registro))
        .route("/auth/login", post(login))
        .route("/auth/verify-mfa", post(verificar_mfa))
        .route("/auth/mfa/passkey", post(opciones_llave_mfa))
        .route("/auth/mfa/email-code", post(enviar_codigo_correo))
        .route("/auth/mfa/setup", post(configurar_mfa))
        .route("/auth/mfa/enable", post(activar_mfa))
        .route("/auth/password/forgot", post(olvido_password))
        .route("/auth/password/reset", post(restablecer_password))
        .route("/auth/password/change", post(cambiar_password))
        .route("/auth/step-up", post(verificar_step_up))
        // Inicio de sesión con llave de acceso (0027).
        .route("/auth/passkeys/login/start", post(iniciar_inicio_llave))
        .route("/auth/passkeys/login/finish", post(completar_inicio_llave));
    // Centro de seguridad (sesiones por dispositivo y preferencias, 0019; llaves
    // de acceso y códigos de recuperación, 0027) y el estado de la
    // verificación reforzada (0022): el límite general.
    Router::new()
        .merge(limites::aplicar(acceso, &limites.auth))
        .route("/yo", get(yo))
        .route("/auth/password/status", get(estado_password))
        .route("/tablero", get(tablero))
        .route("/auth/logout", post(cerrar_sesion))
        .route("/auth/sessions", get(listar_sesiones))
        .route("/auth/sessions/revoke-others", post(revocar_otras))
        .route("/auth/sessions/{id}/revoke", post(revocar_sesion))
        .route("/auth/security/events", get(eventos))
        .route("/auth/security/preferences", get(preferencias).post(guardar_preferencias))
        .route("/auth/step-up", get(estado_step_up))
        .route("/auth/step-up/passkey", post(opciones_step_up_llave))
        .route("/auth/passkeys", get(listar_llaves))
        .route("/auth/passkeys/register/start", post(iniciar_registro_llave))
        .route("/auth/passkeys/register/finish", post(completar_registro_llave))
        .route("/auth/passkeys/{id}/revoke", post(revocar_llave))
        .route("/auth/factor-recovery", get(mi_retiro))
        .route("/auth/factor-recovery/{id}/cancel", post(cancelar_mi_retiro))
        .route("/auth/recovery-codes", get(estado_codigos))
        .route("/auth/recovery-codes/generate", post(generar_codigos))
}

/// Las proyecciones del propio cliente usan [`ClienteVista`]: sin nivel de
/// riesgo PLD ni marca PEP (sin aviso al cliente).
#[derive(Serialize)]
struct RespuestaRegistro {
    sesion: Sesion,
    cliente: ClienteVista,
    cuenta_ifpe: CuentaAbierta,
}

/// Abre la cuenta y su primera sesión.
async fn registro(
    State(e): State<AppState>,
    navegador: Navegador,
    origen: Origen,
    Json(datos): Json<DatosRegistro>,
) -> AppResult<(StatusCode, HeaderMap, Json<RespuestaRegistro>)> {
    let r = kyc::registrar(&e.pool, &e.config.clabe_prefijo, datos).await?;
    let mut sesion = sesiones::abrir(&e, r.cliente.id, RolUsuario::Cliente, false, &origen).await?;
    let cabeceras = cookie::entregar(&e.config, &navegador, &mut sesion)?;
    let respuesta = RespuestaRegistro { sesion, cliente: r.cliente.into(), cuenta_ifpe: r.cuenta_ifpe };
    Ok((StatusCode::CREATED, cabeceras, Json(respuesta)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credenciales {
    email: String,
    password: String,
}

/// La respuesta de un paso del inicio de sesión, con la cookie si la abrió.
fn con_cookie(
    e: &AppState,
    navegador: Navegador,
    mut r: ResultadoLogin,
) -> AppResult<(HeaderMap, Json<ResultadoLogin>)> {
    let cabeceras = cookie::entregar_login(&e.config, &navegador, &mut r)?;
    Ok((cabeceras, Json(r)))
}

/// `estado`: `OK` (sesión), `2FA_REQUIRED` (falta el código TOTP) o
/// `MFA_ENROLLMENT_REQUIRED` (personal interno sin segundo factor).
async fn login(
    State(e): State<AppState>,
    navegador: Navegador,
    origen: Origen,
    Json(c): Json<Credenciales>,
) -> AppResult<(HeaderMap, Json<ResultadoLogin>)> {
    con_cookie(&e, navegador, auth::iniciar_sesion(&e, &c.email, &c.password, &origen).await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerificacionMfa {
    token_mfa: String,
    /// El código de la app autenticadora...
    codigo: Option<String>,
    /// ...o un código de recuperación (0027)...
    codigo_recuperacion: Option<String>,
    /// ...o una llave de acceso (0040), uno solo: la respuesta a `POST /auth/mfa/passkey`.
    passkey: Option<PresentacionLlave>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesafioMfa {
    token_mfa: String,
}

/// Opciones para completar el inicio de sesión con una llave de acceso (0040).
async fn opciones_llave_mfa(
    State(e): State<AppState>,
    Json(d): Json<DesafioMfa>,
) -> AppResult<Json<Ceremonia<OpcionesUso>>> {
    Ok(Json(mfa::opciones_llave(&e, &d.token_mfa).await?))
}

/// Segundo paso del inicio de sesión: el desafío de `/auth/login` y el código
/// TOTP o un código de recuperación.
async fn verificar_mfa(
    State(e): State<AppState>,
    navegador: Navegador,
    origen: Origen,
    Json(v): Json<VerificacionMfa>,
) -> AppResult<(HeaderMap, Json<ResultadoLogin>)> {
    let paso =
        match (v.codigo.as_deref(), v.codigo_recuperacion.as_deref(), &v.passkey) {
            (Some(codigo), None, None) => SegundoPaso::Codigo(codigo),
            (None, Some(codigo), None) => SegundoPaso::CodigoRecuperacion(codigo),
            (None, None, Some(p)) => SegundoPaso::Passkey { ceremonia: p.ceremony_id, respuesta: &p.credential },
            _ => return Err(AppError::validacion(
                "envía el código de tu app autenticadora, un código de recuperación o una llave de acceso (uno solo)",
            )),
        };
    con_cookie(&e, navegador, mfa::verificar_inicio(&e, &v.token_mfa, paso, &origen).await?)
}

/// Envía al correo de la cuenta el código que pide inscribir el primer factor
/// (TOTP o llave de acceso); `required: false` si la persona ya tiene uno.
async fn enviar_codigo_correo(
    State(e): State<AppState>,
    id: IdentidadMfa,
) -> AppResult<([(header::HeaderName, &'static str); 1], Json<CodigoEnviado>)> {
    let enviado = primer_factor::enviar_codigo(&e, &id).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(enviado)))
}

/// Genera el secreto TOTP (URL otpauth y QR). La respuesta no se guarda en
/// cachés. Un cliente lo pide con la verificación reforzada; sin otro factor,
/// el cuerpo trae el código de su correo.
async fn configurar_mfa(
    State(e): State<AppState>,
    id: IdentidadMfa,
    origen: Origen,
    JsonOpcional(prueba): JsonOpcional<PruebaCorreo>,
) -> AppResult<([(header::HeaderName, &'static str); 1], Json<mfa::ConfiguracionMfa>)> {
    let configuracion = mfa::configurar(&e, &id, prueba.as_ref(), &origen).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(configuracion)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CodigoMfa {
    codigo: String,
}

/// Verifica el primer código y activa el segundo factor; cierra las demás
/// sesiones y devuelve una nueva.
async fn activar_mfa(
    State(e): State<AppState>,
    id: IdentidadMfa,
    navegador: Navegador,
    origen: Origen,
    Json(c): Json<CodigoMfa>,
) -> AppResult<(HeaderMap, Json<ResultadoLogin>)> {
    con_cookie(&e, navegador, mfa::activar(&e, id.cliente_id, &c.codigo, &origen).await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OlvidoPassword {
    email: String,
}

/// Siempre 202 con el mismo cuerpo, exista o no la cuenta.
async fn olvido_password(
    State(e): State<AppState>,
    origen: Origen,
    Json(o): Json<OlvidoPassword>,
) -> AppResult<(StatusCode, Json<Value>)> {
    restablecimiento::solicitar(&e, &o.email, &origen).await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({
            "estado": "SOLICITUD_RECIBIDA",
            "mensaje": "si el email está registrado, enviamos un enlace para restablecer la contraseña"
        })),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RestablecerPassword {
    token: String,
    password: String,
}

async fn restablecer_password(
    State(e): State<AppState>,
    origen: Origen,
    Json(r): Json<RestablecerPassword>,
) -> AppResult<Json<Value>> {
    restablecimiento::confirmar(&e, &r.token, &r.password, &origen).await?;
    Ok(Json(json!({ "estado": "OK" })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CambioPassword {
    password_actual: String,
    password_nueva: String,
    /// Código TOTP: obligatorio con el segundo factor activo.
    codigo: Option<String>,
}

/// Cambia la contraseña (la actual, y el código TOTP si está activo) y cierra
/// las demás sesiones. Los intentos cuentan en el bloqueo del inicio de sesión.
async fn cambiar_password(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(c): Json<CambioPassword>,
) -> AppResult<Json<Value>> {
    let n = seguridad::cambiar_password(&e, &u, &c.password_actual, &c.password_nueva, c.codigo.as_deref(), &origen)
        .await?;
    Ok(Json(json!({ "estado": "OK", "sesiones_revocadas": n })))
}

/// Si el operador de la sesión debe cambiar su contraseña inicial antes de
/// escribir (riesgo 15); nadie más.
async fn estado_password(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Value>> {
    let requerido = u.rol == RolUsuario::Operador && password_inicial::pendiente(&e.pool, u.cliente_id).await?;
    Ok(Json(json!({ "cambio_requerido": requerido })))
}

/// Lo que devuelve el navegador al terminar una ceremonia WebAuthn.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PresentacionLlave {
    ceremony_id: Uuid,
    credential: RespuestaUso,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerificacionReforzada {
    /// El código de la app autenticadora (con el segundo factor activo).
    codigo: Option<String>,
    /// La contraseña de la cuenta (sin llave de acceso ni segundo factor).
    password: Option<String>,
    /// Un código de recuperación (0027).
    codigo_recuperacion: Option<String>,
    /// Una llave de acceso (0027): la respuesta a `POST /auth/step-up/passkey`.
    passkey: Option<PresentacionLlave>,
}

/// Verificación reforzada (0022, 0027): comprueba de nuevo una credencial (la
/// más fuerte que la persona tenga: llave de acceso, código TOTP o, de
/// respaldo, un código de recuperación; la contraseña solo sin ellas) y abre
/// en la sesión una ventana de 5 minutos para las acciones sensibles. Los
/// intentos con un secreto cuentan en el bloqueo del inicio de sesión.
async fn verificar_step_up(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(v): Json<VerificacionReforzada>,
) -> AppResult<Json<VentanaStepUp>> {
    let no_vacio = |t: &Option<String>| t.as_deref().map(str::trim).filter(|t| !t.is_empty()).is_some();
    let enviadas = [no_vacio(&v.codigo), no_vacio(&v.password), no_vacio(&v.codigo_recuperacion), v.passkey.is_some()]
        .into_iter()
        .filter(|&b| b)
        .count();
    if enviadas > 1 {
        return Err(AppError::validacion("envía una sola credencial"));
    }
    let credencial = if let Some(p) = &v.passkey {
        Some(Credencial::Passkey { ceremonia: p.ceremony_id, respuesta: &p.credential })
    } else if no_vacio(&v.codigo) {
        v.codigo.as_deref().map(Credencial::Totp)
    } else if no_vacio(&v.codigo_recuperacion) {
        v.codigo_recuperacion.as_deref().map(Credencial::CodigoRecuperacion)
    } else {
        v.password.as_deref().map(Credencial::Contrasena)
    };
    Ok(Json(step_up::verificar(&e, &u, credencial, &origen).await?))
}

/// El retiro abierto de los factores del cliente, si soporte tramita uno (0040).
async fn mi_retiro(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Option<MiRetiro>>> {
    Ok(Json(retiros::mio(&e.pool, &u).await?))
}

/// Lo cancela el dueño de la cuenta: sus factores siguen como estaban.
async fn cancelar_mi_retiro(State(e): State<AppState>, u: Usuario, Path(id): Path<Uuid>) -> AppResult<StatusCode> {
    retiros::cancelar_el_mio(&e, &u, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Opciones para verificar con una llave de acceso en esta sesión (0027).
async fn opciones_step_up_llave(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Ceremonia<OpcionesUso>>> {
    Ok(Json(llaves::opciones_step_up(&e, &u).await?))
}

// -----------------------------------------------------------------------------
// Llaves de acceso y códigos de recuperación (0027)
// -----------------------------------------------------------------------------

/// Opciones para iniciar sesión con una llave de acceso (sin correo).
async fn iniciar_inicio_llave(State(e): State<AppState>) -> AppResult<Json<Ceremonia<OpcionesUso>>> {
    Ok(Json(llaves::iniciar_inicio(&e).await?))
}

/// Verifica la llave y abre la sesión de su dueño (`estado`: `OK`).
async fn completar_inicio_llave(
    State(e): State<AppState>,
    navegador: Navegador,
    origen: Origen,
    Json(p): Json<PresentacionLlave>,
) -> AppResult<(HeaderMap, Json<ResultadoLogin>)> {
    con_cookie(&e, navegador, llaves::completar_inicio(&e, p.ceremony_id, &p.credential, &origen).await?)
}

/// Las llaves activas de quien pregunta.
async fn listar_llaves(State(e): State<AppState>, u: Usuario) -> AppResult<Json<ListaLlaves>> {
    Ok(Json(llaves::listar(&e, &u).await?))
}

/// Opciones para registrar una llave (pide la verificación reforzada y, si es
/// el primer factor fuerte, el código de su correo).
async fn iniciar_registro_llave(
    State(e): State<AppState>,
    u: Usuario,
    JsonOpcional(prueba): JsonOpcional<PruebaCorreo>,
) -> AppResult<Json<Ceremonia<OpcionesRegistro>>> {
    Ok(Json(llaves::iniciar_registro(&e, &u, prueba.as_ref()).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegistroLlave {
    ceremony_id: Uuid,
    /// "iPhone de Ana", "YubiKey": de 1 a 60 caracteres.
    name: String,
    credential: RespuestaCreacion,
}

/// Verifica y guarda la llave nueva.
async fn completar_registro_llave(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(r): Json<RegistroLlave>,
) -> AppResult<(StatusCode, Json<LlaveVista>)> {
    let llave = llaves::completar_registro(&e, &u, r.ceremony_id, &r.name, &r.credential, &origen).await?;
    Ok((StatusCode::CREATED, Json(llave)))
}

/// Revoca una llave (pide la verificación reforzada).
async fn revocar_llave(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Path(id): Path<Uuid>,
) -> AppResult<StatusCode> {
    llaves::revocar(&e, &u, id, &origen).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Cuántos códigos de recuperación le quedan a quien pregunta.
async fn estado_codigos(State(e): State<AppState>, u: Usuario) -> AppResult<Json<EstadoCodigos>> {
    Ok(Json(recuperacion::estado(&e.pool, &u).await?))
}

/// Ocho códigos nuevos (reemplazan a los anteriores), una sola vez: la
/// respuesta no se guarda en cachés.
async fn generar_codigos(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
) -> AppResult<(StatusCode, [(header::HeaderName, &'static str); 1], Json<CodigosNuevos>)> {
    let codigos = recuperacion::generar_para(&e, &u, &origen).await?;
    Ok((StatusCode::CREATED, [(header::CACHE_CONTROL, "no-store")], Json(codigos)))
}

/// Con qué se verifica esta sesión y si ya tiene una ventana abierta.
async fn estado_step_up(State(e): State<AppState>, u: Usuario) -> AppResult<Json<EstadoStepUp>> {
    Ok(Json(step_up::estado(&e.pool, &u).await?))
}

/// Cierra la sesión del token y borra su cookie; las demás siguen abiertas.
async fn cerrar_sesion(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
) -> AppResult<(StatusCode, [(header::HeaderName, header::HeaderValue); 1])> {
    sesiones::cerrar(&e.pool, &u, &origen).await?;
    Ok((StatusCode::NO_CONTENT, [(header::SET_COOKIE, cookie::borrar(&e.config, u.sesion_id)?)]))
}

/// Sesiones activas por dispositivo; `actual` marca la de la petición.
async fn listar_sesiones(State(e): State<AppState>, u: Usuario) -> AppResult<Json<ListaSesiones>> {
    Ok(Json(sesiones::listar(&e.pool, &u).await?))
}

/// Cierra una sesión de quien pregunta (otro dispositivo, o esta misma).
async fn revocar_sesion(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Path(id): Path<Uuid>,
) -> AppResult<StatusCode> {
    sesiones::revocar(&e.pool, &u, id, &origen).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct SesionesRevocadas {
    sesiones_revocadas: u64,
}

/// "Cerrar sesión en todos los demás dispositivos".
async fn revocar_otras(State(e): State<AppState>, u: Usuario, origen: Origen) -> AppResult<Json<SesionesRevocadas>> {
    let sesiones_revocadas = sesiones::revocar_otras(&e.pool, &u, &origen).await?;
    Ok(Json(SesionesRevocadas { sesiones_revocadas }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsultaEventos {
    limite: Option<i64>,
}

#[derive(Serialize)]
struct Eventos {
    eventos: Vec<EventoVista>,
}

/// Bitácora de seguridad de quien pregunta, la más reciente primero.
async fn eventos(State(e): State<AppState>, u: Usuario, Query(q): Query<ConsultaEventos>) -> AppResult<Json<Eventos>> {
    Ok(Json(Eventos { eventos: seguridad::eventos(&e.pool, &u, q.limite).await? }))
}

async fn preferencias(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Preferencias>> {
    Ok(Json(seguridad::preferencias(&e.pool, &u).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NuevasPreferencias {
    inactividad_minutos: i16,
}

/// Cierre por inactividad: 5, 15, 30 o 60 minutos.
async fn guardar_preferencias(
    State(e): State<AppState>,
    u: Usuario,
    origen: Origen,
    Json(p): Json<NuevasPreferencias>,
) -> AppResult<Json<Preferencias>> {
    Ok(Json(seguridad::guardar_preferencias(&e.pool, &u, p.inactividad_minutos, &origen).await?))
}

async fn yo(State(e): State<AppState>, u: Usuario) -> AppResult<Json<ClienteVista>> {
    Ok(Json(kyc::perfil(&e.pool, u.cliente_id).await?.into()))
}

/// Resumen para el dashboard. Cada sección se lee en su propia transacción
/// con su propio rol: el aislamiento IFPE/SOFOM se mantiene incluso al leer.
#[derive(Serialize)]
struct Tablero {
    cliente: ClienteVista,
    boveda: Option<CuentaIfpe>,
    inversion: Posicion,
    reserva: EstadoReservaVista,
}

async fn tablero(State(e): State<AppState>, u: Usuario) -> AppResult<Json<Tablero>> {
    u.exigir_cliente()?;
    let (cliente, boveda, inversion, reserva) = tokio::try_join!(
        kyc::perfil(&e.pool, u.cliente_id),
        ledger::cuenta_de_cliente(&e.pool, u.cliente_id),
        async {
            // Sin los módulos prototipo no hay mutuos que leer: la posición va en cero.
            if e.config.modulos_prototipo {
                sofom::posicion_de_cliente(&e.pool, u.cliente_id).await
            } else {
                Ok(Posicion::default())
            }
        },
        reserva::estado_actual(&e.pool),
    )?;
    Ok(Json(Tablero { cliente: cliente.into(), boveda, inversion, reserva }))
}
