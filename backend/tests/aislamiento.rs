//! Aislamiento IFPE / SOFOM por rol de PostgreSQL.

mod comun;

use std::{
    fs,
    future::{poll_fn, Future},
    path::Path,
    task::Poll,
    time::Duration,
};

use comun::*;
use sqlx::{postgres::PgPoolOptions, Executor, PgPool};
use synthetic_capital::db::{self, Rol};

async fn ejecutar_como(pool: &PgPool, rol: Rol, sql: &str) -> Result<(), String> {
    let mut tx = db::begin(pool, rol).await.unwrap();
    let r = sqlx::query(sqlx::AssertSqlSafe(sql)).execute(&mut *tx).await;
    tx.rollback().await.unwrap();
    r.map(|_| ()).map_err(|e| e.to_string())
}

fn denegado(r: Result<(), String>) -> bool {
    matches!(r, Err(e) if e.contains("permission denied"))
}

#[sqlx::test(migrations = "../migrations")]
async fn cada_rol_solo_ve_lo_suyo(pool: PgPool) {
    preparar(&pool).await;

    // IFPE no ve la SOFOM.
    for tabla in ["sofom.cuentas", "sofom.caja", "sofom.contratos_mutuo", "sofom.creditos", "sofom.transacciones"] {
        assert!(denegado(ejecutar_como(&pool, Rol::Ifpe, &format!("SELECT 1 FROM {tabla}")).await), "{tabla}");
    }
    // SOFOM no ve la IFPE.
    for tabla in ["ifpe.cuentas", "ifpe.reserva_custodia", "ifpe.transacciones", "ifpe.estado_reserva"] {
        assert!(denegado(ejecutar_como(&pool, Rol::Sofom, &format!("SELECT 1 FROM {tabla}")).await), "{tabla}");
    }
    // El puente no puede originar créditos ni asignar fondeo.
    assert!(denegado(ejecutar_como(&pool, Rol::Puente, "SELECT 1 FROM sofom.creditos").await));
    assert!(denegado(ejecutar_como(&pool, Rol::Puente, "SELECT 1 FROM sofom.asignaciones_fondeo").await));
    // Nadie toca los agregados ni la cabeza del ledger directamente.
    for rol in [Rol::Ifpe, Rol::Puente, Rol::Auditor] {
        assert!(denegado(ejecutar_como(&pool, rol, "UPDATE ifpe.estado_reserva SET activo_reserva = 0").await));
        assert!(denegado(ejecutar_como(&pool, rol, "UPDATE ifpe.ledger_cabeza SET ultima_secuencia = 0").await));
    }
    // KYC no puede fijar saldos al abrir una cuenta, ni crear operadores.
    assert!(denegado(
        ejecutar_como(
            &pool,
            Rol::Kyc,
            "INSERT INTO ifpe.cuentas (cliente_id, clabe, saldo_disponible) VALUES (gen_random_uuid(), '646180157000000017', 1000)"
        )
        .await
    ));
    assert!(denegado(ejecutar_como(&pool, Rol::Kyc, "UPDATE kyc.credenciales SET rol = 'OPERADOR'").await));
    // El auditor solo lee la bóveda.
    assert!(denegado(ejecutar_como(&pool, Rol::Auditor, "UPDATE ifpe.cuentas SET saldo_disponible = 0").await));
    // Ningún rol puede borrar el ledger.
    assert!(denegado(ejecutar_como(&pool, Rol::Ifpe, "DELETE FROM ifpe.transacciones").await));

    // PLD (0009): los roles transaccionales no tienen USAGE sobre `aml` (llegan
    // al motor solo por las envolturas definer) ni leen la bandeja heredada.
    for rol in [Rol::Ifpe, Rol::Spei, Rol::Puente, Rol::Sofom, Rol::Kyc, Rol::KycVerificador] {
        for tabla in ["aml.alertas", "aml.congelamientos", "aml.bitacora"] {
            let r = ejecutar_como(&pool, rol, &format!("SELECT 1 FROM {tabla}")).await;
            assert!(denegado(r), "{} lee {tabla}", rol.nombre());
        }
    }
    assert!(denegado(ejecutar_como(&pool, Rol::Kyc, "SELECT 1 FROM kyc.alertas_pld").await));
    // Nadie fuera de las funciones definer cambia el estado de una cuenta.
    assert!(denegado(ejecutar_como(&pool, Rol::Ifpe, "UPDATE ifpe.cuentas SET estado = 'ACTIVA'").await));
    assert!(denegado(ejecutar_como(&pool, Rol::Puente, "UPDATE sofom.cuentas SET estado = 'ACTIVA'").await));
    // Cumplimiento solo lee `aml` y ejecuta funciones: sin DML ni acceso al dinero.
    assert!(denegado(
        ejecutar_como(&pool, Rol::Aml, "INSERT INTO aml.alertas (cliente_id) VALUES (gen_random_uuid())").await
    ));
    assert!(denegado(ejecutar_como(&pool, Rol::Aml, "UPDATE ifpe.cuentas SET estado = 'ACTIVA'").await));
    assert!(denegado(ejecutar_como(&pool, Rol::Aml, "SELECT 1 FROM ifpe.transacciones").await));
}

#[sqlx::test(migrations = "../migrations")]
async fn el_rol_no_se_filtra_entre_transacciones(pool: PgPool) {
    let mut tx = db::begin(&pool, Rol::Ifpe).await.unwrap();
    let rol: String = sqlx::query_scalar("SELECT current_user::text").fetch_one(&mut *tx).await.unwrap();
    assert_eq!(rol, "sc_ifpe");
    tx.commit().await.unwrap();
    // La misma conexión (pool de 1 en sqlx::test no está garantizado, así que
    // se comprueba sobre el pool completo varias veces).
    for _ in 0..5 {
        let rol: String = sqlx::query_scalar("SELECT current_user::text").fetch_one(&pool).await.unwrap();
        assert_ne!(rol, "sc_ifpe", "SET LOCAL ROLE debe revertirse al terminar la transacción");
    }
}

/// Solo `db.rs` abre transacciones: así toda transacción pasa por `SET LOCAL ROLE`.
#[test]
fn solo_db_abre_transacciones() {
    fn recorrer(dir: &Path, hallazgos: &mut Vec<String>) {
        for entrada in fs::read_dir(dir).unwrap() {
            let ruta = entrada.unwrap().path();
            if ruta.is_dir() {
                recorrer(&ruta, hallazgos);
            } else if ruta.extension().is_some_and(|e| e == "rs") && !ruta.ends_with("db.rs") {
                let codigo = fs::read_to_string(&ruta).unwrap();
                if [".begin()", ".begin_with(", "Transaction::begin"].iter().any(|apertura| codigo.contains(apertura)) {
                    hallazgos.push(ruta.display().to_string());
                }
            }
        }
    }
    let mut hallazgos = Vec::new();
    recorrer(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut hallazgos);
    assert!(hallazgos.is_empty(), "abren transacciones sin rol: {hallazgos:?}");
}

/// Cuando el cliente se desconecta (o vence el tiempo de la petición) su
/// handler se abandona en el `.await` en que esté. Si estaba abriendo una
/// transacción, la conexión no puede volver al pool con ella abierta: la
/// siguiente petición la heredaría, con el `now()` de la abandonada, y
/// PostgreSQL avisaría «there is already a transaction in progress».
#[sqlx::test(migrations = "../migrations")]
async fn cancelar_una_apertura_no_deja_la_transaccion_en_el_pool(pool: PgPool) {
    // Una sola conexión: la que se abandona es la que se revisa después.
    let una =
        PgPoolOptions::new().max_connections(1).connect_with(pool.connect_options().as_ref().clone()).await.unwrap();
    let mut sondeos = 0;
    loop {
        // Avanza la apertura `sondeos` pasos y la suelta: así cae, uno por uno, en cada `.await`.
        sondeos += 1;
        let mut apertura = Box::pin(db::begin(&una, Rol::Ifpe));
        let mut abierta = false;
        for _ in 0..sondeos {
            abierta = poll_fn(|cx| Poll::Ready(apertura.as_mut().poll(cx).is_ready())).await;
            if abierta {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        drop(apertura);

        // SAVEPOINT solo se admite dentro de una transacción.
        let error = una
            .execute("SAVEPOINT heredada")
            .await
            .expect_err("la conexión volvió al pool con una transacción abierta");
        let codigo = error.as_database_error().and_then(|e| e.code()).map(|c| c.into_owned());
        assert_eq!(codigo.as_deref(), Some("25P01"), "tras {sondeos} sondeos: {error}");
        if abierta {
            break;
        }
    }
    assert!(sondeos > 2, "la apertura no se abandonó en ningún punto intermedio ({sondeos} sondeos)");
}

/// Con `DATABASE_URL_PROPIETARIO`, la aplicación corre con un login que no es
/// dueño del esquema: opera normalmente a través de los roles sc_*, pero no
/// puede desactivar triggers ni escribir saldos por fuera de ellos.
#[sqlx::test(migrations = "../migrations")]
async fn usuario_sin_privilegios_opera_pero_no_altera(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;

    let login = format!("sc_app_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    pool.execute(sqlx::AssertSqlSafe(format!("CREATE ROLE {login} LOGIN PASSWORD 'clave-de-prueba' NOINHERIT")))
        .await
        .unwrap();
    pool.execute(sqlx::AssertSqlSafe(format!(
        "GRANT sc_ifpe, sc_sofom, sc_puente, sc_auditor, sc_kyc, sc_spei TO {login}"
    )))
    .await
    .unwrap();
    let opciones = pool.connect_options().as_ref().clone().username(&login).password("clave-de-prueba");
    let app = PgPoolOptions::new().max_connections(2).connect_with(opciones).await.unwrap();

    db::verificar_usuario_de_aplicacion(&app).await.unwrap();
    depositar(&app, &cfg, ana.cuenta_ifpe.id, "100").await;
    synthetic_capital::reserva::generar_corte(&app).await.unwrap();
    assert!(synthetic_capital::ledger::hash::verificar_cadena_ifpe(&app).await.unwrap().valido);

    for sql in [
        "ALTER TABLE ifpe.transacciones DISABLE TRIGGER trg_ifpe_tx_inmutable",
        "ALTER TABLE ifpe.cuentas DISABLE TRIGGER trg_ifpe_cuentas_saldo_ledger",
        "UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 1",
        "UPDATE ifpe.saldos_ledger SET disponible = disponible + 1",
    ] {
        let e = app.execute(sql).await.unwrap_err().to_string();
        assert!(e.contains("must be owner") || e.contains("permission denied"), "{sql}: {e}");
    }
    app.close().await;
    pool.execute(sqlx::AssertSqlSafe(format!("DROP ROLE {login}"))).await.unwrap();
}

// -----------------------------------------------------------------------------
// Riesgo 21: el contexto de RLS no sobrevive a su transacción
// -----------------------------------------------------------------------------

/// Cada `set_config` del backend es local a la transacción (`true`), y ningún
/// módulo cambia el rol ni una variable de la sesión.
#[test]
fn ningun_contexto_se_fija_en_la_sesion() {
    fn recorrer(dir: &Path, hallazgos: &mut Vec<String>, locales: &mut usize) {
        for entrada in fs::read_dir(dir).unwrap() {
            let ruta = entrada.unwrap().path();
            if ruta.is_dir() {
                recorrer(&ruta, hallazgos, locales);
                continue;
            }
            if !ruta.extension().is_some_and(|e| e == "rs") {
                continue;
            }
            let codigo: String = fs::read_to_string(&ruta)
                .unwrap()
                .lines()
                .filter(|l| !l.trim_start().starts_with("//"))
                .collect::<Vec<_>>()
                .join(" ");
            for llamada in codigo.split("set_config(").skip(1) {
                let argumentos = llamada.split(')').next().unwrap();
                if argumentos.trim_end().ends_with("true") {
                    *locales += 1;
                } else {
                    hallazgos.push(format!("{}: set_config({argumentos})", ruta.display()));
                }
            }
            let mayusculas = codigo.to_uppercase();
            for prohibido in ["\"SET SESSION", "\"SET ROLE", "\"RESET ROLE", "\"RESET ALL", "\"DISCARD", "\"SET SC."] {
                if mayusculas.contains(prohibido) {
                    hallazgos.push(format!("{}: {prohibido}", ruta.display()));
                }
            }
        }
    }
    let (mut hallazgos, mut locales) = (Vec::new(), 0);
    recorrer(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut hallazgos, &mut locales);
    assert!(hallazgos.is_empty(), "contexto fuera de la transacción: {hallazgos:#?}");
    assert!(locales >= 8, "la prueba dejó de encontrar las llamadas ({locales})");
}

/// Con una sola conexión en el pool, cualquier forma de terminar una petición
/// deja la siguiente sin cliente, sin operador y sin rol.
#[sqlx::test(migrations = "../migrations")]
async fn el_contexto_del_cliente_no_llega_a_la_siguiente_peticion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await.cliente.id;
    let beto = cliente(&pool, &cfg, "Beto").await.cliente.id;
    let una =
        PgPoolOptions::new().max_connections(1).connect_with(pool.connect_options().as_ref().clone()).await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&una).await.unwrap();
    let limpia = async |cuando: &str| {
        let (cliente, operador, rol_propio, mismo): (String, String, bool, i32) = sqlx::query_as(
            "SELECT coalesce(current_setting('sc.cliente_actual', true), ''), \
                    coalesce(current_setting('sc.operador_id', true), ''), current_user = session_user, pg_backend_pid()",
        )
        .fetch_one(&una)
        .await
        .unwrap();
        assert_eq!((cliente.as_str(), operador.as_str(), rol_propio), ("", "", true), "{cuando}");
        assert_eq!(mismo, pid, "{cuando}: la prueba necesita la misma conexión");
    };
    let abrir = async || {
        let mut tx = db::begin_lectura_cliente(&una, ana).await.unwrap();
        sqlx::query("SELECT set_config('sc.operador_id', $1, true)")
            .bind(ana.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let visibles: Vec<uuid::Uuid> =
            sqlx::query_scalar("SELECT id FROM kyc.clientes").fetch_all(&mut *tx).await.unwrap();
        assert_eq!(visibles, [ana], "la RLS está en pie");
        tx
    };

    abrir().await.commit().await.unwrap();
    limpia("tras COMMIT").await;
    abrir().await.rollback().await.unwrap();
    limpia("tras ROLLBACK").await;
    drop(abrir().await);
    limpia("tras soltarla sin terminar").await;
    // Un error de SQL aborta la transacción, y el handler sale con `?`.
    let mut tx = abrir().await;
    assert!(sqlx::query("SELECT 1/0").execute(&mut *tx).await.is_err());
    drop(tx);
    limpia("tras un error de SQL").await;
    // El cliente se desconecta a media consulta.
    let mut tx = abrir().await;
    let lenta = sqlx::query("SELECT pg_sleep(0.3)").execute(&mut *tx);
    assert!(tokio::time::timeout(Duration::from_millis(50), lenta).await.is_err());
    drop(tx);
    limpia("tras cancelar una consulta").await;
    // Y a medio COMMIT: el futuro se abandona después de su primer paso.
    let mut commit = Box::pin(abrir().await.commit());
    let _ = poll_fn(|cx| Poll::Ready(commit.as_mut().poll(cx).is_ready())).await;
    drop(commit);
    limpia("tras cancelar el COMMIT").await;

    // La siguiente petición de otro cliente ve lo suyo; una sin cliente, nada.
    let mut tx = db::begin_lectura_cliente(&una, beto).await.unwrap();
    let visibles: Vec<uuid::Uuid> =
        sqlx::query_scalar("SELECT id FROM kyc.clientes").fetch_all(&mut *tx).await.unwrap();
    assert_eq!(visibles, [beto]);
    tx.commit().await.unwrap();
    let mut tx = db::begin_lectura(&una, Rol::Cliente).await.unwrap();
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM kyc.clientes").fetch_one(&mut *tx).await.unwrap();
    assert_eq!(n, 0);
}

/// La apertura a nombre de un cliente, abandonada en cada `.await`: nunca deja
/// al cliente ni el rol en la conexión.
#[sqlx::test(migrations = "../migrations")]
async fn cancelar_la_apertura_de_un_cliente_no_deja_su_contexto(pool: PgPool) {
    let una =
        PgPoolOptions::new().max_connections(1).connect_with(pool.connect_options().as_ref().clone()).await.unwrap();
    let mut sondeos = 0;
    loop {
        sondeos += 1;
        let mut apertura = Box::pin(db::begin_lectura_cliente(&una, uuid::Uuid::new_v4()));
        let mut abierta = false;
        for _ in 0..sondeos {
            abierta = poll_fn(|cx| Poll::Ready(apertura.as_mut().poll(cx).is_ready())).await;
            if abierta {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        drop(apertura);
        let (cliente, rol_propio): (String, bool) = sqlx::query_as(
            "SELECT coalesce(current_setting('sc.cliente_actual', true), ''), current_user = session_user",
        )
        .fetch_one(&una)
        .await
        .unwrap();
        assert!(cliente.is_empty() && rol_propio, "tras {sondeos} sondeos");
        if abierta {
            break;
        }
    }
    assert!(sondeos > 2, "la apertura no se abandonó en puntos intermedios ({sondeos})");
}
