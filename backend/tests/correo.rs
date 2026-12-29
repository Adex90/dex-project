//! El correo de restablecimiento de contraseña de punta a punta: el proveedor
//! HTTPS ([`CorreoHttp`], con un transporte en memoria), el simulado (MODO_DEMO)
//! y ninguno (503 `CORREO_NO_DISPONIBLE`).
//!
//! Este binario instala un suscriptor de `tracing` global que guarda toda la
//! bitácora del proceso (nivel TRACE, la de sqlx y axum incluida): en todos los
//! casos, el token del enlace no aparece en ella, y la base de datos guarda solo
//! su hash. La respuesta es la misma exista o no la cuenta y no espera al
//! proveedor.

mod comun;

use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};

use axum::{http::StatusCode, Router};
use comun::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use synthetic_capital::{
    auth::correo::{validar_remitente, ConfigCorreo, Correo, CorreoHttp, LlaveApi},
    https::{ErrorHttps, FuturoHttps, Metodo, Peticion, Respuesta, Transporte, TransporteEnMemoria, UrlHttps},
    routes, AppState,
};
use tokio::sync::Semaphore;
use uuid::Uuid;

const LLAVE: &str = "llave-de-pruebas-K7q2Wm9xT4vB8nR3";
const REMITENTE: &str = "Synthetic Capital <no-reply@mail.example.mx>";
const FRONTEND: &str = "https://app.example.mx";

/// Toda la bitácora del proceso de pruebas.
#[derive(Clone)]
struct Bitacora(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Bitacora {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(b);
        Ok(b.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Instala (una vez) el suscriptor global y devuelve la bitácora.
fn bitacora() -> Bitacora {
    static BITACORA: OnceLock<Bitacora> = OnceLock::new();
    BITACORA
        .get_or_init(|| {
            let b = Bitacora(Arc::new(Mutex::new(Vec::new())));
            let escritor = b.clone();
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_ansi(false)
                .with_writer(move || escritor.clone())
                .init();
            b
        })
        .clone()
}

impl Bitacora {
    fn texto(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap_or_else(|e| e.into_inner())).into_owned()
    }

    /// Nada de esto está en la bitácora.
    fn sin(&self, prohibidos: &[&str]) {
        let texto = self.texto();
        for p in prohibidos {
            assert!(!texto.contains(p), "{p:?} está en la bitácora");
        }
    }
}

fn config_correo() -> ConfigCorreo {
    ConfigCorreo {
        url: UrlHttps::nueva("CORREO_API_URL", "https://api.resend.com/emails").unwrap(),
        llave_api: LlaveApi::nueva("CORREO_API_KEY", LLAVE).unwrap(),
        remitente: validar_remitente(REMITENTE).unwrap(),
    }
}

/// Fuera de MODO_DEMO, con el frontend en https y el correo que se indique.
async fn banco(pool: &PgPool, correo: Option<Correo>) -> (Router, AppState) {
    let mut cfg = preparar(pool).await;
    cfg.modo_demo = false;
    cfg.frontend_origin = FRONTEND.into();
    let estado = AppState::nuevo(pool.clone(), cfg);
    let estado = match correo {
        Some(c) => estado.con_correo(c),
        None => estado,
    };
    (routes::router(estado.clone()), estado)
}

async fn registrar(app: &Router, nombre: &str) -> String {
    let email = format!("{}@example.mx", nombre.to_lowercase());
    let cuerpo = json!({
        "tipo_persona": "FISICA",
        "nombre": nombre,
        "apellido_paterno": "Prueba",
        "email": email,
        "password": "contraseña-segura-123"
    });
    let (s, r) = llamar_json(app, "POST", "/api/v1/auth/registro", None, Some(cuerpo)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    email
}

async fn olvido(app: &Router, email: &str) -> (StatusCode, Value) {
    llamar_json(app, "POST", "/api/v1/auth/password/forgot", None, Some(json!({ "email": email }))).await
}

async fn restablecer(app: &Router, token: &str) -> (StatusCode, Value) {
    let cuerpo = json!({ "token": token, "password": "nueva-contraseña-456" });
    llamar_json(app, "POST", "/api/v1/auth/password/reset", None, Some(cuerpo)).await
}

async fn token_guardado(pool: &PgPool, email: &str) -> Option<String> {
    sqlx::query_scalar(
        "SELECT cr.password_reset_token FROM kyc.credenciales cr JOIN kyc.clientes c ON c.id = cr.cliente_id \
         WHERE c.email = $1",
    )
    .bind(email)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Espera (a lo más 5 s) a que el proveedor haya recibido `n` peticiones.
async fn hasta_recibir(transporte: &TransporteEnMemoria, n: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while transporte.recibidas().len() < n {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("el proveedor no recibió el correo a tiempo");
}

#[sqlx::test(migrations = "../migrations")]
async fn el_proveedor_recibe_el_enlace_y_la_bitacora_no(pool: PgPool) {
    let bitacora = bitacora();
    let transporte = Arc::new(TransporteEnMemoria::nuevo(|_| {
        Ok(Respuesta::json(200, &json!({ "id": "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" })))
    }));
    let http = CorreoHttp::con_reintentos(&config_correo(), transporte.clone(), Vec::new(), 8);
    let (app, estado) = banco(&pool, Some(Correo::con_proveedor(Arc::new(http)))).await;
    assert_eq!(estado.correo.nombre(), "http");
    let email = registrar(&app, "Rosa").await;

    // La misma respuesta exista o no la cuenta.
    let nadie = olvido(&app, "nadie@example.mx").await;
    let rosa = olvido(&app, &email).await;
    assert_eq!(rosa.0, StatusCode::ACCEPTED, "{}", rosa.1);
    assert_eq!(nadie, rosa);
    hasta_recibir(&transporte, 1).await;
    assert!(estado.correo.esperar(Duration::from_secs(5)).await);
    let recibidas = transporte.recibidas();
    assert_eq!(recibidas.len(), 1, "solo la cuenta que existe recibe un correo");

    // El contrato de envío: POST con la llave, la clave de idempotencia y el cuerpo.
    let p = &recibidas[0];
    assert_eq!((p.metodo, p.destino.to_string().as_str()), (Metodo::Post, "https://api.resend.com/emails"));
    assert_eq!(p.cabecera("authorization"), Some(format!("Bearer {LLAVE}").as_str()));
    let clave = p.cabecera("idempotency-key").unwrap();
    assert!(clave.starts_with("correo-") && Uuid::parse_str(&clave["correo-".len()..]).is_ok(), "{clave}");
    let cuerpo: Value = serde_json::from_slice(&p.cuerpo).unwrap();
    assert_eq!((cuerpo["from"].as_str(), &cuerpo["to"]), (Some(REMITENTE), &json!([email])));
    assert_eq!(cuerpo["subject"], "Restablece tu contraseña de Synthetic Capital");
    let texto = cuerpo["text"].as_str().unwrap();
    let base = format!("{FRONTEND}/auth/reset-password#token=");
    let inicio = texto.find(&base).expect("el enlace en el texto") + base.len();
    let token: String =
        texto[inicio..].chars().take_while(|c| c.is_ascii_alphanumeric() || "-_".contains(*c)).collect();
    assert_eq!(token.len(), 43, "256 bits en base64url, solo en el fragmento");
    assert!(cuerpo["html"].as_str().unwrap().contains(&format!("{base}{token}")));

    // La base de datos guarda el hash; la bitácora, ni el token ni la llave.
    assert_eq!(token_guardado(&pool, &email).await, Some(hex::encode(Sha256::digest(token.as_bytes()))));
    assert!(bitacora.texto().contains("correo de restablecimiento enviado"));
    bitacora.sin(&[&token, LLAVE, "#token="]);

    // El enlace funciona una vez.
    assert_eq!(restablecer(&app, &token).await.0, StatusCode::OK);
    let (s, v) = restablecer(&app, &token).await;
    assert_eq!(
        (s, v["error"]["codigo"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("TOKEN_RESTABLECIMIENTO_INVALIDO"))
    );
    bitacora.sin(&[&token]);
}

/// Un proveedor que recibe la petición y no contesta hasta que se le avisa.
struct Retenido {
    recibidas: AtomicUsize,
    soltar: Semaphore,
}

impl Transporte for Retenido {
    fn enviar(&self, _: Peticion) -> FuturoHttps<'_, Result<Respuesta, ErrorHttps>> {
        self.recibidas.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            let _soltado = self.soltar.acquire().await;
            Ok(Respuesta::json(200, &json!({ "id": "x" })))
        })
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn la_respuesta_no_espera_al_proveedor(pool: PgPool) {
    bitacora();
    let retenido = Arc::new(Retenido { recibidas: AtomicUsize::new(0), soltar: Semaphore::new(0) });
    let http = CorreoHttp::con_reintentos(&config_correo(), retenido.clone(), Vec::new(), 8);
    let (app, estado) = banco(&pool, Some(Correo::con_proveedor(Arc::new(http)))).await;
    let email = registrar(&app, "Ramona").await;

    // El proveedor no contesta, y el 202 llega de todos modos.
    let (s, _) =
        tokio::time::timeout(Duration::from_secs(5), olvido(&app, &email)).await.expect("el 202 esperó al proveedor");
    assert_eq!(s, StatusCode::ACCEPTED);
    tokio::time::timeout(Duration::from_secs(5), async {
        while retenido.recibidas.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(!estado.correo.esperar(Duration::from_millis(50)).await, "el envío sigue en curso");
    retenido.soltar.add_permits(1);
    assert!(estado.correo.esperar(Duration::from_secs(5)).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_proveedor_responde_503_igual_para_todos(pool: PgPool) {
    let bitacora = bitacora();
    let (app, estado) = banco(&pool, None).await;
    assert_eq!((estado.correo.nombre(), estado.correo.operativo()), ("no_configurado", false));
    let email = registrar(&app, "Regina").await;

    let regina = olvido(&app, &email).await;
    let nadie = olvido(&app, "nadie@example.mx").await;
    assert_eq!(regina, nadie, "la respuesta no depende del email");
    assert_eq!(regina.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(regina.1["error"]["codigo"], "CORREO_NO_DISPONIBLE");
    // Nada se generó: ni token ni evento.
    assert_eq!(token_guardado(&pool, &email).await, None);
    let eventos: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM kyc.eventos_autenticacion WHERE evento = 'RESTABLECIMIENTO_SOLICITADO'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(eventos, 0);
    // Un token cualquiera sigue sin servir.
    assert_eq!(restablecer(&app, "token-inventado").await.0, StatusCode::UNPROCESSABLE_ENTITY);
    bitacora.sin(&["#token="]);
}

#[sqlx::test(migrations = "../migrations")]
async fn el_simulado_guarda_el_enlace_sin_escribirlo(pool: PgPool) {
    let bitacora = bitacora();
    let cfg = preparar(&pool).await;
    assert!(cfg.modo_demo && cfg.correo.is_none());
    let estado = AppState::nuevo(pool.clone(), cfg);
    let app = routes::router(estado.clone());
    assert_eq!(estado.correo.nombre(), "simulado");
    let email = registrar(&app, "Romina").await;

    assert_eq!(olvido(&app, &email).await.0, StatusCode::ACCEPTED);
    let correo = estado.correo.ultimo_para(&email).expect("en el buzón simulado");
    let token = correo.enlace.split_once("#token=").unwrap().1.to_owned();
    assert_eq!(token.len(), 43);
    assert!(correo.texto.contains(&correo.enlace) && correo.html.contains(&correo.enlace));
    assert!(bitacora.texto().contains("SIMULADO: correo en el buzón en memoria"));
    bitacora.sin(&[&token]);
    assert_eq!(restablecer(&app, &token).await.0, StatusCode::OK);
    bitacora.sin(&[&token]);
}
