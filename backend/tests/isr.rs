//! Retención de ISR de los mutuos (LISR art. 54; migración 0033): la misma
//! cuenta en Rust y en la base de datos, la negativa a liquidar sin la tasa
//! del ejercicio publicada, y la cuenta por pagar que el operador entera al
//! SAT (`/api/v1/operaciones/isr`). Las cifras se comparan con la base de
//! datos, no con lo que el backend calculó.

mod comun;

use axum::http::StatusCode;
use chrono::{NaiveDate, Utc};
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    bootstrap,
    db::{self, Rol},
    kyc::Registro,
    models::{kyc::RolUsuario, sofom::EstadoMutuo},
    routes,
    sofom::{credito, isr, puente},
    AppState,
};
use uuid::Uuid;

struct Api {
    app: axum::Router,
    estado: AppState,
}

impl Api {
    async fn nueva(pool: &PgPool) -> Self {
        let cfg = preparar(pool).await;
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado }
    }

    /// El operador, con su segundo factor.
    async fn operador(&self, pool: &PgPool) -> (Uuid, String) {
        bootstrap::asegurar_operador(pool, "operador@synthetic.mx", "operador-de-pruebas-123").await.unwrap();
        let id: Uuid = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = 'operador@synthetic.mx'")
            .fetch_one(pool)
            .await
            .unwrap();
        activar_mfa(&self.estado, id).await;
        (id, token_de(&self.estado, id, RolUsuario::Operador, true).await)
    }
}

async fn invertir(pool: &PgPool, r: &Registro, monto: &str, plazo: i32) -> Uuid {
    let cfg = preparar(pool).await;
    puente::invertir(
        pool,
        &cfg.pld,
        &puente::SolicitudMutuo {
            cliente_id: r.cliente.id,
            monto: d(monto),
            plazo_dias: plazo,
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap()
    .contrato
    .id
}

async fn caja(pool: &PgPool) -> Decimal {
    sqlx::query_scalar("SELECT saldo FROM sofom.caja").fetch_one(pool).await.unwrap()
}

fn dec(v: &Value) -> Decimal {
    v.as_str().unwrap_or_else(|| panic!("no es un decimal en texto: {v}")).parse().unwrap()
}

#[sqlx::test(migrations = "../migrations")]
async fn la_retencion_de_rust_es_la_de_la_base_de_datos(pool: PgPool) {
    preparar(&pool).await;
    let capitales = ["0.01", "1", "999.99999999", "5000", "100000", "123456.78901234", "9999999999.99999999"];
    let inicios = ["2025-01-01", "2025-06-15", "2025-12-20", "2026-02-28", "2026-12-08", "2026-12-31"];
    let mut tx = db::begin(&pool, Rol::Puente).await.unwrap();
    let mut casos = 0;
    for capital in capitales.map(d) {
        for inicio in inicios.map(|f| f.parse::<NaiveDate>().unwrap()) {
            for plazo in [1, 28, 91, 182, 364] {
                // La proyección (sin exigir la tasa publicada) cubre también los
                // años que todavía no la tienen; la cuenta es la misma.
                let tramos = isr::tramos(&mut tx, inicio, plazo, false).await.unwrap();
                assert_eq!(tramos.iter().map(|t| i64::from(t.dias)).sum::<i64>(), i64::from(plazo));
                for interes in [d("0"), d("0.00000001"), d("3.45"), d("1000000000")] {
                    let rust = isr::retencion(capital, &tramos, interes);
                    let sql: Decimal = sqlx::query_scalar(
                        "SELECT sofom.isr_retencion($1, sofom.isr_tramos($2, $3, false), $4)::numeric(18, 8)",
                    )
                    .bind(capital)
                    .bind(inicio)
                    .bind(plazo)
                    .bind(interes)
                    .fetch_one(&mut *tx)
                    .await
                    .unwrap();
                    assert_eq!(rust, sql, "{capital} desde {inicio} a {plazo} días con {interes} de interés");
                    assert!(rust <= interes, "nunca más que el interés");
                    casos += 1;
                }
            }
        }
    }
    assert_eq!(casos, 7 * 6 * 5 * 4);
    // Los tramos de un plazo que cruza el año: cada ejercicio con su tasa.
    let tramos = isr::tramos(&mut tx, "2025-12-20".parse().unwrap(), 28, true).await.unwrap();
    let resumen: Vec<(i32, i32, Decimal, bool)> =
        tramos.iter().map(|t| (t.ejercicio, t.dias, t.tasa.normalize(), t.publicada)).collect();
    assert_eq!(resumen, [(2025, 12, d("0.5"), true), (2026, 16, d("0.9"), true)]);
    // 100,000 × (0.50% × 12 + 0.90% × 16) / 365 = 55.89041096 (a 10^-8).
    assert_eq!(isr::retencion(d("100000"), &tramos, d("1000")), d("55.89041096"));
    tx.rollback().await.unwrap();
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_la_tasa_del_ejercicio_no_se_liquida(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "10000").await;
    credito::aportar_capital(&pool, d("1000"), None, clave()).await.unwrap();
    let mutuo = invertir(&pool, &ana, "5000", 28).await;

    // El plazo cae en junio de 2024: ningún ejercicio antes de 2025 tiene tasa.
    let hoy = Utc::now().date_naive();
    let dias = i32::try_from((hoy - NaiveDate::from_ymd_opt(2024, 6, 1).unwrap()).num_days()).unwrap();
    envejecer_mutuo_sin_tasas(&pool, mutuo, dias).await;
    let saldo = saldo_ifpe(&pool, ana.cuenta_ifpe.id).await;
    let e = puente::liquidar(&pool, mutuo, Some(ana.cliente.id)).await.unwrap_err();
    assert_eq!(e.codigo(), "ISR_TASA_NO_PUBLICADA", "{e:?}");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await, saldo, "no se movió nada");
    let retenciones: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sofom.isr_retenido").fetch_one(&pool).await.unwrap();
    assert_eq!(retenciones, 0);

    // Se publica la tasa de 2024 (con una migración, en producción) y procede.
    sqlx::query(
        "INSERT INTO kyc.parametros_fiscales
             (ejercicio, tasa_retencion_intereses, fundamento_intereses, tasa_ganancia_acciones, fundamento_acciones,
              tasa_dividendos_eua_tratado, tasa_dividendos_eua_sin_w8ben, fundamento_dividendos_eua)
         VALUES (2024, 1.4800, 'LIF 2024; LISR art. 54', 10.0000, 'LISR art. 129', 10.0000, 30.0000, 'Tratado')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let r = puente::liquidar(&pool, mutuo, Some(ana.cliente.id)).await.unwrap();
    assert_eq!(r.contrato.estado, EstadoMutuo::Liquidado);
    // 5,000 × 1.48% × 28 / 365 = 5.67671233.
    assert_eq!(r.isr, d("5.67671233"));
    assert_eq!(r.isr, isr_esperado(&pool, mutuo, r.interes).await);
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn el_operador_entera_al_sat_el_isr_retenido(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let (ana, beto) = (cliente(&pool, &cfg, "Ana").await, cliente(&pool, &cfg, "Beto").await);
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "50000").await;
    depositar(&pool, &cfg, beto.cuenta_ifpe.id, "20000").await;
    credito::aportar_capital(&pool, d("1000"), None, clave()).await.unwrap();
    let (m_ana, m_beto) = (invertir(&pool, &ana, "50000", 28).await, invertir(&pool, &beto, "20000", 91).await);
    envejecer_mutuo(&pool, m_ana, 30).await;
    envejecer_mutuo(&pool, m_beto, 93).await;
    let (r_ana, r_beto) =
        (puente::liquidar(&pool, m_ana, None).await.unwrap(), puente::liquidar(&pool, m_beto, None).await.unwrap());
    let retenido = r_ana.isr + r_beto.isr;
    assert!(r_ana.isr > Decimal::ZERO && r_beto.isr > Decimal::ZERO);
    let periodo: String =
        sqlx::query_scalar("SELECT DISTINCT periodo::text FROM sofom.isr_retenido WHERE contrato_id IN ($1, $2)")
            .bind(m_ana)
            .bind(m_beto)
            .fetch_one(&pool)
            .await
            .unwrap();

    // Solo el operador: el cliente no ve la cuenta por pagar.
    let (op, token) = api.operador(&pool).await;
    let token_ana = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    let (s, _) = llamar_json(&api.app, "GET", "/api/v1/operaciones/isr", Some(&token_ana), None).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, v) = llamar_json(&api.app, "GET", "/api/v1/operaciones/isr", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!((dec(&v["retenido"]), dec(&v["enterado"]), dec(&v["por_enterar"])), (retenido, d("0"), retenido));
    assert_eq!(v["periodos"][0]["periodo"], periodo);
    assert_eq!((&v["periodos"][0]["retenciones"], &v["periodos"][0]["enteros"]), (&json!(2), &json!(0)));

    let entero = |monto: Decimal, clave: &str| {
        json!({
            "periodo": periodo,
            "monto": monto.to_string(),
            "referencia_sat": "LC-0123456789",
            "clave_idempotencia": clave,
        })
    };
    let ruta = "/api/v1/operaciones/isr/enteros";
    // Lo que no se acepta: más de lo retenido, otro periodo, un campo de más, el cliente.
    let (s, e) =
        llamar_json(&api.app, "POST", ruta, Some(&token), Some(entero(retenido + d("0.01"), "entero-isr-1"))).await;
    assert_eq!((s, e["error"]["codigo"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("ISR_ENTERO_EXCEDE")));
    let mut otro = entero(d("1"), "entero-isr-1");
    otro["periodo"] = json!("2026-13");
    let (s, e) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(otro)).await;
    assert_eq!((s, e["error"]["codigo"].as_str()), (StatusCode::BAD_REQUEST, Some("VALIDACION")));
    let mut de_mas = entero(d("1"), "entero-isr-1");
    de_mas["operador_id"] = json!(Uuid::new_v4());
    let (s, _) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(de_mas)).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "el operador lo pone la sesión");
    let (s, _) = llamar_json(&api.app, "POST", ruta, Some(&token_ana), Some(entero(d("1"), "entero-isr-1"))).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Un entero parcial: sale de la caja y queda con el operador que lo registró.
    let antes = caja(&pool).await;
    let parcial = r_ana.isr;
    let (s, v) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(entero(parcial, "entero-isr-1"))).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!((dec(&v["monto"]), dec(&v["por_enterar"])), (parcial, r_beto.isr));
    assert_eq!((v["operador_id"].as_str(), &v["idempotente"]), (Some(op.to_string().as_str()), &json!(false)));
    assert_eq!(v["transaccion"]["tipo"], "ENTERO_ISR");
    assert_eq!(caja(&pool).await, antes - parcial);
    // Repetirlo es la misma operación; con otro monto, un conflicto.
    let (s, v2) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(entero(parcial, "entero-isr-1"))).await;
    assert_eq!(
        (s, &v2["idempotente"], &v2["transaccion"]["id"]),
        (StatusCode::OK, &json!(true), &v["transaccion"]["id"])
    );
    let (s, _) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(entero(d("1"), "entero-isr-1"))).await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(caja(&pool).await, antes - parcial);

    // El resto: el periodo queda en cero.
    let (s, v) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(entero(r_beto.isr, "entero-isr-2"))).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(dec(&v["por_enterar"]), Decimal::ZERO);
    let (_, v) = llamar_json(&api.app, "GET", "/api/v1/operaciones/isr", Some(&token), None).await;
    assert_eq!((dec(&v["enterado"]), dec(&v["por_enterar"])), (retenido, d("0")));
    assert_eq!(v["periodos"][0]["enteros"], 2);
    let (s, e) = llamar_json(&api.app, "POST", ruta, Some(&token), Some(entero(d("0.00000001"), "entero-isr-3"))).await;
    assert_eq!((s, e["error"]["codigo"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("ISR_ENTERO_EXCEDE")));

    // La base de datos tampoco acepta un entero sin operador declarado.
    let e = como(
        &pool,
        Rol::Sofom,
        &format!(
            "INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, referencia_sat) \
             VALUES ('ENTERO', '{}', '{periodo}', 1, 'LC-0123456789')",
            r_ana.movimientos_sofom[0].id
        ),
    )
    .await
    .unwrap_err();
    assert!(e.contains("SC_"), "{e}");
    verificar_invariantes(&pool).await;
}
