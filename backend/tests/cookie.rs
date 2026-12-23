//! La sesión de un navegador (riesgo 17): el JWT solo viaja en una cookie
//! `HttpOnly`, y la cookie sola no autentica.

mod comun;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode},
    Router,
};
use comun::*;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{routes, AppState};
use tower::ServiceExt;
use uuid::Uuid;

const ORIGEN: &str = "http://localhost:3000";

async fn llamar(
    app: &Router,
    metodo: &str,
    ruta: &str,
    cabeceras: &[(&str, &str)],
    cuerpo: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut req = Request::builder().method(metodo).uri(format!("/api/v1{ruta}"));
    for (nombre, valor) in cabeceras {
        req = req.header(*nombre, *valor);
    }
    let cuerpo = match cuerpo {
        Some(v) => {
            req = req.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let r = app.clone().oneshot(req.body(cuerpo).unwrap()).await.unwrap();
    let (estado, cabeceras) = (r.status(), r.headers().clone());
    let bytes = r.into_body().collect().await.unwrap().to_bytes();
    (estado, cabeceras, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn set_cookie(cabeceras: &HeaderMap) -> &str {
    cabeceras.get("set-cookie").expect("sin Set-Cookie").to_str().unwrap()
}

/// `nombre=valor` de un `Set-Cookie`, como lo devuelve el navegador.
fn par(set_cookie: &str) -> String {
    set_cookie.split(';').next().unwrap().to_owned()
}

async fn login(app: &Router, email: &str) -> (HeaderMap, Value) {
    let cuerpo = json!({ "email": email, "password": PASSWORD_CLIENTE });
    let (s, h, v) = llamar(app, "POST", "/auth/login", &[("origin", ORIGEN)], Some(cuerpo)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    (h, v)
}

#[sqlx::test(migrations = "../migrations")]
async fn un_navegador_nunca_ve_el_token(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let app = routes::router(AppState::nuevo(pool.clone(), cfg));
    let registro = |email: &str| {
        json!({ "tipo_persona": "FISICA", "nombre": "Ana", "apellido_paterno": "Prueba", "email": email,
                "password": PASSWORD_CLIENTE })
    };
    let alta = Some(registro("ana@example.mx"));
    let (s, h, v) = llamar(&app, "POST", "/auth/registro", &[("origin", ORIGEN)], alta).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert!(v["sesion"].get("token").is_none(), "{v}");
    assert!(v["sesion"]["sesion_id"].is_string(), "{v}");
    let galleta = set_cookie(&h);
    let sid = v["sesion"]["sesion_id"].as_str().unwrap().replace('-', "");
    assert!(galleta.starts_with(&format!("sc_sesion_{sid}=ey")), "{galleta}");
    for atributo in ["Path=/", "HttpOnly", "SameSite=Strict"] {
        assert!(galleta.split("; ").any(|a| a == atributo), "falta {atributo}: {galleta}");
    }
    assert!(!galleta.contains("Domain"), "{galleta}");
    let vida: i64 = galleta.split("Max-Age=").nth(1).unwrap().split(';').next().unwrap().parse().unwrap();
    assert!((3500..=3600).contains(&vida), "dura lo que el token: {vida}");
    assert_eq!(h["cache-control"], "no-store");

    let (h, v) = login(&app, "ana@example.mx").await;
    assert!(v.get("token").is_none(), "{v}");
    let galleta = par(set_cookie(&h));
    let (_, token) = galleta.split_once('=').unwrap();
    assert!(!v.to_string().contains(token), "el token está en el cuerpo");
    // Un navegador que no mandara Origin se reconoce por Sec-Fetch-Site.
    let credenciales = json!({ "email": "ana@example.mx", "password": PASSWORD_CLIENTE });
    let (_, _, v) =
        llamar(&app, "POST", "/auth/login", &[("sec-fetch-site", "same-origin")], Some(credenciales.clone())).await;
    assert!(v.get("token").is_none(), "{v}");

    // Quien no es un navegador sigue con el token en el cuerpo y Bearer.
    // (el `fetch` de Node manda Sec-Fetch-Mode).
    let (_, _, v) = llamar(&app, "POST", "/auth/login", &[("sec-fetch-mode", "cors")], Some(credenciales)).await;
    let bearer = format!("Bearer {}", v["token"].as_str().expect("el token de un cliente de la API"));
    let (s, _, _) = llamar(&app, "GET", "/yo", &[("authorization", &bearer)], None).await;
    assert_eq!(s, StatusCode::OK);
}

#[sqlx::test(migrations = "../migrations")]
async fn la_cookie_sola_no_autentica_y_cada_pestana_es_de_su_sesion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let app = routes::router(AppState::nuevo(pool.clone(), cfg.clone()));
    for nombre in ["Ana", "Beto"] {
        cliente(&pool, &cfg, nombre).await;
    }
    let (h, ana) = login(&app, "ana@example.mx").await;
    let (cookie_ana, sid_ana) = (par(set_cookie(&h)), ana["sesion_id"].as_str().unwrap().to_owned());

    let yo = |cabeceras: Vec<(&'static str, String)>| {
        let app = app.clone();
        async move {
            let c: Vec<(&str, &str)> = cabeceras.iter().map(|(n, v)| (*n, v.as_str())).collect();
            let (s, _, v) = llamar(&app, "GET", "/yo", &c, None).await;
            (s, v)
        }
    };
    let (s, v) = yo(vec![("cookie", format!("a=1; {cookie_ana}; b=2")), ("x-sesion-id", sid_ana.clone())]).await;
    assert_eq!((s, v["email"].as_str()), (StatusCode::OK, Some("ana@example.mx")), "{v}");

    // CSRF: otro sitio haría viajar la cookie, pero no puede decir la sesión.
    let ajenas = [None, Some(String::new()), Some("no-es-un-uuid".into()), Some(Uuid::new_v4().to_string())];
    for sesion in ajenas {
        let mut c = vec![("cookie", cookie_ana.clone())];
        c.extend(sesion.clone().map(|s| ("x-sesion-id", s)));
        assert_eq!(yo(c).await.0, StatusCode::UNAUTHORIZED, "{sesion:?}");
    }
    assert_eq!(yo(vec![("x-sesion-id", sid_ana.clone())]).await.0, StatusCode::UNAUTHORIZED, "sin cookie");
    // Un Authorization inválido no cae a la cookie.
    let mezcla = vec![
        ("authorization", "Bearer x".to_owned()),
        ("cookie", cookie_ana.clone()),
        ("x-sesion-id", sid_ana.clone()),
    ];
    assert_eq!(yo(mezcla).await.0, StatusCode::UNAUTHORIZED);

    // En otra pestaña entra Beto: el navegador manda las dos cookies y cada pestaña es quien era.
    let (h, beto) = login(&app, "beto@example.mx").await;
    let (cookie_beto, sid_beto) = (par(set_cookie(&h)), beto["sesion_id"].as_str().unwrap().to_owned());
    let ambas = format!("{cookie_ana}; {cookie_beto}");
    for (sid, email) in [(&sid_ana, "ana@example.mx"), (&sid_beto, "beto@example.mx")] {
        let (s, v) = yo(vec![("cookie", ambas.clone()), ("x-sesion-id", sid.clone())]).await;
        assert_eq!((s, v["email"].as_str()), (StatusCode::OK, Some(email)), "{v}");
    }
    assert_eq!(
        yo(vec![("cookie", cookie_beto.clone()), ("x-sesion-id", sid_ana.clone())]).await.0,
        StatusCode::UNAUTHORIZED
    );
    // El token de Beto con el nombre de la cookie de Ana no es la sesión de Ana.
    let (nombre_ana, _) = cookie_ana.split_once('=').unwrap();
    let cruzada = format!("{nombre_ana}={}", cookie_beto.split_once('=').unwrap().1);
    assert_eq!(yo(vec![("cookie", cruzada), ("x-sesion-id", sid_ana.clone())]).await.0, StatusCode::UNAUTHORIZED);

    // Cerrar la sesión borra la cookie y la termina en el servidor.
    let sesion_ana = [("cookie", cookie_ana.as_str()), ("x-sesion-id", sid_ana.as_str())];
    let (s, h, _) = llamar(&app, "POST", "/auth/logout", &sesion_ana, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let borrada = set_cookie(&h);
    assert!(borrada.starts_with(&format!("{nombre_ana}=;")) && borrada.contains("Max-Age=0"), "{borrada}");
    let (s, _, _) = llamar(&app, "GET", "/yo", &sesion_ana, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrations = "../migrations")]
async fn las_cookies_viejas_no_se_acumulan(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let app = routes::router(AppState::nuevo(pool.clone(), cfg.clone()));
    cliente(&pool, &cfg, "Ana").await;
    let viejas: Vec<String> = (0..6).map(|_| format!("sc_sesion_{}", Uuid::new_v4().simple())).collect();
    let mut enviadas: Vec<String> = viejas.iter().map(|n| format!("{n}=x")).collect();
    // Un nombre que no es de una sesión nunca se devuelve en una cabecera.
    enviadas.insert(0, "sc_sesion_otra=1".into());
    let cuerpo = json!({ "email": "ana@example.mx", "password": PASSWORD_CLIENTE });
    let cabeceras = [("origin", ORIGEN), ("cookie", &enviadas.join("; "))];
    let (s, h, v) = llamar(&app, "POST", "/auth/login", &cabeceras, Some(cuerpo)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let puestas: Vec<&str> = h.get_all("set-cookie").iter().map(|c| c.to_str().unwrap()).collect();
    assert_eq!(puestas.len(), 3, "la nueva y dos borradas: {puestas:?}");
    assert!(puestas[0].contains("=ey"));
    for (borrada, vieja) in puestas[1..].iter().zip(&viejas) {
        assert!(borrada.starts_with(&format!("{vieja}=;")) && borrada.contains("Max-Age=0"), "{borrada}");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn con_https_la_cookie_es_host_y_secure(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    cfg.frontend_origin = "https://boveda.example.mx".into();
    let app = routes::router(AppState::nuevo(pool.clone(), cfg.clone()));
    cliente(&pool, &cfg, "Ana").await;
    let (h, v) = login(&app, "ana@example.mx").await;
    let galleta = set_cookie(&h);
    assert!(galleta.starts_with("__Host-sc_sesion_"), "{galleta}");
    assert!(galleta.split("; ").any(|a| a == "Secure"), "{galleta}");
    let sid = v["sesion_id"].as_str().unwrap();
    let completa = par(galleta);
    let (s, _, _) = llamar(&app, "GET", "/yo", &[("cookie", &completa), ("x-sesion-id", sid)], None).await;
    assert_eq!(s, StatusCode::OK);
    // Una cookie sin el prefijo (la que podría plantar un subdominio) no cuenta.
    let sin_prefijo = completa.trim_start_matches("__Host-").to_owned();
    let (s, _, _) = llamar(&app, "GET", "/yo", &[("cookie", &sin_prefijo), ("x-sesion-id", sid)], None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrations = "../migrations")]
async fn cors_admite_la_cookie_solo_del_frontend(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let app = routes::router(AppState::nuevo(pool, cfg));
    let previa = |origen: &'static str| {
        let app = app.clone();
        async move {
            let c = [
                ("origin", origen),
                ("access-control-request-method", "POST"),
                ("access-control-request-headers", "x-sesion-id,content-type"),
            ];
            llamar(&app, "OPTIONS", "/wealth/withdraw", &c, None).await.1
        }
    };
    let h = previa(ORIGEN).await;
    assert_eq!(h["access-control-allow-origin"], ORIGEN);
    assert_eq!(h["access-control-allow-credentials"], "true");
    assert!(h["access-control-allow-headers"].to_str().unwrap().contains("x-sesion-id"));
    // A otro sitio nunca se le contesta su propio origen: el navegador no manda la petición.
    let h = previa("https://otro-sitio.example").await;
    assert_ne!(h.get("access-control-allow-origin").map(|v| v.as_bytes()), Some(&b"https://otro-sitio.example"[..]));
}
