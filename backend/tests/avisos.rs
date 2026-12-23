//! Los avisos por correo (`src/avisos.rs`): cambios de la cuenta para su dueño
//! (riesgo 30) y aclaraciones por vencer para los operadores (riesgo 45). Los de
//! las cuentas vinculadas se prueban con su flujo, en `tests/vinculacion.rs`.

mod comun;

use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use comun::*;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    auth::correo::{Correo, CorreoNoConfigurado, CorreoSaliente, ProveedorCorreo},
    avisos,
    kyc::Registro,
    patrimonio::aclaraciones::Plazos,
    routes, AppState,
};
use uuid::Uuid;

/// Guarda lo que se le entrega, como un proveedor real.
#[derive(Default)]
struct Recolector(Mutex<Vec<CorreoSaliente>>);

impl ProveedorCorreo for Recolector {
    fn nombre(&self) -> &'static str {
        "pruebas"
    }

    fn entregar(&self, correo: CorreoSaliente) {
        self.0.lock().unwrap().push(correo);
    }
}

impl Recolector {
    fn tomar(&self) -> Vec<CorreoSaliente> {
        std::mem::take(&mut self.0.lock().unwrap())
    }
}

async fn guardar(app: &axum::Router, token: &str, version: i64, beneficiarios: Value) -> (StatusCode, Value) {
    let cuerpo = json!({ "beneficiarios": beneficiarios, "version_base": version });
    llamar_json(app, "POST", "/api/v1/kyc/beneficiarios", Some(token), Some(cuerpo)).await
}

#[sqlx::test(migrations = "../migrations")]
async fn cada_cambio_de_beneficiarios_avisa_por_correo_y_en_la_aplicacion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let buzon = Arc::new(Recolector::default());
    let estado = AppState::nuevo(pool.clone(), cfg.clone()).con_correo(Correo::con_proveedor(buzon.clone()));
    let app = routes::router(estado.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_verificado(&estado, &app, ana.cliente.id).await;
    let uno = |nombre: &str| json!([{ "nombre_completo": nombre, "parentesco": "HIJO", "fecha_nacimiento": "2005-06-07", "porcentaje": "100" }]);
    // Agregar, cambiar y quitar.
    for (version, lista) in [(0, uno("José López")), (1, uno("María López")), (2, json!([]))] {
        let (s, v) = guardar(&app, &token, version, lista).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        let correos = buzon.tomar();
        assert_eq!(correos.len(), 1, "uno por cambio");
        assert_eq!((correos[0].cliente_id, correos[0].para.as_str()), (ana.cliente.id, "ana@example.mx"));
        assert!(correos[0].asunto.contains("beneficiaries"));
        for dato in ["José", "María", "López", "100"] {
            assert!(!correos[0].texto.contains(dato) && !correos[0].html.contains(dato), "{}", correos[0].texto);
        }
        let (_, n) = llamar_json(&app, "GET", "/api/v1/wealth/notifications", Some(&token), None).await;
        let avisos =
            n["notifications"].as_array().unwrap().iter().filter(|n| n["kind"] == "BENEFICIARIES_UPDATED").count();
        assert_eq!(avisos as i64, version + 1, "{n}");
    }
    // Un cambio rechazado no avisa.
    let (s, _) = guardar(&app, &token, 0, uno("Otra Persona")).await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert!(buzon.tomar().is_empty());
}

/// Colgar después de guardar no calla el aviso: se corta la petición en muchos
/// momentos distintos, y cada versión guardada tiene su correo.
#[sqlx::test(migrations = "../migrations")]
async fn cortar_la_conexion_no_calla_el_aviso(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let buzon = Arc::new(Recolector::default());
    let estado = AppState::nuevo(pool.clone(), cfg.clone()).con_correo(Correo::con_proveedor(buzon.clone()));
    let app = routes::router(estado.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_verificado(&estado, &app, ana.cliente.id).await;
    let version = async || -> i64 {
        sqlx::query_scalar(
            "SELECT coalesce(max(version), 0)::bigint FROM kyc.designaciones_beneficiarios WHERE cliente_id = $1",
        )
        .bind(ana.cliente.id)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let (mut cortadas, mut correos) = (0, 0);
    for ms in (0..60).step_by(2) {
        let antes = version().await;
        let limite = std::time::Duration::from_millis(ms);
        let respuesta = tokio::time::timeout(limite, guardar(&app, &token, antes, json!([]))).await;
        // Lo que quedó en curso termina por su cuenta.
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let guardadas = version().await - antes;
        cortadas += i64::from(respuesta.is_err()) * guardadas;
        correos += buzon.tomar().len() as i64;
    }
    assert_eq!(correos, version().await, "un correo por versión guardada");
    assert!(cortadas > 0, "ninguna petición se cortó después de empezar a guardar");
}

/// Sin proveedor el cambio se guarda igual: el aviso queda en la aplicación.
#[sqlx::test(migrations = "../migrations")]
async fn sin_proveedor_de_correo_el_cambio_no_falla(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let estado =
        AppState::nuevo(pool.clone(), cfg.clone()).con_correo(Correo::con_proveedor(Arc::new(CorreoNoConfigurado)));
    let app = routes::router(estado.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_verificado(&estado, &app, ana.cliente.id).await;
    assert_eq!(guardar(&app, &token, 0, json!([])).await.0, StatusCode::CREATED);
}

async fn aclaracion_de_hace(pool: &PgPool, r: &Registro, dias: i32) {
    let spei: Uuid = sqlx::query_scalar(
        "INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, \
                                        monto, estado, causa_devolucion, motivo, origen, raw_payload) \
         VALUES ('40014', $1, now()::date, $2, $3, 250, 'DEVUELTO', 2, 'prueba', 'WEBHOOK', '{}') RETURNING id",
    )
    .bind(format!("PLAZO{dias}"))
    .bind(&r.cuenta_ifpe.clabe)
    .bind(r.cuenta_ifpe.id)
    .fetch_one(pool)
    .await
    .unwrap();
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO ifpe.aclaraciones_spei (id, cliente_id, spei_inbound_id, motivo, clave_idempotencia) \
         VALUES (gen_random_uuid(), $1, $2, 'RETRASO', $3) RETURNING id",
    )
    .bind(r.cliente.id)
    .bind(spei)
    .bind(clave())
    .fetch_one(pool)
    .await
    .unwrap();
    // La fecha la pone la base de datos: se envejece como dueño del esquema.
    sqlx::query("ALTER TABLE ifpe.aclaraciones_spei DISABLE TRIGGER USER").execute(pool).await.unwrap();
    sqlx::query("UPDATE ifpe.aclaraciones_spei SET creada_en = now() - make_interval(days => $2) WHERE id = $1")
        .bind(id)
        .bind(dias)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("ALTER TABLE ifpe.aclaraciones_spei ENABLE TRIGGER USER").execute(pool).await.unwrap();
}

#[sqlx::test(migrations = "../migrations")]
async fn las_aclaraciones_por_vencer_se_recuerdan_a_los_operadores(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let buzon = Arc::new(Recolector::default());
    let estado = AppState::nuevo(pool.clone(), cfg.clone()).con_correo(Correo::con_proveedor(buzon.clone()));
    let ana = cliente(&pool, &cfg, "Ana").await;
    let operador = cliente(&pool, &cfg, "Olga").await;
    sqlx::query("UPDATE kyc.credenciales SET rol = 'OPERADOR' WHERE cliente_id = $1")
        .bind(operador.cliente.id)
        .execute(&pool)
        .await
        .unwrap();

    // Ninguna, o una reciente: nada que recordar.
    assert_eq!(avisos::recordar_aclaraciones(&estado).await.unwrap(), Plazos::default());
    aclaracion_de_hace(&pool, &ana, 10).await;
    assert_eq!(avisos::recordar_aclaraciones(&estado).await.unwrap(), Plazos::default());
    assert!(buzon.tomar().is_empty());

    aclaracion_de_hace(&pool, &ana, 39).await;
    aclaracion_de_hace(&pool, &ana, 46).await;
    let plazos = Plazos { por_vencer: 1, vencidas: 1 };
    // Un operador sin su segundo factor todavía no entra a la consola: no se le escribe.
    assert_eq!(avisos::recordar_aclaraciones(&estado).await.unwrap(), plazos);
    assert!(buzon.tomar().is_empty());
    activar_mfa(&estado, operador.cliente.id).await;
    assert_eq!(avisos::recordar_aclaraciones(&estado).await.unwrap(), plazos);
    assert_eq!(avisos::recordar_aclaraciones(&estado).await.unwrap(), plazos);
    let correos = buzon.tomar();
    assert_eq!(correos.len(), 2);
    assert_eq!(correos[0].id, correos[1].id, "la misma clave: el proveedor entrega uno");
    assert_eq!(correos[0].para, "olga@example.mx");
    assert!(correos[0].texto.contains("Overdue: 1. Due within 7 days: 1."), "{}", correos[0].texto);
    // Solo cuentas: nada del cliente ni del SPEI.
    for dato in ["Ana", "ana@", "PLAZO", &ana.cliente.id.to_string()] {
        assert!(!correos[0].texto.contains(dato) && !correos[0].html.contains(dato));
    }
}
