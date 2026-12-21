//! Oráculo de precios (migración 0037, `oraculo`): el relevo de precios por
//! su contrato (GET con la llave), la observación validada y publicada como
//! `sc_oraculo`, el precio por gramo y el tipo de cambio que deriva la base de
//! datos, el oro y el dólar que cotizan fuera de `MODO_DEMO` solo con un precio
//! fresco del oráculo (la menor de las dos antigüedades máximas), la misma
//! observación publicada por dos réplicas, y un relevo que falla o miente sin
//! escribir nada. Las reglas de la base de datos están en
//! tests/db/0037_b2b_rbac_oraculo_y_contratos.sql; el cliente TLS de punta a
//! punta, en tests/https.rs.

mod comun;

use std::sync::Arc;

use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    config::Config,
    https::{ErrorHttps, LlaveApi, Metodo, Respuesta, TransporteEnMemoria, UrlHttps},
    models::kyc::RolUsuario,
    oraculo::{self, ConfigOraculo, ErrorOraculo, OraculoPreciosHttp, Publicacion},
    routes, AppState,
};

const COTIZAR: &str = "/api/v1/ifpe/oro/cotizacion";
const COTIZAR_FX: &str = "/api/v1/wealth/fx/quote";
const LLAVE: &str = "llave-de-pruebas-oraculo-Q8w3Ej5rT1yU7iO2";
const RELEVO: &str = "https://precios.example.mx/v1/actual";

fn config_oraculo(max_antiguedad_seg: u32) -> ConfigOraculo {
    ConfigOraculo {
        url: UrlHttps::nueva("ORACULO_PRECIOS_URL", RELEVO).unwrap(),
        llave_api: LlaveApi::nueva("ORACULO_PRECIOS_API_KEY", LLAVE).unwrap(),
        max_antiguedad_seg,
    }
}

/// La respuesta del relevo: XAU/USD, USD/MXN y XAU/MXN observados en `observado`.
fn observacion(observado: DateTime<Utc>, xau_usd: &str, usd_mxn: &str, xau_mxn: &str) -> Value {
    json!({
        "source": "relevo-de-pruebas",
        "observed_at": observado.to_rfc3339(),
        "quotes": { "XAU/USD": xau_usd, "USD/MXN": usd_mxn, "XAU/MXN": xau_mxn },
    })
}

fn relevo(cuerpo: Value) -> Arc<TransporteEnMemoria> {
    Arc::new(TransporteEnMemoria::nuevo(move |_| Ok(Respuesta::json(200, &cuerpo))))
}

/// Fuera de MODO_DEMO, con el oráculo configurado.
async fn produccion(pool: &PgPool, max_antiguedad_seg: u32) -> (Config, AppState, axum::Router) {
    let mut cfg = preparar(pool).await;
    cfg.modo_demo = false;
    cfg.oraculo = Some(config_oraculo(max_antiguedad_seg));
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let app = routes::router(estado.clone());
    (cfg, estado, app)
}

async fn precio_y_tasa(pool: &PgPool) -> (Decimal, String, Decimal, String) {
    sqlx::query_as(
        "SELECT p.precio_gramo, p.fuente, t.tasa_media, t.fuente FROM ifpe.precios_oro p, ifpe.tasas_cambio t \
         WHERE p.metal = 'XAU' AND t.moneda = 'USD'",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Qué error del relevo se espera.
type Esperado = fn(&ErrorOraculo) -> bool;

fn decimal(v: &Value) -> Decimal {
    v.as_str().and_then(|s| s.parse().ok()).unwrap_or_else(|| panic!("no es un decimal: {v}"))
}

async fn observaciones(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM ifpe.observaciones_oraculo").fetch_one(pool).await.unwrap()
}

#[sqlx::test(migrations = "../migrations")]
async fn el_oro_y_el_dolar_cotizan_con_el_precio_fresco_del_oraculo(pool: PgPool) {
    let (cfg, estado, app) = produccion(&pool, 60).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_de(&estado, ana.cliente.id, RolUsuario::Cliente, false).await;

    // Sin una observación, los precios simulados no cotizan fuera de demostración.
    let (s, v) = llamar_json(&app, "GET", COTIZAR, Some(&token), None).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("ORO_NO_DISPONIBLE")), "{v}");
    let (s, v) = llamar_json(&app, "GET", COTIZAR_FX, Some(&token), None).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("FX_NO_DISPONIBLE")), "{v}");
    assert!(oraculo::frescura(&pool).await.unwrap().vencida(60), "sin oráculo, la alerta de frescura salta");

    // El relevo responde: la tarea pide con GET y la llave, y la base de datos
    // deriva el gramo (XAU/MXN ÷ 31.1034768) y el dólar.
    let transporte = relevo(observacion(Utc::now() - Duration::seconds(2), "2650.1250", "18.4512", "48897.79"));
    let o = OraculoPreciosHttp::con_transporte(cfg.oraculo.as_ref().unwrap(), transporte.clone());
    oraculo::actualizar(&o, &pool).await;
    let recibidas = transporte.recibidas();
    assert_eq!(recibidas.len(), 1);
    assert_eq!(recibidas[0].metodo, Metodo::Get);
    assert_eq!(recibidas[0].destino.to_string(), RELEVO);
    assert_eq!(recibidas[0].cabecera("authorization"), Some(format!("Bearer {LLAVE}").as_str()));
    assert!(recibidas[0].cuerpo.is_empty());
    let gramo = (d("48897.79") / d("31.1034768")).round_dp(4);
    assert_eq!(precio_y_tasa(&pool).await, (gramo, "ORACULO".into(), d("18.4512"), "ORACULO".into()));
    assert!(!oraculo::frescura(&pool).await.unwrap().vencida(60));

    let (s, q) = llamar_json(&app, "GET", COTIZAR, Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{q}");
    assert_eq!((q["source"].as_str(), decimal(&q["mid"])), (Some("oracle"), gramo), "{q}");
    let (s, fx) = llamar_json(&app, "GET", COTIZAR_FX, Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{fx}");
    assert_eq!((fx["source"].as_str(), decimal(&fx["mid"])), (Some("oracle"), d("18.4512")), "{fx}");

    // Otra réplica publica la misma observación: no se duplica.
    let misma = o.observar().await.unwrap();
    assert_eq!(oraculo::publicar(&pool, &misma).await.unwrap(), Publicacion::Repetida);
    assert_eq!(observaciones(&pool).await, 1);

    // ORACULO_MAX_ANTIGUEDAD_SEG (60) manda sobre la de la base de datos (300):
    // un precio de hace 90 segundos ya no cotiza, y la alerta de frescura salta.
    sqlx::query(
        "UPDATE ifpe.precios_oro SET precio_en = clock_timestamp() - interval '90 seconds' WHERE metal = 'XAU'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (s, v) = llamar_json(&app, "GET", COTIZAR, Some(&token), None).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("ORO_NO_DISPONIBLE")), "{v}");
    assert!(oraculo::frescura(&pool).await.unwrap().vencida(60));
    // El dólar, todavía fresco, sigue cotizando.
    assert_eq!(llamar_json(&app, "GET", COTIZAR_FX, Some(&token), None).await.0, StatusCode::OK);
    sqlx::query(
        "UPDATE ifpe.tasas_cambio SET tasa_en = clock_timestamp() - interval '90 seconds' WHERE moneda = 'USD'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (s, v) = llamar_json(&app, "GET", COTIZAR_FX, Some(&token), None).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("FX_NO_DISPONIBLE")), "{v}");

    // La siguiente observación fresca lo repone.
    let o = OraculoPreciosHttp::con_transporte(
        cfg.oraculo.as_ref().unwrap(),
        relevo(observacion(Utc::now() - Duration::seconds(1), "2655", "18.46", "49011.3")),
    );
    oraculo::actualizar(&o, &pool).await;
    assert_eq!(observaciones(&pool).await, 2);
    let (s, q) = llamar_json(&app, "GET", COTIZAR, Some(&token), None).await;
    assert_eq!((s, decimal(&q["mid"])), (StatusCode::OK, (d("49011.3") / d("31.1034768")).round_dp(4)), "{q}");
}

#[sqlx::test(migrations = "../migrations")]
async fn un_relevo_que_falla_o_miente_no_escribe_nada(pool: PgPool) {
    let (cfg, _, _) = produccion(&pool, 120).await;
    let config = cfg.oraculo.as_ref().unwrap();
    let ahora = Utc::now();
    let casos: Vec<(Arc<TransporteEnMemoria>, Esperado)> = vec![
        (
            Arc::new(TransporteEnMemoria::nuevo(|_| Ok(Respuesta::json(503, &json!({ "error": "mantenimiento" }))))),
            |e| *e == ErrorOraculo::Estado(503),
        ),
        (Arc::new(TransporteEnMemoria::nuevo(|_| Err(ErrorHttps::NoEnviada("sin conexión".into())))), |e| {
            matches!(e, ErrorOraculo::Transporte(_))
        }),
        (relevo(observacion(ahora - Duration::minutes(5), "2650", "18.45", "48892.5")), |e| {
            matches!(e, ErrorOraculo::Vencida { .. })
        }),
        (relevo(observacion(ahora + Duration::minutes(1), "2650", "18.45", "48892.5")), |e| {
            matches!(e, ErrorOraculo::Futura { .. })
        }),
        (relevo(observacion(ahora, "2650", "18.45", "52000")), |e| matches!(e, ErrorOraculo::Incoherente { .. })),
        (relevo(observacion(ahora, "2650", "-18.45", "48892.5")), |e| matches!(e, ErrorOraculo::Invalida(_))),
        (relevo(json!({ "observed_at": ahora.to_rfc3339(), "quotes": { "XAU/USD": "2650" } })), |e| {
            matches!(e, ErrorOraculo::Invalida(_))
        }),
    ];
    for (i, (transporte, esperado)) in casos.into_iter().enumerate() {
        let o = OraculoPreciosHttp::con_transporte(config, transporte);
        let e = o.observar().await.unwrap_err();
        assert!(esperado(&e), "caso {i}: {e:?}");
        // La tarea registra la falla y no publica.
        oraculo::actualizar(&o, &pool).await;
    }
    assert_eq!(observaciones(&pool).await, 0);
    assert_eq!(precio_y_tasa(&pool).await, (d("2350.0000"), "SIMULADO".into(), d("18.4500"), "SIMULADO".into()));

    // Un salto de más del 10 % frente a un precio vigente lo detiene la base de datos.
    let o = OraculoPreciosHttp::con_transporte(
        config,
        relevo(observacion(ahora - Duration::seconds(3), "2650", "18.45", "48892.5")),
    );
    oraculo::actualizar(&o, &pool).await;
    let salto = OraculoPreciosHttp::con_transporte(config, relevo(observacion(Utc::now(), "3000", "18.45", "55350")));
    let observada = salto.observar().await.unwrap();
    let e = oraculo::publicar(&pool, &observada).await.unwrap_err();
    assert_eq!(e.codigo(), "ORACULO_SALTO", "{e:?}");
    assert_eq!(observaciones(&pool).await, 1);
}
