//! Motor de la IFPE: depósitos, retiros, transferencias, idempotencia,
//! concurrencia y cadena de hashes.

mod comun;

use std::sync::Arc;

use comun::*;
use rust_decimal::Decimal;
use sqlx::PgPool;
use synthetic_capital::{
    ledger::{self, hash},
    models::ifpe::TipoTxIfpe,
    spei::{
        inbound::{self, Origen, SiNoAcreditable},
        IdentidadSpei,
    },
    AppError,
};

#[sqlx::test(migrations = "../migrations")]
async fn deposito_transferencia_y_retiro(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;

    let dep = depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    assert_eq!(dep.transaccion.tipo, TipoTxIfpe::Deposito);
    assert_eq!(dep.transaccion.secuencia, 1);
    assert_eq!(dep.transaccion.hash_anterior, hash::GENESIS);

    let t = ledger::transferir(
        &pool,
        &cfg.pld,
        &ledger::Transferencia {
            cliente_origen_id: ana.cliente.id,
            clabe_destino: beto.cuenta_ifpe.clabe.clone(),
            monto: d("250.5"),
            concepto: Some("Renta | octubre ñ".into()),
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap();
    assert_eq!(t.transaccion.hash_anterior, dep.transaccion.tx_hash);

    retirar(&pool, &cfg, beto.cliente.id, "50", "646180157000000017", None, &clave()).await.unwrap();

    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("749.5"));
    assert_eq!(saldo_ifpe(&pool, beto.cuenta_ifpe.id).await.0, d("200.5"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn sobregiro_rechazado_sin_efectos(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "100").await;

    let err = ledger::transferir(
        &pool,
        &cfg.pld,
        &ledger::Transferencia {
            cliente_origen_id: ana.cliente.id,
            clabe_destino: beto.cuenta_ifpe.clabe.clone(),
            monto: d("100.00000001"),
            concepto: None,
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.codigo(), "SALDO_INSUFICIENTE");
    let err = retirar(&pool, &cfg, ana.cliente.id, "101", "646180157000000017", None, &clave()).await.unwrap_err();
    assert_eq!(err.codigo(), "SALDO_INSUFICIENTE");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("100"));
    let movimientos: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ifpe.transacciones").fetch_one(&pool).await.unwrap();
    assert_eq!(movimientos, 1, "los intentos rechazados no dejan rastro en el ledger");
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn validaciones_de_entrada(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "100").await;
    let transferir = |clabe: &str, monto: &str| {
        let t = ledger::Transferencia {
            cliente_origen_id: ana.cliente.id,
            clabe_destino: clabe.into(),
            monto: d(monto),
            concepto: None,
            clave_idempotencia: clave(),
        };
        let pool = pool.clone();
        let pld = cfg.pld.clone();
        async move { ledger::transferir(&pool, &pld, &t).await }
    };
    assert!(matches!(transferir(&ana.cuenta_ifpe.clabe, "1").await, Err(AppError::Validacion(_))), "a sí mismo");
    assert!(matches!(transferir("646180157000000018", "1").await, Err(AppError::Validacion(_))), "CLABE inválida");
    assert!(matches!(transferir("646180157000000017", "1").await, Err(AppError::NoEncontrado(_))), "CLABE ajena");
    assert!(matches!(transferir(&ana.cuenta_ifpe.clabe, "0").await, Err(AppError::Validacion(_))));
    assert!(matches!(transferir(&ana.cuenta_ifpe.clabe, "0.000000001").await, Err(AppError::Validacion(_))));
}

#[sqlx::test(migrations = "../migrations")]
async fn idempotencia(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;

    let t = ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: d("100"),
        concepto: None,
        clave_idempotencia: "cli:ana:op-1".into(),
    };
    let primera = ledger::transferir(&pool, &cfg.pld, &t).await.unwrap();
    let segunda = ledger::transferir(&pool, &cfg.pld, &t).await.unwrap();
    assert!(!primera.idempotente);
    assert!(segunda.idempotente);
    assert_eq!(primera.transaccion.id, segunda.transaccion.id);
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("900"));

    // Misma clave, operación distinta: conflicto, sin efectos.
    let mut otra = t.clone();
    otra.monto = d("200");
    let err = ledger::transferir(&pool, &cfg.pld, &otra).await.unwrap_err();
    assert_eq!(err.codigo(), "CLAVE_IDEMPOTENCIA_REUTILIZADA");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("900"));
    verificar_invariantes(&pool).await;
}

/// 20 transferencias concurrentes de 100 desde una cuenta con 1000:
/// exactamente 10 deben pasar y el saldo nunca es negativo.
#[sqlx::test(migrations = "../migrations")]
async fn concurrencia_no_permite_gastar_dos_veces(pool: PgPool) {
    let cfg = Arc::new(preparar(&pool).await);
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;

    let mut tareas = Vec::new();
    for _ in 0..20 {
        let (pool, cfg) = (pool.clone(), cfg.clone());
        let t = ledger::Transferencia {
            cliente_origen_id: ana.cliente.id,
            clabe_destino: beto.cuenta_ifpe.clabe.clone(),
            monto: d("100"),
            concepto: None,
            clave_idempotencia: clave(),
        };
        tareas.push(tokio::spawn(async move { ledger::transferir(&pool, &cfg.pld, &t).await }));
    }
    let mut exitos = 0;
    for t in tareas {
        match t.await.unwrap() {
            Ok(_) => exitos += 1,
            Err(e) => assert_eq!(e.codigo(), "SALDO_INSUFICIENTE", "{e:?}"),
        }
    }
    assert_eq!(exitos, 10);
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, Decimal::ZERO);
    assert_eq!(saldo_ifpe(&pool, beto.cuenta_ifpe.id).await.0, d("1000"));
    verificar_invariantes(&pool).await;
}

/// Transferencias cruzadas A<->B concurrentes: el orden global de bloqueo evita deadlocks.
#[sqlx::test(migrations = "../migrations")]
async fn concurrencia_cruzada_sin_deadlocks(pool: PgPool) {
    let cfg = Arc::new(preparar(&pool).await);
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    depositar(&pool, &cfg, beto.cuenta_ifpe.id, "1000").await;

    let mut tareas = Vec::new();
    for i in 0..40 {
        let (pool, cfg) = (pool.clone(), cfg.clone());
        let (origen, destino) = if i % 2 == 0 { (&ana, &beto) } else { (&beto, &ana) };
        let t = ledger::Transferencia {
            cliente_origen_id: origen.cliente.id,
            clabe_destino: destino.cuenta_ifpe.clabe.clone(),
            monto: d("10"),
            concepto: None,
            clave_idempotencia: clave(),
        };
        // Depósitos intercalados también compiten por la reserva y estado_reserva.
        let deposito_cuenta = destino.cuenta_ifpe.id;
        tareas.push(tokio::spawn(async move {
            ledger::transferir(&pool, &cfg.pld, &t).await?;
            let mut tx = synthetic_capital::db::begin_lectura(&pool, synthetic_capital::db::Rol::Ifpe).await?;
            let clabe: String = sqlx::query_scalar("SELECT clabe FROM ifpe.cuentas WHERE id = $1")
                .bind(deposito_cuenta)
                .fetch_one(&mut *tx)
                .await?;
            tx.commit().await?;
            let rastreo = format!("CONC{}", &uuid::Uuid::new_v4().simple().to_string()[..20]);
            inbound::abonar(
                &pool,
                &cfg.pld,
                &cfg.spei,
                &abono(&clabe, "1", &rastreo),
                Origen::Webhook,
                SiNoAcreditable::Rechazar,
            )
            .await
        }));
    }
    for t in tareas {
        t.await.unwrap().unwrap();
    }
    let total = saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0 + saldo_ifpe(&pool, beto.cuenta_ifpe.id).await.0;
    assert_eq!(total, d("2040"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn retencion_y_liberacion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "500").await;
    let retener = |monto: &str, liberar: bool| ledger::Retencion {
        cuenta_id: ana.cuenta_ifpe.id,
        monto: d(monto),
        motivo: "Requerimiento de autoridad".into(),
        liberar,
        clave_idempotencia: clave(),
    };
    ledger::retener(&pool, &retener("200", false)).await.unwrap();
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await, (d("300"), d("200")));
    assert_eq!(ledger::retener(&pool, &retener("201", true)).await.unwrap_err().codigo(), "SALDO_INSUFICIENTE");
    ledger::retener(&pool, &retener("200", true)).await.unwrap();
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await, (d("500"), d("0")));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn kyc_pendiente_no_opera(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    revocar_kyc(&pool, ana.cliente.id).await;
    let err = inbound::abonar(
        &pool,
        &cfg.pld,
        &cfg.spei,
        &abono(&ana.cuenta_ifpe.clabe, "10", "KYCPENDIENTE1"),
        Origen::Webhook,
        SiNoAcreditable::Rechazar,
    )
    .await
    .unwrap_err();
    assert_eq!(err.codigo(), "KYC_NO_VERIFICADO");
}

/// R01 (operación relevante) es un renglón del registro trimestral, no una
/// alerta; R02 (fraccionamiento) abre una alerta ALTO sin congelar.
#[sqlx::test(migrations = "../migrations")]
async fn alertas_aml_relevante_y_fraccionamiento(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "150000").await; // R01
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "80000").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "80000").await; // R02: 160,000 en 24 h
    let alertas: Vec<(String, String, Decimal)> =
        sqlx::query_as("SELECT regla_codigo, nivel_riesgo::text, puntaje FROM aml.alertas ORDER BY folio")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(alertas, [("R02_FRACCIONAMIENTO".to_owned(), "ALTO".to_owned(), Decimal::new(6500, 2))]);
    let relevantes: (i64, Option<Decimal>) =
        sqlx::query_as("SELECT count(*), sum(monto) FROM aml.operaciones_relevantes").fetch_one(&pool).await.unwrap();
    assert_eq!(relevantes, (1, Some(Decimal::from(150_000))));
    let congelamientos: i64 =
        sqlx::query_scalar("SELECT count(*) FROM aml.congelamientos").fetch_one(&pool).await.unwrap();
    assert_eq!(congelamientos, 0);
    verificar_invariantes(&pool).await;
}

/// Si alguien altera un movimiento saltándose los triggers (p. ej. con acceso
/// de superusuario al disco), el verificador lo detecta.
#[sqlx::test(migrations = "../migrations")]
async fn verificador_detecta_manipulacion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "100").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "200").await;
    assert!(hash::verificar_cadena_ifpe(&pool).await.unwrap().valido);

    // El usuario de pruebas es dueño de la tabla: desactiva el trigger para simular el ataque.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("ALTER TABLE ifpe.transacciones DISABLE TRIGGER trg_ifpe_tx_inmutable")
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("UPDATE ifpe.transacciones SET monto = 1000 WHERE secuencia = 1").execute(&mut *conn).await.unwrap();
    let r = hash::verificar_cadena_ifpe(&pool).await.unwrap();
    assert!(!r.valido);
    assert_eq!(r.falla.unwrap().secuencia, 1);
}

fn spei(banco: &str, fecha: &str, rastreo: &str) -> Result<IdentidadSpei, synthetic_capital::AppError> {
    IdentidadSpei::nueva(banco, fecha.parse().unwrap(), rastreo)
}

/// Hallazgos (rondas 1 y 2): el mismo SPEI no puede acreditarse dos veces, lo
/// registre quien lo registre y con cualquier uso de mayúsculas; pero dos SPEI
/// distintos con la misma clave de rastreo (otro emisor u otro día) son pagos
/// distintos y ambos se acreditan.
#[sqlx::test(migrations = "../migrations")]
async fn spei_identidad_canonica(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let deposito = |id: IdentidadSpei, monto: &'static str| {
        let pool = pool.clone();
        let pld = cfg.pld.clone();
        let spei_cfg = cfg.spei.clone();
        let mut a = abono(&ana.cuenta_ifpe.clabe, monto, "X");
        a.identidad = id;
        async move { inbound::abonar(&pool, &pld, &spei_cfg, &a, Origen::Webhook, SiNoAcreditable::Devolver).await }
    };
    let primero = deposito(spei("40012", "2026-10-01", "MBAN01002610130000123").unwrap(), "5000").await.unwrap();
    let tx_primero = primero.transaccion.clone().unwrap();
    assert_eq!(tx_primero.referencia_externa.as_deref(), Some("40012:20261001:MBAN01002610130000123"));
    assert_eq!(tx_primero.clave_idempotencia, "spei:40012:20261001:MBAN01002610130000123");
    assert_eq!(primero.spei.transaccion_id, Some(tx_primero.id));

    // Mismo pago con otras mayúsculas o espacios: es una repetición, no un crédito nuevo.
    for variante in ["mban01002610130000123", "MBan01002610130000123", " MBAN01002610130000123 "] {
        let r = deposito(spei("40012", "2026-10-01", variante).unwrap(), "5000").await.unwrap();
        assert!(r.idempotente, "{variante}");
        assert_eq!(r.transaccion.unwrap().id, tx_primero.id);
    }
    // Misma clave de rastreo, otro emisor u otro día: pagos distintos.
    assert!(
        !deposito(spei("40014", "2026-10-01", "MBAN01002610130000123").unwrap(), "5000").await.unwrap().idempotente
    );
    assert!(
        !deposito(spei("40012", "2026-09-01", "MBAN01002610130000123").unwrap(), "5000").await.unwrap().idempotente
    );
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("15000"));

    // Misma identidad con otro monto: conflicto, no se descarta en silencio.
    let e = deposito(spei("40012", "2026-10-01", "MBAN01002610130000123").unwrap(), "4999").await.unwrap_err();
    assert_eq!(e.codigo(), "SPEI_IDENTIDAD_REUTILIZADA");

    // Ningún efectivo entra al ledger sin su registro SPEI, aunque cuadre la reserva.
    for clave in ["spei:40012:20261002:OTRAVIA", "ventanilla:1", "SPEI:40012:20261001:MBAN01002610130000123"] {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 5000 WHERE id = $1")
            .bind(ana.cuenta_ifpe.id)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("UPDATE ifpe.reserva_custodia SET saldo = saldo + 5000 WHERE activa")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO ifpe.transacciones (tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia) \
             SELECT 'DEPOSITO', $1, id, 5000, $2 FROM ifpe.reserva_custodia WHERE activa",
        )
        .bind(ana.cuenta_ifpe.id)
        .bind(clave)
        .execute(&mut *tx)
        .await
        .unwrap();
        let e = tx.commit().await.unwrap_err().to_string();
        assert!(e.contains("SC_SPEI_SIN_REGISTRO"), "{clave}: {e}");
    }

    assert!(spei("40012", "2026-10-01", "con espacios").is_err());
    assert!(spei("4X", "2026-10-01", "ABC").is_err());
    assert!(spei("012", "2026-10-01", "ABC").is_err(), "3 dígitos es el banco de la CLABE, no el participante");
    assert!(spei("40012", "2999-01-01", "ABC").is_err());
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("15000"));
    verificar_invariantes(&pool).await;
}

/// Hallazgo (ronda 2): repetir una clave con datos materiales distintos (otra
/// CLABE destino, otro concepto) es otra operación: 409, nunca un "éxito".
#[sqlx::test(migrations = "../migrations")]
async fn repeticion_con_otros_datos_es_conflicto(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    let retiro = |clabe: &'static str, concepto: Option<&'static str>| {
        let (pool, cfg) = (pool.clone(), cfg.clone());
        let cliente = ana.cliente.id;
        async move { retirar(&pool, &cfg, cliente, "100", clabe, concepto, "cli:ana:retiro-1").await }
    };
    retiro("646180157000000017", None).await.unwrap();
    assert!(retiro("646180157000000017", None).await.unwrap().idempotente);
    let e = retiro("646180157000000020", None).await.unwrap_err();
    assert_eq!(e.codigo(), "CLAVE_IDEMPOTENCIA_REUTILIZADA", "otra CLABE destino");
    let e = retiro("646180157000000017", Some("otro concepto")).await.unwrap_err();
    assert_eq!(e.codigo(), "CLAVE_IDEMPOTENCIA_REUTILIZADA", "otro concepto");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("900"));
}

/// Hallazgo (ronda 2): un saldo no puede cambiar sin su movimiento en el
/// ledger. Antes, +X a una cuenta y +X a la reserva (cuadrado para
/// SC_RESERVA_100) se confirmaba sin dejar rastro y pasaba toda auditoría.
#[sqlx::test(migrations = "../migrations")]
async fn saldo_sin_movimiento_en_ledger_rechazado(pool: PgPool) {
    use synthetic_capital::db::{self, Rol};
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;

    let acunar = |rol: Rol, sentencias: Vec<String>| {
        let pool = pool.clone();
        async move {
            let mut tx = db::begin(&pool, rol).await.unwrap();
            for s in &sentencias {
                sqlx::query(sqlx::AssertSqlSafe(s.as_str())).execute(&mut *tx).await.unwrap();
            }
            tx.commit().await.map_err(|e| e.to_string())
        }
    };
    let cuenta = ana.cuenta_ifpe.id;
    let e = acunar(
        Rol::Ifpe,
        vec![
            format!("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 5000000 WHERE id = '{cuenta}'"),
            "UPDATE ifpe.reserva_custodia SET saldo = saldo + 5000000".into(),
        ],
    )
    .await
    .unwrap_err();
    assert!(e.contains("SC_SALDO_SIN_LEDGER"), "{e}");

    // Retención fantasma (disponible -> bloqueado sin movimiento RETENCION).
    let e = acunar(
        Rol::Ifpe,
        vec![format!(
            "UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 10, saldo_bloqueado = saldo_bloqueado + 10 WHERE id = '{cuenta}'"
        )],
    )
    .await
    .unwrap_err();
    assert!(e.contains("SC_SALDO_SIN_LEDGER"), "{e}");

    // Lo mismo en la SOFOM: efectivo de caja sin movimiento.
    let e = acunar(Rol::Puente, vec!["UPDATE sofom.caja SET saldo = saldo + 100".into()]).await.unwrap_err();
    assert!(e.contains("SC_SALDO_SIN_LEDGER"), "{e}");

    assert_eq!(saldo_ifpe(&pool, cuenta).await, (d("1000"), d("0")));
    verificar_invariantes(&pool).await;
}
