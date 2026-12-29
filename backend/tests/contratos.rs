//! Contratos legales con su versión y su aceptación (migración 0037) por la
//! API: los textos completos vigentes (públicos, con su SHA-256), la
//! aceptación con verificación reforzada de la versión que se leyó (un texto
//! que cambió es 409; repetirla devuelve la misma), los contratos firmados y
//! el acuerdo firmado en JSON y en PDF (determinista, sellado con el SHA-256
//! del JSON), sin MODO_DEMO solo los textos del área legal, y la persona moral
//! que acepta por medio de su ADMIN_TESORERIA. Las reglas de la base de datos
//! están en tests/db/0037_b2b_rbac_oraculo_y_contratos.sql.

mod comun;

use axum::http::StatusCode;
use comun::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use synthetic_capital::{bootstrap, models::kyc::RolUsuario, routes, AppState};

const CONTRATOS: &str = "/api/v1/legal/contratos";
const FIRMADOS: &str = "/api/v1/wealth/contratos";

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// GET sin interpretar: estado, cabeceras y bytes.
async fn crudo(app: &axum::Router, token: &str, ruta: &str) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let req = axum::http::Request::builder()
        .uri(ruta)
        .header("authorization", format!("Bearer {token}"))
        .body(axum::body::Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let (status, cabeceras) = (resp.status(), resp.headers().clone());
    (status, cabeceras, resp.into_body().collect().await.unwrap().to_bytes().to_vec())
}

fn aceptar(codigo: &str) -> String {
    format!("{CONTRATOS}/{codigo}/aceptar")
}

#[sqlx::test(migrations = "../migrations")]
async fn el_cliente_lee_acepta_y_descarga_su_contrato_firmado(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let app = routes::router(estado.clone());

    // Públicos: los cinco contratos, completos, con el SHA-256 de su texto; en
    // demostración, los textos de demostración.
    let (s, lista) = llamar_json(&app, "GET", CONTRATOS, None, None).await;
    assert_eq!(s, StatusCode::OK, "{lista}");
    let lista = lista.as_array().unwrap().clone();
    let codigos: Vec<&str> = lista.iter().map(|c| c["codigo"].as_str().unwrap()).collect();
    assert_eq!(codigos, ["AVISO_PRIVACIDAD", "BROKER_MERCADO", "FIDEICOMISO_ORO", "IFPE_CUENTA", "SOFOM_MUTUO"]);
    for c in &lista {
        assert_eq!(c["hash_contenido"], json!(sha256(c["texto"].as_str().unwrap().as_bytes())), "{c}");
        assert_eq!((&c["es_demostracion"], &c["version"]), (&json!(true), &json!("2026-12")));
        assert!(c["texto"].as_str().unwrap().contains("NO ES UN CONTRATO"), "{c}");
    }
    let ifpe = lista.iter().find(|c| c["codigo"] == "IFPE_CUENTA").unwrap().clone();
    let cuerpo = json!({ "version": ifpe["version"], "hash_contenido": ifpe["hash_contenido"] });

    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_de(&estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    let codigo = |v: &Value| v["error"]["codigo"].as_str().unwrap_or_default().to_owned();

    // Aceptar pide verificación reforzada.
    let (s, v) = llamar_json(&app, "POST", &aceptar("IFPE_CUENTA"), Some(&token), Some(cuerpo.clone())).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO".into()), "{v}");
    verificar_de_nuevo(&app, &token).await;
    // Solo la versión vigente, con el SHA-256 de su texto; un contrato que no existe, no.
    for (cambio, valor) in [("hash_contenido", json!("0".repeat(64))), ("version", json!("2026-11"))] {
        let mut otro = cuerpo.clone();
        otro[cambio] = valor;
        let (s, v) = llamar_json(&app, "POST", &aceptar("IFPE_CUENTA"), Some(&token), Some(otro)).await;
        assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "CONTRATO_DESACTUALIZADO".into()), "{cambio}: {v}");
    }
    let mut corto = cuerpo.clone();
    corto["hash_contenido"] = json!("abc");
    assert_eq!(
        llamar_json(&app, "POST", &aceptar("IFPE_CUENTA"), Some(&token), Some(corto)).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        llamar_json(&app, "POST", &aceptar("OTRO"), Some(&token), Some(cuerpo.clone())).await.0,
        StatusCode::NOT_FOUND
    );

    let (s, a) = llamar_json_con(
        &app,
        "POST",
        &aceptar("IFPE_CUENTA"),
        Some(&token),
        &[("user-agent", "Mozilla/5.0 (Prueba) Firefox/140.0")],
        Some(cuerpo.clone()),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
    assert_eq!(
        (&a["codigo"], &a["version"], &a["hash_contenido"], &a["aceptado_por"]),
        (&json!("IFPE_CUENTA"), &ifpe["version"], &ifpe["hash_contenido"], &json!(ana.cliente.id.to_string()))
    );
    let (s, otra_vez) = llamar_json(&app, "POST", &aceptar("IFPE_CUENTA"), Some(&token), Some(cuerpo.clone())).await;
    assert_eq!((s, &otra_vez["id"]), (StatusCode::OK, &a["id"]), "aceptarla dos veces devuelve la misma: {otra_vez}");

    // Sus contratos firmados y el acuerdo completo.
    let (s, firmados) = llamar_json(&app, "GET", FIRMADOS, Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{firmados}");
    assert_eq!(firmados.as_array().map(Vec::len), Some(1));
    assert_eq!(
        (&firmados[0]["code"], &firmados[0]["accepted_by"], &firmados[0]["demo"]),
        (&json!("IFPE_CUENTA"), &json!({ "kind": "CLIENT", "email": null }), &json!(true))
    );
    let id = a["id"].as_str().unwrap().to_owned();
    let (s, _, json_bytes) = crudo(&app, &token, &format!("{FIRMADOS}/{id}")).await;
    assert_eq!(s, StatusCode::OK);
    let documento: Value = serde_json::from_slice(&json_bytes).unwrap();
    assert_eq!(documento["agreement"]["text"], ifpe["texto"]);
    assert_eq!(documento["agreement"]["content_sha256"], ifpe["hash_contenido"]);
    assert_eq!(documento["acceptance"]["user_agent"], "Mozilla/5.0 (Prueba) Firefox/140.0");
    assert_eq!(documento["client"]["id"], json!(ana.cliente.id.to_string()));

    // El PDF: el mismo documento, los mismos bytes, sellado con el SHA-256 del JSON.
    let (s, h, pdf) = crudo(&app, &token, &format!("{FIRMADOS}/{id}/pdf")).await;
    assert_eq!(s, StatusCode::OK, "{}", String::from_utf8_lossy(&pdf));
    assert!(pdf.starts_with(b"%PDF-1.7"));
    let cabecera = |n: &str| h.get(n).map(|v| v.to_str().unwrap().to_owned()).unwrap_or_default();
    assert_eq!(cabecera("content-type"), "application/pdf");
    assert_eq!(cabecera("x-document-digest"), sha256(&json_bytes), "el sello es el SHA-256 del JSON servido");
    assert!(cabecera("content-disposition").contains("AC-IFPE_CUENTA-2026-12-"), "{}", cabecera("content-disposition"));
    let (_, _, otra_descarga) = crudo(&app, &token, &format!("{FIRMADOS}/{id}/pdf")).await;
    assert_eq!(pdf, otra_descarga, "determinista");
    let texto = synthetic_capital::pdf::textos(&pdf).join("\n");
    for esperado in [
        "TEXTO DE DEMOSTRACIÓN",
        "HUELLA DEL TEXTO DEL CONTRATO",
        "TEXTO DE DEMOSTRACIÓN",
        &cabecera("x-document-digest"),
    ] {
        assert!(texto.contains(esperado), "el PDF lleva «{esperado}»: {texto}");
    }

    // El de otro cliente no existe.
    let beto = cliente(&pool, &cfg, "Beto").await;
    let token_beto = token_de(&estado, beto.cliente.id, RolUsuario::Cliente, false).await;
    assert_eq!(crudo(&app, &token_beto, &format!("{FIRMADOS}/{id}")).await.0, StatusCode::NOT_FOUND);
    assert_eq!(crudo(&app, &token_beto, &format!("{FIRMADOS}/{id}/pdf")).await.0, StatusCode::NOT_FOUND);
    let (_, ninguno) = llamar_json(&app, "GET", FIRMADOS, Some(&token_beto), None).await;
    assert_eq!(ninguno, json!([]));
}

#[sqlx::test(migrations = "../migrations")]
async fn fuera_de_demostracion_solo_los_textos_del_area_legal(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    // Ana se verifica con el proveedor simulado (demostración); después, fuera de ella.
    let ana = cliente(&pool, &cfg, "Ana").await;
    cfg.modo_demo = false;
    bootstrap::asegurar_infraestructura(&pool, &cfg).await.unwrap();
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    let app = routes::router(estado.clone());

    // Los de demostración no se ofrecen ni se aceptan.
    let (s, lista) = llamar_json(&app, "GET", CONTRATOS, None, None).await;
    assert_eq!((s, lista), (StatusCode::OK, json!([])));
    let token = token_de(&estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    verificar_de_nuevo(&app, &token).await;
    let demo: (String, String) = sqlx::query_as(
        "SELECT version, hash_contenido::text FROM kyc.contratos_legales WHERE codigo = 'IFPE_CUENTA' AND es_demostracion",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let (s, _) = llamar_json(
        &app,
        "POST",
        &aceptar("IFPE_CUENTA"),
        Some(&token),
        Some(json!({ "version": demo.0, "hash_contenido": demo.1 })),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // El dueño del esquema publica el texto del área legal: ese sí.
    let texto =
        format!("CONTRATO DE LA CUENTA\n\n{}", "Cláusula de prueba publicada por el dueño del esquema. ".repeat(4));
    sqlx::query(
        "INSERT INTO kyc.contratos_legales (codigo, version, titulo, texto, vigente_desde, es_demostracion) \
         VALUES ('IFPE_CUENTA', '2027-01', 'Contrato de la cuenta', $1, now() - interval '1 minute', FALSE)",
    )
    .bind(&texto)
    .execute(&pool)
    .await
    .unwrap();
    let (_, lista) = llamar_json(&app, "GET", CONTRATOS, None, None).await;
    assert_eq!(lista.as_array().map(Vec::len), Some(1), "{lista}");
    assert_eq!(
        (&lista[0]["es_demostracion"], &lista[0]["hash_contenido"]),
        (&json!(false), &json!(sha256(texto.as_bytes())))
    );
    let (s, a) = llamar_json(
        &app,
        "POST",
        &aceptar("IFPE_CUENTA"),
        Some(&token),
        Some(json!({ "version": "2027-01", "hash_contenido": sha256(texto.as_bytes()) })),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
}
