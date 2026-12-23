//! El centro de notificaciones (roadmap 30, migración 0028,
//! `notificaciones`) por la API y por el WebSocket de la bóveda: lo que
//! aparece de cada hecho (un objetivo de precio alcanzado, las compras de un
//! plan de ahorro, los SPEI y las aclaraciones, los cambios de seguridad y un
//! inicio de sesión desde un dispositivo nuevo), los filtros por categoría,
//! las páginas, marcar una o todas como leídas, el aislamiento entre clientes,
//! el aviso en tiempo real y que un cliente congelado no se entere por aquí.
//! Las reglas de la base de datos están en tests/db/0028_centro_notificaciones.sql.

mod comun;

use std::{net::SocketAddr, time::Duration};

use axum::http::StatusCode;
use chrono::Utc;
use comun::*;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    auth::sesiones::{self, Origen},
    config::Config,
    kyc::Registro,
    mercado::{alertas, planes},
    models::kyc::RolUsuario,
    notificaciones::{MAXIMO_PAGINA, PAGINA},
    routes, servidor,
    spei::outbound,
    AppState,
};
use tokio::{
    net::TcpStream,
    sync::oneshot,
    time::{timeout, Instant},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::HeaderValue, Message},
    MaybeTlsStream, WebSocketStream,
};
use uuid::Uuid;

const RUTA: &str = "/api/v1/wealth/notifications";
const LEER: &str = "/api/v1/wealth/notifications/read";

struct Centro {
    app: axum::Router,
    estado: AppState,
}

impl Centro {
    fn nuevo(pool: &PgPool, cfg: Config) -> Self {
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado }
    }

    async fn token(&self, cliente_id: Uuid) -> String {
        token_de(&self.estado, cliente_id, RolUsuario::Cliente, false).await
    }

    async fn get(&self, token: &str, ruta: &str) -> (StatusCode, Value) {
        llamar_json(&self.app, "GET", ruta, Some(token), None).await
    }

    async fn post(&self, token: &str, ruta: &str, cuerpo: Option<Value>) -> (StatusCode, Value) {
        llamar_json(&self.app, "POST", ruta, Some(token), cuerpo).await
    }

    /// La lista (200), con el filtro que se le pase.
    async fn lista(&self, token: &str, consulta: &str) -> Value {
        let ruta = if consulta.is_empty() { RUTA.to_owned() } else { format!("{RUTA}?{consulta}") };
        let (s, v) = self.get(token, &ruta).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }

    /// Marca una (con `id`) o todas (sin él); debe responder 200.
    async fn marcar(&self, token: &str, cuerpo: Option<Value>) -> Value {
        let (s, v) = self.post(token, LEER, cuerpo).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }
}

/// `kind:read` de cada notificación, en el orden en que llegan.
fn tipos(lista: &Value) -> Vec<String> {
    lista["notifications"]
        .as_array()
        .expect("notifications")
        .iter()
        .map(|n| format!("{}:{}", n["kind"].as_str().unwrap(), n["read"].as_bool().unwrap()))
        .collect()
}

/// La notificación de ese tipo; falla si no hay exactamente una.
fn una<'a>(lista: &'a Value, tipo: &str) -> &'a Value {
    let mut encontradas =
        lista["notifications"].as_array().unwrap().iter().filter(|n| n["kind"] == json!(tipo)).collect::<Vec<_>>();
    assert_eq!(encontradas.len(), 1, "se esperaba una sola {tipo} en {lista}");
    encontradas.pop().unwrap()
}

fn ids(lista: &Value) -> Vec<String> {
    lista["notifications"].as_array().unwrap().iter().map(|n| n["id"].as_str().unwrap().to_owned()).collect()
}

/// Un cliente con efectivo en su bóveda.
async fn con_efectivo(pool: &PgPool, cfg: &Config, nombre: &str, monto: &str) -> Registro {
    let r = cliente(pool, cfg, nombre).await;
    depositar(pool, cfg, r.cuenta_ifpe.id, monto).await;
    r
}

/// El oráculo mueve el precio (como dueño del esquema).
async fn precio(pool: &PgPool, ticker: &str, nuevo: &str) {
    sqlx::query("UPDATE mercado.activos SET precio = $2::numeric WHERE ticker = $1")
        .bind(ticker)
        .bind(nuevo)
        .execute(pool)
        .await
        .unwrap();
}

const CLABE_BBVA: &str = "012180001234567899";

/// El operador SPEI, con su segundo factor (como en tests/aclaraciones.rs).
async fn token_operador_spei(pool: &PgPool, estado: &AppState) -> String {
    synthetic_capital::bootstrap::asegurar_operador(pool, "operador@synthetic.mx", "operador-de-pruebas-123")
        .await
        .unwrap();
    let id: Uuid = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = 'operador@synthetic.mx'")
        .fetch_one(pool)
        .await
        .unwrap();
    activar_mfa(estado, id).await;
    token_de(estado, id, RolUsuario::Operador, true).await
}

/// El nombre del titular, como lo pide la firma del W-8BEN.
async fn nombre_de(c: &Centro, token: &str) -> String {
    c.lista(token, "").await;
    let (s, v) = c.get(token, "/api/v1/wealth/impuestos").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v["profile"]["name"].as_str().expect("profile.name").to_owned()
}

/// Un retiro del cliente a su BBVA vinculada: la orden queda PENDIENTE.
async fn retiro(pool: &PgPool, cfg: &Config, cliente_id: Uuid, monto: &str, clave: &str) -> Uuid {
    retirar(pool, cfg, cliente_id, monto, CLABE_BBVA, None, clave).await.unwrap().orden.id
}

/// Lo que informa el liquidador sobre una orden (como el webhook de STP).
async fn evento_spei(pool: &PgPool, cfg: &Config, orden: Uuid, evento: outbound::Evento) {
    outbound::aplicar(pool, &cfg.spei, orden, &evento).await.unwrap();
}

/// La orden sale y el banco receptor la recibe.
async fn liquidar_spei(pool: &PgPool, cfg: &Config, orden: Uuid) {
    let aceptada = outbound::Evento::Aceptada {
        id_proveedor: Some(format!("p-{orden}")),
        fecha_operacion: Some(Utc::now().date_naive()),
    };
    evento_spei(pool, cfg, orden, aceptada).await;
    evento_spei(pool, cfg, orden, outbound::Evento::Liquidada { fecha_operacion: Some(Utc::now().date_naive()) }).await;
}

/// El banco receptor la regresa: el dinero vuelve a la bóveda.
async fn devolver_spei(pool: &PgPool, cfg: &Config, orden: Uuid) {
    let evento = outbound::Evento::Devuelta { causa: 1, motivo: "cuenta inexistente".into() };
    evento_spei(pool, cfg, orden, evento).await;
}

/// Un inicio de sesión del cliente desde un dispositivo, como lo registra la
/// autenticación (su sesión real en `kyc.sesiones`).
async fn iniciar_sesion(estado: &AppState, cliente_id: Uuid, user_agent: &str) {
    let origen = Origen::nuevo(Some("203.0.113.7".parse().unwrap()), Some(user_agent));
    sesiones::abrir(estado, cliente_id, RolUsuario::Cliente, false, &origen).await.unwrap();
}

const CHROME: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) \
                      Chrome/131.0.0.0 Safari/537.36";
const IPHONE: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like \
                      Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

// -----------------------------------------------------------------------------
// Lo que aparece, y lo que no
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn una_cuenta_nueva_no_tiene_notificaciones(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = c.token(ana.cliente.id).await;

    let lista = c.lista(&token, "").await;
    assert_eq!(lista["notifications"], json!([]));
    assert_eq!(lista["unread"], json!({ "total": 0, "market": 0, "transfers": 0, "security": 0 }));
    assert_eq!(lista["next_cursor"], Value::Null);

    // Marcar todas sin nada que marcar no es un error.
    let r = c.marcar(&token, Some(json!({}))).await;
    assert_eq!(r["marked"], json!(0));
    assert_eq!(r["unread"]["total"], json!(0));
}

#[sqlx::test(migrations = "../migrations")]
async fn un_deposito_y_el_primer_inicio_de_sesion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "20000").await;
    let token = c.token(ana.cliente.id).await;

    let lista = c.lista(&token, "").await;
    // El depósito de prueba entra por el webhook SPEI: una notificación de transferencias.
    let deposito = una(&lista, "DEPOSIT_RECEIVED");
    assert_eq!(deposito["category"], json!("TRANSFERS"));
    assert_eq!(deposito["amount"], json!("20000.00000000"));
    assert_eq!(deposito["read"], json!(false));
    assert!(deposito["reference_id"].is_string(), "{deposito}");
    assert_eq!(lista["unread"]["transfers"], json!(1));
    // El primer inicio de sesión de una cuenta no es un dispositivo nuevo.
    assert!(!tipos(&lista).iter().any(|t| t.starts_with("NEW_DEVICE_SIGN_IN")), "{lista}");
    assert_eq!(lista["unread"]["security"], json!(0));
}

#[sqlx::test(migrations = "../migrations")]
async fn un_objetivo_de_precio_alcanzado(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let token = c.token(ana.cliente.id).await;

    let (s, alerta) = c
        .post(
            &token,
            "/api/v1/market/alerts",
            Some(json!({ "ticker": "AUG1", "target_price": "1700", "direction": "above",
                         "idempotency_key": "prueba-objetivo" })),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{alerta}");
    let alerta_id = alerta["alert_id"].as_str().unwrap_or_else(|| panic!("sin alert_id: {alerta}")).to_owned();

    // Mientras no se alcance, no hay notificación.
    assert!(!tipos(&c.lista(&token, "").await).iter().any(|t| t.starts_with("PRICE_TARGET_REACHED")));

    precio(&pool, "AUG1", "1701.20").await;
    alertas::evaluar(&pool, &cfg).await.unwrap();

    let lista = c.lista(&token, "category=MARKET").await;
    let n = una(&lista, "PRICE_TARGET_REACHED");
    assert_eq!(n["category"], json!("MARKET"));
    assert_eq!(n["ticker"], json!("AUG1"));
    assert_eq!(n["price"], json!("1701.20000000"));
    assert_eq!(n["target_price"], json!("1700.00000000"));
    assert_eq!(n["detail"], json!("above"));
    // El id lleva al objetivo: la pantalla del activo.
    assert_eq!(n["reference_id"], json!(alerta_id));
    assert_eq!(n["id"], json!(format!("pt-{alerta_id}")));
    assert_eq!(lista["unread"]["market"], json!(1));
}

#[sqlx::test(migrations = "../migrations")]
async fn las_compras_de_un_plan_de_ahorro(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    // Alcanza para la primera compra, no para la segunda.
    let ana = con_efectivo(&pool, &cfg, "Ana", "600").await;
    let token = c.token(ana.cliente.id).await;

    let (s, plan) = c
        .post(
            &token,
            "/api/v1/market/order",
            Some(json!({ "ticker": "AUG1", "side": "buy", "amount": "500.00", "order_type": "savings_plan",
                         "frequency": "weekly", "idempotency_key": "prueba-plan-1" })),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{plan}");
    let plan_id = plan["plan_id"].as_str().unwrap().to_owned();

    // La primera compra vence al crearlo: la ejecuta el programador.
    planes::ejecutar_vencidos(&pool, &cfg).await.unwrap();
    let lista = c.lista(&token, "category=MARKET").await;
    let hecha = una(&lista, "SAVINGS_PLAN_PURCHASE");
    assert_eq!(hecha["ticker"], json!("AUG1"));
    assert_eq!(hecha["detail"], json!("weekly"));
    assert_eq!(hecha["reference_id"], json!(plan_id));
    assert!(hecha["quantity"].is_string() && hecha["price"].is_string(), "{hecha}");
    assert_eq!(hecha["reason"], Value::Null);

    // La segunda no alcanza: se omite con un motivo de cara al cliente.
    vencer_plan(&pool, Uuid::parse_str(&plan_id).unwrap()).await;
    planes::ejecutar_vencidos(&pool, &cfg).await.unwrap();
    let lista = c.lista(&token, "category=MARKET").await;
    let omitida = una(&lista, "SAVINGS_PLAN_SKIPPED");
    assert_eq!(omitida["reason"], json!("INSUFFICIENT_CASH"));
    assert_eq!(omitida["amount"], json!("500.00000000"));
    assert_eq!(omitida["quantity"], Value::Null);
    assert_eq!(lista["unread"]["market"], json!(2));
}

#[sqlx::test(migrations = "../migrations")]
async fn un_retiro_liquidado_y_su_devolucion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let token = c.token(ana.cliente.id).await;
    let orden_id = retiro(&pool, &cfg, ana.cliente.id, "1000", "prueba-retiro-1").await;

    // En proceso: todavía nada.
    assert!(!tipos(&c.lista(&token, "").await).iter().any(|t| t.starts_with("TRANSFER_")));

    liquidar_spei(&pool, &cfg, orden_id).await;
    let lista = c.lista(&token, "category=TRANSFERS").await;
    let n = una(&lista, "TRANSFER_SETTLED");
    assert_eq!(n["amount"], json!("1000.00000000"));
    assert_eq!(n["detail"], json!("withdrawal"));
    assert_eq!(n["bank"], json!("012 · BBVA México"));
    assert_eq!(n["account_last4"].as_str().unwrap().len(), 4, "{n}");
    assert_eq!(n["reference_id"], json!(orden_id.to_string()));
    assert_eq!(n["id"], json!(format!("ts-{orden_id}")));

    // El banco receptor la regresa: otra notificación, sin causa ni motivo.
    devolver_spei(&pool, &cfg, orden_id).await;
    let lista = c.lista(&token, "category=TRANSFERS").await;
    let devuelta = una(&lista, "TRANSFER_RETURNED");
    assert_eq!(devuelta["id"], json!(format!("tr-{orden_id}")));
    assert_eq!(devuelta["reason"], Value::Null);
    // La liquidación sigue ahí: la historia no se reescribe.
    assert_eq!(una(&lista, "TRANSFER_SETTLED")["id"], json!(format!("ts-{orden_id}")));
}

#[sqlx::test(migrations = "../migrations")]
async fn los_pasos_de_una_aclaracion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let token = c.token(ana.cliente.id).await;
    let orden_id = retiro(&pool, &cfg, ana.cliente.id, "1000", "prueba-retiro-acl").await;
    liquidar_spei(&pool, &cfg, orden_id).await;

    let (s, aclaracion) = c
        .post(
            &token,
            "/api/v1/wealth/spei/disputes",
            Some(json!({ "transfer_id": orden_id, "direction": "outgoing", "reason": "not_received",
                         "description": null, "idempotency_key": "prueba-aclaracion" })),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{aclaracion}");
    let numero = aclaracion["number"].as_i64().unwrap_or_else(|| panic!("sin number: {aclaracion}"));
    let aclaracion_id = aclaracion["clarification_id"].clone();

    let lista = c.lista(&token, "category=TRANSFERS").await;
    let abierta = una(&lista, "CLARIFICATION_OPENED");
    assert_eq!(abierta["count"], json!(numero));
    assert_eq!(abierta["reference_id"], json!(orden_id.to_string()));

    // El operador la resuelve: cada paso es una notificación.
    let operador = token_operador_spei(&pool, &c.estado).await;
    let ruta = format!("/api/v1/operaciones/spei/aclaraciones/{}", aclaracion_id.as_str().unwrap());
    let (s, v) = c.post(&operador, &ruta, Some(json!({ "estado": "EN_REVISION" }))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = c
        .post(
            &operador,
            &ruta,
            Some(json!({ "estado": "RESUELTA", "nota": "El banco receptor confirmó el abono al beneficiario." })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let lista = c.lista(&token, "category=TRANSFERS").await;
    let pasos: Vec<String> = tipos(&lista).into_iter().filter(|t| t.starts_with("CLARIFICATION_")).collect();
    assert_eq!(
        pasos,
        vec!["CLARIFICATION_RESOLVED:false", "CLARIFICATION_IN_REVIEW:false", "CLARIFICATION_OPENED:false"],
        "{lista}"
    );
}

#[sqlx::test(migrations = "../migrations")]
async fn los_cambios_de_seguridad_y_un_dispositivo_nuevo(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = c.token(ana.cliente.id).await;

    // Dos sesiones desde el mismo Chrome y una desde un iPhone.
    iniciar_sesion(&c.estado, ana.cliente.id, CHROME).await;
    iniciar_sesion(&c.estado, ana.cliente.id, CHROME).await;
    iniciar_sesion(&c.estado, ana.cliente.id, IPHONE).await;

    let lista = c.lista(&token, "category=SECURITY").await;
    let nuevos: Vec<&Value> = lista["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["kind"] == json!("NEW_DEVICE_SIGN_IN"))
        .collect();
    // El primer Chrome y el iPhone; el segundo Chrome, no (ya se conocía).
    assert_eq!(nuevos.len(), 2, "{lista}");
    assert_eq!(nuevos[0]["name"], json!("Safari on iPhone"));
    assert_eq!(nuevos[0]["ip"], json!("203.0.113.7"));
    assert_eq!(nuevos[1]["name"], json!("Chrome on macOS"));

    // Un cambio de contraseña, con cuántas sesiones se cerraron.
    let (s, v) = c
        .post(
            &token,
            "/api/v1/auth/password/change",
            Some(json!({ "password_actual": PASSWORD_CLIENTE, "password_nueva": "otra-contrasena-larga-1" })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let lista = c.lista(&token, "category=SECURITY").await;
    let cambio = una(&lista, "PASSWORD_CHANGED");
    assert_eq!(cambio["category"], json!("SECURITY"));
    assert!(cambio["count"].is_i64(), "{cambio}");
    assert_eq!(cambio["name"], json!("Unknown device"));

    // Los beneficiarios y el W-8BEN también son de la cuenta.
    let (s, v) = c
        .post(
            &token,
            "/api/v1/wealth/impuestos/w8ben",
            Some(json!({ "beneficial_owner": true, "not_us_person": true, "treaty_resident": true,
                         "signature": nombre_de(&c, &token).await })),
        )
        .await;
    assert!(s == StatusCode::OK || s == StatusCode::CREATED, "{v}");
    assert!(tipos(&c.lista(&token, "category=SECURITY").await).iter().any(|t| t == "W8BEN_CERTIFIED:false"));
}

// -----------------------------------------------------------------------------
// Filtros, páginas y límites
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn los_filtros_y_las_paginas(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let token = c.token(ana.cliente.id).await;
    iniciar_sesion(&c.estado, ana.cliente.id, CHROME).await;
    iniciar_sesion(&c.estado, ana.cliente.id, IPHONE).await;
    let orden_id = retiro(&pool, &cfg, ana.cliente.id, "1000", "prueba-retiro-pag").await;
    liquidar_spei(&pool, &cfg, orden_id).await;

    let todas = c.lista(&token, "").await;
    let total = todas["notifications"].as_array().unwrap().len();
    assert!(total >= 4, "{todas}");
    assert_eq!(todas["unread"]["total"], json!(total as i64));
    // El total es la suma de las categorías.
    let u = &todas["unread"];
    assert_eq!(
        u["total"].as_i64().unwrap(),
        u["market"].as_i64().unwrap() + u["transfers"].as_i64().unwrap() + u["security"].as_i64().unwrap()
    );

    // Cada filtro trae lo suyo, con los mismos contadores.
    for (categoria, cuantas) in
        [("TRANSFERS", u["transfers"].as_i64().unwrap()), ("SECURITY", u["security"].as_i64().unwrap())]
    {
        let lista = c.lista(&token, &format!("category={categoria}")).await;
        assert_eq!(lista["notifications"].as_array().unwrap().len() as i64, cuantas, "{categoria}: {lista}");
        assert!(lista["notifications"].as_array().unwrap().iter().all(|n| n["category"] == json!(categoria)));
        assert_eq!(lista["unread"], todas["unread"], "los contadores no cambian con el filtro");
    }
    assert_eq!(c.lista(&token, "category=ALL").await["notifications"], todas["notifications"]);

    // De una en una, con el cursor: la misma lista, sin repetir ni saltarse nada.
    let mut vistas: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..total + 1 {
        let consulta = match &cursor {
            Some(c) => format!("limit=1&cursor={c}"),
            None => "limit=1".to_owned(),
        };
        let pagina = c.lista(&token, &consulta).await;
        vistas.extend(ids(&pagina));
        match pagina["next_cursor"].as_str() {
            Some(siguiente) => cursor = Some(siguiente.to_owned()),
            None => break,
        }
    }
    assert_eq!(vistas, ids(&todas));

    // Los topes y lo que no es un cursor.
    for consulta in
        ["limit=0", "limit=101", &format!("limit={}", MAXIMO_PAGINA + 1), "cursor=x", "cursor=1_", "cursor="]
    {
        let (s, v) = c.get(&token, &format!("{RUTA}?{consulta}")).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{consulta}: {v}");
    }
    // Una categoría que no existe tampoco pasa.
    let (s, _) = c.get(&token, &format!("{RUTA}?category=AML")).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = c.get(&token, &format!("{RUTA}?pagina=1")).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "un parámetro desconocido no se ignora");
    // El tope por omisión es el de la página.
    assert_eq!(PAGINA, 30);
}

// -----------------------------------------------------------------------------
// Marcar leído
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn marcar_una_y_marcar_todas(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let token = c.token(ana.cliente.id).await;
    iniciar_sesion(&c.estado, ana.cliente.id, CHROME).await;
    let orden_id = retiro(&pool, &cfg, ana.cliente.id, "1000", "prueba-retiro-marca").await;
    liquidar_spei(&pool, &cfg, orden_id).await;

    let lista = c.lista(&token, "").await;
    let total = lista["unread"]["total"].as_i64().unwrap();
    let transferencias = lista["unread"]["transfers"].as_i64().unwrap();
    let una_id = format!("ts-{orden_id}");

    // Una: baja el contador de su categoría y solo ella queda leída.
    let r = c.marcar(&token, Some(json!({ "id": una_id }))).await;
    assert_eq!(r["marked"], json!(1));
    assert_eq!(r["unread"]["total"], json!(total - 1));
    assert_eq!(r["unread"]["transfers"], json!(transferencias - 1));
    let lista = c.lista(&token, "").await;
    assert_eq!(lista["unread"], r["unread"]);
    let leidas: Vec<&str> = lista["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["read"] == json!(true))
        .map(|n| n["id"].as_str().unwrap())
        .collect();
    assert_eq!(leidas, vec![una_id.as_str()]);

    // Otra vez: no hay nada que marcar, y no es un error.
    let r = c.marcar(&token, Some(json!({ "id": una_id }))).await;
    assert_eq!(r["marked"], json!(0));
    assert_eq!(r["unread"]["total"], json!(total - 1));

    // Todas: el resto. Sin cuerpo quiere decir todas.
    let r = c.marcar(&token, None).await;
    assert_eq!(r["marked"], json!(total - 1));
    assert_eq!(r["unread"], json!({ "total": 0, "market": 0, "transfers": 0, "security": 0 }));
    let lista = c.lista(&token, "").await;
    assert!(lista["notifications"].as_array().unwrap().iter().all(|n| n["read"] == json!(true)), "{lista}");

    // Lo que llegue después sigue sin leer.
    iniciar_sesion(&c.estado, ana.cliente.id, IPHONE).await;
    let lista = c.lista(&token, "").await;
    assert_eq!(lista["unread"]["total"], json!(1));
    assert_eq!(lista["unread"]["security"], json!(1));
    assert_eq!(tipos(&lista)[0], "NEW_DEVICE_SIGN_IN:false");

    // `{}` y `{"id": null}` son "todas".
    assert_eq!(c.marcar(&token, Some(json!({}))).await["marked"], json!(1));
    assert_eq!(c.marcar(&token, Some(json!({ "id": null }))).await["marked"], json!(0));
}

#[sqlx::test(migrations = "../migrations")]
async fn una_notificacion_ajena_o_inventada_no_se_marca(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let beto = con_efectivo(&pool, &cfg, "Beto", "5000").await;
    let (ta, tb) = (c.token(ana.cliente.id).await, c.token(beto.cliente.id).await);
    let suya = ids(&c.lista(&ta, "").await)[0].clone();

    // La de Ana no existe para Beto.
    let (s, v) = c.post(&tb, LEER, Some(json!({ "id": suya }))).await;
    assert_eq!(s, StatusCode::NOT_FOUND, "{v}");
    // Ni una inventada, ni un id que la base de datos no admitiría.
    for id in [json!("ts-00000000-0000-0000-0000-000000000000"), json!("ev-999999"), json!("pt-x")] {
        let (s, v) = c.post(&ta, LEER, Some(json!({ "id": id }))).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{id}: {v}");
    }
    for id in [json!(""), json!("x".repeat(80)), json!("aml-1")] {
        let (s, v) = c.post(&ta, LEER, Some(json!({ "id": id }))).await;
        assert!(s == StatusCode::BAD_REQUEST || s == StatusCode::NOT_FOUND, "{id}: {s} {v}");
    }
    // Y nada se marcó.
    assert_eq!(c.lista(&ta, "").await["unread"]["total"], json!(1));
    assert_eq!(c.lista(&tb, "").await["unread"]["total"], json!(1));

    // Beto marca las suyas: las de Ana no se tocan.
    assert_eq!(c.marcar(&tb, Some(json!({}))).await["marked"], json!(1));
    assert_eq!(c.lista(&ta, "").await["unread"]["total"], json!(1));
    assert_eq!(c.lista(&tb, "").await["unread"]["total"], json!(0));

    // Campos de más en el cuerpo: 400 (nadie cuela `cliente_id`).
    let (s, _) = c.post(&ta, LEER, Some(json!({ "all": true }))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = c.post(&ta, LEER, Some(json!({ "id": suya, "cliente_id": beto.cliente.id }))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrations = "../migrations")]
async fn solo_el_cliente_lee_sus_notificaciones(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;

    // Sin token: 401.
    let (s, _) = llamar_json(&c.app, "GET", RUTA, None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = llamar_json(&c.app, "POST", LEER, None, Some(json!({}))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // El personal no tiene centro de notificaciones.
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    activar_mfa(&c.estado, oficial_id).await;
    let interno = token_de(&c.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    let (s, _) = c.get(&interno, RUTA).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = c.post(&interno, LEER, Some(json!({}))).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Un cliente sin KYC verificado sí las lee (no mueve dinero).
    let nueva = cliente_sin_kyc(&pool, &cfg, "Carla").await;
    let (s, v) = c.get(&c.token(nueva.cliente.id).await, RUTA).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["notifications"], json!([]));
    let _ = ana;
}

// -----------------------------------------------------------------------------
// Aviso indebido
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_congelado_no_se_entera_por_aqui(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Centro::nuevo(&pool, cfg.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "20000").await;
    let token = c.token(ana.cliente.id).await;
    iniciar_sesion(&c.estado, ana.cliente.id, CHROME).await;

    // Un plan de ahorro y un congelamiento PLD: la compra se omite por la cuenta.
    let (s, plan) = c
        .post(
            &token,
            "/api/v1/market/order",
            Some(json!({ "ticker": "AUG1", "side": "buy", "amount": "500.00", "order_type": "savings_plan",
                         "frequency": "weekly", "idempotency_key": "prueba-plan-congelado" })),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{plan}");
    planes::ejecutar_vencidos(&pool, &cfg).await.unwrap();
    congelar_por_estructuracion(&pool, &cfg, ana.cuenta_ifpe.id).await;
    assert_eq!(estado_cuenta(&pool, ana.cuenta_ifpe.id).await, "CONGELADO_PREVENTIVO");
    vencer_plan(&pool, Uuid::parse_str(plan["plan_id"].as_str().unwrap()).unwrap()).await;
    planes::ejecutar_vencidos(&pool, &cfg).await.unwrap();

    // Sigue leyendo sus notificaciones como cualquiera.
    let lista = c.lista(&token, "").await;
    let omitida = una(&lista, "SAVINGS_PLAN_SKIPPED");
    // La regla que la impidió no sale: solo que no estaba disponible.
    assert_eq!(omitida["reason"], json!("UNAVAILABLE"));

    // Y ninguna palabra delata la prevención de lavado de dinero.
    let texto = serde_json::to_string(&lista).unwrap().to_ascii_lowercase();
    for palabra in [
        "aml",
        "pld",
        "uif",
        "pep",
        "alerta",
        "alert",
        "cumplimiento",
        "compliance",
        "sospech",
        "suspicious",
        "congel",
        "frozen",
        "freez",
        "preventiv",
        "investig",
        "riesgo",
        "risk",
        "retenid",
        "restrict",
        "nivel_riesgo",
        "es_pep",
    ] {
        assert!(!texto.contains(palabra), "las notificaciones dicen «{palabra}»: {texto}");
    }
    // Marcar leído tampoco cambia con la cuenta congelada.
    assert!(c.marcar(&token, Some(json!({}))).await["marked"].as_i64().unwrap() >= 1);
}

// -----------------------------------------------------------------------------
// En tiempo real, por el WebSocket de la bóveda
// -----------------------------------------------------------------------------

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// El servidor HTTP real (con `with_upgrades`), como en tests/boveda.rs.
async fn arrancar(estado: AppState) -> (SocketAddr, oneshot::Sender<()>) {
    let limites = estado.config.http.clone();
    let app = routes::router(estado.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = listener.local_addr().unwrap();
    let (apagar, senal) = oneshot::channel::<()>();
    let boveda = estado.boveda.clone();
    tokio::spawn(async move {
        servidor::servir(listener, app, &limites, async move {
            let _ = senal.await;
            boveda.cerrar();
        })
        .await;
    });
    (dir, apagar)
}

async fn abrir(dir: SocketAddr, token: &str) -> Ws {
    let mut req = format!("ws://{dir}/api/v1/vault/ws").into_client_request().unwrap();
    let cabeceras = req.headers_mut();
    let protocolos = format!("sc.vault.v1, sesion.{}", sesion_de(token));
    cabeceras.insert("sec-websocket-protocol", HeaderValue::from_str(&protocolos).unwrap());
    cabeceras.insert("cookie", HeaderValue::from_str(&cookie_de(token)).unwrap());
    cabeceras.insert("origin", HeaderValue::from_str("http://localhost:3000").unwrap());
    connect_async(req).await.expect("el socket de la bóveda no abrió").0
}

/// El primer mensaje `notifications.changed` que llegue; los demás (la foto de
/// la bóveda, sus cambios, los pings) se saltan.
async fn esperar_aviso(ws: &mut Ws) -> Value {
    let fin = Instant::now() + Duration::from_secs(10);
    loop {
        let restante = fin.saturating_duration_since(Instant::now());
        let m = timeout(restante, ws.next()).await.expect("sin aviso de notificaciones").unwrap().unwrap();
        if let Message::Text(texto) = m {
            let v: Value = serde_json::from_str(texto.as_str()).unwrap();
            if v["type"] == json!("notifications.changed") {
                return v;
            }
        }
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn el_websocket_avisa_del_timbre(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let app = routes::router(estado.clone());
    let ana = con_efectivo(&pool, &cfg, "Ana", "5000").await;
    let token = token_de(&estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    // La central escucha los avisos de PostgreSQL (LISTEN sc_boveda).
    tokio::spawn(synthetic_capital::boveda::central::escuchar(estado.boveda.clone()));
    let (dir, _apagar) = arrancar(estado.clone()).await;
    let mut ws = abrir(dir, &token).await;

    // Un inicio de sesión desde un dispositivo nuevo: el timbre cambia.
    iniciar_sesion(&estado, ana.cliente.id, CHROME).await;
    let aviso = esperar_aviso(&mut ws).await;
    assert_eq!(aviso["unread"]["security"], json!(1));
    assert_eq!(aviso["unread"]["total"], json!(2), "el depósito y el dispositivo nuevo");
    // Sin `seq`: no toca el orden de versiones de la bóveda.
    assert_eq!(aviso["seq"], Value::Null, "{aviso}");

    // Marcar leído en otra pestaña apaga el contador en esta.
    let (s, v) = llamar_json(&app, "POST", LEER, Some(&token), Some(json!({}))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let aviso = esperar_aviso(&mut ws).await;
    assert_eq!(aviso["unread"], json!({ "total": 0, "market": 0, "transfers": 0, "security": 0 }));
}
