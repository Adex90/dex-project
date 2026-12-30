//! Límite de peticiones por IP (`routes/limites.rs`), encendido y con cuotas
//! chicas: cada petición lleva la IP de la conexión como la pone el servidor
//! (`ConnectInfo`).

mod comun;

use std::net::SocketAddr;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use comun::*;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    config::{Cuota, LimitesHttp, LimitesPorIp, UrlRedis},
    routes::{
        self,
        limites::{self, AlmacenLimites, Decision, Grupo, Limitadores},
    },
    AppState,
};
use tower::ServiceExt;

/// Ráfagas distintas por grupo, para saber qué cuota cortó.
fn cuotas() -> LimitesPorIp {
    LimitesPorIp {
        activo: true,
        auth: Cuota { por_minuto: 1, rafaga: 2 },
        kyc: Cuota { por_minuto: 1, rafaga: 1 },
        api: Cuota { por_minuto: 1, rafaga: 3 },
        webhook: Cuota { por_minuto: 1, rafaga: 4 },
    }
}

async fn app(pool: &PgPool, proxy_confiable: bool, por_ip: LimitesPorIp) -> Router {
    let mut cfg = preparar(pool).await;
    cfg.http.proxy_confiable = proxy_confiable;
    cfg.http.por_ip = por_ip;
    routes::router(AppState::nuevo(pool.clone(), cfg))
}

struct Respuesta {
    status: StatusCode,
    reintentar: Option<u64>,
    cuerpo: Value,
}

async fn pedir(
    app: &Router,
    metodo: &str,
    ruta: &str,
    desde: &str,
    xff: Option<&str>,
    cuerpo: Option<Value>,
) -> Respuesta {
    let mut req = Request::builder().method(metodo).uri(ruta);
    if let Some(x) = xff {
        req = req.header("x-forwarded-for", x);
    }
    let body = match cuerpo {
        Some(v) => {
            req = req.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let mut req = req.body(body).unwrap();
    req.extensions_mut().insert(ConnectInfo(desde.parse::<SocketAddr>().unwrap()));
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let reintentar = resp.headers().get("retry-after").map(|v| v.to_str().unwrap().parse().unwrap());
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    Respuesta { status, reintentar, cuerpo: serde_json::from_slice(&bytes).unwrap_or(Value::Null) }
}

async fn login(app: &Router, desde: &str, xff: Option<&str>) -> Respuesta {
    let cuerpo = json!({ "email": "nadie@example.mx", "password": "incorrecta-0123456789" });
    pedir(app, "POST", "/api/v1/auth/login", desde, xff, Some(cuerpo)).await
}

fn limitada(r: &Respuesta) {
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS, "{}", r.cuerpo);
    assert_eq!(r.cuerpo["error"]["codigo"], "REINTENTAR", "{}", r.cuerpo);
    assert!(r.reintentar.is_some_and(|s| s >= 1), "sin Retry-After");
}

fn atendida(r: &Respuesta) {
    assert_ne!(r.status, StatusCode::TOO_MANY_REQUESTS, "{}", r.cuerpo);
}

#[sqlx::test(migrations = "../migrations")]
async fn el_inicio_de_sesion_se_limita_por_ip(pool: PgPool) {
    let app = app(&pool, false, cuotas()).await;
    for _ in 0..2 {
        let r = login(&app, "203.0.113.7:40000", None).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{}", r.cuerpo);
    }
    limitada(&login(&app, "203.0.113.7:40001", None).await);
    // Otra IP tiene su propia cuenta.
    let r = login(&app, "198.51.100.9:40000", None).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{}", r.cuerpo);
}

#[sqlx::test(migrations = "../migrations")]
async fn detras_del_proxy_cuenta_la_ip_que_agrega_el_proxy(pool: PgPool) {
    let app = app(&pool, true, cuotas()).await;
    let proxy = "10.0.1.20:51000";
    // El cliente escribe lo que quiera antes; el proxy agrega la IP real al final.
    atendida(&login(&app, proxy, Some("1.1.1.1, 203.0.113.7")).await);
    atendida(&login(&app, proxy, Some("8.8.8.8, 203.0.113.7")).await);
    limitada(&login(&app, proxy, Some("9.9.9.9, 203.0.113.7")).await);
    // Otro cliente detrás del mismo proxy no comparte la cuenta.
    atendida(&login(&app, proxy, Some("203.0.113.7, 198.51.100.9")).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_proxy_confiable_la_cabecera_no_cuenta(pool: PgPool) {
    let app = app(&pool, false, cuotas()).await;
    atendida(&login(&app, "203.0.113.7:40000", Some("198.51.100.1")).await);
    atendida(&login(&app, "203.0.113.7:40000", Some("198.51.100.2")).await);
    // Rotar X-Forwarded-For no da una cuenta nueva: cuenta la conexión.
    limitada(&login(&app, "203.0.113.7:40000", Some("198.51.100.3")).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn ipv6_cuenta_por_su_64(pool: PgPool) {
    let app = app(&pool, false, cuotas()).await;
    atendida(&login(&app, "[2001:db8:1:2::1]:40000", None).await);
    atendida(&login(&app, "[2001:db8:1:2:ffff::9]:40000", None).await);
    limitada(&login(&app, "[2001:db8:1:2:abcd::1]:40000", None).await);
    atendida(&login(&app, "[2001:db8:1:3::1]:40000", None).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn la_verificacion_kyc_se_limita_antes_de_autenticar(pool: PgPool) {
    let app = app(&pool, false, cuotas()).await;
    let r = pedir(&app, "POST", "/api/v1/kyc/verificar", "203.0.113.7:40000", None, Some(json!({}))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{}", r.cuerpo);
    limitada(&pedir(&app, "POST", "/api/v1/kyc/verificar", "203.0.113.7:40000", None, Some(json!({}))).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn los_webhooks_tienen_su_propio_limite(pool: PgPool) {
    let app = app(&pool, false, cuotas()).await;
    let ip = "203.0.113.7:40000";
    for _ in 0..3 {
        atendida(&pedir(&app, "GET", "/api/v1/reserva/estado", ip, None, None).await);
    }
    limitada(&pedir(&app, "GET", "/api/v1/reserva/estado", ip, None, None).await);
    // La cuota general está agotada, pero los webhooks no cuentan en ella:
    // la firma inválida llega al handler (401), hasta su propia ráfaga.
    for _ in 0..4 {
        let r = pedir(&app, "POST", "/api/v1/spei/webhook/estado", ip, None, Some(json!({}))).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{}", r.cuerpo);
    }
    limitada(&pedir(&app, "POST", "/api/v1/spei/webhook/estado", ip, None, Some(json!({}))).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn las_sondas_de_salud_no_se_limitan(pool: PgPool) {
    let app = app(&pool, false, cuotas()).await;
    for _ in 0..10 {
        let r = pedir(&app, "GET", "/salud", "203.0.113.7:40000", None, None).await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.cuerpo);
        let r = pedir(&app, "GET", "/vivo", "203.0.113.7:40000", None, None).await;
        assert_eq!(r.status, StatusCode::OK, "{}", r.cuerpo);
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn apagados_no_limitan(pool: PgPool) {
    let app = app(&pool, false, LimitesPorIp { activo: false, ..cuotas() }).await;
    for _ in 0..6 {
        let r = login(&app, "203.0.113.7:40000", None).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{}", r.cuerpo);
    }
}

/// Aun con proxy confiable, quien llega sin pasar por él no elige su IP.
#[sqlx::test(migrations = "../migrations")]
async fn la_cabecera_solo_cuenta_si_la_conexion_viene_del_proxy(pool: PgPool) {
    let app = app(&pool, true, cuotas()).await;
    let directo = "203.0.113.7:40000";
    atendida(&login(&app, directo, Some("198.51.100.1")).await);
    atendida(&login(&app, directo, Some("198.51.100.2")).await);
    limitada(&login(&app, directo, Some("198.51.100.3")).await);
    // Ni agota la cuenta de otro escribiendo su IP.
    atendida(&login(&app, "10.0.1.20:51000", Some("198.51.100.3")).await);
    // La del proxy, sin una IP legible en la cabecera: cuenta la conexión.
    for basura in ["", "no-es-una-ip", "1.2.3.4, unknown"] {
        let r = login(&app, "10.0.1.99:51000", Some(basura)).await;
        assert!(r.status == StatusCode::UNAUTHORIZED || r.status == StatusCode::TOO_MANY_REQUESTS);
    }
    limitada(&login(&app, "10.0.1.99:51000", None).await);
}

#[sqlx::test(migrations = "../migrations")]
async fn las_redes_del_proxy_se_pueden_acotar(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    cfg.http.proxy_confiable = true;
    cfg.http.proxy_redes = vec!["10.0.1.0/24".parse().unwrap()];
    cfg.http.por_ip = cuotas();
    let app = routes::router(AppState::nuevo(pool.clone(), cfg));
    for i in 0..4 {
        atendida(&login(&app, "10.0.1.20:51000", Some(&format!("198.51.100.{i}"))).await);
    }
    // Otra máquina de la red interna que no es el proxy.
    atendida(&login(&app, "10.0.2.20:51000", Some("198.51.100.20")).await);
    atendida(&login(&app, "10.0.2.20:51000", Some("198.51.100.21")).await);
    limitada(&login(&app, "10.0.2.20:51000", Some("198.51.100.22")).await);
}

/// Un almacén que comparten dos procesos, como lo haría uno en Redis.
#[derive(Default)]
struct Compartido(std::sync::Mutex<std::collections::HashMap<(Grupo, std::net::IpAddr), u32>>);

impl AlmacenLimites for Compartido {
    fn contar(
        &self,
        grupo: Grupo,
        clave: std::net::IpAddr,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Decision> + Send + '_>> {
        Box::pin(async move {
            let mut cuentas = self.0.lock().unwrap();
            let n = cuentas.entry((grupo, clave)).or_default();
            *n += 1;
            if *n <= 2 {
                Decision::Permitida
            } else {
                Decision::Rechazada { espera: std::time::Duration::from_millis(1_200) }
            }
        })
    }
}

#[tokio::test]
async fn con_un_almacen_compartido_dos_procesos_reparten_una_cuota() {
    let http = LimitesHttp { por_ip: cuotas(), ..LimitesHttp::default() };
    let almacen = std::sync::Arc::new(Compartido::default());
    let proceso = || {
        let limites = Limitadores::con_almacen(&http, almacen.clone());
        limites::aplicar(Router::new().route("/x", axum::routing::get(|| async { "ok" })), &limites.auth)
    };
    let (a, b) = (proceso(), proceso());
    let ip = "203.0.113.7:40000";
    assert_eq!(pedir(&a, "GET", "/x", ip, None, None).await.status, StatusCode::OK);
    assert_eq!(pedir(&b, "GET", "/x", ip, None, None).await.status, StatusCode::OK);
    let r = pedir(&a, "GET", "/x", ip, None, None).await;
    limitada(&r);
    assert_eq!(r.reintentar, Some(2), "1.2 s, hacia arriba");
}

// ---------------------------------------------------------------------------
// El almacén compartido de verdad: Redis (o Valkey).
// ---------------------------------------------------------------------------

/// Un Redis para la prueba: el de `REDIS_URL_PRUEBAS` (CI), o uno que se
/// levanta aquí si hay `redis-server`. Sin ninguno, la prueba se salta, salvo en CI.
struct Redis {
    url: String,
    proceso: Option<std::process::Child>,
}

impl Drop for Redis {
    fn drop(&mut self) {
        if let Some(p) = &mut self.proceso {
            let _ = p.kill();
            let _ = p.wait();
        }
    }
}

async fn redis_de_pruebas() -> Option<Redis> {
    if let Ok(url) = std::env::var("REDIS_URL_PRUEBAS") {
        return Some(Redis { url, proceso: None });
    }
    assert!(std::env::var_os("CI").is_none(), "en CI, REDIS_URL_PRUEBAS es obligatoria");
    let puerto = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let proceso = std::process::Command::new("redis-server")
        .args(["--port", &puerto.to_string(), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"])
        .stdout(std::process::Stdio::null())
        .spawn();
    let Ok(proceso) = proceso else {
        eprintln!("sin redis-server ni REDIS_URL_PRUEBAS: prueba saltada");
        return None;
    };
    for _ in 0..100 {
        if tokio::net::TcpStream::connect(("127.0.0.1", puerto)).await.is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    Some(Redis { url: format!("redis://127.0.0.1:{puerto}"), proceso: Some(proceso) })
}

/// Un proceso del backend: su propia configuración, y nada en común salvo la URL.
fn proceso_con(url: &str, por_ip: LimitesPorIp) -> Limitadores {
    Limitadores::nuevos(&LimitesHttp {
        por_ip,
        por_ip_redis: Some(UrlRedis::nueva(url).unwrap()),
        ..LimitesHttp::default()
    })
}

fn servicio(limites: &Limitadores) -> Router {
    let ruta = || Router::new().route("/x", axum::routing::get(|| async { "ok" }));
    Router::new()
        .nest("/auth", limites::aplicar(ruta(), &limites.auth))
        .nest("/api", limites::aplicar(ruta(), &limites.api))
}

/// Una IP que ninguna otra corrida contra el mismo Redis usó.
fn ip_nueva() -> String {
    let b: [u8; 3] = rand::random();
    format!("10.{}.{}.{}:40000", b[0], b[1], b[2])
}

#[tokio::test]
async fn dos_instancias_con_el_mismo_redis_reparten_una_sola_cuota() {
    let Some(redis) = redis_de_pruebas().await else { return };
    let (a, b) = (servicio(&proceso_con(&redis.url, cuotas())), servicio(&proceso_con(&redis.url, cuotas())));
    let ip = ip_nueva();
    // auth: ráfaga de 2, una por instancia. La tercera se rechaza en las dos.
    assert_eq!(pedir(&a, "GET", "/auth/x", &ip, None, None).await.status, StatusCode::OK);
    assert_eq!(pedir(&b, "GET", "/auth/x", &ip, None, None).await.status, StatusCode::OK);
    for app in [&a, &b] {
        let r = pedir(app, "GET", "/auth/x", &ip, None, None).await;
        limitada(&r);
        assert!(r.reintentar.is_some_and(|s| (55..=60).contains(&s)), "1 por minuto: {:?}", r.reintentar);
    }
    // Otro grupo y otra IP tienen su propia cuenta.
    assert_eq!(pedir(&a, "GET", "/api/x", &ip, None, None).await.status, StatusCode::OK);
    assert_eq!(pedir(&a, "GET", "/auth/x", &ip_nueva(), None, None).await.status, StatusCode::OK);
    // Una tarea recién reiniciada hereda la cuenta.
    let nueva = servicio(&proceso_con(&redis.url, cuotas()));
    limitada(&pedir(&nueva, "GET", "/auth/x", &ip, None, None).await);
}

#[tokio::test]
async fn a_la_vez_desde_dos_instancias_no_pasa_ni_una_de_mas() {
    let Some(redis) = redis_de_pruebas().await else { return };
    let por_ip = LimitesPorIp { auth: Cuota { por_minuto: 1, rafaga: 20 }, ..cuotas() };
    let (a, b) = (servicio(&proceso_con(&redis.url, por_ip.clone())), servicio(&proceso_con(&redis.url, por_ip)));
    let ip = ip_nueva();
    // La primera de cada una abre su conexión.
    let mut pasaron = 0;
    for app in [&a, &b] {
        pasaron += usize::from(pedir(app, "GET", "/auth/x", &ip, None, None).await.status == StatusCode::OK);
    }
    let mut tareas = tokio::task::JoinSet::new();
    for n in 0..60 {
        let (app, ip) = (if n % 2 == 0 { a.clone() } else { b.clone() }, ip.clone());
        tareas.spawn(async move { pedir(&app, "GET", "/auth/x", &ip, None, None).await.status });
    }
    while let Some(status) = tareas.join_next().await {
        pasaron += usize::from(status.unwrap() == StatusCode::OK);
    }
    assert_eq!(pasaron, 20);
}

#[tokio::test]
async fn la_cuenta_se_recupera_a_su_ritmo_y_caduca() {
    let Some(redis) = redis_de_pruebas().await else { return };
    // Una cada 200 ms.
    let por_ip = LimitesPorIp { auth: Cuota { por_minuto: 300, rafaga: 1 }, ..cuotas() };
    let app = servicio(&proceso_con(&redis.url, por_ip));
    let ip = ip_nueva();
    assert_eq!(pedir(&app, "GET", "/auth/x", &ip, None, None).await.status, StatusCode::OK);
    limitada(&pedir(&app, "GET", "/auth/x", &ip, None, None).await);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let mut conexion =
        redis::Client::open(redis.url.as_str()).unwrap().get_multiplexed_async_connection().await.unwrap();
    let clave = format!("sc:limite:auth:{}", ip.trim_end_matches(":40000"));
    let existe: bool = redis::cmd("EXISTS").arg(&clave).query_async(&mut conexion).await.unwrap();
    assert!(!existe, "Redis no guarda la IP después de su ventana");
    assert_eq!(pedir(&app, "GET", "/auth/x", &ip, None, None).await.status, StatusCode::OK);
}

#[tokio::test]
async fn sin_redis_cada_instancia_sigue_contando_y_no_se_abre_la_puerta() {
    // Un puerto donde nadie escucha, y uno que acepta y nunca contesta.
    let libre = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let mudo = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    for direccion in [libre, mudo.local_addr().unwrap()] {
        let app = servicio(&proceso_con(&format!("redis://{direccion}"), cuotas()));
        let ip = ip_nueva();
        let inicio = std::time::Instant::now();
        for _ in 0..2 {
            assert_eq!(pedir(&app, "GET", "/auth/x", &ip, None, None).await.status, StatusCode::OK);
        }
        for _ in 0..20 {
            limitada(&pedir(&app, "GET", "/auth/x", &ip, None, None).await);
        }
        assert!(inicio.elapsed() < std::time::Duration::from_secs(1), "la espera no se suma en cada petición");
    }
}

#[test]
fn la_url_de_redis_se_revisa_y_nunca_se_imprime() {
    let url = UrlRedis::nueva("rediss://sc:contrasena-secreta@limites.interno:6379").unwrap();
    assert!(!format!("{url:?}").contains("secreta"));
    for mala in ["", "http://x", "redis://", "redis://a b", "rediss://x#insecure", "rediss://x:puerto"] {
        assert!(UrlRedis::nueva(mala).is_err(), "{mala}");
    }
}
