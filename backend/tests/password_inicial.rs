//! Riesgo 15: el operador aprovisionado con una contraseña que eligió otra
//! persona no escribe nada hasta que la cambia.

mod comun;

use axum::http::StatusCode;
use comun::*;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{bootstrap, models::kyc::RolUsuario, routes, AppState};
use uuid::Uuid;

const INICIAL: &str = "operador-de-pruebas-123";
const PROPIA: &str = "otra-contrasena-mia-456";
const BLOQUEO: &str = "CAMBIO_CONTRASENA_REQUERIDO";

struct Banco {
    app: axum::Router,
    estado: AppState,
}

async fn banco(pool: &PgPool) -> Banco {
    let cfg = preparar(pool).await;
    let estado = AppState::nuevo(pool.clone(), cfg);
    Banco { app: routes::router(estado.clone()), estado }
}

impl Banco {
    /// El operador del arranque, con su segundo factor y una sesión.
    async fn operador_de_arranque(&self, pool: &PgPool) -> (Uuid, Vec<u8>, String) {
        bootstrap::asegurar_operador(pool, "operador@synthetic.mx", INICIAL).await.unwrap();
        let id: Uuid = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = 'operador@synthetic.mx'")
            .fetch_one(pool)
            .await
            .unwrap();
        let secreto = activar_mfa(&self.estado, id).await;
        (id, secreto, token_de(&self.estado, id, RolUsuario::Operador, true).await)
    }

    async fn llamar(
        &self,
        metodo: &str,
        ruta: &str,
        token: &str,
        cuerpo: Option<Value>,
    ) -> (StatusCode, String, Value) {
        let (s, v) = llamar_json(&self.app, metodo, ruta, Some(token), cuerpo).await;
        (s, v["error"]["codigo"].as_str().unwrap_or_default().to_owned(), v)
    }

    async fn requerido(&self, token: &str) -> bool {
        let (s, _, v) = self.llamar("GET", "/api/v1/auth/password/status", token, None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v["cambio_requerido"].as_bool().unwrap()
    }
}

/// Las rutas de escritura de la consola de operaciones, leídas del código: una
/// nueva entra sola.
fn escrituras_de_operaciones() -> Vec<String> {
    let fuente = include_str!("../src/routes/operaciones.rs");
    let rutas: Vec<String> = fuente
        .split(".route(")
        .skip(1)
        .filter(|t| t.split(".route(").next().unwrap().lines().take(3).any(|l| l.contains("post(")))
        .filter_map(|t| t.split('"').nth(1))
        .map(|r| {
            let partes: Vec<String> =
                r.split('/').map(|p| if p.starts_with('{') { Uuid::nil().to_string() } else { p.to_owned() }).collect();
            format!("/api/v1{}", partes.join("/"))
        })
        .collect();
    assert!(rutas.len() >= 10, "se leyeron las rutas: {rutas:?}");
    rutas
}

#[sqlx::test(migrations = "../migrations")]
async fn no_escribe_hasta_cambiar_la_contrasena(pool: PgPool) {
    let b = banco(&pool).await;
    let (_, secreto, token) = b.operador_de_arranque(&pool).await;
    assert!(b.requerido(&token).await);

    // Lee la consola; no escribe nada de ella.
    let (s, c, v) = b.llamar("GET", "/api/v1/operaciones/creditos", &token, None).await;
    assert_eq!((s, c.as_str()), (StatusCode::OK, ""), "{v}");
    for ruta in escrituras_de_operaciones() {
        let (s, c, v) = b.llamar("POST", &ruta, &token, Some(json!({}))).await;
        assert_eq!((s, c.as_str()), (StatusCode::FORBIDDEN, BLOQUEO), "{ruta}: {v}");
    }

    // El cambio es suyo: con la contraseña inicial y su código.
    let cambio = json!({ "password_actual": INICIAL, "password_nueva": PROPIA,
                         "codigo": codigo_totp(&secreto, paso_totp_actual() + 1) });
    let (s, _, v) = b.llamar("POST", "/api/v1/auth/password/change", &token, Some(cambio)).await;
    assert_eq!(s, StatusCode::OK, "{v}");

    assert!(!b.requerido(&token).await);
    for ruta in escrituras_de_operaciones() {
        let (_, c, v) = b.llamar("POST", &ruta, &token, Some(json!({}))).await;
        assert_ne!(c, BLOQUEO, "{ruta}: {v}");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn restablecerla_tambien_cuenta(pool: PgPool) {
    let b = banco(&pool).await;
    let (id, _, token) = b.operador_de_arranque(&pool).await;
    sqlx::query("INSERT INTO kyc.eventos_autenticacion (cliente_id, evento) VALUES ($1, 'CONTRASENA_RESTABLECIDA')")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(!b.requerido(&token).await);
}

/// Quien se registró con su propia contraseña y el DBA promovió (§10.3) sigue
/// igual: no se le pide nada.
#[sqlx::test(migrations = "../migrations")]
async fn un_operador_promovido_no_cambia_nada(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente_sin_kyc(&pool, &b.estado.config, "Ana").await.cliente.id;
    sqlx::query("UPDATE kyc.credenciales SET rol = 'OPERADOR' WHERE cliente_id = $1")
        .bind(ana)
        .execute(&pool)
        .await
        .unwrap();
    activar_mfa(&b.estado, ana).await;
    let token = token_de(&b.estado, ana, RolUsuario::Operador, true).await;
    assert!(!b.requerido(&token).await);
    for ruta in escrituras_de_operaciones() {
        let (_, c, v) = b.llamar("POST", &ruta, &token, Some(json!({}))).await;
        assert_ne!(c, BLOQUEO, "{ruta}: {v}");
    }
}

/// A los clientes no les toca, aunque su cuenta la haya dado de alta el dueño
/// del esquema.
#[sqlx::test(migrations = "../migrations")]
async fn a_un_cliente_no_se_le_pide(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.estado.config, "Ana").await.cliente.id;
    let token = token_de(&b.estado, ana, RolUsuario::Cliente, false).await;
    assert!(!b.requerido(&token).await);
}
