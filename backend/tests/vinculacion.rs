//! Vinculación de cuentas por verificación con el banco (migración 0034,
//! `patrimonio::verificacion`, roadmap 16) por la API: la CLABE con su dígito
//! verificador y de otro banco, el centavo SPEI desde la cuenta operativa
//! (nunca la bóveda del cliente ni el custodio), el titular del CEP contra el
//! nombre del expediente, los reintentos sin un segundo centavo, los máximos,
//! una CLABE de un solo cliente, los webhooks firmados del proveedor, la baja
//! con Step-Up y el cierre fuera de MODO_DEMO. Las reglas de la base de datos
//! están en tests/db/0034_verificacion_clabe.sql; que vincular no delata un
//! congelamiento, en tests/aml.rs.

mod comun;

use std::sync::Arc;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use comun::*;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    bootstrap,
    config::{Config, CLABE_VERIFICACION_DEMO},
    kyc::Registro,
    models::kyc::RolUsuario,
    patrimonio::{
        verificacion::{self, VerificacionClabe, CONCEPTO_VERIFICACION},
        vinculadas::clabe_demo,
    },
    routes,
    spei::{
        clabe, firma, outbound,
        pasarela::{
            Comportamiento, ConsultaOrden, ErrorPasarela, EstadoProveedor, Futuro, OrdenPasarela, Pasarela,
            PasarelaSimulada, Registro as RegistroPasarela, TitularCep, RFC_DEMO_HOMONIMO, TITULAR_DEMO_DISTINTO,
        },
    },
    AppState,
};
use tower::ServiceExt;
use uuid::Uuid;

const VINCULAR: &str = "/api/v1/wealth/linked-accounts/link";
const ESTADO: &str = "/api/v1/spei/webhook/estado";
const CEP: &str = "/api/v1/spei/webhook/cep";

struct Banco {
    pool: PgPool,
    cfg: Config,
    app: Router,
    estado: AppState,
    /// La simulación detrás de la pasarela (la simulada o la de un proveedor real).
    pasarela: Arc<PasarelaSimulada>,
}

/// Hora actual en la Ciudad de México (UTC-6, como `hoy_cdmx`).
fn ahora_cdmx() -> chrono::NaiveTime {
    (chrono::Utc::now() - chrono::Duration::hours(6)).time()
}

async fn banco(pool: &PgPool) -> Banco {
    banco_con(pool, |_| {}).await
}

/// Banco con MODO_DEMO y la pasarela simulada, que conoce la cuenta operativa
/// del centavo. El corte SPEI queda a 12 horas de ahora (como en tests/spei.rs).
async fn banco_con(pool: &PgPool, ajustar: impl FnOnce(&mut Config)) -> Banco {
    let mut cfg = preparar(pool).await;
    cfg.spei.hora_corte = ahora_cdmx() + chrono::Duration::hours(12);
    ajustar(&mut cfg);
    let simulada = Arc::new(simulacion());
    Banco::nuevo(pool, cfg, simulada.clone(), simulada)
}

/// La simulación de STP con la cuenta operativa de MODO_DEMO registrada.
fn simulacion() -> PasarelaSimulada {
    let p = PasarelaSimulada::new(1);
    p.fijar_cuenta_operativa(CLABE_VERIFICACION_DEMO);
    p
}

/// Un proveedor que no es el simulado (como STP en producción): la misma
/// simulación, con su CEP, bajo otro nombre.
struct ProveedorReal(Arc<PasarelaSimulada>);

impl Pasarela for ProveedorReal {
    fn nombre(&self) -> &'static str {
        "stp_pruebas"
    }

    fn registrar<'a>(&'a self, orden: &'a OrdenPasarela) -> Futuro<'a, Result<RegistroPasarela, ErrorPasarela>> {
        self.0.registrar(orden)
    }

    fn consultar<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<EstadoProveedor, ErrorPasarela>> {
        self.0.consultar(consulta)
    }

    fn titular_cep<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<Option<TitularCep>, ErrorPasarela>> {
        self.0.titular_cep(consulta)
    }
}

impl Banco {
    fn nuevo(pool: &PgPool, cfg: Config, pasarela: Arc<dyn Pasarela>, simulacion: Arc<PasarelaSimulada>) -> Self {
        let estado = AppState::con_pasarela(pool.clone(), cfg.clone(), pasarela);
        Self { pool: pool.clone(), app: routes::router(estado.clone()), estado, cfg, pasarela: simulacion }
    }

    /// Token de una sesión real del cliente, ya verificada de nuevo (0022).
    async fn token(&self, cliente_id: Uuid) -> String {
        token_verificado(&self.estado, &self.app, cliente_id).await
    }

    /// Token de una sesión sin la ventana de Step-Up.
    async fn token_sin_ventana(&self, cliente_id: Uuid) -> String {
        token_de(&self.estado, cliente_id, RolUsuario::Cliente, false).await
    }

    fn sid(&self, token: &str) -> Uuid {
        self.estado.jwt.validar(token).unwrap().sid.unwrap()
    }

    async fn vincular(&self, token: &str, clabe: &str) -> (StatusCode, Value) {
        llamar_json(&self.app, "POST", VINCULAR, Some(token), Some(json!({ "clabe": clabe }))).await
    }

    async fn retirar_cuenta(&self, token: &str, id: &Value) -> (StatusCode, Value) {
        let ruta = format!("/api/v1/wealth/linked-accounts/{}/retire", id.as_str().unwrap());
        llamar_json(&self.app, "POST", &ruta, Some(token), None).await
    }

    async fn cuentas(&self, token: &str) -> Value {
        let (s, v) = llamar_json(&self.app, "GET", "/api/v1/wealth/linked-accounts", Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn retiro(&self, token: &str, cuenta: &Value, monto: &str) -> (StatusCode, Value) {
        let cuerpo = json!({ "linked_account_id": cuenta["id"], "amount": monto, "idempotency_key": Uuid::new_v4().to_string() });
        llamar_json(&self.app, "POST", "/api/v1/wealth/withdraw", Some(token), Some(cuerpo)).await
    }

    /// `ciclos` del despachador de verificaciones, sin esperar el intervalo de consulta.
    async fn despachar(&self, ciclos: usize) {
        for _ in 0..ciclos {
            sqlx::query(
                "UPDATE ifpe.verificaciones_clabe SET proximo_intento_en = now() - interval '1 second' \
                  WHERE estado IN ('PENDIENTE_ENVIO', 'ENVIADA')",
            )
            .execute(&self.pool)
            .await
            .unwrap();
            verificacion::despachar(&self.pool, &*self.estado.pasarela, &self.cfg.spei).await.unwrap();
        }
    }

    /// `ciclos` del despachador de órdenes SPEI (los retiros).
    async fn despachar_retiros(&self, ciclos: usize) {
        for _ in 0..ciclos {
            vencer_ordenes(&self.pool).await;
            outbound::despachar(&self.pool, &*self.estado.pasarela, &self.cfg.spei).await.unwrap();
        }
    }

    async fn verificacion(&self, id: &Value) -> VerificacionClabe {
        sqlx::query_as("SELECT * FROM ifpe.verificaciones_clabe WHERE id = $1")
            .bind(uuid_de(id))
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn enviar(&self, ruta: &str, cuerpo: String, firma: Option<String>) -> (StatusCode, Value) {
        let mut req = Request::builder().method("POST").uri(ruta).header("content-type", "application/json");
        if let Some(f) = firma {
            req = req.header(firma::CABECERA, f);
        }
        let resp = self.app.clone().oneshot(req.body(Body::from(cuerpo)).unwrap()).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// Webhook firmado con el secreto vigente y la hora actual.
    async fn webhook(&self, ruta: &str, cuerpo: Value) -> (StatusCode, Value) {
        let cuerpo = cuerpo.to_string();
        let f = firma::firmar(
            self.cfg.spei.webhook_secretos[0].as_bytes(),
            chrono::Utc::now().timestamp(),
            cuerpo.as_bytes(),
        );
        self.enviar(ruta, cuerpo, Some(f)).await
    }
}

/// CLABE válida del banco `banco` (plaza 180) cuyo número de cuenta es `cuenta`:
/// sus últimos cuatro dígitos deciden la regla de demostración del centavo
/// (9999, otro titular; 0000, la cuenta no existe).
fn clabe_de(banco: &str, cuenta: u64) -> String {
    let primeros = format!("{banco}180{cuenta:011}");
    format!("{primeros}{}", clabe::digito_verificador(&primeros).unwrap())
}

fn ultimos4(clabe: &str) -> &str {
    &clabe[14..]
}

fn uuid_de(v: &Value) -> Uuid {
    v.as_str().unwrap_or_else(|| panic!("no es un id: {v}")).parse().unwrap()
}

fn codigo(v: &Value) -> &str {
    v["error"]["codigo"].as_str().unwrap_or_default()
}

/// Cliente con KYC verificado y `monto` en su bóveda.
async fn con_efectivo(b: &Banco, nombre: &str, monto: &str) -> Registro {
    let r = cliente(&b.pool, &b.cfg, nombre).await;
    depositar(&b.pool, &b.cfg, r.cuenta_ifpe.id, monto).await;
    r
}

/// El nombre del expediente en mayúsculas: el titular de sus cuentas vinculadas.
async fn nombre_kyc(pool: &PgPool, cliente: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT upper(concat_ws(' ', nombre, apellido_paterno, apellido_materno)) FROM kyc.clientes WHERE id = $1",
    )
    .bind(cliente)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// El RFC y la CURP del expediente KYC.
async fn rfc_curp_kyc(pool: &PgPool, cliente: Uuid) -> (String, String) {
    let (rfc, curp): (Option<String>, Option<String>) =
        sqlx::query_as("SELECT rfc, curp FROM kyc.clientes WHERE id = $1").bind(cliente).fetch_one(pool).await.unwrap();
    (rfc.expect("el expediente verificado tiene RFC"), curp.expect("el expediente verificado tiene CURP"))
}

/// El RFC de un homónimo nacido el mismo día: otra homoclave.
fn otra_homoclave(rfc: &str) -> String {
    let homoclave = if rfc.ends_with("ZZ9") { "ZZ8" } else { "ZZ9" };
    format!("{}{homoclave}", &rfc[..rfc.len() - 3])
}

/// La CURP de un homónimo nacido el mismo día: el otro sexo.
fn otro_sexo(curp: &str) -> String {
    let sexo = if &curp[10..11] == "H" { "M" } else { "H" };
    format!("{}{sexo}{}", &curp[..10], &curp[11..])
}

async fn contar(pool: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).fetch_one(pool).await.unwrap()
}

type Evento = (String, Option<Uuid>, Option<String>);

/// Los eventos de vinculación del cliente en su bitácora de seguridad, en
/// orden: (evento, sesión, detalle).
async fn eventos(pool: &PgPool, cliente: Uuid) -> Vec<Evento> {
    sqlx::query_as(
        "SELECT evento, sesion_id, detalle FROM kyc.eventos_autenticacion \
          WHERE cliente_id = $1 \
            AND evento IN ('CLABE_VERIFICACION_INICIADA', 'CUENTA_VINCULADA', 'CLABE_VERIFICACION_RECHAZADA', \
                           'CUENTA_VINCULADA_RETIRADA') \
          ORDER BY ocurrido_en, id",
    )
    .bind(cliente)
    .fetch_all(pool)
    .await
    .unwrap()
}

fn evento(nombre: &str, sesion: Option<Uuid>, clabe: &str) -> Evento {
    (nombre.to_owned(), sesion, Some(ultimos4(clabe).to_owned()))
}

// -----------------------------------------------------------------------------
// Pedirla
// -----------------------------------------------------------------------------

/// Solo el cliente con KYC verificado y su ventana de Step-Up abierta, con una
/// CLABE válida (dígito verificador de Banxico) de otro banco. Ningún rechazo
/// escribe nada.
#[sqlx::test(migrations = "../migrations")]
async fn vincular_pide_step_up_y_una_clabe_externa_valida(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = con_efectivo(&b, "Ana", "1000").await;
    let beto = cliente(&pool, &b.cfg, "Beto").await;
    let externa = clabe_de("072", 1);

    // Sin la ventana de Step-Up: 403 antes de leer la CLABE.
    let (s, e) = b.vincular(&b.token_sin_ventana(ana.cliente.id).await, &externa).await;
    assert_eq!((s, codigo(&e)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"), "{e}");
    // Sin sesión, 401; el personal interno no vincula cuentas.
    let (s, _) = llamar_json(&b.app, "POST", VINCULAR, None, Some(json!({ "clabe": externa }))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    activar_mfa(&b.estado, oficial_id).await;
    let token_oficial = token_de(&b.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    let (s, _) = b.vincular(&token_oficial, &externa).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // 18 dígitos con el dígito verificador de Banxico; en el cuerpo, solo `clabe`.
    let token = b.token(ana.cliente.id).await;
    let otro_digito = (externa.as_bytes()[17] - b'0' + 1) % 10;
    for cuerpo in [
        json!({ "clabe": &externa[..17] }),
        json!({ "clabe": format!("{}{otro_digito}", &externa[..17]) }),
        json!({ "clabe": "0721800000000000AB" }),
        json!({ "clabe": 72_180_000_000_000_011u64 }),
        json!({}),
        json!({ "clabe": externa, "holder_name": "Ana Prueba" }),
    ] {
        let (s, e) = llamar_json(&b.app, "POST", VINCULAR, Some(&token), Some(cuerpo.clone())).await;
        assert_eq!((s, codigo(&e)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{cuerpo}: {e}");
    }
    // Una CLABE de Synthetic Capital: la propia, la de otro cliente y la cuenta operativa.
    for propia in [ana.cuenta_ifpe.clabe.as_str(), beto.cuenta_ifpe.clabe.as_str(), CLABE_VERIFICACION_DEMO] {
        let (s, e) = b.vincular(&token, propia).await;
        assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CLABE_PROPIA"), "{propia}: {e}");
    }
    // Sin KYC verificado no se vincula.
    let carla = cliente_sin_kyc(&pool, &b.cfg, "Carla").await;
    let (s, e) = b.vincular(&b.token(carla.cliente.id).await, &externa).await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "KYC_NO_VERIFICADO"), "{e}");

    // Nada se escribió: ni verificaciones ni eventos; el saldo, intacto.
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.verificaciones_clabe").await, 0);
    assert!(eventos(&pool, ana.cliente.id).await.is_empty());
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("1000"));
}

// -----------------------------------------------------------------------------
// El centavo y el CEP
// -----------------------------------------------------------------------------

/// El camino completo: la verificación nace PENDIENTE_ENVIO con la orden del
/// centavo (de la cuenta operativa al cliente, con su nombre del expediente),
/// el despachador lo envía, se liquida, el CEP trae al cliente como titular y
/// la cuenta queda vinculada; el cliente retira a ella. Ni su saldo ni el
/// custodio pagan el centavo.
#[sqlx::test(migrations = "../migrations")]
async fn el_centavo_y_el_cep_vinculan_la_cuenta(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = con_efectivo(&b, "Ana", "1000").await;
    let token = b.token(ana.cliente.id).await;
    let sid = b.sid(&token);
    let externa = clabe_de("072", 1);

    let (s, r) = b.vincular(&token, &externa).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let v = &r["verification"];
    assert_eq!(
        (&v["bank_code"], &v["bank_name"], &v["clabe_last4"], &v["status"]),
        (&json!("072"), &json!("Banorte"), &json!(ultimos4(&externa)), &json!("sending")),
        "{v}"
    );
    assert_eq!((&v["completed_at"], &v["linked_account_id"]), (&Value::Null, &Value::Null), "{v}");
    assert!(chrono::DateTime::parse_from_rfc3339(v["requested_at"].as_str().unwrap()).is_ok(), "{v}");
    assert!(!r.to_string().contains(&externa), "la CLABE completa no sale de la API: {r}");
    // Un doble toque: la misma verificación (200), sin otro centavo.
    let (s, otra) = b.vincular(&token, &externa).await;
    assert_eq!((s, &otra), (StatusCode::OK, &r));
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.verificaciones_clabe").await, 1);

    // La orden del centavo: de la cuenta operativa al cliente, con su nombre
    // del expediente en la forma de SPEI, desde la sesión que la pidió.
    let fila = b.verificacion(&v["id"]).await;
    assert_eq!(
        (fila.estado.as_str(), fila.monto_centavos, fila.proveedor.as_str()),
        ("PENDIENTE_ENVIO", 1, "simulada")
    );
    assert_eq!(
        (fila.ordenante_clabe.as_str(), fila.ordenante_nombre.as_str()),
        (CLABE_VERIFICACION_DEMO, "SYNTHETIC CAPITAL DEMO")
    );
    assert_eq!(
        (fila.beneficiario_nombre.as_str(), fila.concepto.as_str(), fila.clabe.as_str(), fila.sesion_id),
        ("ANA PRUEBA SINTETICA", CONCEPTO_VERIFICACION, externa.as_str(), sid)
    );
    assert_eq!(eventos(&pool, ana.cliente.id).await, [evento("CLABE_VERIFICACION_INICIADA", Some(sid), &externa)]);
    // El cliente la ve con sus máximos. Con historia, no recibe la cuenta de demostración.
    let c = b.cuentas(&token).await;
    assert_eq!((&c["accounts"], &c["verifications"]), (&json!([]), &json!([v])), "{c}");
    assert_eq!(c["limits"], json!({ "max_accounts": 3, "attempts_per_day": 5, "attempts_left": 4 }), "{c}");

    // El despachador envía el centavo...
    b.despachar(1).await;
    let fila = b.verificacion(&v["id"]).await;
    assert_eq!(fila.estado, "ENVIADA");
    assert!(fila.id_proveedor.is_some() && fila.enviada_en.is_some(), "{fila:?}");
    assert_eq!(b.cuentas(&token).await["verifications"][0]["status"], "verifying");
    // ... se liquida y el CEP trae al titular, el cliente: la cuenta queda vinculada.
    b.despachar(1).await;
    let fila = b.verificacion(&v["id"]).await;
    assert_eq!((fila.estado.as_str(), fila.titular_devuelto.as_deref()), ("VERIFICADA", Some("ANA PRUEBA SINTETICA")));
    assert!(fila.liquidada_en.is_some() && fila.verificada_en.is_some(), "{fila:?}");
    assert_eq!(b.pasarela.llamadas_cep(&fila.clave_rastreo), 1);
    let c = b.cuentas(&token).await;
    assert_eq!(c["accounts"].as_array().map(Vec::len), Some(1), "{c}");
    let cuenta = c["accounts"][0].clone();
    assert_eq!(
        (&cuenta["bank_code"], &cuenta["clabe_last4"], &cuenta["holder_name"], &cuenta["source"]),
        (
            &json!("072"),
            &json!(ultimos4(&externa)),
            &json!(nombre_kyc(&pool, ana.cliente.id).await),
            &json!("verified")
        ),
        "{cuenta}"
    );
    let v = &c["verifications"][0];
    assert_eq!((&v["status"], &v["linked_account_id"]), (&json!("verified"), &cuenta["id"]), "{v}");
    assert!(v["completed_at"].is_string(), "{v}");
    assert_eq!(
        eventos(&pool, ana.cliente.id).await,
        [evento("CLABE_VERIFICACION_INICIADA", Some(sid), &externa), evento("CUENTA_VINCULADA", None, &externa)]
    );

    // El centavo salió de la cuenta operativa: ni la bóveda del cliente ni el custodio.
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("1000"));
    assert_eq!((b.pasarela.saldo_operativo(), b.pasarela.saldo_custodio()), (d("-0.01"), d("0")));
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.spei_outbound").await, 0);

    // A la cuenta verificada se retira como a cualquier cuenta vinculada.
    let (s, w) = b.retiro(&token, &cuenta, "250.00").await;
    assert_eq!(s, StatusCode::CREATED, "{w}");
    assert_eq!(w["withdrawal"]["linked_account"], cuenta);
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("750"));
    b.despachar_retiros(2).await;
    let estado: String = sqlx::query_scalar("SELECT estado FROM ifpe.spei_outbound WHERE id = $1")
        .bind(uuid_de(&w["withdrawal"]["id"]))
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(estado, "LIQUIDADA");
    assert_eq!(b.pasarela.saldo_custodio(), d("-250"), "el retiro sí sale del custodio");
    assert_eq!(b.pasarela.saldo_operativo(), d("-0.01"));
    verificar_invariantes(&pool).await;
}

/// El titular del CEP decide: otro titular rechaza la verificación y la
/// cuenta no se vincula; el del cliente, escrito como lo escribe su banco
/// (minúsculas, acentos, signos, espacios de más), la verifica. El cliente
/// nunca ve el nombre que informó el banco.
#[sqlx::test(migrations = "../migrations")]
async fn el_titular_del_cep_decide(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    let sid = b.sid(&token);

    // Demostración: una cuenta que termina en 9999 es de otra persona.
    let ajena = clabe_de("012", 9_999);
    let (s, r) = b.vincular(&token, &ajena).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    b.despachar(2).await;
    let fila = b.verificacion(&r["verification"]["id"]).await;
    assert_eq!(
        (fila.estado.as_str(), fila.titular_devuelto.as_deref()),
        ("RECHAZADA_TITULAR", Some(TITULAR_DEMO_DISTINTO))
    );
    assert!(fila.finalizada_en.is_some() && fila.verificada_en.is_none(), "{fila:?}");
    let c = b.cuentas(&token).await;
    assert_eq!(c["accounts"], json!([]), "{c}");
    let v = &c["verifications"][0];
    assert_eq!(
        (&v["status"], &v["bank_name"], &v["linked_account_id"]),
        (&json!("name_mismatch"), &json!("BBVA México"), &Value::Null),
        "{v}"
    );
    assert!(v["completed_at"].is_string(), "{v}");
    assert!(!c.to_string().to_uppercase().contains("DISTINTO"), "el cliente no ve el nombre del banco: {c}");

    // El banco escribe el nombre a su manera: sigue siendo el cliente.
    let propia = clabe_de("014", 2);
    b.pasarela
        .programar(&propia, Comportamiento::TitularCep { nombre: "  ana   prueba-sintética. ".into(), rfc_curp: None });
    let (s, r) = b.vincular(&token, &propia).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    b.despachar(2).await;
    let fila = b.verificacion(&r["verification"]["id"]).await;
    assert_eq!((fila.estado.as_str(), fila.titular_devuelto.as_deref()), ("VERIFICADA", Some("ana prueba-sintética.")));
    assert_eq!(fila.rfc_curp_devuelto, None, "el banco no informó el RFC: decidió el nombre");
    let c = b.cuentas(&token).await;
    assert_eq!(c["accounts"][0]["clabe_last4"], ultimos4(&propia), "{c}");
    assert_eq!(c["accounts"][0]["bank_name"], "Santander", "{c}");
    // La más reciente primero.
    assert_eq!(
        (&c["verifications"][0]["status"], &c["verifications"][0]["linked_account_id"]),
        (&json!("verified"), &c["accounts"][0]["id"])
    );
    assert_eq!(c["verifications"][1]["status"], "name_mismatch");
    assert!(!c.to_string().contains("sintética."), "{c}");

    assert_eq!(
        eventos(&pool, ana.cliente.id).await,
        [
            evento("CLABE_VERIFICACION_INICIADA", Some(sid), &ajena),
            evento("CLABE_VERIFICACION_RECHAZADA", None, &ajena),
            evento("CLABE_VERIFICACION_INICIADA", Some(sid), &propia),
            evento("CUENTA_VINCULADA", None, &propia),
        ]
    );
}

/// Un centavo que el banco devuelve (la cuenta no existe) o que el proveedor
/// rechaza al registrarlo: la verificación falla, la cuenta no se vincula y
/// el centavo devuelto regresa a la cuenta operativa.
#[sqlx::test(migrations = "../migrations")]
async fn el_centavo_que_no_llega_falla(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;

    // Demostración: una cuenta que termina en 0000 no existe. El centavo se
    // liquida sin CEP (se espera) y en la consulta siguiente aparece devuelto.
    let inexistente = clabe_de("002", 0);
    let (s, r) = b.vincular(&token, &inexistente).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let id = r["verification"]["id"].clone();
    b.despachar(2).await;
    let fila = b.verificacion(&id).await;
    assert_eq!(fila.estado, "ENVIADA");
    assert!(fila.liquidada_en.is_some(), "liquidado, se espera el CEP: {fila:?}");
    assert_eq!(b.pasarela.saldo_operativo(), d("-0.01"));
    assert_eq!(b.cuentas(&token).await["verifications"][0]["status"], "verifying");
    b.despachar(1).await;
    let fila = b.verificacion(&id).await;
    assert_eq!(
        (fila.estado.as_str(), fila.causa_devolucion, fila.titular_devuelto.as_deref()),
        ("FALLIDA", Some(1), None)
    );
    assert!(fila.motivo_falla.as_deref().unwrap_or_default().contains("devolvió"), "{fila:?}");
    assert_eq!(b.pasarela.saldo_operativo(), d("0"), "el centavo devuelto regresó");
    let c = b.cuentas(&token).await;
    assert_eq!((&c["accounts"], &c["verifications"][0]["status"]), (&json!([]), &json!("failed")), "{c}");
    assert!(!c.to_string().contains("devolvió"), "el motivo interno no sale: {c}");

    // El proveedor rechaza el centavo al registrarlo: falla sin salir.
    let rechazada = clabe_de("021", 3);
    b.pasarela.programar(&rechazada, Comportamiento::RechazarAlRegistrar { causa: 2 });
    let (s, r) = b.vincular(&token, &rechazada).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    b.despachar(1).await;
    let fila = b.verificacion(&r["verification"]["id"]).await;
    assert_eq!((fila.estado.as_str(), fila.causa_devolucion, fila.enviada_en), ("FALLIDA", Some(2), None));
    assert_eq!(fila.intentos_envio, 1);
    assert_eq!(
        eventos(&pool, ana.cliente.id).await.iter().filter(|e| e.0 == "CLABE_VERIFICACION_RECHAZADA").count(),
        2
    );
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.cuentas_vinculadas").await, 0);
}

/// Sin el CEP en el plazo (`SPEI_VERIFICACION_ESPERA_HORAS`), o sin poder
/// registrar el centavo en él, la verificación falla.
#[sqlx::test(migrations = "../migrations")]
async fn sin_cep_en_el_plazo_falla(pool: PgPool) {
    let b = banco_con(&pool, |c| c.spei.verificacion_espera_horas = 0).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    let sin_cep = clabe_de("072", 7);
    let sin_conexion = clabe_de("072", 8);
    b.pasarela.programar(&sin_cep, Comportamiento::SinCep { veces: 100 });
    b.pasarela.programar(&sin_conexion, Comportamiento::SinConexionAlRegistrar { veces: 100 });
    let mut ids = Vec::new();
    for clabe in [&sin_cep, &sin_conexion] {
        let (s, r) = b.vincular(&token, clabe).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        ids.push(r["verification"]["id"].clone());
    }
    b.despachar(2).await;
    let f = b.verificacion(&ids[0]).await;
    assert_eq!(f.estado, "FALLIDA", "{f:?}");
    assert!(f.motivo_falla.as_deref().unwrap_or_default().contains("CEP"), "{f:?}");
    assert!(f.liquidada_en.is_some(), "{f:?}");
    let f = b.verificacion(&ids[1]).await;
    assert_eq!((f.estado.as_str(), f.enviada_en), ("FALLIDA", None), "{f:?}");
    assert!(f.motivo_falla.as_deref().unwrap_or_default().contains("proveedor"), "{f:?}");
    assert_eq!(b.cuentas(&token).await["accounts"], json!([]));
}

/// El despachador reintenta sin enviar dos centavos: una respuesta perdida
/// (el proveedor sí lo registró), una conexión rechazada (no lo registró) y
/// un CEP que tarda.
#[sqlx::test(migrations = "../migrations")]
async fn los_reintentos_no_envian_dos_centavos(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    let perdida = clabe_de("072", 11);
    let sin_conexion = clabe_de("072", 12);
    let cep_tardio = clabe_de("072", 13);
    b.pasarela.programar(&perdida, Comportamiento::TiempoAgotadoAlRegistrar { veces: 1, registra: true });
    b.pasarela.programar(&sin_conexion, Comportamiento::SinConexionAlRegistrar { veces: 1 });
    b.pasarela.programar(&cep_tardio, Comportamiento::SinCep { veces: 1 });
    let mut ids = Vec::new();
    for clabe in [&perdida, &sin_conexion, &cep_tardio] {
        let (s, r) = b.vincular(&token, clabe).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        ids.push(r["verification"]["id"].clone());
    }
    b.despachar(2).await;
    for id in &ids {
        assert_ne!(b.verificacion(id).await.estado, "VERIFICADA", "aún no: {id}");
    }
    b.despachar(3).await;
    let mut intentos = Vec::new();
    for id in &ids {
        let f = b.verificacion(id).await;
        assert_eq!(f.estado, "VERIFICADA", "{f:?}");
        intentos.push(f.intentos_envio);
    }
    assert_eq!(intentos, [2, 2, 1]);
    assert_eq!(b.pasarela.max_liquidaciones_por_orden(), 1, "un centavo por verificación");
    assert_eq!(b.pasarela.saldo_operativo(), d("-0.03"));
    assert_eq!(b.cuentas(&token).await["accounts"].as_array().map(Vec::len), Some(3));
}

// -----------------------------------------------------------------------------
// Máximos y CLABEs de otros
// -----------------------------------------------------------------------------

/// A lo más 3 cuentas activas o en verificación y 5 verificaciones en 24
/// horas (de cualquier resultado). Dos toques a la vez con la misma CLABE:
/// una sola verificación.
#[sqlx::test(migrations = "../migrations")]
async fn los_maximos_de_vinculacion(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    // La cuenta de demostración ocupa un lugar.
    assert_eq!(b.cuentas(&token).await["accounts"].as_array().map(Vec::len), Some(1));

    // Dos a la vez con la misma CLABE: una verificación (201 y 200).
    let primera = clabe_de("072", 19_999);
    let (x, y) = tokio::join!(b.vincular(&token, &primera), b.vincular(&token, &primera));
    let mut estados = [x.0, y.0];
    estados.sort();
    assert_eq!(estados, [StatusCode::OK, StatusCode::CREATED], "{} {}", x.1, y.1);
    assert_eq!(x.1["verification"]["id"], y.1["verification"]["id"]);
    let (s, r) = b.vincular(&token, &clabe_de("014", 29_999)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    // La de demostración y dos en verificación: el máximo.
    let (s, e) = b.vincular(&token, &clabe_de("072", 3)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "LIMITE_CUENTAS_VINCULADAS"), "{e}");

    // Las dos terminan con otro titular (9999): liberan su lugar, pero cuentan en el día.
    b.despachar(2).await;
    for clabe in [clabe_de("002", 39_999), clabe_de("021", 49_999)] {
        let (s, r) = b.vincular(&token, &clabe).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
    }
    b.despachar(2).await;
    let quinta = clabe_de("072", 5);
    let (s, r) = b.vincular(&token, &quinta).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let c = b.cuentas(&token).await;
    assert_eq!(c["limits"], json!({ "max_accounts": 3, "attempts_per_day": 5, "attempts_left": 0 }), "{c}");
    // La sexta en 24 horas no, aunque haya lugar; la quinta en curso responde la misma.
    let (s, e) = b.vincular(&token, &clabe_de("072", 6)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "LIMITE_VERIFICACIONES"), "{e}");
    let (s, otra) = b.vincular(&token, &quinta).await;
    assert_eq!((s, &otra), (StatusCode::OK, &r));
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.verificaciones_clabe").await, 5);
    assert_eq!(c["verifications"].as_array().map(Vec::len), Some(5), "{c}");
}

/// Una CLABE es de un solo cliente: la que ya es suya responde 409; la de otro
/// cliente, un rechazo neutro (no se revela de quién es). Si dos clientes la
/// verifican a la vez, la primera en verificarse se queda con ella y la otra
/// falla con el titular del banco como evidencia. Retirada, otro la puede
/// vincular.
#[sqlx::test(migrations = "../migrations")]
async fn una_clabe_es_de_un_solo_cliente(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let beto = cliente(&pool, &b.cfg, "Beto").await;
    let (ta, tb) = (b.token(ana.cliente.id).await, b.token(beto.cliente.id).await);
    let x = clabe_de("072", 31);
    let (s, ra) = b.vincular(&ta, &x).await;
    assert_eq!(s, StatusCode::CREATED, "{ra}");
    // Mientras la de Ana está en curso, la CLABE aún no es de nadie.
    let (s, rb) = b.vincular(&tb, &x).await;
    assert_eq!(s, StatusCode::CREATED, "{rb}");
    b.despachar(2).await;
    let fa = b.verificacion(&ra["verification"]["id"]).await;
    let fb = b.verificacion(&rb["verification"]["id"]).await;
    assert_eq!(fa.estado, "VERIFICADA");
    assert_eq!((fb.estado.as_str(), fb.titular_devuelto.as_deref()), ("FALLIDA", Some("BETO PRUEBA SINTETICA")));
    assert!(fb.motivo_falla.as_deref().unwrap_or_default().contains("CUENTA_VINCULADA_OTRO_CLIENTE"), "{fb:?}");
    let cb = b.cuentas(&tb).await;
    assert_eq!((&cb["accounts"], &cb["verifications"][0]["status"]), (&json!([]), &json!("failed")), "{cb}");
    assert!(!cb.to_string().contains("OTRO_CLIENTE"), "{cb}");

    // Ya vinculada: para Ana, 409; para Beto, el rechazo neutro.
    let (s, e) = b.vincular(&ta, &x).await;
    assert_eq!((s, codigo(&e)), (StatusCode::CONFLICT, "CUENTA_YA_VINCULADA"), "{e}");
    let (s, e) = b.vincular(&tb, &x).await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CUENTA_NO_DISPONIBLE"), "{e}");
    assert!(!e.to_string().to_lowercase().contains("cliente"), "no dice de quién es: {e}");

    // Ana la retira: Beto ya puede verificarla.
    let cuenta = b.cuentas(&ta).await["accounts"][0].clone();
    let (s, r) = b.retirar_cuenta(&ta, &cuenta["id"]).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    let (s, r) = b.vincular(&tb, &x).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    b.despachar(2).await;
    assert_eq!(b.verificacion(&r["verification"]["id"]).await.estado, "VERIFICADA");
    assert_eq!(b.cuentas(&tb).await["accounts"][0]["clabe_last4"], ultimos4(&x));
}

// -----------------------------------------------------------------------------
// Webhooks del proveedor
// -----------------------------------------------------------------------------

/// Los webhooks firmados del proveedor: el de estado (con `nombreBeneficiario`
/// decide; sin él, se espera el CEP; devuelto, falla) y el del CEP (de la
/// cuenta y el monto del centavo; uno que no corresponde no decide nada).
#[sqlx::test(migrations = "../migrations")]
async fn los_webhooks_del_proveedor(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    let clabes = [clabe_de("072", 51), clabe_de("072", 52), clabe_de("072", 53)];
    let mut ids = Vec::new();
    for x in &clabes {
        let (s, r) = b.vincular(&token, x).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        ids.push(r["verification"]["id"].clone());
    }
    // Los tres centavos salen (ENVIADA); el despachador aún no los consulta.
    b.despachar(1).await;
    let mut v = Vec::new();
    for id in &ids {
        v.push(b.verificacion(id).await);
    }

    // Liquidado sin titular: se espera el CEP. Repetido, sin efecto.
    let liquidada = json!({ "claveRastreo": v[0].clave_rastreo, "estado": "LIQUIDADA" });
    let (s, r) = b.webhook(ESTADO, liquidada.clone()).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("ENVIADA"), &json!(true)), "{r}");
    let (s, r) = b.webhook(ESTADO, liquidada).await;
    assert_eq!((s, &r["cambio"]), (StatusCode::OK, &json!(false)), "{r}");
    assert!(b.verificacion(&ids[0]).await.liquidada_en.is_some());

    // El CEP: firmado, del centavo (su cuenta y su monto) y con el titular.
    let fecha = v[0].fecha_operacion.unwrap().format("%Y%m%d").to_string();
    let cep = |extra: Value| {
        let mut cuerpo = json!({ "claveRastreo": v[0].clave_rastreo, "nombreBeneficiario": "ana prueba sintética" });
        cuerpo.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        cuerpo
    };
    let (s, _) = b.enviar(CEP, cep(json!({})).to_string(), None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    for extra in [
        json!({ "cuentaBeneficiario": clabes[1] }),
        json!({ "cuentaBeneficiario": &clabes[0][14..] }),
        json!({ "monto": "1.00" }),
        json!({ "monto": 0.1 }),
        json!({ "monto": "un centavo" }),
        // Riesgo 43: tampoco un CEP de antes de pedir el centavo, o sin fecha legible.
        json!({ "fechaOperacion": "20200102" }),
        json!({ "fechaOperacion": "20991231" }),
        json!({ "fechaOperacion": "ayer" }),
    ] {
        let (s, e) = b.webhook(CEP, cep(extra.clone())).await;
        assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CEP_INCONSISTENTE"), "{extra}: {e}");
        // Lo mismo por el webhook de estado, que también puede traer el titular.
        let mut estado = cep(extra.clone());
        estado["estado"] = json!("LIQUIDADA");
        let (s, e) = b.webhook(ESTADO, estado).await;
        assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CEP_INCONSISTENTE"), "estado, {extra}: {e}");
    }
    let (s, _) = b.webhook(CEP, cep(json!({ "claveRastreo": "SC20261208999999999999" }))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let cuarentena = contar(&pool, "SELECT count(*) FROM ifpe.spei_cuarentena").await;
    let (s, e) = b.webhook(CEP, json!({ "claveRastreo": v[0].clave_rastreo })).await;
    assert_eq!((s, codigo(&e)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{e}");
    assert_eq!(
        contar(&pool, "SELECT count(*) FROM ifpe.spei_cuarentena").await,
        cuarentena + 1,
        "ilegible: en cuarentena"
    );
    assert_eq!(b.verificacion(&ids[0]).await.estado, "ENVIADA", "nada de eso decidió");

    // El bueno (con campos que no se leen): el titular es el cliente.
    let bueno = cep(json!({ "cuentaBeneficiario": clabes[0], "monto": 0.01, "fechaOperacion": fecha, "tipoPago": 1 }));
    let (s, r) = b.webhook(CEP, bueno.clone()).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("VERIFICADA"), &json!(true)), "{r}");
    let (s, r) = b.webhook(CEP, bueno).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("VERIFICADA"), &json!(false)), "{r}");
    // El aviso por correo (riesgo 30): uno por cada vinculación pedida y uno por la
    // que quedó vinculada, aunque el CEP llegue dos veces.
    let email: String = sqlx::query_scalar("SELECT email FROM kyc.clientes WHERE id = $1")
        .bind(v[0].cliente_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    correos_enviados(&pool).await;
    assert_eq!(b.estado.correo.cuantos_para(&email), ids.len() + 1);
    let correo = b.estado.correo.ultimo_para(&email).unwrap();
    assert!(correo.asunto.contains("was linked") && correo.texto.contains(&clabes[0][14..]), "{}", correo.texto);
    assert!(!correo.texto.contains(clabes[0].as_str()) && !correo.html.contains(clabes[0].as_str()));

    // El webhook de estado con el titular: otro, RECHAZADA_TITULAR.
    let (s, r) = b
        .webhook(
            ESTADO,
            json!({ "claveRastreo": v[1].clave_rastreo, "estado": "Exito", "nombreBeneficiario": "OTRA PERSONA" }),
        )
        .await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("RECHAZADA_TITULAR"), &json!(true)), "{r}");
    // Devuelto, por el id del proveedor: FALLIDA.
    let id_proveedor = v[2].id_proveedor.clone().unwrap();
    let (s, r) = b.webhook(ESTADO, json!({ "id": id_proveedor, "estado": "DEVUELTA", "causaDevolucion": 1 })).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("FALLIDA"), &json!(true)), "{r}");
    assert_eq!(b.verificacion(&ids[2]).await.causa_devolucion, Some(1));

    // El despachador no cambia lo terminado.
    b.despachar(2).await;
    let estados: Vec<String> =
        sqlx::query_scalar("SELECT estado FROM ifpe.verificaciones_clabe ORDER BY creado_en, id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(estados, ["VERIFICADA", "RECHAZADA_TITULAR", "FALLIDA"]);
    let c = b.cuentas(&token).await;
    let vistos: Vec<&str> =
        c["verifications"].as_array().unwrap().iter().map(|v| v["status"].as_str().unwrap()).collect();
    assert_eq!(vistos, ["failed", "name_mismatch", "verified"], "{c}");
    assert_eq!(c["accounts"].as_array().map(Vec::len), Some(1), "{c}");
}

/// Riesgo residual 58 (0035): un homónimo exacto, titular de la CLABE, tiene
/// el nombre del cliente pero no su RFC ni su CURP. Si el banco los informa en
/// el CEP, también deciden: los de otra persona rechazan la verificación
/// aunque el nombre coincida; los del cliente (como los escriba el banco, o
/// el RFC sin homoclave) la verifican; un RFC genérico o "ND" no deciden
/// (decide el nombre); un dato con formato inválido falla cerrado. Se guarda
/// normalizado, y el cliente nunca lo ve.
#[sqlx::test(migrations = "../migrations")]
async fn el_rfc_o_curp_del_cep_separa_a_los_homonimos(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    let nombre = nombre_kyc(&pool, ana.cliente.id).await;
    let (rfc, curp) = rfc_curp_kyc(&pool, ana.cliente.id).await;
    let (rfc_homonimo, curp_homonimo) = (otra_homoclave(&rfc), otro_sexo(&curp));

    // (CLABE, lo que informa el banco, resultado, lo que se guarda). Una por
    // una: a lo más 3 cuentas activas o en verificación, 5 en el día.
    let casos = [
        (clabe_de("012", 101), Some(rfc_homonimo.clone()), "RECHAZADA_TITULAR", Some(rfc_homonimo.clone())),
        (clabe_de("014", 102), Some(curp_homonimo.to_lowercase()), "RECHAZADA_TITULAR", Some(curp_homonimo.clone())),
        (clabe_de("072", 103), Some(format!(" {} ", curp.to_lowercase())), "VERIFICADA", Some(curp.clone())),
        (
            clabe_de("002", 104),
            Some(format!("{}-{}", &rfc[..4], &rfc[4..10])),
            "VERIFICADA",
            Some(rfc[..10].to_owned()),
        ),
        (clabe_de("021", 105), Some("XAXX010101000".to_owned()), "VERIFICADA", Some("XAXX010101000".to_owned())),
    ];
    for (clabe, informado, estado, guardado) in &casos {
        b.pasarela.programar(
            clabe,
            Comportamiento::TitularCep { nombre: nombre.to_lowercase(), rfc_curp: informado.clone() },
        );
        let (s, r) = b.vincular(&token, clabe).await;
        assert_eq!(s, StatusCode::CREATED, "{clabe}: {r}");
        b.despachar(2).await;
        let fila = b.verificacion(&r["verification"]["id"]).await;
        assert_eq!(
            (fila.estado.as_str(), fila.titular_devuelto.as_deref(), fila.rfc_curp_devuelto.as_ref()),
            (*estado, Some(nombre.to_lowercase().as_str()), guardado.as_ref()),
            "{clabe}: {:?}",
            fila.motivo_falla
        );
    }
    let c = b.cuentas(&token).await;
    let vinculadas: Vec<&str> =
        c["accounts"].as_array().unwrap().iter().map(|a| a["clabe_last4"].as_str().unwrap()).collect();
    assert_eq!(vinculadas.len(), 3, "{c}");
    for (clabe, _, estado, _) in &casos {
        assert_eq!(vinculadas.contains(&ultimos4(clabe)), *estado == "VERIFICADA", "{clabe}: {c}");
    }
    let vistos: Vec<&str> =
        c["verifications"].as_array().unwrap().iter().map(|v| v["status"].as_str().unwrap()).collect();
    assert_eq!(vistos, ["verified", "verified", "verified", "name_mismatch", "name_mismatch"], "{c}");
    let visto = c.to_string();
    for dato in [&rfc, &curp, &rfc_homonimo, &curp_homonimo, &rfc[..10].to_owned()] {
        assert!(!visto.contains(dato.as_str()), "el cliente no ve el RFC o CURP del banco: {c}");
    }
    assert!(!visto.to_lowercase().contains("rfc") && !visto.to_lowercase().contains("curp"), "{c}");
    let rechazadas = eventos(&pool, ana.cliente.id)
        .await
        .into_iter()
        .filter(|(e, _, _)| e == "CLABE_VERIFICACION_RECHAZADA")
        .count();
    assert_eq!(rechazadas, 2);

    // Demostración: una cuenta que termina en 8888 es de un homónimo.
    let beto = cliente(&pool, &b.cfg, "Beto").await;
    let token = b.token(beto.cliente.id).await;
    let (s, r) = b.vincular(&token, &clabe_de("014", 8_888)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    b.despachar(2).await;
    let fila = b.verificacion(&r["verification"]["id"]).await;
    assert_eq!(
        (fila.estado.as_str(), fila.rfc_curp_devuelto.as_deref()),
        ("RECHAZADA_TITULAR", Some(RFC_DEMO_HOMONIMO))
    );
    // Un RFC o CURP con formato inválido: FALLIDA, con el nombre como
    // evidencia y sin el dato. "ND" (no disponible): decide el nombre.
    let nombre = nombre_kyc(&pool, beto.cliente.id).await;
    for (cuenta, informado) in [(201, "PUAN-80"), (202, " nd ")] {
        let clabe = clabe_de("072", cuenta);
        b.pasarela.programar(
            &clabe,
            Comportamiento::TitularCep { nombre: nombre.clone(), rfc_curp: Some(informado.to_owned()) },
        );
        let (s, r) = b.vincular(&token, &clabe).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        b.despachar(2).await;
    }
    let filas: Vec<VerificacionClabe> =
        sqlx::query_as("SELECT * FROM ifpe.verificaciones_clabe WHERE cliente_id = $1 ORDER BY creado_en, id")
            .bind(beto.cliente.id)
            .fetch_all(&pool)
            .await
            .unwrap();
    let resumen: Vec<_> = filas
        .iter()
        .map(|f| {
            (f.estado.as_str(), f.titular_devuelto.is_some(), f.rfc_curp_devuelto.as_deref(), f.motivo_falla.as_deref())
        })
        .collect();
    assert_eq!(
        resumen,
        [
            ("RECHAZADA_TITULAR", true, Some(RFC_DEMO_HOMONIMO), None),
            ("FALLIDA", true, None, Some(verificacion::MOTIVO_RFC_CURP_INVALIDO)),
            ("VERIFICADA", true, None, None),
        ]
    );
    verificar_invariantes(&pool).await;
}

/// Los webhooks firmados con el RFC o CURP del CEP (`rfcCurpBeneficiario`), en
/// el del CEP y en el de estado, que también entiende los códigos de STP: LQ
/// (en cualquier combinación de mayúsculas) liquida; los intermedios (E, XD,
/// C, PL...) se acusan sin cambio; uno desconocido es 400. Un RFC o CURP con
/// formato inválido falla cerrado y deja la notificación en cuarentena una
/// sola vez, sin el dato en el motivo. `causaDevolucion` puede llegar como
/// texto; ilegible, va a cuarentena.
#[sqlx::test(migrations = "../migrations")]
async fn los_webhooks_con_el_rfc_o_curp_del_cep(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = cliente(&pool, &b.cfg, "Ana").await;
    let token = b.token(ana.cliente.id).await;
    let nombre = nombre_kyc(&pool, ana.cliente.id).await;
    let (rfc, curp) = rfc_curp_kyc(&pool, ana.cliente.id).await;
    let clabes = [clabe_de("072", 61), clabe_de("072", 62), clabe_de("072", 63)];
    let mut ids = Vec::new();
    for x in &clabes {
        let (s, r) = b.vincular(&token, x).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        ids.push(r["verification"]["id"].clone());
    }
    b.despachar(1).await;
    let mut v = Vec::new();
    for id in &ids {
        v.push(b.verificacion(id).await);
    }

    // Los estados intermedios de STP se acusan sin cambio; uno desconocido, 400.
    for e in ["E", "XD", "c", "PL", "A"] {
        let (s, r) = b.webhook(ESTADO, json!({ "claveRastreo": v[0].clave_rastreo, "estado": e })).await;
        assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("ENVIADA"), &json!(false)), "{e}: {r}");
    }
    let (s, e) = b.webhook(ESTADO, json!({ "claveRastreo": v[0].clave_rastreo, "estado": "ZZ" })).await;
    assert_eq!((s, codigo(&e)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{e}");
    assert!(b.verificacion(&ids[0]).await.liquidada_en.is_none(), "nada de eso liquidó");

    // El CEP de un homónimo (su nombre, otro RFC, como lo escribe su banco).
    let homonimo = otra_homoclave(&rfc);
    let cep = json!({
        "claveRastreo": v[0].clave_rastreo, "nombreBeneficiario": nombre.to_lowercase(),
        "rfcCurpBeneficiario": format!(" {} ", homonimo.to_lowercase()), "cuentaBeneficiario": clabes[0], "monto": "0.01",
    });
    let (s, r) = b.webhook(CEP, cep).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("RECHAZADA_TITULAR"), &json!(true)), "{r}");
    assert_eq!(b.verificacion(&ids[0]).await.rfc_curp_devuelto.as_deref(), Some(homonimo.as_str()));

    // El de estado con el código de STP y su CURP: VERIFICADA. Repetido, sin efecto.
    let liquidada = json!({
        "claveRastreo": v[1].clave_rastreo, "estado": "LQ", "nombreBeneficiario": nombre, "rfcCurpBeneficiario": curp,
    });
    let (s, r) = b.webhook(ESTADO, liquidada.clone()).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("VERIFICADA"), &json!(true)), "{r}");
    let (s, r) = b.webhook(ESTADO, liquidada).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("VERIFICADA"), &json!(false)), "{r}");
    assert_eq!(b.verificacion(&ids[1]).await.rfc_curp_devuelto.as_deref(), Some(curp.as_str()));

    // "lq" sin titular: liquidado, se espera el CEP.
    let (s, r) = b.webhook(ESTADO, json!({ "claveRastreo": v[2].clave_rastreo, "estado": "lq" })).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("ENVIADA"), &json!(true)), "{r}");
    // El CEP con un RFC inválido: FALLIDA, en cuarentena una vez y sin el dato.
    let cuarentena = contar(&pool, "SELECT count(*) FROM ifpe.spei_cuarentena").await;
    let invalido = json!({
        "claveRastreo": v[2].clave_rastreo, "nombreBeneficiario": nombre, "rfcCurpBeneficiario": "RFC-INVALIDO-123",
    });
    let (s, r) = b.webhook(CEP, invalido.clone()).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("FALLIDA"), &json!(true)), "{r}");
    let (s, r) = b.webhook(CEP, invalido).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("FALLIDA"), &json!(false)), "{r}");
    let fila = b.verificacion(&ids[2]).await;
    assert_eq!(
        (fila.motivo_falla.as_deref(), fila.titular_devuelto.as_deref(), fila.rfc_curp_devuelto),
        (Some(verificacion::MOTIVO_RFC_CURP_INVALIDO), Some(nombre.as_str()), None)
    );
    let errores: Vec<String> =
        sqlx::query_scalar("SELECT error FROM ifpe.spei_cuarentena ORDER BY recibido_en DESC, id DESC")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(errores.len() as i64, cuarentena + 1, "una sola vez: {errores:?}");
    assert_eq!(errores[0], "CEP: rfcCurpBeneficiario con formato inválido");

    // Beto: devuelto, con causaDevolucion como texto; ilegible antes: 400 y cuarentena.
    let beto = cliente(&pool, &b.cfg, "Beto").await;
    let token_beto = b.token(beto.cliente.id).await;
    let (s, r) = b.vincular(&token_beto, &clabe_de("014", 64)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    let id = r["verification"]["id"].clone();
    b.despachar(1).await;
    let rastreo = b.verificacion(&id).await.clave_rastreo;
    for causa in [json!("x"), json!(-1), json!(1.5), json!(70_000)] {
        let (s, e) =
            b.webhook(ESTADO, json!({ "claveRastreo": rastreo, "estado": "D", "causaDevolucion": causa })).await;
        assert_eq!((s, codigo(&e)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{causa}: {e}");
    }
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.spei_cuarentena").await, cuarentena + 5);
    let (s, r) = b.webhook(ESTADO, json!({ "claveRastreo": rastreo, "estado": "D", "causaDevolucion": " 1 " })).await;
    assert_eq!((s, &r["estado"], &r["cambio"]), (StatusCode::OK, &json!("FALLIDA"), &json!(true)), "{r}");
    assert_eq!(b.verificacion(&id).await.causa_devolucion, Some(1));

    // El cliente no ve el RFC ni la CURP que informó el banco.
    let c = b.cuentas(&token).await;
    for dato in [&rfc, &curp, &homonimo] {
        assert!(!c.to_string().contains(dato.as_str()), "{c}");
    }
    assert_eq!(c["accounts"].as_array().map(Vec::len), Some(1), "{c}");
    verificar_invariantes(&pool).await;
}

/// La regla del RFC o CURP es una sola: la de Rust
/// (`verificacion::rfc_curp_coincide` y el formato de `normalizar_rfc_curp`)
/// da lo mismo que la de la base de datos (`ifpe.rfc_curp_coincide` y el
/// CHECK de `rfc_curp_devuelto`) en todas las combinaciones.
#[sqlx::test(migrations = "../migrations")]
async fn la_regla_del_rfc_o_curp_es_la_misma_en_rust_y_en_la_base_de_datos(pool: PgPool) {
    let devueltos: Vec<Option<&str>> = vec![
        None,
        Some(""),
        Some("XAXX010101000"),
        Some("XEXX010101000"),
        Some("XAXX010101"),
        Some("PUAN800101"),
        Some("PUAN800101AB1"),
        Some("PUAN800101XY9"),
        Some("PUAN920315"),
        Some("PUAN800101MDFRBN09"),
        Some("PUAN800101HDFRBN01"),
        Some("ABC010203"),
        Some("ABC010203XY4"),
        Some("ABC010203X"),
        Some("PUAN800101A"),
        Some("PUAN800101MDFRBN0"),
        Some("NUÑE800101"),
        Some("NUÑE800101AB1"),
        Some("NUÑE80010"),
    ];
    let rfcs: Vec<Option<&str>> = vec![
        None,
        Some(""),
        Some("PUAN800101AB1"),
        Some("ABC010203XY4"),
        Some("NUÑE800101AB1"),
        Some("PUAN800101"),
        Some("XAXX010101000"),
    ];
    let curps: Vec<Option<&str>> = vec![None, Some(""), Some("PUAN800101MDFRBN09"), Some("PUAN800101HDFRBN01")];
    let filas: Vec<(i64, i64, i64, Option<bool>)> = sqlx::query_as(
        "SELECT d.i, r.j, c.k, ifpe.rfc_curp_coincide(d.v, r.v, c.v) \
           FROM unnest($1::text[]) WITH ORDINALITY AS d(v, i), \
                unnest($2::text[]) WITH ORDINALITY AS r(v, j), \
                unnest($3::text[]) WITH ORDINALITY AS c(v, k)",
    )
    .bind(&devueltos)
    .bind(&rfcs)
    .bind(&curps)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(filas.len(), devueltos.len() * rfcs.len() * curps.len());
    let mut coinciden = 0;
    for (i, j, k, en_bd) in filas {
        let (d, r, c) = (devueltos[i as usize - 1], rfcs[j as usize - 1], curps[k as usize - 1]);
        let en_rust = verificacion::rfc_curp_coincide(d, r, c);
        assert_eq!(en_bd, Some(en_rust), "devuelto {d:?}, RFC {r:?}, CURP {c:?}");
        coinciden += usize::from(en_rust);
    }
    assert!(coinciden > 0 && coinciden < devueltos.len() * rfcs.len() * curps.len(), "{coinciden}");

    // El formato: lo que Rust acepta (ya normalizado) es lo que acepta el
    // CHECK de la columna.
    let definicion: String = sqlx::query_scalar(
        "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ck_verificaciones_clabe_rfc_curp_formato'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let inicio = definicion.find("~ '").expect("CHECK con una expresión regular") + 3;
    let patron = &definicion[inicio..inicio + definicion[inicio..].find('\'').unwrap()];
    assert!(patron.starts_with('^') && patron.ends_with('$'), "{definicion}");
    for muestra in [
        "",
        "ND",
        "N/D",
        "PUAN800101",
        "ABC010203",
        "PUAN800101AB1",
        "ABC010203XY4",
        "A&B010203XY4",
        "NUÑE800101AB1",
        "ÑUÑE800101",
        "XAXX010101000",
        "PUAN800101MDFRBN09",
        "PUAN800101XDFRBNA0",
        "puan800101ab1",
        "PUAN800101A",
        "PUAN800101AB",
        "PUAN80010AAB1",
        "P1AN800101AB1",
        "PUAN800101AB!",
        "PUAN800101ZDFRBN09",
        "PUAÑ800101MDFRBN09",
        "PUAN800101MDFRBN0A",
        "PUAN800101MDFRBN0",
        "PUAN800101MDFRBN09X",
        "ÉUAN800101AB1",
        "PUAN８00101AB1",
        "PUAN 800101AB1",
    ] {
        let en_bd: bool =
            sqlx::query_scalar("SELECT $1 ~ $2").bind(muestra).bind(patron).fetch_one(&pool).await.unwrap();
        let en_rust = verificacion::normalizar_rfc_curp(Some(muestra)) == Ok(Some(muestra.to_owned()));
        assert_eq!(en_rust, en_bd, "{muestra:?}");
    }
}

// -----------------------------------------------------------------------------
// La baja
// -----------------------------------------------------------------------------

/// La baja: con Step-Up, solo de las propias, definitiva e idempotente; queda
/// en la bitácora con la sesión. El retiro que ya iba en camino sigue; los
/// nuevos, no.
#[sqlx::test(migrations = "../migrations")]
async fn retirar_una_cuenta_vinculada(pool: PgPool) {
    let b = banco(&pool).await;
    let ana = con_efectivo(&b, "Ana", "1000").await;
    let beto = cliente(&pool, &b.cfg, "Beto").await;
    let token = b.token(ana.cliente.id).await;
    let sid = b.sid(&token);
    let tb = b.token(beto.cliente.id).await;
    let cuenta = b.cuentas(&token).await["accounts"][0].clone();
    let cuenta_beto = b.cuentas(&tb).await["accounts"][0].clone();
    // Un retiro en camino a la cuenta que se dará de baja.
    let (s, w) = b.retiro(&token, &cuenta, "100.00").await;
    assert_eq!(s, StatusCode::CREATED, "{w}");

    // Sin la ventana de Step-Up: 403. La de otro cliente o una inventada: 404.
    let (s, e) = b.retirar_cuenta(&b.token_sin_ventana(ana.cliente.id).await, &cuenta["id"]).await;
    assert_eq!((s, codigo(&e)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"), "{e}");
    for id in [cuenta_beto["id"].clone(), json!(Uuid::new_v4().to_string())] {
        let (s, e) = b.retirar_cuenta(&token, &id).await;
        assert_eq!((s, codigo(&e)), (StatusCode::NOT_FOUND, "NO_ENCONTRADO"), "{e}");
    }
    let (s, _) =
        llamar_json(&b.app, "POST", "/api/v1/wealth/linked-accounts/no-es-un-id/retire", Some(&token), None).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    assert!(eventos(&pool, ana.cliente.id).await.is_empty());

    // La baja; repetida, la misma respuesta y un solo evento.
    correos_enviados(&pool).await;
    let correos = b.estado.correo.cuantos_para(&correo_de(&pool, ana.cliente.id).await);
    let (s, r) = b.retirar_cuenta(&token, &cuenta["id"]).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(r["account"], cuenta);
    assert!(chrono::DateTime::parse_from_rfc3339(r["retired_at"].as_str().unwrap()).is_ok(), "{r}");
    let (s, otra) = b.retirar_cuenta(&token, &cuenta["id"]).await;
    // Un correo por la baja (riesgo 30); repetirla no manda otro.
    let email = correo_de(&pool, ana.cliente.id).await;
    correos_enviados(&pool).await;
    assert_eq!(b.estado.correo.cuantos_para(&email), correos + 1);
    assert!(b.estado.correo.ultimo_para(&email).unwrap().asunto.contains("was removed"));
    assert_eq!((s, &otra), (StatusCode::OK, &r));
    let (estado, baja_sesion): (String, Option<Uuid>) =
        sqlx::query_as("SELECT estado, baja_sesion_id FROM ifpe.cuentas_vinculadas WHERE id = $1")
            .bind(uuid_de(&cuenta["id"]))
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((estado.as_str(), baja_sesion), ("BAJA", Some(sid)));
    let clabe = clabe_demo(ana.cliente.id, 0);
    assert_eq!(eventos(&pool, ana.cliente.id).await, [evento("CUENTA_VINCULADA_RETIRADA", Some(sid), clabe.as_str())]);

    // Ya no se ofrece ni recibe retiros (y la de demostración no vuelve); la de Beto sigue.
    assert_eq!(b.cuentas(&token).await["accounts"], json!([]));
    let (s, e) = b.retiro(&token, &cuenta, "10.00").await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CUENTA_NO_VINCULADA"), "{e}");
    assert_eq!(b.cuentas(&tb).await["accounts"][0], cuenta_beto);
    // El retiro que ya iba en camino sigue y se liquida.
    b.despachar_retiros(2).await;
    let estado: String = sqlx::query_scalar("SELECT estado FROM ifpe.spei_outbound WHERE id = $1")
        .bind(uuid_de(&w["withdrawal"]["id"]))
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(estado, "LIQUIDADA");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("900"));
    verificar_invariantes(&pool).await;
}

// -----------------------------------------------------------------------------
// Fuera de MODO_DEMO
// -----------------------------------------------------------------------------

/// Fuera de MODO_DEMO, con la pasarela simulada (o sin la cuenta operativa)
/// vincular no está disponible: 503, falla cerrado. Con un proveedor real, sí,
/// y la cuenta verificada recibe retiros. Una cuenta de demostración que quedó
/// activa ya no se ofrece ni recibe, por ninguna de las dos rutas.
#[sqlx::test(migrations = "../migrations")]
async fn fuera_de_modo_demo_solo_con_un_proveedor_real(pool: PgPool) {
    let demo = banco(&pool).await;
    let ana = con_efectivo(&demo, "Ana", "1000").await;
    let cuenta_demo = demo.cuentas(&demo.token(ana.cliente.id).await).await["accounts"][0].clone();
    assert_eq!(cuenta_demo["source"], "demo");

    // Sin la cuenta operativa, ni con MODO_DEMO.
    let mut sin_cuenta = demo.cfg.clone();
    sin_cuenta.spei.verificacion = None;
    let b = Banco::nuevo(&pool, sin_cuenta, Arc::new(simulacion()), Arc::new(simulacion()));
    let token = b.token(ana.cliente.id).await;
    assert_eq!(b.cuentas(&token).await["linking_available"], false);
    let (s, e) = b.vincular(&token, &clabe_de("072", 41)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::SERVICE_UNAVAILABLE, "VINCULACION_NO_DISPONIBLE"), "{e}");

    // Producción: sin MODO_DEMO (la base de datos tampoco admite el simulado).
    let mut cfg = demo.cfg.clone();
    cfg.modo_demo = false;
    bootstrap::asegurar_infraestructura(&pool, &cfg).await.unwrap();
    let simulada = Arc::new(simulacion());
    let b = Banco::nuevo(&pool, cfg.clone(), simulada.clone(), simulada);
    let token = b.token(ana.cliente.id).await;
    let c = b.cuentas(&token).await;
    assert_eq!((&c["accounts"], &c["linking_available"]), (&json!([]), &json!(false)), "{c}");
    let (s, e) = b.vincular(&token, &clabe_de("072", 41)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::SERVICE_UNAVAILABLE, "VINCULACION_NO_DISPONIBLE"), "{e}");
    // La de demostración no recibe retiros: ni por id ni por CLABE.
    let (s, e) = b.retiro(&token, &cuenta_demo, "10.00").await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CUENTA_NO_VINCULADA"), "{e}");
    let cuerpo = json!({ "clabe_destino": clabe_demo(ana.cliente.id, 0).as_str(), "monto": "10.00",
                         "clave_idempotencia": Uuid::new_v4().to_string() });
    let (s, e) = llamar_json(&b.app, "POST", "/api/v1/ifpe/retiros", Some(&token), Some(cuerpo)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::UNPROCESSABLE_ENTITY, "CUENTA_NO_VINCULADA"), "{e}");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("1000"));
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.verificaciones_clabe").await, 0);

    // Con un proveedor real: se vincula y se retira.
    let sim = Arc::new(simulacion());
    let real = Banco::nuevo(&pool, cfg, Arc::new(ProveedorReal(sim.clone())), sim);
    let token = real.token(ana.cliente.id).await;
    assert_eq!(real.cuentas(&token).await["linking_available"], true);
    let x = clabe_de("072", 42);
    let (s, r) = real.vincular(&token, &x).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    assert_eq!(real.verificacion(&r["verification"]["id"]).await.proveedor, "stp_pruebas");
    real.despachar(2).await;
    let c = real.cuentas(&token).await;
    assert_eq!(c["accounts"].as_array().map(Vec::len), Some(1), "solo la verificada: {c}");
    assert_eq!(
        (&c["accounts"][0]["source"], &c["accounts"][0]["clabe_last4"]),
        (&json!("verified"), &json!(ultimos4(&x)))
    );
    let (s, w) = real.retiro(&token, &c["accounts"][0], "100.00").await;
    assert_eq!(s, StatusCode::CREATED, "{w}");
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("900"));
    verificar_invariantes(&pool).await;
}

/// Fuera de MODO_DEMO y sin `STP_*` no hay participante liquidador: el estado
/// arranca con la pasarela no configurada (no la simulada), vincular responde
/// 503 `VINCULACION_NO_DISPONIBLE` y los tres envíos (retiro a la cuenta
/// vinculada, retiro por CLABE y pago a terceros) 503 `SPEI_NO_DISPONIBLE`,
/// sin tocar el saldo ni crear órdenes. La cuenta ya verificada se sigue
/// viendo, y una orden que quedó pendiente (de antes de quitar STP) no sale
/// ni se reembolsa aunque un despachador corriera de todos modos.
#[sqlx::test(migrations = "../migrations")]
async fn sin_participante_liquidador_nada_sale(pool: PgPool) {
    // Una cuenta ya verificada con un proveedor real.
    let demo = banco(&pool).await;
    let ana = con_efectivo(&demo, "Ana", "1000").await;
    let mut cfg = demo.cfg.clone();
    cfg.modo_demo = false;
    cfg.spei.transferencias_terceros = true;
    bootstrap::asegurar_infraestructura(&pool, &cfg).await.unwrap();
    let sim = Arc::new(simulacion());
    let real = Banco::nuevo(&pool, cfg.clone(), Arc::new(ProveedorReal(sim.clone())), sim);
    let token = real.token(ana.cliente.id).await;
    let (s, r) = real.vincular(&token, &clabe_de("072", 42)).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    real.despachar(2).await;
    let (s, w) = real.retiro(&token, &real.cuentas(&token).await["accounts"][0], "100.00").await;
    assert_eq!(s, StatusCode::CREATED, "{w}");
    let pendiente: Uuid = sqlx::query_scalar("SELECT id FROM ifpe.spei_outbound WHERE estado = 'PENDIENTE'")
        .fetch_one(&pool)
        .await
        .unwrap();

    // El mismo despliegue sin STP_*: la selección de AppState::nuevo.
    assert!(cfg.spei.stp.is_none());
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    assert_eq!((estado.pasarela.nombre(), estado.pasarela.operativa()), ("no_configurada", false));
    let b = Banco { pool: pool.clone(), app: routes::router(estado.clone()), estado, cfg, pasarela: real.pasarela };
    let token = b.token(ana.cliente.id).await;
    let c = b.cuentas(&token).await;
    assert_eq!((c["accounts"].as_array().map(Vec::len), &c["linking_available"]), (Some(1), &json!(false)), "{c}");
    let cuenta = c["accounts"][0].clone();
    assert_eq!(cuenta["source"], "verified");

    let saldo = saldo_ifpe(&pool, ana.cuenta_ifpe.id).await;
    let ordenes = contar(&pool, "SELECT count(*) FROM ifpe.spei_outbound").await;
    let verificaciones = contar(&pool, "SELECT count(*) FROM ifpe.verificaciones_clabe").await;

    let (s, e) = b.vincular(&token, &clabe_de("072", 43)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::SERVICE_UNAVAILABLE, "VINCULACION_NO_DISPONIBLE"), "{e}");
    let (s, e) = b.retiro(&token, &cuenta, "100.00").await;
    assert_eq!((s, codigo(&e)), (StatusCode::SERVICE_UNAVAILABLE, "SPEI_NO_DISPONIBLE"), "{e}");
    let cuerpo = json!({ "clabe_destino": clabe_de("072", 42), "monto": "100.00",
                         "clave_idempotencia": Uuid::new_v4().to_string() });
    let (s, e) = llamar_json(&b.app, "POST", "/api/v1/ifpe/retiros", Some(&token), Some(cuerpo)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::SERVICE_UNAVAILABLE, "SPEI_NO_DISPONIBLE"), "{e}");
    let cuerpo = json!({ "clabe_destino": clabe_de("012", 77), "beneficiario_nombre": "BETO PRUEBA SINTETICA",
                         "monto": "100.00", "clave_idempotencia": Uuid::new_v4().to_string() });
    let (s, e) = llamar_json(&b.app, "POST", "/api/v1/spei/transfer", Some(&token), Some(cuerpo)).await;
    assert_eq!((s, codigo(&e)), (StatusCode::SERVICE_UNAVAILABLE, "SPEI_NO_DISPONIBLE"), "{e}");
    let texto = e.to_string().to_lowercase();
    for palabra in ["pld", "aml", "congel", "alerta", "cumplimiento", "retenido"] {
        assert!(!texto.contains(palabra), "{palabra}: {e}");
    }

    // Nada se movió; y la orden pendiente sigue pendiente: sin envío ni reembolso.
    b.despachar(1).await;
    b.despachar_retiros(2).await;
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await, saldo);
    assert_eq!(saldo.0, d("900"));
    let (estado_orden, intentos): (String, i32) =
        sqlx::query_as("SELECT estado, intentos_envio FROM ifpe.spei_outbound WHERE id = $1")
            .bind(pendiente)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(estado_orden, "PENDIENTE", "intentos: {intentos}");
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.spei_outbound").await, ordenes);
    assert_eq!(contar(&pool, "SELECT count(*) FROM ifpe.verificaciones_clabe").await, verificaciones);
    verificar_invariantes(&pool).await;
}

async fn correo_de(pool: &PgPool, cliente_id: Uuid) -> String {
    sqlx::query_scalar("SELECT email FROM kyc.clientes WHERE id = $1").bind(cliente_id).fetch_one(pool).await.unwrap()
}
