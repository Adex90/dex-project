//! Llaves de acceso (passkeys, migración 0027): registro, lista, revocación e
//! inicio de sesión con WebAuthn ([`super::webauthn`]).
//!
//! **El personal** (0040, riesgos 2 y 47) puede tenerlas además de su TOTP, que sigue
//! siendo obligatorio: solo de los modelos de `kyc.autenticadores_permitidos` y con la
//! atestación de su fabricante verificada. Le sirven de segundo paso después de la
//! contraseña y para la verificación reforzada, nunca para entrar sin contraseña.
//! Retirar un modelo de la lista deja de aceptar sus llaves en el siguiente uso.
//!
//! - **Registro** (`POST /auth/passkeys/register/start` y `.../finish`): con la
//!   ventana de verificación reforzada abierta (la base de datos la vuelve a
//!   exigir al guardar) y, si es el primer factor fuerte de la cuenta, con un
//!   código enviado al correo ([`super::primer_factor`]). Una llave nueva
//!   cierra las ventanas abiertas de las demás sesiones. La llave es
//!   descubrible: guarda el identificador aleatorio del cliente
//!   (`kyc.usuarios_webauthn`), nunca su id. Pide verificar a la persona
//!   (biometría o PIN). A lo más 10 activas.
//! - **Inicio de sesión** (`POST /auth/passkeys/login/start` y `.../finish`):
//!   sin correo ni contraseña; el autenticador ofrece las llaves que guarda
//!   para este sitio. Una llave válida abre una sesión normal
//!   (`kyc.sesiones`) con el segundo factor verificado (una llave que
//!   verificó a la persona ya es de dos factores: algo que tiene y su huella,
//!   rostro o PIN) y deja INICIO_SESION_PASSKEY en la bitácora. Respeta el
//!   bloqueo por intentos fallidos y la lista de personas bloqueadas, y pone
//!   en cero los intentos. Una llave rechazada (firma, contador que no avanza,
//!   otro origen...) deja PASSKEY_RECHAZADA y no cuenta en el cupo: una llave
//!   no se adivina.
//! - **Revocar** (`POST /auth/passkeys/{id}/revoke`): con la ventana abierta.
//!   La llave deja de servir de inmediato; su fila se queda para la bitácora.
//! - **Verificación reforzada**: [`opciones_step_up`] y las funciones
//!   `pub(crate)` de abajo (las usa [`super::step_up`]).
//!
//! Cada desafío se gasta al presentarse, en su propia transacción: salga bien
//! o mal lo que sigue, una respuesta no se puede presentar dos veces.

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    primer_factor::{self, PruebaCorreo},
    recuperacion,
    sesiones::{self, Evento, Origen},
    step_up,
    webauthn::{
        self, Asercion, Atestacion, DescriptorJson, ErrorWebauthn, LlaveGuardada, OpcionesRegistro, OpcionesUso,
        RespuestaCreacion, RespuestaUso, UsoVerificado,
    },
    ResultadoLogin, Usuario,
};
use crate::{
    config::ConfigWebauthn,
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    kyc,
    models::kyc::RolUsuario,
    state::AppState,
};

/// Llaves activas por cliente, a lo más (`kyc.maximo_passkeys()`).
pub const MAXIMO: usize = 10;
/// Caracteres del nombre de una llave (el CHECK de 0027).
pub const LARGO_NOMBRE: usize = 60;

/// Una ceremonia en curso: el desafío guardado y lo que necesita el navegador.
#[derive(Debug, Clone, Serialize)]
pub struct Ceremonia<T> {
    #[serde(rename = "ceremony_id")]
    pub id: Uuid,
    #[serde(rename = "options")]
    pub opciones: T,
    #[serde(rename = "expires_at")]
    pub expira_en: DateTime<Utc>,
}

/// Una llave activa como la ve su dueño.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct LlaveVista {
    #[serde(rename = "passkey_id")]
    pub id: Uuid,
    #[serde(rename = "name")]
    pub nombre: String,
    #[serde(rename = "created_at")]
    pub creada_en: DateTime<Utc>,
    #[serde(rename = "last_used_at")]
    pub ultimo_uso_en: Option<DateTime<Utc>>,
    #[serde(rename = "uses")]
    pub usos: i64,
    #[serde(rename = "transports")]
    pub transportes: Vec<String>,
    /// Sincronizada por su proveedor (iCloud Keychain, Google Password
    /// Manager...): la bandera BS del autenticador.
    #[serde(rename = "synced")]
    pub respaldada: bool,
    /// El dispositivo desde el que se registró ("Chrome on macOS").
    #[serde(rename = "registered_from")]
    pub dispositivo: String,
}

/// `GET /auth/passkeys`.
#[derive(Debug, Clone, Serialize)]
pub struct ListaLlaves {
    /// La más reciente primero.
    pub passkeys: Vec<LlaveVista>,
    #[serde(rename = "max")]
    pub maximo: usize,
    /// Los modelos que puede registrar el personal; ausente para un cliente.
    #[serde(rename = "approved_models", skip_serializing_if = "Option::is_none")]
    pub modelos: Option<Vec<String>>,
}

/// Condición SQL: la llave `p` sirve a su dueño `cr`. A un cliente, cualquiera activa;
/// al personal, una atestada de un modelo que sigue permitido. La base de datos lo
/// repite al registrarla (`kyc.exigir_titular_de_passkey`).
pub(crate) const SIRVE: &str =
    "p.revocada_en IS NULL AND (cr.rol = 'CLIENTE' OR (p.atestacion_verificada AND EXISTS ( \
     SELECT 1 FROM kyc.autenticadores_permitidos a WHERE a.aaguid = p.aaguid AND a.retirado_en IS NULL)))";

/// Los modelos que el personal puede registrar hoy: los permitidos cuya raíz conoce
/// este servidor.
async fn modelos_permitidos(estado: &AppState) -> AppResult<Vec<String>> {
    let raices: Vec<Vec<u8>> = estado.config.webauthn.raices.iter().map(|r| r.sha256.to_vec()).collect();
    if raices.is_empty() {
        return Ok(Vec::new());
    }
    let mut tx = db::begin_lectura(&estado.pool, Rol::Auth).await?;
    let modelos = sqlx::query_scalar(
        "SELECT nombre FROM kyc.autenticadores_permitidos WHERE retirado_en IS NULL AND raiz_sha256 = ANY ($1) \
         ORDER BY nombre",
    )
    .bind(raices)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(modelos)
}

fn es_personal(u: &Usuario) -> bool {
    u.rol != RolUsuario::Cliente
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Proposito {
    Registro,
    Inicio,
    StepUp,
    /// El segundo paso de un inicio de sesión con contraseña (0040).
    SegundoFactor,
}

impl Proposito {
    fn como_texto(self) -> &'static str {
        match self {
            Self::Registro => "REGISTRO",
            Self::Inicio => "INICIO",
            Self::StepUp => "STEP_UP",
            Self::SegundoFactor => "SEGUNDO_FACTOR",
        }
    }
}

// -----------------------------------------------------------------------------
// Desafíos
// -----------------------------------------------------------------------------

/// Guarda un desafío nuevo (la base de datos pone su vigencia) y lo devuelve
/// con su id y su vencimiento.
async fn nuevo_desafio(
    tx: &mut Tx,
    proposito: Proposito,
    dueno: Option<(Uuid, Option<Uuid>)>,
) -> AppResult<(Uuid, [u8; webauthn::BYTES_DESAFIO], DateTime<Utc>)> {
    let desafio = webauthn::desafio();
    let (id, expira_en): (Uuid, DateTime<Utc>) = sqlx::query_as(
        "INSERT INTO kyc.desafios_webauthn (proposito, desafio, cliente_id, sesion_id) \
         VALUES ($1, $2, $3, $4) RETURNING id, expira_en",
    )
    .bind(proposito.como_texto())
    .bind(&desafio[..])
    .bind(dueno.map(|d| d.0))
    .bind(dueno.and_then(|d| d.1))
    .fetch_one(&mut **tx)
    .await?;
    Ok((id, desafio, expira_en))
}

/// Gasta el desafío de una ceremonia (vigente, sin usar, del propósito y de
/// la sesión dados) en su propia transacción, y lo devuelve.
pub(crate) async fn gastar_desafio(
    pool: &PgPool,
    id: Uuid,
    proposito: Proposito,
    dueno: Option<(Uuid, Option<Uuid>)>,
) -> AppResult<Vec<u8>> {
    let mut tx = db::begin(pool, Rol::Auth).await?;
    let desafio: Option<Vec<u8>> = sqlx::query_scalar(
        "UPDATE kyc.desafios_webauthn SET usado_en = now() \
         WHERE id = $1 AND proposito = $2 AND cliente_id IS NOT DISTINCT FROM $3 \
           AND sesion_id IS NOT DISTINCT FROM $4 AND usado_en IS NULL AND expira_en > now() \
         RETURNING desafio",
    )
    .bind(id)
    .bind(proposito.como_texto())
    .bind(dueno.map(|d| d.0))
    .bind(dueno.and_then(|d| d.1))
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    desafio.ok_or_else(|| {
        AppError::negocio(
            "PASSKEY_DESAFIO_VENCIDO",
            "la solicitud de tu llave de acceso venció o ya se usó; inténtalo de nuevo",
        )
    })
}

// -----------------------------------------------------------------------------
// Registro, lista y revocación
// -----------------------------------------------------------------------------

/// El `user.id` WebAuthn del cliente: se crea la primera vez (32 bytes
/// aleatorios) y nunca cambia.
async fn identificador(tx: &mut Tx, cliente_id: Uuid) -> AppResult<Vec<u8>> {
    let nuevo: [u8; 32] = rand::random();
    sqlx::query(
        "INSERT INTO kyc.usuarios_webauthn (cliente_id, identificador) VALUES ($1, $2) \
         ON CONFLICT (cliente_id) DO NOTHING",
    )
    .bind(cliente_id)
    .bind(&nuevo[..])
    .execute(&mut **tx)
    .await?;
    Ok(sqlx::query_scalar("SELECT identificador FROM kyc.usuarios_webauthn WHERE cliente_id = $1")
        .bind(cliente_id)
        .fetch_one(&mut **tx)
        .await?)
}

/// Las llaves activas de la persona, para excluirlas o permitirlas.
async fn descriptores(tx: &mut Tx, cliente_id: Uuid) -> AppResult<Vec<DescriptorJson>> {
    let filas: Vec<(Vec<u8>, Vec<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.credencial, p.transportes FROM kyc.credenciales_webauthn p \
             JOIN kyc.credenciales cr ON cr.cliente_id = p.cliente_id \
             WHERE p.cliente_id = $1 AND {SIRVE} ORDER BY p.creada_en"
    )))
    .bind(cliente_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(filas.iter().map(|(credencial, transportes)| webauthn::descriptor(credencial, transportes)).collect())
}

/// Opciones para registrar una llave. El nombre de la cuenta que muestra el
/// sistema es el correo del cliente, y el visible su nombre.
pub async fn iniciar_registro(
    estado: &AppState,
    u: &Usuario,
    prueba: Option<&PruebaCorreo>,
) -> AppResult<Ceremonia<OpcionesRegistro>> {
    u.exigir_step_up()?;
    let personal = es_personal(u);
    if personal && modelos_permitidos(estado).await?.is_empty() {
        return Err(AppError::negocio(
            "PASSKEY_PERSONAL_NO_DISPONIBLE",
            "todavía no hay modelos de llave autorizados para el personal; sigue con tu app autenticadora",
        ));
    }
    primer_factor::exigir(estado, u.cliente_id, u.rol, Some(u.sesion_id), prueba).await?;
    let cliente = kyc::perfil(&estado.pool, u.cliente_id).await?;
    let visible = [cliente.nombre.trim(), cliente.apellido_paterno.as_deref().unwrap_or_default().trim()]
        .iter()
        .filter(|p| !p.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let excluir = descriptores(&mut tx, u.cliente_id).await?;
    if excluir.len() >= MAXIMO {
        return Err(limite());
    }
    let identificador = identificador(&mut tx, u.cliente_id).await?;
    let (id, desafio, expira_en) =
        nuevo_desafio(&mut tx, Proposito::Registro, Some((u.cliente_id, Some(u.sesion_id)))).await?;
    tx.commit().await?;
    let visible = if visible.is_empty() { cliente.email.clone() } else { visible };
    let opciones = webauthn::opciones_registro(
        &estado.config.webauthn,
        &desafio,
        &identificador,
        &cliente.email,
        &visible,
        excluir,
        personal,
    );
    Ok(Ceremonia { id, opciones, expira_en })
}

/// El nombre que le da el cliente: de 1 a 60 caracteres, sin caracteres de control.
pub fn validar_nombre(nombre: &str) -> AppResult<String> {
    let nombre = nombre.trim();
    if nombre.is_empty() || nombre.chars().count() > LARGO_NOMBRE || nombre.chars().any(char::is_control) {
        return Err(AppError::validacion("el nombre de la llave tiene de 1 a 60 caracteres"));
    }
    Ok(nombre.to_owned())
}

/// Verifica la llave nueva y la guarda.
pub async fn completar_registro(
    estado: &AppState,
    u: &Usuario,
    ceremonia: Uuid,
    nombre: &str,
    respuesta: &RespuestaCreacion,
    origen: &Origen,
) -> AppResult<LlaveVista> {
    u.exigir_step_up()?;
    let personal = es_personal(u);
    let nombre = validar_nombre(nombre)?;
    let desafio =
        gastar_desafio(&estado.pool, ceremonia, Proposito::Registro, Some((u.cliente_id, Some(u.sesion_id)))).await?;
    let registro =
        webauthn::verificar_registro(&estado.config.webauthn, &desafio, respuesta, personal).map_err(|e| {
            tracing::warn!(target: "auth", cliente_id = %u.cliente_id, error = %e, "llave de acceso no registrada");
            if personal {
                return modelo_no_permitido();
            }
            AppError::negocio(
                "PASSKEY_INVALIDA",
                "tu dispositivo no entregó una llave de acceso válida para este sitio; inténtalo de nuevo",
            )
        })?;
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    // Al personal, un modelo permitido y con la raíz que la lista dice para él.
    if let Atestacion::Fabricante(raiz) = registro.atestacion {
        let permitido: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM kyc.autenticadores_permitidos \
                             WHERE aaguid = $1 AND raiz_sha256 = $2 AND retirado_en IS NULL)",
        )
        .bind(Uuid::from_bytes(registro.aaguid))
        .bind(&raiz[..])
        .fetch_one(&mut *tx)
        .await?;
        if !permitido {
            tracing::warn!(target: "auth", cliente_id = %u.cliente_id, aaguid = %Uuid::from_bytes(registro.aaguid),
                "llave del personal de un modelo no permitido");
            return Err(modelo_no_permitido());
        }
    }
    if !step_up::factores(&mut tx, u.cliente_id, u.rol).await?.alguno_fuerte() {
        recuperacion::retirar_vigentes(&mut tx, u.cliente_id).await?;
    }
    let llave: LlaveVista = sqlx::query_as(
        "INSERT INTO kyc.credenciales_webauthn (cliente_id, credencial, clave_publica, algoritmo, contador, nombre, \
           transportes, aaguid, respaldo_elegible, respaldada, sesion_id, ip, dispositivo, atestacion, \
           atestacion_verificada) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::inet, $13, $14, $15) \
         RETURNING id, nombre, creada_en, ultimo_uso_en, usos, transportes, respaldada, dispositivo",
    )
    .bind(u.cliente_id)
    .bind(&registro.credencial)
    .bind(&registro.clave_cose)
    .bind(i16::try_from(registro.algoritmo).map_err(|_| AppError::Integridad("algoritmo COSE".into()))?)
    .bind(i64::from(registro.contador))
    .bind(&nombre)
    .bind(&registro.transportes)
    .bind(Uuid::from_bytes(registro.aaguid))
    .bind(registro.respaldo_elegible)
    .bind(registro.respaldada)
    .bind(u.sesion_id)
    .bind(origen.ip.map(|ip| ip.to_string()))
    .bind(&origen.dispositivo)
    .bind(registro.atestacion.bd())
    .bind(matches!(registro.atestacion, Atestacion::Fabricante(_)))
    .fetch_one(&mut *tx)
    .await?;
    // Una ventana que otra sesión abrió antes de tener esta llave no vale más
    // que con lo que se abrió: que vuelva a verificar, ya con la llave.
    sqlx::query(
        "UPDATE kyc.sesiones SET step_up_valido_hasta = NULL \
         WHERE cliente_id = $1 AND id <> $2 AND revocada_en IS NULL AND step_up_valido_hasta > now()",
    )
    .bind(u.cliente_id)
    .bind(u.sesion_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!(target: "auth", cliente_id = %u.cliente_id, passkey = %llave.id, algoritmo = registro.algoritmo,
        "llave de acceso registrada");
    Ok(llave)
}

/// Las llaves activas de quien pregunta (lectura con su rol y RLS).
pub async fn listar(estado: &AppState, u: &Usuario) -> AppResult<ListaLlaves> {
    let modelos = if es_personal(u) { Some(modelos_permitidos(estado).await?) } else { None };
    let mut tx = db::begin_lectura_cliente(&estado.pool, u.cliente_id).await?;
    let passkeys: Vec<LlaveVista> = sqlx::query_as(
        "SELECT id, nombre, creada_en, ultimo_uso_en, usos, transportes, respaldada, dispositivo \
         FROM kyc.credenciales_webauthn WHERE cliente_id = $1 AND revocada_en IS NULL \
         ORDER BY creada_en DESC, id",
    )
    .bind(u.cliente_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ListaLlaves { passkeys, maximo: MAXIMO, modelos })
}

/// Revoca una llave de quien pregunta, con la ventana abierta. Una ajena,
/// inexistente o ya revocada responde lo mismo: 404.
pub async fn revocar(estado: &AppState, u: &Usuario, id: Uuid, origen: &Origen) -> AppResult<()> {
    u.exigir_step_up()?;
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let n = sqlx::query(
        "UPDATE kyc.credenciales_webauthn SET revocada_en = now(), revocada_sesion_id = $3, \
           revocada_ip = $4::inet, revocada_dispositivo = $5 \
         WHERE id = $1 AND cliente_id = $2 AND revocada_en IS NULL",
    )
    .bind(id)
    .bind(u.cliente_id)
    .bind(u.sesion_id)
    .bind(origen.ip.map(|ip| ip.to_string()))
    .bind(&origen.dispositivo)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::no_encontrado("la llave de acceso no existe o ya está revocada"));
    }
    tx.commit().await?;
    tracing::info!(target: "auth", cliente_id = %u.cliente_id, passkey = %id, "llave de acceso revocada");
    Ok(())
}

// -----------------------------------------------------------------------------
// Usar una llave
// -----------------------------------------------------------------------------

/// Una llave activa, bloqueada para usarla en esta transacción.
#[derive(Debug, sqlx::FromRow)]
pub(crate) struct FilaLlave {
    pub id: Uuid,
    pub cliente_id: Uuid,
    clave_publica: Vec<u8>,
    algoritmo: i16,
    contador: i64,
    respaldo_elegible: bool,
    identificador: Vec<u8>,
}

/// La llave activa con ese id de credencial (de `cliente_id`, si se indica).
pub(crate) async fn llave_activa(
    tx: &mut Tx,
    credencial: &[u8],
    cliente_id: Option<Uuid>,
) -> AppResult<Option<FilaLlave>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.id, p.cliente_id, p.clave_publica, p.algoritmo, p.contador, p.respaldo_elegible, u.identificador \
         FROM kyc.credenciales_webauthn p JOIN kyc.usuarios_webauthn u ON u.cliente_id = p.cliente_id \
         JOIN kyc.credenciales cr ON cr.cliente_id = p.cliente_id \
         WHERE p.credencial = $1 AND {SIRVE} AND ($2::uuid IS NULL OR p.cliente_id = $2) \
         FOR UPDATE OF p"
    )))
    .bind(credencial)
    .bind(cliente_id)
    .fetch_optional(&mut **tx)
    .await?)
}

/// Verifica un uso de `fila`: el identificador del cliente que guardó el
/// autenticador (si lo entregó), la firma y el contador.
pub(crate) fn verificar_uso(
    rp: &ConfigWebauthn,
    desafio: &[u8],
    asercion: &Asercion,
    fila: &FilaLlave,
) -> Result<UsoVerificado, ErrorWebauthn> {
    if asercion.identificador.as_ref().is_some_and(|id| *id != fila.identificador) {
        return Err(ErrorWebauthn::Credencial);
    }
    let contador = u32::try_from(fila.contador).map_err(|_| ErrorWebauthn::Formato("contador guardado"))?;
    let llave = LlaveGuardada {
        clave_cose: &fila.clave_publica,
        algoritmo: i64::from(fila.algoritmo),
        contador,
        respaldo_elegible: fila.respaldo_elegible,
    };
    asercion.verificar(rp, desafio, &llave)
}

/// Registra el uso: la base de datos pone la fecha y vuelve a exigir que el
/// contador avance.
pub(crate) async fn registrar_uso(tx: &mut Tx, id: Uuid, uso: UsoVerificado) -> AppResult<()> {
    sqlx::query("UPDATE kyc.credenciales_webauthn SET usos = usos + 1, contador = $2, respaldada = $3 WHERE id = $1")
        .bind(id)
        .bind(i64::from(uso.contador))
        .bind(uso.respaldada)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// PASSKEY_RECHAZADA en la bitácora del dueño de la llave, en su propia
/// transacción (la del intento no llega al COMMIT).
pub(crate) async fn registrar_rechazo(
    pool: &PgPool,
    cliente_id: Uuid,
    sesion_id: Option<Uuid>,
    origen: &Origen,
    error: &ErrorWebauthn,
) -> AppResult<()> {
    if error.es_clon() {
        tracing::error!(target: "auth", %cliente_id, %error, "llave de acceso con un contador que no avanza: posible copia");
    } else {
        tracing::warn!(target: "auth", %cliente_id, %error, "llave de acceso rechazada");
    }
    let mut tx = db::begin(pool, Rol::Auth).await?;
    let mut evento = Evento::de(cliente_id, "PASSKEY_RECHAZADA", origen);
    if let Some(sid) = sesion_id {
        evento = evento.sesion(sid);
    }
    sesiones::registrar(&mut tx, &evento).await?;
    tx.commit().await?;
    Ok(())
}

// -----------------------------------------------------------------------------
// Inicio de sesión
// -----------------------------------------------------------------------------

/// Opciones para iniciar sesión con una llave (sin decir de quién: el
/// autenticador ofrece las que tiene). De paso borra los desafíos vencidos
/// hace más de un día.
pub async fn iniciar_inicio(estado: &AppState) -> AppResult<Ceremonia<OpcionesUso>> {
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    sqlx::query(
        "DELETE FROM kyc.desafios_webauthn WHERE id IN ( \
           SELECT id FROM kyc.desafios_webauthn WHERE expira_en < now() - interval '1 day' LIMIT 500)",
    )
    .execute(&mut *tx)
    .await?;
    let (id, desafio, expira_en) = nuevo_desafio(&mut tx, Proposito::Inicio, None).await?;
    tx.commit().await?;
    Ok(Ceremonia { id, opciones: webauthn::opciones_uso(&estado.config.webauthn, &desafio, Vec::new()), expira_en })
}

#[derive(sqlx::FromRow)]
struct FilaCuenta {
    rol: RolUsuario,
    en_lista_bloqueadas: bool,
    bloqueada: bool,
}

/// Verifica la llave y abre la sesión de su dueño.
pub async fn completar_inicio(
    estado: &AppState,
    ceremonia: Uuid,
    respuesta: &RespuestaUso,
    origen: &Origen,
) -> AppResult<ResultadoLogin> {
    let asercion = Asercion::leer(respuesta).map_err(|e| {
        tracing::warn!(target: "auth", error = %e, "inicio de sesión con una llave de acceso mal formada");
        AppError::PasskeyRechazada
    })?;
    let desafio = gastar_desafio(&estado.pool, ceremonia, Proposito::Inicio, None).await?;

    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let Some(fila) = llave_activa(&mut tx, &asercion.credencial, None).await? else {
        tracing::warn!(target: "auth", "inicio de sesión con una llave de acceso desconocida o revocada");
        return Err(AppError::PasskeyRechazada);
    };
    let cuenta: FilaCuenta = sqlx::query_as(
        "SELECT cr.rol, c.en_lista_bloqueadas, coalesce(cr.bloqueado_hasta > now(), false) AS bloqueada \
         FROM kyc.credenciales cr JOIN kyc.clientes c ON c.id = cr.cliente_id \
         WHERE cr.cliente_id = $1 FOR UPDATE OF cr",
    )
    .bind(fila.cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    // Como con la contraseña: una cuenta bloqueada no verifica nada.
    if cuenta.bloqueada {
        return Err(AppError::Bloqueado("demasiados intentos fallidos; la cuenta está bloqueada temporalmente".into()));
    }
    // Sin correo ni sesión, el autenticador debe decir de quién es la llave
    // (WebAuthn §7.2, paso 6): una respuesta sin `userHandle` no identifica a nadie.
    let verificado = if asercion.identificador.is_none() {
        Err(ErrorWebauthn::Credencial)
    } else {
        verificar_uso(&estado.config.webauthn, &desafio, &asercion, &fila)
    };
    let uso = match verificado {
        Ok(uso) => uso,
        Err(e) => {
            drop(tx);
            registrar_rechazo(&estado.pool, fila.cliente_id, None, origen, &e).await?;
            return Err(AppError::PasskeyRechazada);
        }
    };
    // El personal entra con su contraseña; su llave es el segundo paso.
    if cuenta.rol != RolUsuario::Cliente {
        tracing::warn!(target: "auth", cliente_id = %fila.cliente_id, rol = ?cuenta.rol,
            "llave de acceso del personal usada sin contraseña");
        return Err(AppError::PasskeyRechazada);
    }
    if cuenta.en_lista_bloqueadas {
        return Err(AppError::Prohibido);
    }
    registrar_uso(&mut tx, fila.id, uso).await?;
    sqlx::query(
        "UPDATE kyc.credenciales SET intentos_fallidos = 0, bloqueado_hasta = NULL, ultimo_acceso = now() \
         WHERE cliente_id = $1",
    )
    .bind(fila.cliente_id)
    .execute(&mut *tx)
    .await?;
    let sesion = sesiones::abrir_con_llave_en(&mut tx, estado, fila.cliente_id, cuenta.rol, origen).await?;
    tx.commit().await?;
    tracing::info!(target: "auth", cliente_id = %fila.cliente_id, passkey = %fila.id, "inicio de sesión con llave de acceso");
    Ok(ResultadoLogin::Sesion(sesion))
}

// -----------------------------------------------------------------------------
// Verificación reforzada
// -----------------------------------------------------------------------------

/// Opciones para verificar con una llave en esta sesión: solo las llaves
/// activas del cliente, con el desafío atado a la sesión.
pub async fn opciones_step_up(estado: &AppState, u: &Usuario) -> AppResult<Ceremonia<OpcionesUso>> {
    opciones_de(estado, Proposito::StepUp, u.cliente_id, Some(u.sesion_id)).await
}

/// Opciones para el segundo paso de un inicio de sesión con contraseña: las llaves de
/// quien ya la escribió bien (`cliente_id`, del desafío de `POST /auth/login`).
pub(crate) async fn opciones_segundo_factor(estado: &AppState, cliente_id: Uuid) -> AppResult<Ceremonia<OpcionesUso>> {
    opciones_de(estado, Proposito::SegundoFactor, cliente_id, None).await
}

async fn opciones_de(
    estado: &AppState,
    proposito: Proposito,
    cliente_id: Uuid,
    sesion_id: Option<Uuid>,
) -> AppResult<Ceremonia<OpcionesUso>> {
    let mut tx = db::begin(&estado.pool, Rol::Auth).await?;
    let permitir = descriptores(&mut tx, cliente_id).await?;
    if permitir.is_empty() {
        return Err(AppError::negocio("SIN_PASSKEYS", "no tienes llaves de acceso registradas"));
    }
    let (id, desafio, expira_en) = nuevo_desafio(&mut tx, proposito, Some((cliente_id, sesion_id))).await?;
    tx.commit().await?;
    Ok(Ceremonia { id, opciones: webauthn::opciones_uso(&estado.config.webauthn, &desafio, permitir), expira_en })
}

fn modelo_no_permitido() -> AppError {
    AppError::negocio(
        "PASSKEY_MODELO_NO_PERMITIDO",
        "el personal registra solo llaves de los modelos autorizados, con la atestación de su fabricante",
    )
}

fn limite() -> AppError {
    AppError::negocio("LIMITE_PASSKEYS", "tienes 10 llaves de acceso activas; revoca una para registrar otra")
}
