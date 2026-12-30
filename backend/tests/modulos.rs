//! Los módulos fuera de la Ruta A (`MODULOS_PROTOTIPO`): apagados, sus rutas
//! no existen, sus tareas no corren y el oro no convierte contra dólares. El
//! resto sigue en su sitio.

mod comun;

use axum::{http::StatusCode, Router};
use comun::*;
use serde_json::json;
use sqlx::PgPool;
use synthetic_capital::{config::Config, models::kyc::RolUsuario, routes, AppState};
use uuid::Uuid;

/// Los routers que se montan enteros solo con los módulos prototipo: sus rutas
/// se leen del fuente, para que una nueva quede cubierta sin tocar la prueba.
const ROUTERS: &[&str] = &[
    include_str!("../src/routes/sofom.rs"),
    include_str!("../src/routes/mercado.rs"),
    include_str!("../src/routes/divisas.rs"),
];

/// Las rutas prototipo que viven en routers que se quedan.
const SUELTAS: &[&str] = &[
    "/operaciones/creditos",
    "/operaciones/creditos/{id}/pagos",
    "/operaciones/creditos/{id}/castigo",
    "/operaciones/capital",
    "/operaciones/isr",
    "/operaciones/isr/enteros",
    "/wealth/impuestos/w8ben",
    "/kyc/investor-profile",
];

/// Lo que la Ruta A necesita: montado con o sin los módulos.
const SE_QUEDAN: &[&str] = &[
    "/tablero",
    "/vault",
    "/reserva/estado",
    "/reserva/cortes",
    "/auditoria/ledger/ifpe",
    "/auditoria/ledger/sofom",
    "/auditoria/ledger/mercado",
    "/auditoria/ledger/divisas",
    "/auditoria/ledger/oro",
    "/ifpe/depositos/simulados",
    "/ifpe/oro/convertir",
    "/operaciones/depositos",
    "/operaciones/kyc/pendientes",
    "/wealth/withdraw",
    "/wealth/impuestos",
    "/wealth/impuestos/constancia",
];

fn rutas_prototipo() -> Vec<String> {
    let mut rutas: Vec<String> = SUELTAS.iter().map(|r| (*r).to_owned()).collect();
    for fuente in ROUTERS {
        let antes = rutas.len();
        for resto in fuente.split(".route(").skip(1) {
            let ruta = resto.split('"').nth(1).expect("toda .route( lleva su ruta literal");
            rutas.push(ruta.to_owned());
        }
        assert!(rutas.len() > antes, "un router sin rutas: la prueba ya no lee el fuente");
    }
    rutas
}

async fn app(pool: &PgPool, modulos_prototipo: bool) -> (Router, Config) {
    let mut cfg = preparar(pool).await;
    cfg.modulos_prototipo = modulos_prototipo;
    (routes::router(AppState::nuevo(pool.clone(), cfg.clone())), cfg)
}

/// ¿El router conoce la ruta? Sin token: una montada contesta 401 o 405,
/// nunca `RUTA_INEXISTENTE`.
async fn existe(app: &Router, ruta: &str) -> bool {
    let ruta = format!("/api/v1{}", ruta.replace("{id}", &Uuid::nil().to_string()).replace("{ticker}", "AAPL"));
    let mut existe = Vec::new();
    for metodo in ["GET", "POST"] {
        let (estado, cuerpo) = llamar_json(app, metodo, &ruta, None, None).await;
        let inexistente = cuerpo["error"]["codigo"] == "RUTA_INEXISTENTE";
        assert!(!inexistente || estado == StatusCode::NOT_FOUND, "{metodo} {ruta}: {estado}");
        existe.push(!inexistente);
    }
    assert_eq!(existe[0], existe[1], "{ruta}");
    existe[0]
}

#[sqlx::test(migrations = "../migrations")]
async fn apagados_sus_rutas_no_existen_y_las_demas_siguen(pool: PgPool) {
    let (apagado, _) = app(&pool, false).await;
    let (encendido, _) = app(&pool, true).await;
    for ruta in rutas_prototipo() {
        assert!(!existe(&apagado, &ruta).await, "montada con los módulos apagados: {ruta}");
        // El control: la misma ruta sí existe encendidos (no es una errata de la prueba).
        assert!(existe(&encendido, &ruta).await, "no existe ni encendidos: {ruta}");
    }
    for ruta in SE_QUEDAN {
        assert!(existe(&apagado, ruta).await, "falta con los módulos apagados: {ruta}");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn apagados_el_tablero_y_la_boveda_van_en_cero_y_el_oro_no_toca_dolares(pool: PgPool) {
    let (apagado, _) = app(&pool, false).await;
    let (encendido, _) = app(&pool, true).await;
    let (estado, registro) = llamar_json(
        &apagado,
        "POST",
        "/api/v1/auth/registro",
        None,
        Some(json!({
            "tipo_persona": "FISICA",
            "nombre": "Rutaa",
            "apellido_paterno": "Prueba",
            "email": "rutaa@example.mx",
            "password": PASSWORD_CLIENTE
        })),
    )
    .await;
    assert_eq!(estado, StatusCode::CREATED, "{registro}");
    let token = registro["sesion"]["token"].as_str().unwrap();

    let (estado, tablero) = llamar_json(&apagado, "GET", "/api/v1/tablero", Some(token), None).await;
    assert_eq!(estado, StatusCode::OK, "{tablero}");
    assert!(tablero["inversion"]["cuenta"].is_null(), "{tablero}");
    assert_eq!(tablero["inversion"]["contratos"], json!([]));
    assert_eq!(tablero["inversion"]["total_invertido"], "0");

    let (estado, boveda) = llamar_json(&apagado, "GET", "/api/v1/vault", Some(token), None).await;
    assert_eq!(estado, StatusCode::OK, "{boveda}");
    for campo in ["invested_assets", "usd_cash", "usd_cash_mxn"] {
        let valor = d(boveda["balance"][campo].as_str().unwrap_or_else(|| panic!("sin balance.{campo}: {boveda}")));
        assert!(valor.is_zero(), "{campo}: {boveda}");
    }
    assert_eq!(boveda["holdings"], json!([]));

    let conversion = |direccion: &str| {
        json!({
            "quote_id": Uuid::new_v4(),
            "fx_quote_id": Uuid::new_v4(),
            "direction": direccion,
            "amount": "10.00",
            "expected_credit": "1.000",
            "idempotency_key": format!("ruta-a-{direccion}")
        })
    };
    const NO_DISPONIBLE: &str = "CONVERSION_CON_DOLARES_NO_DISPONIBLE";
    for direccion in ["USD_TO_GOLD", "GOLD_TO_USD"] {
        let ruta = "/api/v1/ifpe/oro/convertir";
        let (estado, v) = llamar_json(&apagado, "POST", ruta, Some(token), Some(conversion(direccion))).await;
        assert_eq!(estado, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
        assert_eq!(v["error"]["codigo"], NO_DISPONIBLE, "{v}");
        // Encendidos, la misma petición falla por otra cosa (la cotización no existe).
        let (_, v) = llamar_json(&encendido, "POST", ruta, Some(token), Some(conversion(direccion))).await;
        assert_ne!(v["error"]["codigo"], NO_DISPONIBLE, "{v}");
    }
    // Los pesos no cambian: la compra de oro llega más allá del interruptor.
    let mut pesos = conversion("MXN_TO_GOLD");
    pesos.as_object_mut().unwrap().remove("fx_quote_id");
    let (_, v) = llamar_json(&apagado, "POST", "/api/v1/ifpe/oro/convertir", Some(token), Some(pesos)).await;
    assert!(v["error"]["codigo"].is_string(), "{v}");
    assert_ne!(v["error"]["codigo"], NO_DISPONIBLE, "{v}");
}

#[sqlx::test(migrations = "../migrations")]
async fn el_perfil_de_inversionista_solo_existe_con_los_modulos(pool: PgPool) {
    const RUTA: &str = "/api/v1/kyc/investor-profile";
    let (apagado, cfg) = app(&pool, false).await;
    let (encendido, _) = app(&pool, true).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let token = token_de(&estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    let respuestas = json!({
        "horizon": "THREE_TO_FIVE_YEARS", "objective": "BALANCED", "liquidity": "LESS_THAN_HALF",
        "experience": "BASIC", "drawdown": "SELL_SOME"
    });

    // Apagados: 404, con sesión y con respuestas válidas, y nada se guarda.
    for (metodo, cuerpo) in [("GET", None), ("POST", Some(respuestas.clone()))] {
        let (s, v) = llamar_json(&apagado, metodo, RUTA, Some(&token), cuerpo).await;
        assert_eq!((s, &v["error"]["codigo"]), (StatusCode::NOT_FOUND, &json!("RUTA_INEXISTENTE")), "{metodo}: {v}");
    }
    let guardados = "SELECT count(*) FROM kyc.perfiles_inversionista";
    assert_eq!(sqlx::query_scalar::<_, i64>(guardados).fetch_one(&pool).await.unwrap(), 0);

    // Encendidos: el cuestionario se responde y se lee.
    let (s, v) = llamar_json(&encendido, "POST", RUTA, Some(&token), Some(respuestas)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (s, v) = llamar_json(&encendido, "GET", RUTA, Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(sqlx::query_scalar::<_, i64>(guardados).fetch_one(&pool).await.unwrap(), 1);
}

/// Riesgo 53: sin los módulos, la reserva pública no anuncia una custodia en
/// dólares, y los contratos del mercado y de la SOFOM no se ofrecen ni se aceptan.
#[sqlx::test(migrations = "../migrations")]
async fn apagados_ni_dolares_en_la_reserva_ni_contratos_de_esos_modulos(pool: PgPool) {
    let (apagado, cfg) = app(&pool, false).await;
    let (encendido, _) = app(&pool, true).await;
    synthetic_capital::kyc::contratos::asegurar_demostracion(&pool).await.unwrap();

    let reserva = "/api/v1/reserva/estado";
    let (_, v) = llamar_json(&apagado, "GET", reserva, None, None).await;
    assert_eq!(v["divisas"], json!([]), "{v}");
    assert_eq!(v["reserva_100"], json!(true), "{v}");
    let (_, v) = llamar_json(&encendido, "GET", reserva, None, None).await;
    assert_eq!(v["divisas"][0]["moneda"], "USD", "{v}");

    let codigos = |v: &serde_json::Value| -> Vec<String> {
        v.as_array().unwrap().iter().map(|c| c["codigo"].as_str().unwrap().to_owned()).collect()
    };
    let (_, v) = llamar_json(&apagado, "GET", "/api/v1/legal/contratos", None, None).await;
    assert_eq!(codigos(&v), ["AVISO_PRIVACIDAD", "FIDEICOMISO_ORO", "IFPE_CUENTA"]);
    let (_, todos) = llamar_json(&encendido, "GET", "/api/v1/legal/contratos", None, None).await;
    assert_eq!(todos.as_array().unwrap().len(), 5, "{todos}");

    let ana = cliente(&pool, &cfg, "Ana").await;
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let token = token_verificado(&estado, &encendido, ana.cliente.id).await;
    let mutuo = todos.as_array().unwrap().iter().find(|c| c["codigo"] == "SOFOM_MUTUO").unwrap();
    let cuerpo = json!({ "version": mutuo["version"], "hash_contenido": mutuo["hash_contenido"] });
    let ruta = "/api/v1/legal/contratos/SOFOM_MUTUO/aceptar";
    let (s, v) = llamar_json(&apagado, "POST", ruta, Some(&token), Some(cuerpo.clone())).await;
    assert_eq!(s, StatusCode::NOT_FOUND, "{v}");
    let (s, v) = llamar_json(&encendido, "POST", ruta, Some(&token), Some(cuerpo)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
}

/// La reserva nunca calla un pasivo: con dólares de clientes, se publican
/// aunque los módulos estén apagados.
#[sqlx::test(migrations = "../migrations")]
async fn apagados_los_dolares_que_ya_se_deben_se_siguen_publicando(pool: PgPool) {
    let (apagado, cfg) = app(&pool, false).await;
    let (encendido, _) = app(&pool, true).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "2000").await;
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let token = token_de(&estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    // Se compraron cuando los módulos estaban encendidos.
    let (s, q) = llamar_json(&encendido, "GET", "/api/v1/wealth/fx/quote", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{q}");
    let recibe = (d("1000") / d(q["ask"].as_str().unwrap())).trunc_with_scale(2);
    let cuerpo = json!({
        "quote_id": q["quote_id"], "direction": "MXN_TO_USD", "amount": "1000.00",
        "expected_credit": recibe.to_string(), "idempotency_key": "dolares-0001"
    });
    let (s, r) = llamar_json(&encendido, "POST", "/api/v1/wealth/fx/convert", Some(&token), Some(cuerpo)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let (_, v) = llamar_json(&apagado, "GET", "/api/v1/reserva/estado", None, None).await;
    assert_eq!(v["divisas"][0]["moneda"], "USD", "{v}");
}

#[test]
fn apagados_no_corren_las_liquidaciones_ni_el_motor_del_mercado() {
    let mut cfg = Config::para_pruebas("");
    cfg.liquidacion_intervalo_seg = 3600;
    cfg.mercado_disparo_intervalo_seg = 5;
    cfg.modulos_prototipo = false;
    assert_eq!((cfg.liquidacion_seg_activa(), cfg.disparo_mercado_seg_activo()), (0, 0));
    cfg.modulos_prototipo = true;
    assert_eq!((cfg.liquidacion_seg_activa(), cfg.disparo_mercado_seg_activo()), (3600, 5));
}
