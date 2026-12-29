//! Acceso a PostgreSQL con aislamiento por rol.
//!
//! **Toda** transacción de negocio se abre con [`begin`] (o sus variantes),
//! que ejecuta `SET LOCAL ROLE <rol>` como primera sentencia. A partir de ahí
//! la base de datos solo permite lo que ese rol tiene concedido en las
//! migraciones: una transacción de la IFPE no puede leer ni escribir tablas de
//! la SOFOM, y el puente no puede originar créditos. `SET LOCAL` se revierte
//! al terminar la transacción, así que el rol nunca se filtra a otra petición
//! que reutilice la conexión del pool.
//!
//! Este es el único módulo que abre transacciones (lo comprueba una prueba).
//!
//! `sqlx::AssertSqlSafe` marca el SQL que se arma al vuelo: solo con constantes
//! del código (listas de columnas, consultas base, nombres de tabla). Un valor
//! que viene de fuera va siempre en un `bind`.

use std::{future::Future, time::Duration};

use sqlx::{postgres::PgPoolOptions, Executor, PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::{config::Config, error::AppError};

pub type Tx = Transaction<'static, Postgres>;

/// Roles NOLOGIN definidos en las migraciones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rol {
    /// Bóveda a la vista: depósitos, retiros, transferencias, retenciones.
    Ifpe,
    /// Crédito: originación, asignación de fondeo, cobranza, capital.
    Sofom,
    /// Puente IFPE <-> mutuo. Sin acceso a créditos ni asignaciones.
    Puente,
    /// Proof of Reserve: lectura de la bóveda y registro de cortes.
    Auditor,
    /// Identidad: alta, autenticación y captura del expediente KYC.
    Kyc,
    /// Dictamen KYC: registra resultados del proveedor biométrico y verifica,
    /// rechaza o reabre expedientes. Solo el webhook firmado del proveedor y
    /// los operadores.
    KycVerificador,
    /// SPEI: registra lo que informa el proveedor (abonos, estados de órdenes,
    /// reembolsos) y las correcciones del operador. Solo lo usan los webhooks
    /// firmados, el despachador y el operador; nunca una ruta del cliente.
    Spei,
    /// Cumplimiento: consola PLD y monitoreo por lotes; solo lee `aml` y
    /// ejecuta funciones definer (sin DML directo sobre ninguna tabla).
    Aml,
    /// Autenticación fuerte: segundo factor (secretos TOTP cifrados) y
    /// restablecimiento de contraseña. El único rol que lee esos secretos.
    Auth,
    /// Lecturas a nombre de un cliente (su perfil, cuenta, movimientos,
    /// posición, SPEI). Solo SELECT, y RLS (migración 0011) le deja ver solo
    /// las filas del cliente de la transacción. Se abre con
    /// [`begin_lectura_cliente`]; sin cliente no ve nada.
    Cliente,
    /// Mercado de valores: coloca órdenes (compra y venta) y mueve su
    /// efectivo entre la bóveda y el mercado. En la IFPE solo escribe
    /// `saldo_disponible`, la reserva y sus dos movimientos; nunca la SOFOM.
    Mercado,
    /// Divisas (migración 0030): cotiza el USD/MXN y convierte entre los
    /// pesos y los dólares del cliente. En la IFPE, lo mismo que el mercado;
    /// en los dólares, su cuenta, su custodia y su ledger.
    Divisas,
    /// Oro asignado (migración 0036): cotiza el oro, convierte entre los
    /// pesos y el oro del cliente, transfiere oro entre clientes y cobra la
    /// comisión de custodia. En la IFPE, lo mismo que las divisas; en el oro,
    /// sus cuentas, la reserva de cada fideicomiso y su ledger. Nunca los
    /// lingotes ni los movimientos físicos (son del dueño del esquema).
    Oro,
    /// Oráculo de precios (migración 0037): solo publica observaciones de
    /// mercado (`ifpe.observaciones_oraculo`); la base de datos deriva y aplica
    /// el precio del oro y el tipo de cambio. Nada más.
    Oraculo,
    /// Los registros del oro en custodia que un operador pide y otro aprueba
    /// (0039): solo ejecuta esas funciones; no escribe ni lee los lingotes.
    Custodia,
}

impl Rol {
    /// Todos los roles transaccionales: el login de la aplicación es miembro
    /// de cada uno (sin heredar sus privilegios) y actúa con `SET LOCAL ROLE`.
    /// `sc_auditor_pld` no está: es para un verificador externo de la bitácora PLD.
    pub const TODOS: [Rol; 15] = [
        Rol::Ifpe,
        Rol::Sofom,
        Rol::Puente,
        Rol::Auditor,
        Rol::Kyc,
        Rol::KycVerificador,
        Rol::Spei,
        Rol::Aml,
        Rol::Auth,
        Rol::Cliente,
        Rol::Mercado,
        Rol::Divisas,
        Rol::Oro,
        Rol::Oraculo,
        Rol::Custodia,
    ];

    pub const fn nombre(self) -> &'static str {
        match self {
            Rol::Ifpe => "sc_ifpe",
            Rol::Sofom => "sc_sofom",
            Rol::Puente => "sc_puente",
            Rol::Auditor => "sc_auditor",
            Rol::Kyc => "sc_kyc",
            Rol::KycVerificador => "sc_kyc_verificador",
            Rol::Spei => "sc_spei",
            Rol::Aml => "sc_aml",
            Rol::Auth => "sc_auth",
            Rol::Cliente => "sc_cliente",
            Rol::Mercado => "sc_mercado",
            Rol::Divisas => "sc_divisas",
            Rol::Oro => "sc_oro",
            Rol::Oraculo => "sc_oraculo",
            Rol::Custodia => "sc_custodia",
        }
    }

    /// Sentencia literal (los identificadores de rol no admiten parámetros;
    /// al ser constantes no hay riesgo de inyección).
    const fn set_local(self) -> &'static str {
        match self {
            Rol::Ifpe => "SET LOCAL ROLE sc_ifpe",
            Rol::Sofom => "SET LOCAL ROLE sc_sofom",
            Rol::Puente => "SET LOCAL ROLE sc_puente",
            Rol::Auditor => "SET LOCAL ROLE sc_auditor",
            Rol::Kyc => "SET LOCAL ROLE sc_kyc",
            Rol::KycVerificador => "SET LOCAL ROLE sc_kyc_verificador",
            Rol::Spei => "SET LOCAL ROLE sc_spei",
            Rol::Aml => "SET LOCAL ROLE sc_aml",
            Rol::Auth => "SET LOCAL ROLE sc_auth",
            Rol::Cliente => "SET LOCAL ROLE sc_cliente",
            Rol::Mercado => "SET LOCAL ROLE sc_mercado",
            Rol::Divisas => "SET LOCAL ROLE sc_divisas",
            Rol::Oro => "SET LOCAL ROLE sc_oro",
            Rol::Oraculo => "SET LOCAL ROLE sc_oraculo",
            Rol::Custodia => "SET LOCAL ROLE sc_custodia",
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Modo {
    Escritura,
    Lectura,
    /// REPEATABLE READ de solo lectura: una foto consistente de varias tablas.
    LecturaInstantanea,
    /// REPEATABLE READ con escritura (p. ej. registrar un corte de reserva).
    EscrituraInstantanea,
}

/// Una persona que actúa por una persona moral en esta petición (0037,
/// `routes::actuacion`): cada transacción que se abre dentro de su alcance
/// lleva a la persona en `sc.actor_empresa` (la base de datos exige con ella
/// su papel y sus límites en cada escritura) y, en una ruta de solo lectura,
/// es READ ONLY.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Actuacion {
    pub persona_id: Uuid,
    pub solo_lectura: bool,
}

/// La petición que saca dinero o decide un pago de una empresa (0038): cada
/// transacción de su alcance lleva su sesión en `sc.sesion_actual`, de donde la
/// toma cada salida, y, si ejecuta una solicitud aprobada, cuál es y quién la
/// aprueba (`sc.pago_empresa`, `sc.aprobador_empresa`), que la base de datos
/// exige en cada salida de una persona moral.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Salida {
    pub sesion_id: Uuid,
    pub aprobacion: Option<Aprobacion>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Aprobacion {
    pub solicitud_id: Uuid,
    pub aprobador_id: Uuid,
}

tokio::task_local! {
    /// El alcance de [`Actuacion`]: lo abre la capa de la ruta alrededor del handler.
    pub static ACTUACION: Actuacion;
    /// El alcance de [`Salida`]: lo abren las rutas que sacan dinero.
    pub static SALIDA: Salida;
}

/// La actuación en curso en esta tarea, si la hay.
pub fn actuacion() -> Option<Actuacion> {
    ACTUACION.try_with(|a| *a).ok()
}

/// Corre `futuro` como una salida pedida desde la sesión `sesion_id`.
pub async fn con_sesion<F: Future>(sesion_id: Uuid, futuro: F) -> F::Output {
    SALIDA.scope(Salida { sesion_id, aprobacion: None }, futuro).await
}

/// La sesión que pide la salida en curso (riesgo 36). La exige cada función que
/// saca dinero u oro de una bóveda, antes de tocar nada: la columna `sesion_id`
/// admite NULL solo por las filas anteriores a 0038. Sin ella, 401.
pub fn exigir_sesion_de_salida() -> Result<Uuid, AppError> {
    SALIDA.try_with(|s| s.sesion_id).ok().filter(|id| !id.is_nil()).ok_or_else(|| {
        tracing::error!("se pidió una salida sin la sesión autenticada que la ordena");
        AppError::NoAutenticado
    })
}

/// Transacción READ COMMITTED de lectura/escritura con el rol indicado.
pub async fn begin(pool: &PgPool, rol: Rol) -> Result<Tx, sqlx::Error> {
    begin_con(pool, rol, Modo::Escritura).await
}

/// Transacción de solo lectura con el rol indicado.
pub async fn begin_lectura(pool: &PgPool, rol: Rol) -> Result<Tx, sqlx::Error> {
    begin_con(pool, rol, Modo::Lectura).await
}

/// Lectura a nombre de un cliente: rol `sc_cliente` y su id en
/// `sc.cliente_actual` (solo para esta transacción). RLS (migración 0011) le
/// deja ver solo las filas de ese cliente, aunque la consulta pida otras: un
/// id equivocado o un `WHERE` olvidado no muestran datos ajenos.
pub async fn begin_lectura_cliente(pool: &PgPool, cliente_id: Uuid) -> Result<Tx, sqlx::Error> {
    begin_cliente(pool, cliente_id, Modo::Lectura).await
}

/// Como [`begin_lectura_cliente`] (mismo rol, misma RLS), pero REPEATABLE
/// READ: varias consultas ven una sola foto. La bóveda la usa para que la
/// versión de la cuenta, sus saldos y su principal invertido vengan de la
/// misma confirmación.
pub async fn begin_lectura_instantanea_cliente(pool: &PgPool, cliente_id: Uuid) -> Result<Tx, sqlx::Error> {
    begin_cliente(pool, cliente_id, Modo::LecturaInstantanea).await
}

async fn begin_cliente(pool: &PgPool, cliente_id: Uuid, modo: Modo) -> Result<Tx, sqlx::Error> {
    begin_por_cliente_con(pool, Rol::Cliente, cliente_id, modo).await
}

/// Escritura **a nombre de** un cliente: el rol que indica (con sus
/// privilegios) y el id del cliente en `sc.cliente_actual`, solo para esta
/// transacción. Las políticas RESTRICTIVE que miran esa variable
/// (`nucleo.cliente_actual()`) limitan lo que escribe a las filas de ese
/// cliente: el centro de notificaciones marca leídas las suyas y de nadie más
/// (migración 0028). Sin la variable no escribiría ninguna.
pub async fn begin_por_cliente(pool: &PgPool, rol: Rol, cliente_id: Uuid) -> Result<Tx, sqlx::Error> {
    begin_por_cliente_con(pool, rol, cliente_id, Modo::Escritura).await
}

async fn begin_por_cliente_con(pool: &PgPool, rol: Rol, cliente_id: Uuid, modo: Modo) -> Result<Tx, sqlx::Error> {
    let mut tx = begin_con(pool, rol, modo).await?;
    sqlx::query("SELECT set_config('sc.cliente_actual', $1, true)")
        .bind(cliente_id.to_string())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

/// Foto consistente (REPEATABLE READ) de solo lectura.
pub async fn begin_lectura_instantanea(pool: &PgPool, rol: Rol) -> Result<Tx, sqlx::Error> {
    begin_con(pool, rol, Modo::LecturaInstantanea).await
}

/// Foto consistente (REPEATABLE READ) que además puede escribir.
pub async fn begin_instantanea(pool: &PgPool, rol: Rol) -> Result<Tx, sqlx::Error> {
    begin_con(pool, rol, Modo::EscrituraInstantanea).await
}

async fn begin_con(pool: &PgPool, rol: Rol, modo: Modo) -> Result<Tx, sqlx::Error> {
    let actuacion = actuacion();
    let solo_lectura = actuacion.is_some_and(|a| a.solo_lectura);
    let mut tx = abrir(pool).await?;
    // SET TRANSACTION debe preceder a cualquier consulta de la transacción.
    let caracteristicas = match (modo, solo_lectura) {
        (Modo::Escritura, false) => None,
        (Modo::Escritura, true) | (Modo::Lectura, _) => Some("SET TRANSACTION READ ONLY"),
        (Modo::LecturaInstantanea, _) | (Modo::EscrituraInstantanea, true) => {
            Some("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        }
        (Modo::EscrituraInstantanea, false) => Some("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"),
    };
    if let Some(sql) = caracteristicas {
        (&mut *tx).execute(sql).await?;
    }
    (&mut *tx).execute(rol.set_local()).await?;
    if let Some(a) = actuacion {
        sqlx::query("SELECT set_config('sc.actor_empresa', $1, true)")
            .bind(a.persona_id.to_string())
            .execute(&mut *tx)
            .await?;
    }
    if let Ok(s) = SALIDA.try_with(|s| *s) {
        sqlx::query(
            "SELECT set_config('sc.sesion_actual', $1, true), set_config('sc.pago_empresa', $2, true), \
                    set_config('sc.aprobador_empresa', $3, true)",
        )
        .bind(s.sesion_id.to_string())
        .bind(s.aprobacion.map(|a| a.solicitud_id.to_string()).unwrap_or_default())
        .bind(s.aprobacion.map(|a| a.aprobador_id.to_string()).unwrap_or_default())
        .execute(&mut *tx)
        .await?;
    }
    Ok(tx)
}

/// Cambia el rol de una transacción ya abierta (`SET LOCAL ROLE`), para una
/// operación que cruza dos caminos en una sola transacción: el pago SPEI con
/// oro vende el oro como `sc_oro` y envía la orden como `sc_ifpe`; una
/// conversión entre dólares y oro mueve los dólares como `sc_divisas` y el
/// oro como `sc_oro`. Cada tramo conserva solo los privilegios de su rol, y
/// el último `SET LOCAL` también se revierte al terminar la transacción.
pub async fn cambiar_rol(tx: &mut Tx, rol: Rol) -> Result<(), sqlx::Error> {
    (&mut **tx).execute(rol.set_local()).await?;
    Ok(())
}

/// Transacción con el usuario dueño del esquema, **sin** rol restringido.
/// Exclusiva de las tareas de arranque ([`crate::bootstrap`]), que crean
/// infraestructura (cuentas de custodia, caja, operador inicial) y nunca
/// mueven saldos. Ninguna ruta HTTP la usa.
pub async fn begin_administrativa(pool: &PgPool) -> Result<Tx, sqlx::Error> {
    abrir(pool).await
}

/// `BEGIN`, a salvo de cancelaciones.
///
/// Un handler se abandona en el `.await` en que esté cuando el cliente se
/// desconecta o vence el tiempo de la petición. Si es el del `BEGIN`, la
/// conexión no debe volver al pool con la transacción abierta: la siguiente
/// petición la heredaría, con el `now()` de la abandonada, y PostgreSQL
/// avisaría «there is already a transaction in progress». sqlx 0.8 lo permitía
/// y sqlx 0.9.1 lo corrige (transact-rs/sqlx#4394); aun así el `BEGIN` va en su
/// propia tarea, que termina aunque ya nadie la espere: la `Tx` se suelta ahí
/// mismo y se revierte, sin depender de la versión.
async fn abrir(pool: &PgPool) -> Result<Tx, sqlx::Error> {
    // Esperar una conexión sí se puede cancelar: una petición abandonada deja su turno.
    let conexion = pool.acquire().await?;
    // La tarea solo falla si el runtime se está apagando.
    tokio::spawn(Transaction::begin(conexion, None)).await.unwrap_or(Err(sqlx::Error::WorkerCrashed))
}

/// Pool con límites de seguridad por conexión: ninguna transacción puede
/// quedarse esperando un lock o abierta indefinidamente.
pub async fn crear_pool(cfg: &Config) -> Result<PgPool, sqlx::Error> {
    crear_pool_con(&cfg.database_url, cfg.max_conexiones).await
}

/// Pool del dueño del esquema (`DATABASE_URL_PROPIETARIO`), solo para
/// migraciones y arranque.
pub async fn crear_pool_propietario(url: &str) -> Result<PgPool, sqlx::Error> {
    crear_pool_con(url, 2).await
}

/// Comprueba con qué privilegios corre la aplicación. Si el usuario de
/// `DATABASE_URL` es dueño del esquema (o superusuario) puede desactivar
/// triggers y saltarse los permisos por rol: la integridad depende entonces
/// solo de la detección (anclas, auditoría), no de la prevención.
pub async fn verificar_usuario_de_aplicacion(pool: &PgPool) -> Result<(), sqlx::Error> {
    // Los mismos roles que `migrar` le concede (bootstrap::asegurar_login_aplicacion).
    let roles = Rol::TODOS.map(Rol::nombre);
    let (usuario, superusuario, dueno, miembro): (String, bool, bool, bool) = sqlx::query_as(
        "SELECT current_user::text, \
                (SELECT rolsuper FROM pg_roles WHERE rolname = current_user), \
                EXISTS (SELECT 1 FROM pg_namespace WHERE nspname IN ('ifpe', 'sofom', 'kyc', 'nucleo') \
                         AND pg_has_role(current_user, nspowner, 'USAGE')), \
                (SELECT bool_and(pg_has_role(current_user, g, 'MEMBER')) FROM unnest($1::name[]) g)",
    )
    .bind(&roles[..])
    .fetch_one(pool)
    .await?;
    if !miembro {
        tracing::error!(%usuario, "el usuario de la aplicación no es miembro de {}", roles.join(", "));
    }
    if superusuario || dueno {
        tracing::warn!(
            %usuario,
            "la aplicación corre como dueño del esquema: puede desactivar triggers. En producción usa \
             DATABASE_URL_PROPIETARIO para migrar y un usuario sin privilegios en DATABASE_URL (ver README)"
        );
    } else {
        tracing::info!(%usuario, "la aplicación corre sin privilegios de dueño: solo puede actuar mediante los roles sc_*");
    }
    Ok(())
}

async fn crear_pool_con(url: &str, max_conexiones: u32) -> Result<PgPool, sqlx::Error> {
    PgPoolOptions::new()
        .max_connections(max_conexiones)
        .acquire_timeout(Duration::from_secs(10))
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                conn.execute(
                    "SET application_name = 'synthetic-capital'; \
                     SET lock_timeout = '5s'; \
                     SET statement_timeout = '30s'; \
                     SET idle_in_transaction_session_timeout = '60s'; \
                     SET TIME ZONE 'UTC'",
                )
                .await?;
                Ok(())
            })
        })
        .connect(url)
        .await
}

/// Reintenta una operación transaccional completa ante contención transitoria
/// (deadlock, fallo de serialización, lock_timeout). Cada intento abre su
/// propia transacción, así que reintentar es seguro.
pub async fn con_reintentos<T, F, Fut>(mut operacion: F) -> Result<T, AppError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, AppError>>,
{
    const INTENTOS: u32 = 3;
    let mut intento = 1;
    loop {
        match operacion().await {
            Err(AppError::Reintentable) if intento < INTENTOS => {
                tracing::warn!(intento, "contención transitoria; reintentando");
                tokio::time::sleep(Duration::from_millis(25 * u64::from(intento))).await;
                intento += 1;
            }
            resultado => return resultado,
        }
    }
}
