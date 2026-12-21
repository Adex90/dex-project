//! El relay de STP (`stp-relay/`) y este backend hablan el mismo idioma: las
//! notificaciones de ejemplo del relay, firmadas con su código, pasan por el
//! router y la base de datos reales. El otro lado (los bytes que reenvía, los
//! orígenes, las fallas) está en `stp-relay/tests/relay/`.

mod comun;
#[path = "../../stp-relay/src/firma.rs"]
mod firma_relay;

use std::sync::Arc;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use comun::*;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    config::CLABE_VERIFICACION_DEMO,
    patrimonio::verificacion,
    routes,
    spei::{
        clabe, firma, hoy_cdmx,
        outbound::{self, SolicitudSpei},
        pasarela::PasarelaSimulada,
    },
    AppState,
};
use tower::ServiceExt;
use uuid::Uuid;

/// `stp-relay/tests/fixtures/notificaciones.json`.
#[derive(serde::Deserialize)]
struct Ejemplo {
    nombre: String,
    ruta: String,
    cuerpo: String,
    http: u16,
    respuesta: Value,
    /// ¿Queda el cuerpo original como evidencia (`ifpe.spei_cuarentena`)?
    #[serde(default)]
    cuarentena: bool,
}

/// ¿Trae `v` todo lo que dice `esperado`? Puede traer más.
fn contiene(v: &Value, esperado: &Value) -> bool {
    match esperado {
        Value::Object(campos) => campos.iter().all(|(campo, e)| contiene(&v[campo], e)),
        _ => v == esperado,
    }
}

#[test]
fn la_cabecera_es_la_misma() {
    assert_eq!(firma_relay::CABECERA, firma::CABECERA);
}

/// Todos los ejemplos, en orden: cada uno contesta lo que el relay espera y
/// deja la base de datos como corresponde.
#[sqlx::test(migrations = "../migrations")]
async fn el_backend_entiende_lo_que_firma_y_reenvia_el_relay(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    // El corte SPEI, lejos de ahora (como en tests/spei.rs).
    let ahora_cdmx = (chrono::Utc::now() - chrono::Duration::hours(6)).time();
    cfg.spei.hora_corte = ahora_cdmx + chrono::Duration::hours(12);
    let pasarela = Arc::new(PasarelaSimulada::new(1));
    pasarela.fijar_cuenta_operativa(CLABE_VERIFICACION_DEMO);
    let estado = AppState::con_pasarela(pool.clone(), cfg.clone(), pasarela.clone());
    let app = routes::router(estado.clone());

    // Una orden SPEI y un centavo de verificación, los dos en manos de STP.
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    let orden = outbound::solicitar(
        &pool,
        &cfg.pld,
        &cfg.spei,
        &SolicitudSpei {
            cliente_id: ana.cliente.id,
            clabe_destino: "002010077777777771".into(),
            beneficiario_nombre: Some("Beneficiario Externo".into()),
            beneficiario_rfc_curp: None,
            monto: d("100"),
            concepto: None,
            referencia_numerica: None,
            clave_idempotencia: clave(),
            cuenta_vinculada_id: None,
        },
    )
    .await
    .unwrap()
    .orden;
    vencer_ordenes(&pool).await;
    outbound::despachar(&pool, &*pasarela, &cfg.spei).await.unwrap();

    let clabe_centavo = format!("07218000000000051{}", clabe::digito_verificador("07218000000000051").unwrap());
    let token = token_verificado(&estado, &app, ana.cliente.id).await;
    let cuerpo = json!({ "clabe": clabe_centavo });
    let (s, r) = llamar_json(&app, "POST", "/api/v1/wealth/linked-accounts/link", Some(&token), Some(cuerpo)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let centavo: Uuid = r["verification"]["id"].as_str().unwrap().parse().unwrap();
    verificacion::despachar(&pool, &*pasarela, &cfg.spei).await.unwrap();
    let rastreo_centavo: String =
        sqlx::query_scalar("SELECT clave_rastreo FROM ifpe.verificaciones_clabe WHERE id = $1 AND estado = 'ENVIADA'")
            .bind(centavo)
            .fetch_one(&pool)
            .await
            .unwrap();

    let hoy = hoy_cdmx().format("%Y%m%d").to_string();
    let clabe_ajena = format!("64618015700000000{}", clabe::digito_verificador("64618015700000000").unwrap());
    let marcas = [
        ("@HOY@", hoy.as_str()),
        ("@CLABE@", &ana.cuenta_ifpe.clabe),
        ("@CLABE_AJENA@", &clabe_ajena),
        ("@ORDEN@", &orden.clave_rastreo),
        ("@CENTAVO@", &rastreo_centavo),
        ("@CLABE_CENTAVO@", &clabe_centavo),
        ("@TITULAR@", "ANA PRUEBA SINTETICA"),
    ];
    let firmante = firma_relay::Firmante::nuevo(cfg.spei.webhook_secretos[0].as_bytes());
    let ejemplos: Vec<Ejemplo> =
        serde_json::from_str(include_str!("../../stp-relay/tests/fixtures/notificaciones.json")).unwrap();
    let mut en_cuarentena = Vec::new();
    for e in &ejemplos {
        let cuerpo = marcas.iter().fold(e.cuerpo.clone(), |c, (marca, valor)| c.replace(marca, valor));
        assert!(!cuerpo.contains('@'), "{}: marca sin sustituir", e.nombre);
        let peticion = Request::post(format!("/api/v1/spei/webhook/{}", e.ruta))
            .header("content-type", "application/json")
            .header(firma_relay::CABECERA, firmante.firmar(firma_relay::ahora(), cuerpo.as_bytes()))
            .body(Body::from(cuerpo.clone()))
            .unwrap();
        let resp = app.clone().oneshot(peticion).await.unwrap();
        let http = resp.status().as_u16();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let r: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(http, e.http, "{}: {r}", e.nombre);
        assert!(contiene(&r, &e.respuesta), "{}: {r}", e.nombre);
        if e.cuarentena {
            en_cuarentena.push(cuerpo.into_bytes());
        }
        let guardados: Vec<Vec<u8>> =
            sqlx::query_scalar("SELECT cuerpo FROM ifpe.spei_cuarentena ORDER BY recibido_en")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(guardados, en_cuarentena, "{}", e.nombre);
    }

    // Tres abonos exactos, y los 100 de la orden devueltos por su banco.
    let saldo = d("1000") + d("1500.10") + d("250.50") + d("0.07");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, saldo);
    verificar_invariantes(&pool).await;
}
