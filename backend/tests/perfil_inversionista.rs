//! El perfil de inversionista (roadmap 19, migración 0029,
//! `kyc::perfil_inversionista`) por la API: responder el cuestionario, el
//! puntaje y el perfil que calcula la base de datos (y que el backend calcula
//! igual, en las 1 024 combinaciones), las versiones encadenadas, la bitácora
//! de seguridad y el centro de notificaciones, la guía por clase de activo,
//! los rechazos, el aislamiento y una cadena alterada por fuera. Las reglas de
//! la base de datos están en tests/db/0029_perfil_inversionista_actividad.sql.

mod comun;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use comun::*;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use synthetic_capital::{
    kyc::perfil_inversionista::{
        evaluar, Experiencia, Horizonte, Liquidez, Objetivo, PerfilRiesgo, Respuestas, Tolerancia,
    },
    ledger::hash::GENESIS,
    models::kyc::RolUsuario,
    routes, AppState,
};
use tower::ServiceExt;
use uuid::Uuid;

const RUTA: &str = "/api/v1/kyc/investor-profile";
const MAC: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) \
                   Chrome/126.0.0.0 Safari/537.36";

struct Api {
    app: Router,
    estado: AppState,
}

impl Api {
    async fn nueva(pool: &PgPool) -> Self {
        let mut cfg = preparar(pool).await;
        cfg.http.proxy_confiable = true;
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado }
    }

    /// Como el navegador: con su User-Agent y su IP (detrás del proxy).
    async fn pedir(&self, metodo: &str, ruta: &str, token: Option<&str>, cuerpo: Option<Value>) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .method(metodo)
            .uri(ruta)
            .header("user-agent", MAC)
            .header("x-forwarded-for", "203.0.113.7")
            .extension(desde_proxy());
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let body = match cuerpo {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = self.app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or_default() })
    }

    async fn token(&self, cliente_id: Uuid) -> String {
        token_de(&self.estado, cliente_id, RolUsuario::Cliente, false).await
    }

    async fn perfil(&self, token: &str) -> Value {
        let (s, v) = self.pedir("GET", RUTA, Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn responder(&self, token: &str, respuestas: Value) -> (StatusCode, Value) {
        self.pedir("POST", RUTA, Some(token), Some(respuestas)).await
    }
}

fn moderado() -> Value {
    json!({ "horizon": "THREE_TO_FIVE_YEARS", "objective": "BALANCED", "liquidity": "LESS_THAN_HALF",
            "experience": "BASIC", "drawdown": "SELL_SOME" })
}

fn crecimiento() -> Value {
    json!({ "horizon": "MORE_THAN_FIVE_YEARS", "objective": "GROWTH", "liquidity": "NONE",
            "experience": "ADVANCED", "drawdown": "BUY_MORE" })
}

fn sha256(texto: &str) -> String {
    hex::encode(Sha256::digest(texto.as_bytes()))
}

fn error(v: &Value) -> &str {
    v["error"]["codigo"].as_str().unwrap_or_default()
}

/// `asset_class:suitability:tickers` de la guía.
fn guia(v: &Value) -> Vec<String> {
    v["guidance"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| {
            let tickers: Vec<&str> = g["tickers"].as_array().unwrap().iter().map(|t| t.as_str().unwrap()).collect();
            format!(
                "{}:{}:{}",
                g["asset_class"].as_str().unwrap(),
                g["suitability"].as_str().unwrap(),
                tickers.join(",")
            )
        })
        .collect()
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_perfil_todavia(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let v = api.perfil(&token).await;
    assert_eq!(v["client_id"], json!(ana.cliente.id));
    assert_eq!((&v["methodology"], &v["max_score"]), (&json!("SC-PERFIL-v1"), &json!(15)));
    assert_eq!((&v["can_submit"], &v["current"], &v["versions"]), (&json!(true), &Value::Null, &json!(0)));
    assert_eq!((&v["history"], &v["guidance"], &v["chain_verified"]), (&json!([]), &json!([]), &json!(true)));
}

#[sqlx::test(migrations = "../migrations")]
async fn responder_crea_una_version_con_su_puntaje_y_su_cadena(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let (s, v) = api.responder(&token, moderado()).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let actual = &v["current"];
    assert_eq!(actual["version"], 1);
    assert_eq!(actual["answers"], moderado(), "las respuestas vuelven en el contrato en inglés");
    // 2 + 2 + 2 + 1 + 1 = 8.
    assert_eq!((&actual["score"], &actual["risk_profile"]), (&json!(8), &json!("MODERATE")));
    assert_eq!(actual["methodology"], "SC-PERFIL-v1");
    assert_eq!((&actual["device"], &actual["ip"]), (&json!("Chrome on macOS"), &json!("203.0.113.7")));
    let sesion: Uuid =
        sqlx::query_scalar("SELECT sesion_id FROM kyc.perfiles_inversionista WHERE cliente_id = $1 AND version = 1")
            .bind(ana.cliente.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(actual["session_id"], json!(sesion), "la sesión del token que respondió");
    assert_eq!(actual["previous_hash"], GENESIS);
    assert_eq!((&v["versions"], &v["chain_verified"]), (&json!(1), &json!(true)));
    assert_eq!(v["history"].as_array().unwrap().len(), 1);

    // El hash es el SHA-256 del payload de la base de datos, que es el mismo
    // que arma el backend (y el navegador) con los campos de la respuesta.
    let payload: String = sqlx::query_scalar(
        "SELECT kyc.payload_perfil(p) FROM kyc.perfiles_inversionista p WHERE cliente_id = $1 AND version = 1",
    )
    .bind(ana.cliente.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(actual["hash"], json!(sha256(&payload)));
    let micros = actual["created_at_micros"].as_str().unwrap();
    assert_eq!(
        payload,
        format!(
            "12:SC-PERFIL-v1|36:{c}|1:1|{l}:{micros}|8:DE_3_A_5|10:EQUILIBRIO|17:MENOS_DE_LA_MITAD|6:BASICA\
             |12:VENDER_PARTE|1:8|8:MODERADO|12:SC-PERFIL-v1|36:{sesion}|11:203.0.113.7|15:Chrome on macOS|64:{g}",
            c = ana.cliente.id,
            l = micros.len(),
            g = GENESIS
        )
    );

    // La guía de un perfil moderado: la renta variable, solo en parte.
    assert_eq!(
        guia(&v),
        [
            "FIXED_INCOME:SUITABLE:CETES28,SCT28",
            "FIXED_TERM:SUITABLE:",
            "COMMODITIES:SUITABLE:AGT1,AUG1",
            "EQUITIES:LIMITED:STSLA"
        ]
    );

    // En la bitácora de seguridad, con la versión y la sesión que respondió.
    let (s, eventos) = api.pedir("GET", "/api/v1/auth/security/events", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK);
    let perfil: Vec<(&str, bool)> = eventos["eventos"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["evento"] == "PERFIL_INVERSIONISTA_ACTUALIZADO")
        .map(|e| (e["detalle"].as_str().unwrap(), e["sesion_actual"].as_bool().unwrap()))
        .collect();
    assert_eq!(perfil, [("1", true)], "{eventos}");

    // Y en el centro de notificaciones, entre los cambios de la cuenta.
    let (s, avisos) = api.pedir("GET", "/api/v1/wealth/notifications?category=SECURITY", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK);
    let aviso = avisos["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["kind"] == "INVESTOR_PROFILE_UPDATED")
        .unwrap_or_else(|| panic!("sin aviso del perfil: {avisos}"));
    assert_eq!(
        (&aviso["count"], &aviso["name"], &aviso["read"]),
        (&json!(1), &json!("Chrome on macOS"), &json!(false))
    );
}

#[sqlx::test(migrations = "../migrations")]
async fn las_mismas_respuestas_no_crean_otra_version(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let (s, primera) = api.responder(&token, moderado()).await;
    assert_eq!(s, StatusCode::CREATED, "{primera}");
    // Las mismas (en otro orden): 200 y la misma versión.
    let (s, igual) = api
        .responder(
            &token,
            json!({ "drawdown": "SELL_SOME", "experience": "BASIC", "liquidity": "LESS_THAN_HALF",
                    "objective": "BALANCED", "horizon": "THREE_TO_FIVE_YEARS" }),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{igual}");
    assert_eq!((&igual["versions"], &igual["current"]["hash"]), (&json!(1), &primera["current"]["hash"]));

    // Otras: la versión 2, encadenada a la 1.
    let (s, v) = api.responder(&token, crecimiento()).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!((&v["current"]["version"], &v["current"]["score"]), (&json!(2), &json!(15)));
    assert_eq!(v["current"]["risk_profile"], "GROWTH");
    assert_eq!(v["current"]["previous_hash"], primera["current"]["hash"]);
    let versiones: Vec<i64> = v["history"].as_array().unwrap().iter().map(|h| h["version"].as_i64().unwrap()).collect();
    assert_eq!(versiones, [2, 1], "la más reciente primero");
    assert_eq!(v["chain_verified"], true);
    assert!(guia(&v).iter().all(|g| g.contains(":SUITABLE:")), "un perfil de crecimiento admite todo: {v}");
    let eventos: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM kyc.eventos_autenticacion WHERE cliente_id = $1 AND evento = 'PERFIL_INVERSIONISTA_ACTUALIZADO'",
    )
    .bind(ana.cliente.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(eventos, 2, "un evento por versión, ninguno por la respuesta repetida");
}

#[sqlx::test(migrations = "../migrations")]
async fn los_topes_mandan_sobre_el_puntaje(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    // 12 puntos, pero el dinero es para dentro de un año: CONSERVATIVE.
    let mut corto = crecimiento();
    corto["horizon"] = json!("LESS_THAN_1_YEAR");
    let (s, v) = api.responder(&token, corto).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!((&v["current"]["score"], &v["current"]["risk_profile"]), (&json!(12), &json!("CONSERVATIVE")));
    assert_eq!(
        guia(&v),
        [
            "FIXED_INCOME:SUITABLE:CETES28,SCT28",
            "FIXED_TERM:LIMITED:",
            "COMMODITIES:LIMITED:AGT1,AUG1",
            "EQUITIES:NOT_SUITABLE:STSLA"
        ]
    );

    // 13 puntos sin experiencia: a lo más MODERATE.
    let mut novato = crecimiento();
    novato["experience"] = json!("NONE");
    novato["objective"] = json!("BALANCED");
    let (s, v) = api.responder(&token, novato).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!((&v["current"]["score"], &v["current"]["risk_profile"]), (&json!(11), &json!("MODERATE")));
}

#[sqlx::test(migrations = "../migrations")]
async fn el_backend_y_la_base_de_datos_califican_igual_las_1024_combinaciones(pool: PgPool) {
    let filas: Vec<(String, String, String, String, String, i16, String)> = sqlx::query_as(
        "SELECT h, o, l, e, t, kyc.puntaje_perfil(r), kyc.nivel_perfil(r) FROM ( \
             SELECT h, o, l, e, t, jsonb_build_object('horizonte', h, 'objetivo', o, 'liquidez', l, \
                                                      'experiencia', e, 'tolerancia', t) AS r \
               FROM unnest(kyc.opciones_perfil('horizonte')) h, unnest(kyc.opciones_perfil('objetivo')) o, \
                    unnest(kyc.opciones_perfil('liquidez')) l, unnest(kyc.opciones_perfil('experiencia')) e, \
                    unnest(kyc.opciones_perfil('tolerancia')) t) c",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(filas.len(), 1024);
    for (h, o, l, e, t, puntaje, nivel) in filas {
        let r = Respuestas {
            horizon: Horizonte::desde_bd(&h).unwrap(),
            objective: Objetivo::desde_bd(&o).unwrap(),
            liquidity: Liquidez::desde_bd(&l).unwrap(),
            experience: Experiencia::desde_bd(&e).unwrap(),
            drawdown: Tolerancia::desde_bd(&t).unwrap(),
        };
        assert_eq!(evaluar(&r), (puntaje, PerfilRiesgo::desde_bd(&nivel).unwrap()), "{r:?}");
    }
    // Las opciones de cada pregunta son las de la base de datos, en el mismo orden.
    let opciones: Vec<String> =
        sqlx::query_scalar("SELECT unnest(kyc.opciones_perfil('tolerancia'))").fetch_all(&pool).await.unwrap();
    assert_eq!(opciones, Tolerancia::TODAS.iter().map(|o| o.codigo_bd()).collect::<Vec<_>>());
}

#[sqlx::test(migrations = "../migrations")]
async fn lo_que_se_rechaza(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    // Faltan respuestas, sobra un campo, el código interno o una opción que no existe: 400.
    let mut falta = moderado();
    falta.as_object_mut().unwrap().remove("drawdown");
    let mut sobra = moderado();
    sobra["score"] = json!(15);
    let mut interna = moderado();
    interna["horizon"] = json!("DE_3_A_5");
    let mut inventada = moderado();
    inventada["liquidity"] = json!("SOME");
    for cuerpo in [falta, sobra.clone(), interna, inventada, json!([]), json!({})] {
        let (s, v) = api.responder(&token, cuerpo.clone()).await;
        assert_eq!((s, error(&v)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{cuerpo}: {v}");
    }
    let (_, v) = api.responder(&token, sobra).await;
    assert!(v["error"]["mensaje"].as_str().unwrap().contains("unknown field `score`"), "{v}");
    assert_eq!(api.perfil(&token).await["versions"], 0, "nada se guardó");

    // Sin identidad verificada: lee (sin poder responder) y no responde.
    let beto = cliente_sin_kyc(&pool, &api.estado.config, "Beto").await;
    let token_beto = api.token(beto.cliente.id).await;
    assert_eq!(api.perfil(&token_beto).await["can_submit"], false);
    let (s, v) = api.responder(&token_beto, moderado()).await;
    assert_eq!((s, error(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "KYC_NO_VERIFICADO"), "{v}");

    // El personal interno no tiene perfil de inversionista; sin sesión, nadie.
    let (operador, _) = oficial(&pool, "Olga").await;
    activar_mfa(&api.estado, operador).await;
    let token_operador = token_de(&api.estado, operador, RolUsuario::Cumplimiento, true).await;
    for (metodo, cuerpo) in [("GET", None), ("POST", Some(moderado()))] {
        let (s, v) = api.pedir(metodo, RUTA, Some(&token_operador), cuerpo.clone()).await;
        assert_eq!((s, error(&v)), (StatusCode::FORBIDDEN, "PROHIBIDO"), "{metodo}: {v}");
        let (s, _) = api.pedir(metodo, RUTA, None, cuerpo).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{metodo}");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn cada_cliente_ve_solo_su_perfil(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let beto = cliente(&pool, &api.estado.config, "Beto").await;
    let (token_ana, token_beto) = (api.token(ana.cliente.id).await, api.token(beto.cliente.id).await);

    let (s, _) = api.responder(&token_ana, moderado()).await;
    assert_eq!(s, StatusCode::CREATED);
    let v = api.perfil(&token_beto).await;
    assert_eq!((&v["versions"], &v["current"], &v["client_id"]), (&json!(0), &Value::Null, &json!(beto.cliente.id)));
    // Su primera versión empieza su propia cadena.
    let (s, v) = api.responder(&token_beto, moderado()).await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!((&v["current"]["version"], &v["current"]["previous_hash"]), (&json!(1), &json!(GENESIS)));
}

#[sqlx::test(migrations = "../migrations")]
async fn una_alteracion_por_fuera_rompe_la_cadena(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let ana = cliente(&pool, &api.estado.config, "Ana").await;
    let token = api.token(ana.cliente.id).await;
    api.responder(&token, moderado()).await;
    api.responder(&token, crecimiento()).await;
    assert_eq!(api.perfil(&token).await["chain_verified"], true);

    // El dueño del esquema cambia el dispositivo de la versión 1 (con el disparador apagado).
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("ALTER TABLE kyc.perfiles_inversionista DISABLE TRIGGER trg_perfil_inmutable")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE kyc.perfiles_inversionista SET dispositivo = 'Otro' WHERE cliente_id = $1 AND version = 1")
        .bind(ana.cliente.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("ALTER TABLE kyc.perfiles_inversionista ENABLE TRIGGER trg_perfil_inmutable")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let v = api.perfil(&token).await;
    assert_eq!(v["chain_verified"], false, "el backend recalcula la cadena: {v}");
    assert_eq!(v["current"]["version"], 2, "el perfil se sigue mostrando");
}

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_congelado_responde_como_cualquiera(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    congelar_por_estructuracion(&pool, &cfg, ana.cuenta_ifpe.id).await;
    assert!(congelamiento_activo(&pool, ana.cliente.id).await.is_some());
    let token = api.token(ana.cliente.id).await;

    let (s, v) = api.responder(&token, moderado()).await;
    assert_eq!(s, StatusCode::CREATED, "el perfil no mueve dinero: {v}");
    let texto = api.perfil(&token).await.to_string().to_lowercase();
    for palabra in ["aml", "pld", "alerta", "cumplimiento", "uif", "sospech", "congel", "preventiv", "retenid"] {
        assert!(!texto.contains(palabra), "el perfil dice «{palabra}»: {texto}");
    }
}
