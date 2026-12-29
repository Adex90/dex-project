//! Migraciones sobre bases de datos con datos heredados.

mod comun;

use comun::*;
use sqlx::PgPool;
use synthetic_capital::{ledger, reserva};

const M0001: &str = include_str!("../../migrations/0001_initial_schema.sql");
const M0002: &str = include_str!("../../migrations/0002_kyc_capital_y_cortes.sql");
const M0003: &str = include_str!("../../migrations/0003_endurecimiento.sql");
const M0004: &str = include_str!("../../migrations/0004_saldos_ligados_al_ledger.sql");
const M0005: &str = include_str!("../../migrations/0005_spei_integration.sql");
const M0006: &str = include_str!("../../migrations/0006_kyc_biometricos.sql");
const M0007: &str = include_str!("../../migrations/0007_kyc_endurecimiento.sql");
const M0008: &str = include_str!("../../migrations/0008_spei_endurecimiento.sql");
const M0009: &str = include_str!("../../migrations/0009_aml_pld.sql");

/// Depósito como lo registraba el código anterior a 0004: clave
/// `spei:<rastreo>` y la clave de rastreo tal cual en `referencia_externa`.
async fn deposito_heredado(pool: &PgPool, rastreo: &str) {
    deposito_heredado_con(pool, &format!("spei:{rastreo}"), rastreo).await;
}

async fn deposito_heredado_con(pool: &PgPool, clave: &str, referencia: &str) {
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 100 WHERE id = '1a000000-0000-0000-0000-00000000001a'",
        "UPDATE ifpe.reserva_custodia SET saldo = saldo + 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'",
    ] {
        sqlx::query(sql).execute(&mut *tx).await.unwrap();
    }
    sqlx::query(
        "INSERT INTO ifpe.transacciones (tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa) \
         VALUES ('DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e', 100, $1, $2)",
    )
    .bind(clave)
    .bind(referencia)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Hallazgo #17: una migración no debe fallar por datos que el código anterior
/// permitía. Con 0003, la misma clave de rastreo en mayúsculas y minúsculas
/// se acreditaba dos veces (hallazgo #8); 0004 debe aplicarse igual sobre esa
/// base y proteger los depósitos nuevos.
#[sqlx::test(migrations = false)]
async fn migracion_0004_tolera_duplicados_heredados(pool: PgPool) {
    for m in [M0001, M0002, M0003] {
        sqlx::raw_sql(m).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        "INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) \
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ludwig', 'von Mises', 'ludwig@example.mx', 'VERIFICADO', now(), 'BAJO'); \
         INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) \
           VALUES ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001'); \
         INSERT INTO ifpe.cuentas (id, cliente_id, clabe) \
           VALUES ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017');",
    )
    .execute(&pool)
    .await
    .unwrap();
    deposito_heredado(&pool, "rastreo123").await;
    deposito_heredado(&pool, "RASTREO123").await;

    sqlx::raw_sql(M0004).execute(&pool).await.expect("0004 debe aplicarse sobre datos heredados");

    // Las sombras reflejan el ledger heredado completo.
    let sombra: rust_decimal::Decimal = sqlx::query_scalar(
        "SELECT disponible FROM ifpe.saldos_ledger WHERE cuenta_id = '1a000000-0000-0000-0000-00000000001a'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(sombra, rust_decimal::Decimal::from(200));
    // Un SPEI nuevo (identidad canónica) no puede acreditarse dos veces.
    let canonico = |clave: &'static str| {
        let pool = pool.clone();
        async move {
            let mut tx = pool.begin().await.unwrap();
            sqlx::query("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 100 WHERE id = '1a000000-0000-0000-0000-00000000001a'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("UPDATE ifpe.reserva_custodia SET saldo = saldo + 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'")
                .execute(&mut *tx)
                .await
                .unwrap();
            let r = sqlx::query(
                "INSERT INTO ifpe.transacciones (tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa) \
                 VALUES ('DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e', 100, $1, \
                         '40012:20261001:RASTREO123')",
            )
            .bind(clave)
            .execute(&mut *tx)
            .await;
            match r {
                Ok(_) => tx.commit().await.map_err(|e| e.to_string()),
                Err(e) => Err(e.to_string()),
            }
        }
    };
    canonico("spei:40012:20261001:RASTREO123").await.unwrap();
    let e = canonico("spei:otra-clave-para-el-mismo-pago").await.unwrap_err();
    assert!(e.contains("ux_ifpe_tx_deposito_spei"), "{e}");
}

/// inbound-security-3: 0005-0008 se aplican sobre abonos heredados y 0008
/// registra con origen LEGADO los de identidad canónica (una nueva
/// notificación del mismo pago es una repetición, no un segundo abono). Los
/// de clave de rastreo sola quedan como historia (el backend los trata como
/// posibles duplicados).
#[sqlx::test(migrations = false)]
async fn migracion_0008_registra_abonos_anteriores(pool: PgPool) {
    for m in [M0001, M0002, M0003] {
        sqlx::raw_sql(m).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        "INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) \
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ludwig', 'von Mises', 'ludwig@example.mx', 'VERIFICADO', now(), 'BAJO'); \
         INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) \
           VALUES ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001'); \
         INSERT INTO ifpe.cuentas (id, cliente_id, clabe) \
           VALUES ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017');",
    )
    .execute(&pool)
    .await
    .unwrap();
    deposito_heredado(&pool, "rastreo123").await;
    sqlx::raw_sql(M0004).execute(&pool).await.unwrap();
    deposito_heredado_con(&pool, "spei:40012:20261001:LEGADO1", "40012:20261001:LEGADO1").await;
    for m in [M0005, M0006, M0007, M0008] {
        sqlx::raw_sql(m).execute(&pool).await.expect("0005-0008 deben aplicarse sobre datos heredados");
    }
    let legados: Vec<(String, String, String, rust_decimal::Decimal)> = sqlx::query_as(
        "SELECT institucion_emisora, clave_rastreo, origen, monto FROM ifpe.spei_inbound ORDER BY clave_rastreo",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        legados,
        vec![("40012".into(), "LEGADO1".into(), "LEGADO".into(), rust_decimal::Decimal::from(100))],
        "solo el abono de identidad canónica"
    );
    // Ligado a su DEPOSITO, y la función es idempotente.
    let ligado: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM ifpe.spei_inbound s JOIN ifpe.transacciones t ON t.id = s.transaccion_id \
          WHERE t.clave_idempotencia = 'spei:40012:20261001:LEGADO1')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(ligado);
    let otra_vez: i32 = sqlx::query_scalar("SELECT ifpe.registrar_abonos_legados()").fetch_one(&pool).await.unwrap();
    assert_eq!(otra_vez, 0);
}

/// Retiro de 100 y su orden SPEI, como las creaba el código de 0005-0007.
async fn orden_heredada(pool: &PgPool, rastreo: &str, estado_final: &str) -> uuid::Uuid {
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = '1a000000-0000-0000-0000-00000000001a'",
        "UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'",
    ] {
        sqlx::query(sql).execute(&mut *tx).await.unwrap();
    }
    let clave = format!("spei-envio:{rastreo}");
    let retiro: uuid::Uuid = sqlx::query_scalar(
        "INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa) \
         VALUES ('RETIRO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e', 100, $1, \
                 '012180001234567899') RETURNING id",
    )
    .bind(&clave)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let orden: uuid::Uuid = sqlx::query_scalar(
        "INSERT INTO ifpe.spei_outbound (cliente_id, cuenta_id, clave_idempotencia, clave_rastreo, fecha_solicitud, \
           ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe, beneficiario_nombre, monto, concepto, \
           referencia_numerica, tx_retiro_id, intentos_envio) \
         VALUES ('a0000000-0000-0000-0000-00000000000a', '1a000000-0000-0000-0000-00000000001a', $1, $2, current_date, \
           'Ludwig von Mises', '646180157000000017', '012', '012180001234567899', 'Beneficiario', 100, 'pago', 1, $3, 1) \
         RETURNING id",
    )
    .bind(&clave)
    .bind(rastreo)
    .bind(retiro)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let mut tx = pool.begin().await.unwrap();
    match estado_final {
        "PENDIENTE" => {}
        "LIQUIDADA" => {
            sqlx::query(
                "UPDATE ifpe.spei_outbound SET estado = 'ENVIADA', enviada_en = now(), id_proveedor = 'STP1', \
                 fecha_operacion = current_date WHERE id = $1",
            )
            .bind(orden)
            .execute(&mut *tx)
            .await
            .unwrap();
            sqlx::query("UPDATE ifpe.spei_outbound SET estado = 'LIQUIDADA', liquidada_en = now() WHERE id = $1")
                .bind(orden)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        "RECHAZADA" => {
            for sql in [
                "UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 100 WHERE id = '1a000000-0000-0000-0000-00000000001a'",
                "UPDATE ifpe.reserva_custodia SET saldo = saldo + 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'",
            ] {
                sqlx::query(sql).execute(&mut *tx).await.unwrap();
            }
            let reverso: uuid::Uuid = sqlx::query_scalar(
                "INSERT INTO ifpe.transacciones (tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia) \
                 VALUES ('DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e', 100, \
                         'spei-reverso:' || $1::text) RETURNING id",
            )
            .bind(orden)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            sqlx::query(
                "UPDATE ifpe.spei_outbound SET estado = 'RECHAZADA', tx_reverso_id = $2, causa_devolucion = 1, \
                 finalizada_en = now() WHERE id = $1",
            )
            .bind(orden)
            .bind(reverso)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        otro => panic!("estado no previsto: {otro}"),
    }
    tx.commit().await.unwrap();
    orden
}

/// 0008 se aplica sobre órdenes SPEI existentes. Las vivas toman las marcas de
/// registro (conservadoras: desde la creación); las ya reembolsadas no se
/// tocan: su reverso está ligado a la versión de la fila de esa transacción
/// (`trg_spei_outbound_ledger`) y actualizarlas haría fallar la migración.
#[sqlx::test(migrations = false)]
async fn migracion_0008_sobre_ordenes_spei_existentes(pool: PgPool) {
    for m in [M0001, M0002, M0003] {
        sqlx::raw_sql(m).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        "INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) \
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ludwig', 'von Mises', 'ludwig@example.mx', 'VERIFICADO', now(), 'BAJO'); \
         INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) \
           VALUES ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001'); \
         INSERT INTO ifpe.cuentas (id, cliente_id, clabe) \
           VALUES ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017');",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::raw_sql(M0004).execute(&pool).await.unwrap();
    for n in 1..=3 {
        deposito_heredado_con(&pool, &format!("spei:40012:20261001:FONDEO{n}"), &format!("40012:20261001:FONDEO{n}"))
            .await;
    }
    for m in [M0005, M0006, M0007] {
        sqlx::raw_sql(m).execute(&pool).await.unwrap();
    }
    let pendiente = orden_heredada(&pool, "SCAHEREDADA1", "PENDIENTE").await;
    let liquidada = orden_heredada(&pool, "SCAHEREDADA2", "LIQUIDADA").await;
    let rechazada = orden_heredada(&pool, "SCAHEREDADA3", "RECHAZADA").await;

    sqlx::raw_sql(M0008).execute(&pool).await.expect("0008 debe aplicarse sobre órdenes SPEI existentes");

    let marcas = |id: uuid::Uuid| {
        let pool = pool.clone();
        async move {
            sqlx::query_as::<_, (bool, bool)>(
                "SELECT registro_intentado_en IS NOT NULL, registro_incierto_desde = creado_en \
                 FROM ifpe.spei_outbound WHERE id = $1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(marcas(pendiente).await, (true, true));
    assert_eq!(marcas(liquidada).await, (true, true));
    let intacta: (Option<chrono::DateTime<chrono::Utc>>, Option<chrono::DateTime<chrono::Utc>>) =
        sqlx::query_as("SELECT registro_intentado_en, registro_incierto_desde FROM ifpe.spei_outbound WHERE id = $1")
            .bind(rechazada)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(intacta, (None, None), "una orden reembolsada no se actualiza");
}

/// 0009 migra la bandeja PLD heredada: las alertas abiertas INUSUAL e
/// INTERNA_PREOCUPANTE pasan a `aml.alertas` (origen LEGADO; una regla
/// desconocida va a R00_LEGADO), las RELEVANTE con movimiento van al registro
/// trimestral (con su folio si ya se reportaron) y las cerradas se quedan como
/// historia. `kyc.alertas_pld` queda de solo lectura, nadie se congela
/// retroactivamente (una cuenta CONGELADA no se toca) y el monitoreo por lotes
/// empieza en las cabezas del ledger.
#[sqlx::test(migrations = false)]
async fn migracion_0009_sobre_alertas_heredadas(pool: PgPool) {
    for m in [M0001, M0002, M0003] {
        sqlx::raw_sql(m).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        "INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) \
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ludwig', 'von Mises', 'ludwig@example.mx', 'VERIFICADO', now(), 'BAJO'); \
         INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) \
           VALUES ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001'); \
         INSERT INTO ifpe.cuentas (id, cliente_id, clabe) \
           VALUES ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017');",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::raw_sql(M0004).execute(&pool).await.unwrap();
    deposito_heredado_con(&pool, "spei:40012:20261001:RELEVANTE1", "40012:20261001:RELEVANTE1").await;
    for m in [M0005, M0006, M0007, M0008] {
        sqlx::raw_sql(m).execute(&pool).await.unwrap();
    }
    let deposito: uuid::Uuid = sqlx::query_scalar(
        "SELECT id FROM ifpe.transacciones WHERE clave_idempotencia = 'spei:40012:20261001:RELEVANTE1'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    // Orden de autoridad sobre la cuenta y la bandeja como la dejaba el código anterior.
    sqlx::query("UPDATE ifpe.cuentas SET estado = 'CONGELADA' WHERE id = '1a000000-0000-0000-0000-00000000001a'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO kyc.alertas_pld (cliente_id, entidad, tipo_operacion, regla, nivel_riesgo, puntaje, monto, descripcion, \
                                      estado, analista, dictamen, transaccion_id, folio_uif, reportada_uif_en) VALUES \
         ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'INUSUAL', 'R02_FRACCIONAMIENTO', 'ALTO', 50, 80000, \
          'fraccionamiento', 'ABIERTA', NULL, NULL, NULL, NULL, NULL), \
         ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'INTERNA_PREOCUPANTE', 'R04_FUERA_DE_PERFIL', 'MEDIO', 30, 90000, \
          'fuera de perfil', 'EN_REVISION', 'analista.uno', NULL, NULL, NULL, NULL), \
         ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'INUSUAL', 'R03_CLIENTE_RIESGO_ALTO', 'ALTO', 35, 60000, \
          'riesgo alto', 'DESCARTADA', 'analista.dos', 'sin hallazgos', NULL, NULL, NULL), \
         ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'RELEVANTE', 'R01_OPERACION_RELEVANTE', 'BAJO', 0, 100, \
          'relevante', 'REPORTADA_UIF', NULL, 'reportada en el trimestre', $1, 'UIF-REL-0001', now()), \
         ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'RELEVANTE', 'R01_OPERACION_RELEVANTE', 'BAJO', 0, 150000, \
          'relevante sin movimiento', 'ABIERTA', NULL, NULL, NULL, NULL, NULL), \
         ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'INUSUAL', 'R99_DESCONOCIDA', 'MEDIO', 40, 1000, \
          'regla retirada', 'ABIERTA', NULL, NULL, NULL, NULL, NULL)",
    )
    .bind(deposito)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::raw_sql(M0009).execute(&pool).await.expect("0009 debe aplicarse sobre la bandeja PLD heredada");

    let alertas: Vec<(String, String, String, String, Option<String>, bool)> = sqlx::query_as(
        "SELECT regla_codigo, estado::text, origen, tipo_reporte, legado_analista, alerta_pld_id IS NOT NULL \
           FROM aml.alertas ORDER BY folio",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        alertas,
        vec![
            ("R02_FRACCIONAMIENTO".into(), "PENDIENTE".into(), "LEGADO".into(), "INUSUAL".into(), None, true),
            (
                "R04_FUERA_DE_PERFIL".into(),
                "EN_REVISION".into(),
                "LEGADO".into(),
                "INTERNA_PREOCUPANTE".into(),
                Some("analista.uno".into()),
                true
            ),
            ("R00_LEGADO".into(), "PENDIENTE".into(), "LEGADO".into(), "INUSUAL".into(), None, true),
        ]
    );
    let relevantes: Vec<(uuid::Uuid, Option<String>, bool)> = sqlx::query_as(
        "SELECT transaccion_id, reporte_folio, reportada_en IS NOT NULL FROM aml.operaciones_relevantes",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(relevantes, vec![(deposito, Some("UIF-REL-0001".into()), true)]);
    let datos: serde_json::Value = sqlx::query_scalar(
        "SELECT datos FROM aml.bitacora WHERE evento = 'MIGRACION_0009' AND actor_tipo = 'MIGRACION'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(datos["alertas_copiadas"], 3, "{datos}");
    assert_eq!(datos["relevantes"], 1, "{datos}");
    assert_eq!(datos["relevantes_sin_transaccion"], 1, "{datos}");
    assert_eq!(datos["historicas_cerradas"], 2, "{datos}");

    // La bandeja heredada es de solo lectura, incluso para el dueño del esquema.
    let e = sqlx::query(
        "INSERT INTO kyc.alertas_pld (cliente_id, entidad, tipo_operacion, regla, nivel_riesgo, descripcion) \
         VALUES ('a0000000-0000-0000-0000-00000000000a', 'IFPE', 'INUSUAL', 'R02_FRACCIONAMIENTO', 'ALTO', 'nueva')",
    )
    .execute(&pool)
    .await
    .unwrap_err();
    assert!(e.to_string().contains("SC_PLD_LEGADO_INMUTABLE"), "{e}");

    // Nada retroactivo: la cuenta CONGELADA sigue igual, sin congelamientos PLD,
    // y las marcas del monitoreo están en las cabezas del ledger.
    let estado: String =
        sqlx::query_scalar("SELECT estado FROM ifpe.cuentas WHERE id = '1a000000-0000-0000-0000-00000000001a'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(estado, "CONGELADA");
    let congelamientos: i64 =
        sqlx::query_scalar("SELECT count(*) FROM aml.congelamientos").fetch_one(&pool).await.unwrap();
    assert_eq!(congelamientos, 0);
    let marcas: (bool, bool) = sqlx::query_as(
        "SELECT m.ultima_secuencia_ifpe = (SELECT ultima_secuencia FROM ifpe.ledger_cabeza), \
                m.ultima_secuencia_sofom = (SELECT ultima_secuencia FROM sofom.ledger_cabeza) \
           FROM aml.monitoreo_estado m",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(marcas, (true, true));
    let ultima: i64 =
        sqlx::query_scalar("SELECT ultima_secuencia_ifpe FROM aml.monitoreo_estado").fetch_one(&pool).await.unwrap();
    assert!(ultima > 0, "el ledger heredado tiene movimientos");
}

/// 0038 sobre una bóveda de 0037 que ya pagó: los pagos anteriores siguen igual,
/// sin sesión; el ledger, su cadena y la reserva no cambian; se publica un corte;
/// y lo nuevo ya lleva la sesión que lo ordena.
#[sqlx::test(migrations = false)]
async fn migracion_0038_conserva_los_pagos_anteriores_y_la_reserva(pool: PgPool) {
    let todas = sqlx::migrate!("../migrations");
    let antes_de_0038 = sqlx::migrate::Migrator {
        migrations: todas.iter().filter(|m| m.version < 38).cloned().collect::<Vec<_>>().into(),
        ..sqlx::migrate::Migrator::DEFAULT
    };
    antes_de_0038.run(&pool).await.unwrap();
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let pago = |monto: &str| ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: d(monto),
        concepto: None,
        clave_idempotencia: clave(),
    };
    transferir_mxn(&pool, &cfg.pld, &pago("100")).await.unwrap();
    retirar(&pool, &cfg, ana.cliente.id, "200", "012180001234567899", None, &clave()).await.unwrap();
    let foto =
        "SELECT string_agg(concat_ws('|', secuencia, tipo, monto, hash_anterior, tx_hash), ',' ORDER BY secuencia) \
                  FROM ifpe.transacciones";
    let ledger_antes: String = sqlx::query_scalar(foto).fetch_one(&pool).await.unwrap();
    let reserva_antes = reserva::estado_actual(&pool).await.unwrap();

    todas.run(&pool).await.expect("0038 se aplica sobre 0037 con pagos");
    // El backend nuevo arranca con conexiones nuevas: las de antes tienen planes de las tablas sin la columna.
    let pool = sqlx::postgres::PgPoolOptions::new().connect_with((*pool.connect_options()).clone()).await.unwrap();

    assert_eq!(sqlx::query_scalar::<_, String>(foto).fetch_one(&pool).await.unwrap(), ledger_antes);
    let despues = reserva::estado_actual(&pool).await.unwrap();
    assert!(despues.reserva_100 && despues.oro.reserva_100);
    assert_eq!(
        (despues.pasivo_clientes, despues.activo_reserva, &despues.ledger.ultimo_hash),
        (reserva_antes.pasivo_clientes, reserva_antes.activo_reserva, &reserva_antes.ledger.ultimo_hash)
    );
    let sin_sesion = "SELECT (SELECT count(*) FROM ifpe.spei_outbound WHERE sesion_id IS NULL) \
                             + (SELECT count(*) FROM ifpe.transacciones WHERE sesion_id IS NULL AND tipo <> 'DEPOSITO')";
    assert_eq!(
        sqlx::query_scalar::<_, i64>(sin_sesion).fetch_one(&pool).await.unwrap(),
        3,
        "los anteriores, sin sesión"
    );
    reserva::generar_corte(&pool).await.unwrap();

    // Lo nuevo: con su sesión; sin ella, no sale.
    transferir_mxn(&pool, &cfg.pld, &pago("50")).await.unwrap();
    assert!(ledger::transferir(&pool, &cfg.pld, &pago("50")).await.is_err());
    assert_eq!(sqlx::query_scalar::<_, i64>(sin_sesion).fetch_one(&pool).await.unwrap(), 3);
    let cadena = ledger::hash::verificar_cadena_ifpe(&pool).await.unwrap();
    assert!(cadena.valido, "{cadena:?}");
    reserva::generar_corte(&pool).await.unwrap();
    verificar_invariantes(&pool).await;
}

/// (e) 0039 sobre una bóveda de 0038 con oro de clientes, un corte y pagos: los
/// dos ledgers, el inventario y sus hashes no cambian, y la Proof of Reserve sigue.
#[sqlx::test(migrations = false)]
async fn migracion_0039_conserva_el_oro_y_la_reserva(pool: PgPool) {
    use synthetic_capital::oro::{self, conversion};

    let todas = sqlx::migrate!("../migrations");
    let antes_de_0039 = sqlx::migrate::Migrator {
        migrations: todas.iter().filter(|m| m.version < 39).cloned().collect::<Vec<_>>().into(),
        ..sqlx::migrate::Migrator::DEFAULT
    };
    antes_de_0039.run(&pool).await.unwrap();
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let comprar = async |pool: &PgPool| {
        let q = oro::cotizar(pool, &cfg, ana.cliente.id).await.unwrap();
        let mg = (d("1000") * d("1000000") / q.venta).floor() / d("1000");
        let s = conversion::SolicitudConversionOro {
            cliente_id: ana.cliente.id,
            cotizacion_id: q.id,
            cotizacion_divisas_id: None,
            direccion: serde_json::from_value(serde_json::json!("MXN_TO_GOLD")).unwrap(),
            monto: d("1000"),
            esperado: mg,
            clave_idempotencia: clave(),
        };
        conversion::convertir(pool, &cfg, &s).await.unwrap();
    };
    comprar(&pool).await;
    let t = ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: d("100"),
        concepto: None,
        clave_idempotencia: clave(),
    };
    transferir_mxn(&pool, &cfg.pld, &t).await.unwrap();
    let corte_antes = reserva::generar_corte(&pool).await.unwrap().oro.unwrap();
    let foto = "SELECT concat_ws('#', \
        (SELECT string_agg(concat_ws('|', secuencia, tipo, monto, hash_anterior, tx_hash), ',' ORDER BY secuencia) FROM ifpe.transacciones), \
        (SELECT string_agg(concat_ws('|', secuencia, tipo, monto_mg, hash_anterior, tx_hash), ',' ORDER BY secuencia) FROM ifpe.transacciones_oro), \
        (SELECT string_agg(concat_ws('|', id, numero_serie, peso_fino_mg, estado), ',' ORDER BY id) FROM ifpe.lingotes_fideicomiso), \
        ifpe.hash_inventario_lingotes())";
    let antes: String = sqlx::query_scalar(foto).fetch_one(&pool).await.unwrap();

    let reloj = std::time::Instant::now();
    todas.run(&pool).await.expect("0039 se aplica sobre 0038");
    assert!(reloj.elapsed().as_secs() < 10, "muy por debajo de los 30 s del statement_timeout: {:?}", reloj.elapsed());
    let pool = sqlx::postgres::PgPoolOptions::new().connect_with((*pool.connect_options()).clone()).await.unwrap();

    assert_eq!(sqlx::query_scalar::<_, String>(foto).fetch_one(&pool).await.unwrap(), antes);
    let corte = reserva::generar_corte(&pool).await.unwrap().oro.unwrap();
    assert_eq!(
        (&corte.hash_inventario, corte.total_pasivo_mg, corte.total_lingotes_mg),
        (&corte_antes.hash_inventario, corte_antes.total_pasivo_mg, corte_antes.total_lingotes_mg)
    );
    // Lo de antes no salió de una solicitud; y la bóveda sigue operando.
    let sin_origen: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ifpe.lingotes_fideicomiso WHERE solicitud_alta_id IS NOT NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(sin_origen, 0);
    comprar(&pool).await;
    let estado = reserva::estado_actual(&pool).await.unwrap();
    assert!(estado.reserva_100 && estado.oro.reserva_100);
    assert!(ledger::hash::verificar_cadena_ifpe(&pool).await.unwrap().valido);
    reserva::generar_corte(&pool).await.unwrap();
    verificar_invariantes(&pool).await;
}

/// 0040 sobre datos reales: una orden SPEI de antes de 0038 (sin sesión) y pagos de 0039. Nada
/// del ledger ni de la reserva cambia, lo anterior queda como estaba y la orden vieja, que
/// sigue en vuelo, se puede liquidar y devolver.
#[sqlx::test(migrations = false)]
async fn migracion_0040_conserva_los_pagos_en_vuelo_y_la_reserva(pool: PgPool) {
    use synthetic_capital::{
        patrimonio::actividad::{self, Filtro},
        spei::outbound::{self, Evento},
    };

    let todas = sqlx::migrate!("../migrations");
    let hasta = |v: i64| sqlx::migrate::Migrator {
        migrations: todas.iter().filter(|m| m.version <= v).cloned().collect::<Vec<_>>().into(),
        ..sqlx::migrate::Migrator::DEFAULT
    };
    hasta(37).run(&pool).await.unwrap();
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let vieja = retirar(&pool, &cfg, ana.cliente.id, "200", "012180001234567899", None, &clave()).await.unwrap();
    hasta(39).run(&pool).await.unwrap();
    let pool = sqlx::postgres::PgPoolOptions::new().connect_with((*pool.connect_options()).clone()).await.unwrap();
    let pago = |monto: &str| ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: d(monto),
        concepto: None,
        clave_idempotencia: clave(),
    };
    transferir_mxn(&pool, &cfg.pld, &pago("100")).await.unwrap();
    reserva::generar_corte(&pool).await.unwrap();
    let foto =
        "SELECT string_agg(concat_ws('|', secuencia, tipo, monto, sesion_id, hash_anterior, tx_hash), ',' ORDER BY secuencia) \
                  FROM ifpe.transacciones";
    let antes: String = sqlx::query_scalar(foto).fetch_one(&pool).await.unwrap();
    let reserva_antes = reserva::estado_actual(&pool).await.unwrap();

    let reloj = std::time::Instant::now();
    todas.run(&pool).await.expect("0040 se aplica sobre 0039");
    assert!(reloj.elapsed().as_secs() < 10, "muy por debajo de los 30 s del statement_timeout: {:?}", reloj.elapsed());
    let pool = sqlx::postgres::PgPoolOptions::new().connect_with((*pool.connect_options()).clone()).await.unwrap();

    assert_eq!(sqlx::query_scalar::<_, String>(foto).fetch_one(&pool).await.unwrap(), antes);
    let despues = reserva::estado_actual(&pool).await.unwrap();
    assert!(despues.reserva_100 && despues.oro.reserva_100);
    assert_eq!(
        (despues.pasivo_clientes, despues.activo_reserva, &despues.ledger.ultimo_hash),
        (reserva_antes.pasivo_clientes, reserva_antes.activo_reserva, &reserva_antes.ledger.ultimo_hash)
    );

    // La orden sin sesión sigue su camino hasta la devolución.
    let sin_sesion: Option<uuid::Uuid> = sqlx::query_scalar("SELECT sesion_id FROM ifpe.spei_outbound WHERE id = $1")
        .bind(vieja.orden.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(sin_sesion, None);
    let hoy = Some(synthetic_capital::spei::hoy_cdmx());
    for evento in [
        Evento::Aceptada { id_proveedor: Some("P-1".into()), fecha_operacion: hoy },
        Evento::Liquidada { fecha_operacion: hoy },
        Evento::Devuelta { causa: 1, motivo: "cuenta inexistente".into() },
    ] {
        outbound::aplicar(&pool, &cfg.spei, vieja.orden.id, &evento).await.unwrap();
    }

    // Lo nuevo exige su sesión; y los totales de las cuentas anteriores se siembran después.
    transferir_mxn(&pool, &cfg.pld, &pago("50")).await.unwrap();
    assert!(ledger::transferir(&pool, &cfg.pld, &pago("50")).await.is_err());
    let totales = async || {
        serde_json::to_value(actividad::listar(&pool, ana.cliente.id, Filtro::Todo, None, None).await.unwrap().totals)
            .unwrap()
    };
    let sin_sembrar = totales().await;
    assert_eq!(actividad::sembrar_totales(&pool).await.unwrap(), 2, "Ana y Beto");
    assert_eq!(totales().await, sin_sembrar);
    assert!(ledger::hash::verificar_cadena_ifpe(&pool).await.unwrap().valido);
    reserva::generar_corte(&pool).await.unwrap();
    verificar_invariantes(&pool).await;
}
