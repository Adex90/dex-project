//! El calendario de eventos corporativos (roadmap 12, migración 0031,
//! `mercado::eventos`) por la API: el catálogo en orden cronológico con sus
//! tipos y estimados, «mi portafolio» (lo que el cliente tiene o sigue), los
//! vencimientos de sus propias inversiones a plazo, el catálogo sin MODO_DEMO,
//! los rechazos y el aislamiento. Las reglas de la base de datos están en
//! tests/db/0031_eventos_corporativos.sql.

mod comun;

use axum::http::StatusCode;
use chrono::{Duration, NaiveDate};
use comun::*;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{config::Config, models::kyc::RolUsuario, routes, sofom::puente, AppState};
use uuid::Uuid;

const RUTA: &str = "/api/v1/market/corporate-events";

struct Api {
    app: axum::Router,
    estado: AppState,
}

impl Api {
    fn nueva(pool: &PgPool, cfg: Config) -> Self {
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado }
    }

    async fn token(&self, cliente_id: Uuid) -> String {
        token_de(&self.estado, cliente_id, RolUsuario::Cliente, false).await
    }

    async fn calendario(&self, token: &str, consulta: &str) -> Value {
        let ruta = if consulta.is_empty() { RUTA.to_owned() } else { format!("{RUTA}?{consulta}") };
        let (s, v) = llamar_json(&self.app, "GET", &ruta, Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }
}

fn eventos(v: &Value) -> &Vec<Value> {
    v["events"].as_array().expect("events")
}

/// `ticker/type` de cada evento, en orden.
fn claves(v: &Value) -> Vec<String> {
    eventos(v)
        .iter()
        .map(|e| format!("{}/{}", e["ticker"].as_str().unwrap_or("-"), e["type"].as_str().unwrap()))
        .collect()
}

/// La migración fecha los eventos de muestra desde su día: en las primeras
/// semanas de un trimestre los últimos caen más allá del horizonte del
/// calendario. Aquí se adelantan cinco semanas (conservan su día de la semana).
async fn muestras_dentro_del_horizonte(pool: &PgPool) {
    sqlx::query("UPDATE mercado.eventos_corporativos SET fecha = fecha - 35 WHERE fecha > current_date + 180")
        .execute(pool)
        .await
        .unwrap();
}

#[sqlx::test(migrations = "../migrations")]
async fn el_catalogo_en_orden_con_sus_tipos_y_estimados(pool: PgPool) {
    let cfg = preparar(&pool).await;
    muestras_dentro_del_horizonte(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let v = api.calendario(&token, "").await;
    assert_eq!(v["scope"], "ALL");
    let desde = v["from"].as_str().unwrap();
    let hasta = v["until"].as_str().unwrap();
    let todos = eventos(&v);
    assert_eq!(todos.len(), 17, "{v}");
    // Cronológico, dentro del horizonte.
    let fechas: Vec<&str> = todos.iter().map(|e| e["date"].as_str().unwrap()).collect();
    let mut ordenadas = fechas.clone();
    ordenadas.sort_unstable();
    assert_eq!(fechas, ordenadas);
    assert!(fechas.iter().all(|f| *f >= desde && *f <= hasta), "{fechas:?}");
    // Los tipos de cada activo, y ningún dividendo ni cupón inventado.
    let mut por_activo: Vec<String> = claves(&v);
    por_activo.sort();
    por_activo.dedup();
    assert_eq!(
        por_activo,
        [
            "AGT1/QUARTERLY_REPORT",
            "AUG1/QUARTERLY_REPORT",
            "CETES28/MATURITY",
            "SCT28/MATURITY",
            "STSLA/QUARTERLY_REPORT"
        ]
    );
    let cetes = todos.iter().find(|e| e["ticker"] == "CETES28").unwrap();
    assert_eq!(
        (&cetes["asset_name"], &cetes["estimated_yield_pct"], &cetes["estimated_amount_mxn"], &cetes["confirmed"]),
        (&json!("CETES, 28 days"), &json!("7.2500"), &Value::Null, &json!(true))
    );
    assert_eq!((&cetes["source"], &cetes["held"], &cetes["watched"]), (&json!("market"), &json!(false), &json!(false)));
    let tesla = todos.iter().find(|e| e["ticker"] == "STSLA").unwrap();
    assert_eq!((&tesla["confirmed"], &tesla["estimated_yield_pct"]), (&json!(false), &Value::Null));
    assert!(tesla["title"].as_str().unwrap().starts_with("Tesla Q"), "{tesla}");
    let campos: Vec<&String> = cetes.as_object().unwrap().keys().collect();
    assert_eq!(
        campos,
        [
            "asset_name",
            "confirmed",
            "contract_folio",
            "date",
            "detail",
            "estimated_amount_mxn",
            "estimated_yield_pct",
            "held",
            "id",
            "source",
            "ticker",
            "title",
            "type",
            "watched"
        ]
    );
    // Sin nada propio, su portafolio no tiene eventos.
    let mio = api.calendario(&token, "scope=MY_PORTFOLIO").await;
    assert_eq!((&mio["scope"], eventos(&mio).len()), (&json!("MY_PORTFOLIO"), 0), "{mio}");
}

#[sqlx::test(migrations = "../migrations")]
async fn mi_portafolio_lo_que_tengo_lo_que_sigo_y_mis_inversiones_a_plazo(pool: PgPool) {
    let cfg = preparar(&pool).await;
    muestras_dentro_del_horizonte(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token(ana.cliente.id).await;
    // Tiene CETES, sigue el oro y tiene un plazo de 28 días.
    let (s, r) = llamar_json(
        &api.app,
        "POST",
        "/api/v1/market/order",
        Some(&token),
        Some(json!({ "ticker": "CETES28", "side": "buy", "amount": "1000.00", "idempotency_key": "orden-cetes-del-calendario" })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let (s, r) = llamar_json(
        &api.app,
        "POST",
        "/api/v1/market/watchlist/AUG1/toggle",
        Some(&token),
        Some(json!({ "watched": true })),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    let contrato = puente::invertir(
        &pool,
        &cfg.pld,
        &puente::SolicitudMutuo {
            cliente_id: ana.cliente.id,
            monto: d("5000"),
            plazo_dias: 28,
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap()
    .contrato;

    let mio = api.calendario(&token, "scope=MY_PORTFOLIO").await;
    let mut tipos = claves(&mio);
    tipos.sort();
    tipos.dedup();
    assert_eq!(tipos, ["-/MATURITY", "AUG1/QUARTERLY_REPORT", "CETES28/MATURITY"], "{mio}");
    assert!(eventos(&mio)
        .iter()
        .filter(|e| e["ticker"] == "CETES28")
        .all(|e| e["held"] == true && e["watched"] == false));
    assert!(eventos(&mio).iter().filter(|e| e["ticker"] == "AUG1").all(|e| e["held"] == false && e["watched"] == true));
    // Su plazo: la fecha del contrato, su tasa y lo que le regresa: 5 000 + 17.50
    // de interés, menos el ISR que la SOFOM le retendrá al pagarlo (0033).
    let plazo = eventos(&mio).iter().find(|e| e["source"] == "fixed_term").unwrap();
    assert_eq!(plazo["id"], format!("fixed-term-{}", contrato.folio));
    assert_eq!(plazo["contract_folio"], contrato.folio);
    assert_eq!(plazo["date"], contrato.fecha_vencimiento.to_string());
    let isr = isr_proyectado(&pool, contrato.id, d("17.50")).await;
    assert!(isr > d("0") && isr < d("17.50"), "{isr}");
    assert_eq!(plazo["estimated_yield_pct"], "4.5000");
    assert_eq!(d(plazo["estimated_amount_mxn"].as_str().unwrap()), d("5017.50") - isr, "{plazo}");
    assert_eq!((&plazo["held"], &plazo["confirmed"], &plazo["ticker"]), (&json!(true), &json!(true), &Value::Null));
    assert_eq!(plazo["title"], format!("Fixed-term #{} matures", contrato.folio));
    // En «todo» también está, junto al catálogo entero.
    let todo = api.calendario(&token, "scope=ALL").await;
    assert_eq!(eventos(&todo).len(), 18);
    assert!(eventos(&todo).iter().any(|e| e["source"] == "fixed_term"));

    // Una vez vencido, ya no es un evento por venir.
    envejecer_mutuo(&pool, contrato.id, 30).await;
    let mio = api.calendario(&token, "scope=MY_PORTFOLIO").await;
    assert!(!eventos(&mio).iter().any(|e| e["source"] == "fixed_term"), "{mio}");

    // Beto no ve nada de Ana.
    let beto = cliente(&pool, &cfg, "Beto").await;
    let suyo = api.calendario(&api.token(beto.cliente.id).await, "scope=MY_PORTFOLIO").await;
    assert_eq!(eventos(&suyo).len(), 0, "{suyo}");
}

/// Lo que `muestras_dentro_del_horizonte` aparta de las demás pruebas: el
/// calendario sigue sin pasar de 183 días. El último día del horizonte entra y
/// el siguiente ya no.
#[sqlx::test(migrations = "../migrations")]
async fn el_calendario_no_pasa_de_183_dias(pool: PgPool) {
    let cfg = preparar(&pool).await;
    muestras_dentro_del_horizonte(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let v = api.calendario(&token, "").await;
    let desde: NaiveDate = v["from"].as_str().unwrap().parse().unwrap();
    let hasta: NaiveDate = v["until"].as_str().unwrap().parse().unwrap();
    assert_eq!(hasta, desde + Duration::days(183));

    // Los dos reportes de Tesla: uno al último día, el otro al día siguiente.
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM mercado.eventos_corporativos WHERE ticker = 'STSLA' ORDER BY fecha")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(ids.len(), 2);
    for (id, fecha) in ids.into_iter().zip([hasta, hasta + Duration::days(1)]) {
        sqlx::query("UPDATE mercado.eventos_corporativos SET fecha = $2 WHERE id = $1")
            .bind(id)
            .bind(fecha)
            .execute(&pool)
            .await
            .unwrap();
    }

    let v = api.calendario(&token, "").await;
    assert_eq!(eventos(&v).len(), 16, "{v}");
    let tesla: Vec<&str> =
        eventos(&v).iter().filter(|e| e["ticker"] == "STSLA").map(|e| e["date"].as_str().unwrap()).collect();
    assert_eq!(tesla, [hasta.to_string()], "{v}");
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_modo_demo_solo_los_activos_de_precio_real(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    cfg.modo_demo = false;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;
    assert_eq!(eventos(&api.calendario(&token, "").await).len(), 0);
    sqlx::query("UPDATE mercado.activos SET fuente_precio = 'ORACULO' WHERE ticker = 'CETES28'")
        .execute(&pool)
        .await
        .unwrap();
    let v = api.calendario(&token, "").await;
    assert!(eventos(&v).len() == 8 && eventos(&v).iter().all(|e| e["ticker"] == "CETES28"), "{v}");
}

#[sqlx::test(migrations = "../migrations")]
async fn rechazos(pool: PgPool) {
    let cfg = preparar(&pool).await;
    muestras_dentro_del_horizonte(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;
    for consulta in ["scope=MINE", "scope=all", "ticker=AUG1", "scope=ALL&days=30"] {
        let (s, v) = llamar_json(&api.app, "GET", &format!("{RUTA}?{consulta}"), Some(&token), None).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{consulta}: {v}");
    }
    let (s, _) = llamar_json(&api.app, "GET", RUTA, None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    let staff = token_de(&api.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    let (s, _) = llamar_json(&api.app, "GET", RUTA, Some(&staff), None).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
}
