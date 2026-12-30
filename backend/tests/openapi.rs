//! `docs/openapi.json` contra el router de verdad: cada operación que describe
//! existe con los módulos prototipo apagados, y las que dice públicas (y solo
//! esas) se atienden sin sesión. Que no falte ninguna lo cuida
//! `scripts/openapi.py --check`, que la escribe a partir de los routers.

mod comun;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use comun::*;
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::PgPool;
use synthetic_capital::{routes, AppState};
use tower::ServiceExt;
use uuid::Uuid;

#[sqlx::test(migrations = "../migrations")]
async fn cada_operacion_descrita_existe_y_pide_la_sesion_que_dice(pool: PgPool) {
    let spec: Value = serde_json::from_str(include_str!("../../docs/openapi.json")).unwrap();
    let mut cfg = preparar(&pool).await;
    cfg.modulos_prototipo = false;
    let app = routes::router(AppState::nuevo(pool.clone(), cfg));

    let mut operaciones = 0;
    let mut mal = Vec::new();
    for (ruta, metodos) in spec["paths"].as_object().unwrap() {
        for (metodo, operacion) in metodos.as_object().unwrap() {
            operaciones += 1;
            let direccion = ruta.replace("{codigo}", "IFPE_CUENTA").replace("{id}", &Uuid::nil().to_string());
            let direccion = direccion.replace("{cliente_id}", &Uuid::nil().to_string());
            assert!(!direccion.contains('{'), "{ruta}: un parámetro que la prueba no conoce");
            let peticion = Request::builder()
                .method(metodo.to_uppercase().as_str())
                .uri(&direccion)
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let respuesta = app.clone().oneshot(peticion).await.unwrap();
            let estado = respuesta.status();
            let cuerpo = respuesta.into_body().collect().await.unwrap().to_bytes();
            let codigo = serde_json::from_slice::<Value>(&cuerpo).unwrap_or_default()["error"]["codigo"].clone();
            let existe = codigo != "RUTA_INEXISTENTE" && estado != StatusCode::METHOD_NOT_ALLOWED;
            let con_sesion = operacion["security"].to_string().contains("sessionCookie");
            if !existe || (codigo == "NO_AUTENTICADO") != con_sesion {
                mal.push(format!("{metodo} {ruta}: {estado} {codigo}"));
            }
        }
    }
    assert!(mal.is_empty(), "no es lo que dice la especificación:\n{}", mal.join("\n"));
    assert!(operaciones > 140, "la especificación se leyó incompleta: {operaciones}");
}
