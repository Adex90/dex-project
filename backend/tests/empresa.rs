//! Tesorería de personas morales (migración 0036) por la API: el registro de
//! una persona moral (RFC de 12, sin CURP ni apellidos), el expediente de la
//! empresa (captura, corrección, el mismo envío, el representante legal con
//! su propia cuenta de persona física que acepta la representación), su
//! dictamen por la mesa de KYC (sobre el envío revisado; rechazo con motivo,
//! corrección y verificación), la cuenta verificada que opera (recibe un SPEI
//! y compra oro), los papeles de tesorería (otorgar con verificación
//! reforzada, aceptar, rechazar, revocar, la idempotencia y los rechazos) y
//! que nada de lo que ve el cliente delata a cumplimiento. Las reglas de la
//! base de datos están en tests/db/0036_fideicomiso_oro_y_b2b.sql.

mod comun;

use axum::http::StatusCode;
use comun::*;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{bootstrap, config::Config, kyc::rfc, models::kyc::RolUsuario, routes, AppState};
use uuid::Uuid;

const EXPEDIENTE: &str = "/api/v1/kyc/empresa";
const USUARIOS: &str = "/api/v1/empresa/usuarios";
const MESA: &str = "/api/v1/operaciones/kyc/empresas";
const PALABRAS_VEDADAS: [&str; 11] = [
    "aml",
    "pld",
    "congel",
    "alerta",
    "cumplimiento",
    "nivel_riesgo",
    "es_pep",
    "retenido",
    "sospech",
    "uif",
    "preventiv",
];

struct Api {
    app: axum::Router,
    estado: AppState,
    /// Todo lo que vio un cliente, para revisar al final que no delata nada.
    vistas: std::sync::Mutex<Vec<String>>,
}

/// Una empresa registrada por la API.
struct Empresa {
    token: String,
    id: Uuid,
    cuenta_id: Uuid,
}

impl Api {
    fn nueva(pool: &PgPool, cfg: Config) -> Self {
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado, vistas: Default::default() }
    }

    async fn llamar(&self, metodo: &str, ruta: &str, token: &str, cuerpo: Option<Value>) -> (StatusCode, Value) {
        let (s, v) = llamar_json(&self.app, metodo, ruta, Some(token), cuerpo).await;
        if !ruta.starts_with("/api/v1/operaciones") {
            self.vistas.lock().unwrap().push(v.to_string());
        }
        (s, v)
    }

    async fn get(&self, token: &str, ruta: &str) -> Value {
        let (s, v) = self.llamar("GET", ruta, token, None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }

    async fn post(&self, token: &str, ruta: &str, cuerpo: Value) -> (StatusCode, Value) {
        self.llamar("POST", ruta, token, Some(cuerpo)).await
    }

    /// Un error de la API: su status y su código.
    async fn rechazo(&self, token: &str, metodo: &str, ruta: &str, cuerpo: Option<Value>) -> (StatusCode, String) {
        let (s, v) = self.llamar(metodo, ruta, token, cuerpo).await;
        (s, v["error"]["codigo"].as_str().unwrap_or_default().to_owned())
    }

    async fn token(&self, cliente_id: Uuid) -> String {
        token_de(&self.estado, cliente_id, RolUsuario::Cliente, false).await
    }

    /// La mesa de KYC: un operador con su segundo factor.
    async fn operador(&self, pool: &PgPool) -> String {
        bootstrap::asegurar_operador(pool, "mesa@synthetic.mx", "operador-de-pruebas-123").await.unwrap();
        let id: Uuid = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = 'mesa@synthetic.mx'")
            .fetch_one(pool)
            .await
            .unwrap();
        activar_mfa(&self.estado, id).await;
        token_de(&self.estado, id, RolUsuario::Operador, true).await
    }

    async fn registrar(&self, cuerpo: Value) -> (StatusCode, Value) {
        llamar_json(&self.app, "POST", "/api/v1/auth/registro", None, Some(cuerpo)).await
    }

    /// Registro de una persona moral por la API, como el frontend.
    async fn registrar_empresa(&self, email: &str, rfc: Option<&str>) -> Empresa {
        let (s, r) = self
            .registrar(json!({
                "tipo_persona": "MORAL",
                "nombre": "Dorado Comercial",
                "email": email,
                "password": PASSWORD_CLIENTE,
                "rfc": rfc,
            }))
            .await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        assert_eq!(r["cliente"]["tipo_persona"], "MORAL", "{r}");
        Empresa {
            token: r["sesion"]["token"].as_str().unwrap().to_owned(),
            id: r["cliente"]["id"].as_str().unwrap().parse().unwrap(),
            cuenta_id: r["cuenta_ifpe"]["id"].as_str().unwrap().parse().unwrap(),
        }
    }

    /// El papel pendiente de `token` en la empresa `empresa`.
    async fn papel_en(&self, token: &str, empresa: Uuid) -> Value {
        let v = self.get(token, USUARIOS).await;
        v["papeles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["empresa"]["cliente_id"] == empresa.to_string() && p["estado"] == "PENDIENTE")
            .unwrap_or_else(|| panic!("sin papel pendiente en {empresa}: {v}"))
            .clone()
    }

    async fn responder(&self, token: &str, papel: &Value, accion: &str) -> (StatusCode, Value) {
        let ruta = format!("{USUARIOS}/{}/{accion}", papel["id"].as_str().unwrap());
        self.llamar("POST", &ruta, token, None).await
    }

    /// El dictamen de la mesa sobre el envío que tiene en pantalla.
    async fn dictaminar(&self, op: &str, empresa: Uuid, estado: &str, motivo: Option<&str>) -> (StatusCode, Value) {
        let caso = self.get(op, &format!("{MESA}/{empresa}")).await;
        let mut d = json!({ "estado": estado, "enviado_en": caso["expediente"]["enviado_en"] });
        if let Some(m) = motivo {
            d["motivo"] = json!(m);
        }
        self.post(op, &format!("{MESA}/{empresa}"), d).await
    }

    /// Una empresa verificada por el camino completo: registro, expediente con
    /// `representante` (persona física verificada), aceptación y dictamen.
    async fn empresa_verificada(&self, op: &str, email: &str, rfc: &str, constitucion: &str, rep: &Rep) -> Empresa {
        let e = self.registrar_empresa(email, None).await;
        let (s, v) = self.post(&e.token, EXPEDIENTE, expediente(rfc, constitucion, &rep.email)).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        let papel = self.papel_en(&rep.token, e.id).await;
        let (s, v) = self.responder(&rep.token, &papel, "aceptar").await;
        assert_eq!(s, StatusCode::OK, "{v}");
        let (s, v) = self.dictaminar(op, e.id, "VERIFICADA", None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        e
    }

    fn sin_avisos(&self) {
        for vista in self.vistas.lock().unwrap().iter() {
            let texto = vista.to_lowercase();
            for palabra in PALABRAS_VEDADAS {
                assert!(!texto.contains(palabra), "el cliente vio «{palabra}»: {texto}");
            }
        }
    }
}

/// Una persona física verificada, con su sesión.
struct Rep {
    id: Uuid,
    token: String,
    email: String,
}

async fn persona(api: &Api, pool: &PgPool, cfg: &Config, nombre: &str) -> Rep {
    let r = cliente(pool, cfg, nombre).await;
    Rep { id: r.cliente.id, token: api.token(r.cliente.id).await, email: r.cliente.email }
}

fn rfc_moral(base: &str) -> String {
    format!("{base}{}", rfc::digito_verificador(base).unwrap())
}

fn expediente(rfc: &str, constitucion: &str, representante: &str) -> Value {
    json!({
        "rfc": rfc,
        "razon_social": "Dorado Comercial, S.A. de C.V.",
        "fecha_constitucion": constitucion,
        "acta": {
            "numero_escritura": "12345",
            "fedatario_nombre": "Lic. Ana Notaria Pública",
            "fedatario_numero": "151",
            "entidad": "Ciudad de México",
        },
        "folio_mercantil": "N-2015012345",
        "representante": {
            "email": representante,
            "poder_numero_escritura": "12345/2",
            "poder_fecha": constitucion,
        },
    })
}

async fn columna(pool: &PgPool, sql: &str, id: Uuid) -> Option<String> {
    sqlx::query_scalar(sql).bind(id).fetch_one(pool).await.unwrap()
}

/// El nombre de una persona como lo dejó su KYC.
async fn nombre_de(pool: &PgPool, id: Uuid) -> Value {
    json!(columna(
        pool,
        "SELECT concat_ws(' ', nombre, apellido_paterno, apellido_materno) FROM kyc.clientes WHERE id = $1",
        id
    )
    .await
    .unwrap())
}

/// El camino completo de una empresa: se registra como persona moral, envía
/// su expediente, su representante acepta, la mesa de KYC rechaza, la empresa
/// corrige y la mesa verifica; la cuenta verificada opera.
#[sqlx::test(migrations = "../migrations")]
async fn la_empresa_se_da_de_alta_y_la_mesa_de_kyc_la_verifica(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let op = api.operador(&pool).await;
    let rosa = persona(&api, &pool, &cfg, "Rosa").await;
    let rfc = rfc_moral("DCO150302AB");

    // El registro de una persona moral: RFC de 12, sin CURP ni apellidos.
    let base = json!({
        "tipo_persona": "MORAL",
        "nombre": "Dorado Comercial",
        "email": "tesoreria@dorado.mx",
        "password": PASSWORD_CLIENTE,
    });
    for (campo, valor) in [
        ("rfc", json!("GODE561231GR8")),
        ("rfc", json!(rfc.replace("DCO", "DC0"))),
        ("apellido_paterno", json!("Comercial")),
        ("curp", json!("GODE561231HDFRRN09")),
    ] {
        let mut cuerpo = base.clone();
        cuerpo[campo] = valor.clone();
        let (s, e) = api.registrar(cuerpo).await;
        assert_eq!(
            (s, e["error"]["codigo"].as_str()),
            (StatusCode::BAD_REQUEST, Some("VALIDACION")),
            "{campo}={valor}"
        );
    }
    // Y una persona física no registra un RFC de persona moral.
    let (s, e) = api
        .registrar(json!({
            "tipo_persona": "FISICA",
            "nombre": "Mario",
            "apellido_paterno": "Prueba",
            "email": "mario@example.mx",
            "password": PASSWORD_CLIENTE,
            "rfc": rfc,
        }))
        .await;
    assert_eq!((s, e["error"]["codigo"].as_str()), (StatusCode::BAD_REQUEST, Some("VALIDACION")), "{e}");
    let empresa = api.registrar_empresa("tesoreria@dorado.mx", Some(&rfc)).await;
    let (t, id) = (empresa.token.as_str(), empresa.id);

    // Sin expediente: la cuenta está pendiente y no opera.
    let v = api.get(t, EXPEDIENTE).await;
    assert_eq!((&v["estatus_cuenta"], &v["expediente"]), (&json!("PENDIENTE"), &Value::Null), "{v}");
    // La biometría es de personas físicas; el expediente de empresa, de personas morales.
    let (s, c) =
        api.rechazo(t, "POST", "/api/v1/kyc/perfil", Some(IdentidadPrueba::nueva("Dorado").datos_json())).await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "KYC_SOLO_PERSONA_FISICA"));
    let (s, c) = api.rechazo(&rosa.token, "GET", EXPEDIENTE, None).await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_SOLO_PERSONA_MORAL"));

    // El representante legal es una persona física con su propia cuenta.
    for (email, codigo) in [
        ("nadie@example.mx", "PERSONA_NO_REGISTRADA"),
        ("tesoreria@dorado.mx", "PERSONA_NO_REGISTRADA"),
        ("mesa@synthetic.mx", "PERSONA_NO_REGISTRADA"),
        ("no-es-un-correo", "VALIDACION"),
    ] {
        let (_, c) = api.rechazo(t, "POST", EXPEDIENTE, Some(expediente(&rfc, "2015-03-02", email))).await;
        assert_eq!(c, codigo, "{email}");
    }
    let mut futuro = expediente(&rfc, "2015-03-02", &rosa.email);
    futuro["representante"]["poder_fecha"] = json!("2099-01-01");
    let (s, c) = api.rechazo(t, "POST", EXPEDIENTE, Some(futuro)).await;
    assert_eq!((s, c.as_str()), (StatusCode::BAD_REQUEST, "VALIDACION"));
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM kyc.empresas_perfil").fetch_one(&pool).await.unwrap();
    assert_eq!(n, 0, "los rechazos no escriben");

    // El primer envío (201): en revisión, con el representante pendiente de aceptar.
    let (s, v) = api.post(t, EXPEDIENTE, expediente(&rfc.to_lowercase(), "2015-03-02", " Rosa@Example.MX ")).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let x = &v["expediente"];
    assert_eq!(
        (&x["estado"], &x["rfc"], &x["razon_social"]),
        (&json!("EN_REVISION"), &json!(rfc), &json!("Dorado Comercial, S.A. de C.V."))
    );
    assert_eq!(
        x["representante"],
        json!({
            "email": "rosa@example.mx",
            "nombre": null,
            "poder_numero_escritura": "12345/2",
            "poder_fecha": "2015-03-02",
            "aceptacion": "PENDIENTE",
        })
    );
    assert_eq!((&v["advertencias"], &v["estatus_cuenta"]), (&json!([]), &json!("PENDIENTE")));
    let primer_envio = x["enviado_en"].clone();
    // El mismo envío no cambia nada (ni lo manda al final de la fila).
    let (s, v) = api.post(t, EXPEDIENTE, expediente(&rfc, "2015-03-02", &rosa.email)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["expediente"]["enviado_en"], primer_envio);
    // Otra empresa no usa el mismo RFC.
    let otra = api.registrar_empresa("finanzas@plata.mx", None).await;
    let (s, c) = api.rechazo(&otra.token, "POST", EXPEDIENTE, Some(expediente(&rfc, "2015-03-02", &rosa.email))).await;
    assert_eq!((s, c.as_str()), (StatusCode::CONFLICT, "IDENTIDAD_REGISTRADA"));

    // La empresa y la persona ven el papel de representante, pendiente.
    let v = api.get(t, USUARIOS).await;
    assert_eq!(v["empresa"]["estado"], "EN_REVISION", "{v}");
    assert_eq!(v["usuarios"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["usuarios"][0]["persona"], json!({ "email": "rosa@example.mx", "nombre": null }));
    assert_eq!(
        (&v["usuarios"][0]["rol"], &v["usuarios"][0]["es_representante"]),
        (&json!("ADMIN_TESORERIA"), &json!(true))
    );
    let papel = api.papel_en(&rosa.token, id).await;
    assert_eq!(papel["empresa"]["razon_social"], "Dorado Comercial, S.A. de C.V.");
    assert_eq!((&papel["rol"], &papel["es_representante"]), (&json!("ADMIN_TESORERIA"), &json!(true)));

    // La mesa de KYC: la fila, el caso y el dictamen.
    let (s, c) = api.rechazo(t, "GET", &format!("{MESA}/pendientes"), None).await;
    assert_eq!((s, c.as_str()), (StatusCode::FORBIDDEN, "PROHIBIDO"));
    let fila = api.get(&op, &format!("{MESA}/pendientes")).await;
    assert_eq!(fila.as_array().unwrap().len(), 1, "{fila}");
    assert_eq!((&fila[0]["cliente_id"], &fila[0]["representante_acepto"]), (&json!(id.to_string()), &json!(false)));
    let caso = api.get(&op, &format!("{MESA}/{id}")).await;
    assert_eq!(caso["email"], "tesoreria@dorado.mx");
    assert_eq!(
        caso["expediente"]["representante"]["nombre"],
        nombre_de(&pool, rosa.id).await,
        "la mesa ve a quién nombra la empresa"
    );
    assert_eq!(
        (&caso["representante"]["identidad_verificada"], &caso["representante"]["aceptacion"]),
        (&json!(true), &json!("PENDIENTE"))
    );
    let (s, v) = api.dictaminar(&op, id, "VERIFICADA", None).await;
    assert_eq!(
        (s, &v["error"]["codigo"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("REPRESENTANTE_SIN_ACEPTAR")),
        "{v}"
    );
    for (d, codigo) in [
        (json!({ "estado": "RECHAZADA", "enviado_en": primer_envio }), "VALIDACION"),
        (json!({ "estado": "VERIFICADA", "motivo": "x", "enviado_en": primer_envio }), "VALIDACION"),
        (json!({ "estado": "EN_REVISION", "enviado_en": primer_envio }), "VALIDACION"),
    ] {
        let (_, c) = api.rechazo(&op, "POST", &format!("{MESA}/{id}"), Some(d.clone())).await;
        assert_eq!(c, codigo, "{d}");
    }
    let (s, c) = api
        .rechazo(
            &op,
            "POST",
            &format!("{MESA}/{}", Uuid::new_v4()),
            Some(json!({ "estado": "VERIFICADA", "enviado_en": primer_envio })),
        )
        .await;
    assert_eq!((s, c.as_str()), (StatusCode::NOT_FOUND, "NO_ENCONTRADO"));

    // Rosa acepta la representación desde su sesión.
    let (s, v) = api.responder(&rosa.token, &papel, "aceptar").await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("ACTIVO")), "{v}");
    let v = api.get(t, EXPEDIENTE).await;
    assert_eq!(
        v["expediente"]["representante"]["nombre"],
        nombre_de(&pool, rosa.id).await,
        "aceptó: la empresa ve su nombre"
    );
    assert_eq!(v["expediente"]["representante"]["aceptacion"], "ACTIVO");

    // La empresa corrige un dato: el envío es otro y la revisión anterior ya no aplica.
    let mut correccion = expediente(&rfc, "2015-03-02", &rosa.email);
    correccion["folio_mercantil"] = json!("N-2015099999");
    let (s, v) = api.post(t, EXPEDIENTE, correccion).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_ne!(v["expediente"]["enviado_en"], primer_envio);
    assert_eq!(v["expediente"]["representante"]["aceptacion"], "ACTIVO", "el mismo representante sigue aceptado");
    let (s, c) = api
        .rechazo(
            &op,
            "POST",
            &format!("{MESA}/{id}"),
            Some(json!({ "estado": "VERIFICADA", "enviado_en": primer_envio })),
        )
        .await;
    assert_eq!((s, c.as_str()), (StatusCode::CONFLICT, "KYC_DICTAMEN_DESACTUALIZADO"));

    // El motivo lo lee la empresa: la base de datos rechaza el que nombra la
    // prevención de lavado de dinero, como el de una persona física (0032).
    for motivo in ["Rechazado por una alerta PLD", "Compliance review pending"] {
        let (s, v) = api.dictaminar(&op, id, "RECHAZADA", Some(motivo)).await;
        assert_eq!((s, &v["error"]["codigo"]), (StatusCode::UNPROCESSABLE_ENTITY, &json!("KYC_MOTIVO")), "{v}");
    }
    assert_eq!(api.get(t, EXPEDIENTE).await["expediente"]["estado"], "EN_REVISION");

    // La mesa rechaza con su motivo; la empresa lo ve y corrige.
    let motivo = "El folio mercantil no corresponde a la razón social; adjunta el correcto.";
    let (s, v) = api.dictaminar(&op, id, "RECHAZADA", Some(motivo)).await;
    assert_eq!((s, &v["expediente"]["estado"]), (StatusCode::OK, &json!("RECHAZADA")), "{v}");
    let v = api.get(t, EXPEDIENTE).await;
    assert_eq!((&v["expediente"]["estado"], &v["expediente"]["motivo_rechazo"]), (&json!("RECHAZADA"), &json!(motivo)));
    assert_eq!(v["estatus_cuenta"], "PENDIENTE");
    let (s, v) = api.post(t, EXPEDIENTE, expediente(&rfc, "2015-03-02", &rosa.email)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!((&v["expediente"]["estado"], &v["expediente"]["motivo_rechazo"]), (&json!("EN_REVISION"), &Value::Null));

    // Verificada: la cuenta de la empresa queda VERIFICADO con su identidad comprobada.
    let (s, v) = api.dictaminar(&op, id, "VERIFICADA", None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!((&v["expediente"]["estado"], &v["estatus_cuenta"]), (&json!("VERIFICADA"), &json!("VERIFICADO")));
    let fila: (String, String, String, String) = sqlx::query_as(
        "SELECT nombre, rfc, documento_identidad_tipo, documento_identidad_numero FROM kyc.clientes WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        fila,
        ("Dorado Comercial, S.A. de C.V.".into(), rfc.clone(), "ACTA_CONSTITUTIVA".into(), "12345".into())
    );
    let opera: bool = sqlx::query_scalar("SELECT kyc.puede_operar($1)").bind(id).fetch_one(&pool).await.unwrap();
    assert!(opera);
    assert!(api.get(&op, &format!("{MESA}/pendientes")).await.as_array().unwrap().is_empty());
    let v = api.get(t, EXPEDIENTE).await;
    assert_eq!((&v["expediente"]["estado"], &v["estatus_cuenta"]), (&json!("VERIFICADA"), &json!("VERIFICADO")));
    // Verificado, el expediente ya no cambia por la API.
    let (s, c) = api.rechazo(t, "POST", EXPEDIENTE, Some(expediente(&rfc, "2015-03-02", &rosa.email))).await;
    assert_eq!((s, c.as_str()), (StatusCode::CONFLICT, "EMPRESA_VERIFICADA"));
    let (_, c) = api
        .rechazo(
            &op,
            "POST",
            &format!("{MESA}/{id}"),
            Some(json!({ "estado": "RECHAZADA", "motivo": "x", "enviado_en": v["expediente"]["enviado_en"] })),
        )
        .await;
    assert_eq!(c, "KYC_DICTAMEN_DESACTUALIZADO");

    // La tesorería de la empresa opera: recibe un SPEI y compra oro asignado.
    depositar(&pool, &cfg, empresa.cuenta_id, "50000").await;
    let q = api.get(t, "/api/v1/ifpe/oro/cotizacion").await;
    let (s, v) = api
        .post(
            t,
            "/api/v1/ifpe/oro/convertir",
            json!({
                "quote_id": q["quote_id"],
                "direction": "MXN_TO_GOLD",
                "amount": "1000.00",
                "expected_credit": "423.414",
                "idempotency_key": "empresa-oro-1",
            }),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let oro = api.get(t, "/api/v1/ifpe/oro/cuenta").await;
    assert_eq!(oro["balance_mg"], "423.414", "{oro}");

    verificar_invariantes(&pool).await;
    api.sin_avisos();
}

/// Verificada, la empresa delega su tesorería: otorga papeles con
/// verificación reforzada; cada persona acepta (con su KYC) o rechaza desde su
/// sesión; la empresa revoca. El papel del representante no se toca aquí.
#[sqlx::test(migrations = "../migrations")]
async fn la_empresa_delega_su_tesoreria(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let op = api.operador(&pool).await;
    let rosa = persona(&api, &pool, &cfg, "Rosa").await;
    let ana = persona(&api, &pool, &cfg, "Ana").await;
    let beto = persona(&api, &pool, &cfg, "Beto").await;
    let carla = cliente_sin_kyc(&pool, &cfg, "Carla").await;
    let carla = Rep { id: carla.cliente.id, token: api.token(carla.cliente.id).await, email: carla.cliente.email };

    // Antes de verificarse, la empresa no delega.
    let pendiente = api.registrar_empresa("finanzas@plata.mx", None).await;
    let (s, v) =
        api.post(&pendiente.token, EXPEDIENTE, expediente(&rfc_moral("PLA200115XY"), "2020-01-15", &rosa.email)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    verificar_de_nuevo(&api.app, &pendiente.token).await;
    let (s, c) = api
        .rechazo(&pendiente.token, "POST", USUARIOS, Some(json!({ "email": ana.email, "rol": "OPERADOR_PAGOS" })))
        .await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_NO_VERIFICADA"));

    let e = api.empresa_verificada(&op, "tesoreria@dorado.mx", &rfc_moral("DCO150302AB"), "2015-03-02", &rosa).await;
    let otorgar = |email: &str, rol: &str| json!({ "email": email, "rol": rol });

    // Delegar pide verificación reforzada (0022), antes de tocar nada.
    let (s, c) = api.rechazo(&e.token, "POST", USUARIOS, Some(otorgar(&ana.email, "OPERADOR_PAGOS"))).await;
    assert_eq!((s, c.as_str()), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"));
    verificar_de_nuevo(&api.app, &e.token).await;

    let (s, a) = api.post(&e.token, USUARIOS, otorgar(&ana.email, "OPERADOR_PAGOS")).await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
    assert_eq!(
        (&a["estado"], &a["rol"], &a["persona"]),
        (&json!("PENDIENTE"), &json!("OPERADOR_PAGOS"), &json!({ "email": ana.email, "nombre": null }))
    );
    // Repetirlo devuelve el mismo papel; otro papel vigente para Ana, no.
    let (s, otra_vez) = api.post(&e.token, USUARIOS, otorgar(&ana.email.to_uppercase(), "OPERADOR_PAGOS")).await;
    assert_eq!((s, &otra_vez["id"]), (StatusCode::OK, &a["id"]));
    for (email, rol, status, codigo) in [
        (ana.email.as_str(), "AUDITOR_EXTERNO", StatusCode::CONFLICT, "PAPEL_VIGENTE"),
        (rosa.email.as_str(), "OPERADOR_PAGOS", StatusCode::CONFLICT, "PAPEL_VIGENTE"),
        ("nadie@example.mx", "OPERADOR_PAGOS", StatusCode::UNPROCESSABLE_ENTITY, "PERSONA_NO_REGISTRADA"),
        ("finanzas@plata.mx", "AUDITOR_EXTERNO", StatusCode::UNPROCESSABLE_ENTITY, "PERSONA_NO_REGISTRADA"),
        ("mesa@synthetic.mx", "AUDITOR_EXTERNO", StatusCode::UNPROCESSABLE_ENTITY, "PERSONA_NO_REGISTRADA"),
    ] {
        let (s, c) = api.rechazo(&e.token, "POST", USUARIOS, Some(otorgar(email, rol))).await;
        assert_eq!((s, c.as_str()), (status, codigo), "{email} {rol}");
    }
    let (s, c) = api.rechazo(&e.token, "POST", USUARIOS, Some(json!({ "email": ana.email, "rol": "DIRECTOR" }))).await;
    assert_eq!((s, c.as_str()), (StatusCode::BAD_REQUEST, "VALIDACION"));
    let (s, b) = api.post(&e.token, USUARIOS, otorgar(&beto.email, "AUDITOR_EXTERNO")).await;
    assert_eq!(s, StatusCode::CREATED, "{b}");
    let (s, c) = api.post(&e.token, USUARIOS, otorgar(&carla.email, "OPERADOR_PAGOS")).await;
    assert_eq!(s, StatusCode::CREATED, "{c}");

    // Una persona física no delega a nombre de nadie.
    verificar_de_nuevo(&api.app, &ana.token).await;
    let (s, codigo) = api.rechazo(&ana.token, "POST", USUARIOS, Some(otorgar(&beto.email, "OPERADOR_PAGOS"))).await;
    assert_eq!((s, codigo.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_SOLO_PERSONA_MORAL"));

    // Cada quien responde desde su sesión; aceptar exige el KYC verificado.
    let papel_carla = api.papel_en(&carla.token, e.id).await;
    let (s, v) = api.responder(&carla.token, &papel_carla, "aceptar").await;
    assert_eq!((s, &v["error"]["codigo"]), (StatusCode::UNPROCESSABLE_ENTITY, &json!("KYC_NO_VERIFICADO")), "{v}");
    let (s, v) = api.responder(&carla.token, &papel_carla, "rechazar").await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("RECHAZADO")), "{v}");
    let (s, v) = api.responder(&carla.token, &papel_carla, "aceptar").await;
    assert_eq!((s, &v["error"]["codigo"]), (StatusCode::CONFLICT, &json!("PAPEL_RESPONDIDO")), "{v}");
    // El papel de otra persona, para Beto, no existe.
    let papel_ana = api.papel_en(&ana.token, e.id).await;
    let (s, _) = api.responder(&beto.token, &papel_ana, "aceptar").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, v) = api.responder(&ana.token, &papel_ana, "aceptar").await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("ACTIVO")), "{v}");
    let (s, v) = api.responder(&ana.token, &papel_ana, "aceptar").await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("ACTIVO")), "aceptar dos veces: {v}");
    let (s, v) = api.responder(&ana.token, &papel_ana, "rechazar").await;
    assert_eq!((s, &v["error"]["codigo"]), (StatusCode::CONFLICT, &json!("PAPEL_RESPONDIDO")), "{v}");
    let papel_beto = api.papel_en(&beto.token, e.id).await;
    let (s, _) = api.responder(&beto.token, &papel_beto, "aceptar").await;
    assert_eq!(s, StatusCode::OK);

    // La empresa ve a todos, con su historia; el nombre, de quien aceptó.
    let v = api.get(&e.token, USUARIOS).await;
    let usuarios: Vec<(String, String, Value)> = v["usuarios"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            (
                p["persona"]["email"].as_str().unwrap().to_owned(),
                p["estado"].as_str().unwrap().to_owned(),
                p["persona"]["nombre"].clone(),
            )
        })
        .collect();
    assert_eq!(
        usuarios,
        vec![
            (rosa.email.clone(), "ACTIVO".to_owned(), nombre_de(&pool, rosa.id).await),
            (ana.email.clone(), "ACTIVO".to_owned(), nombre_de(&pool, ana.id).await),
            (beto.email.clone(), "ACTIVO".to_owned(), nombre_de(&pool, beto.id).await),
            (carla.email.clone(), "RECHAZADO".to_owned(), Value::Null),
        ]
    );
    let empresa_id = e.id;
    let rol = |usuario: Uuid| {
        let pool = pool.clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>("SELECT kyc.rol_en_empresa($1, $2)")
                .bind(empresa_id)
                .bind(usuario)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    assert_eq!(rol(ana.id).await.as_deref(), Some("OPERADOR_PAGOS"));
    assert_eq!(rol(beto.id).await.as_deref(), Some("AUDITOR_EXTERNO"));
    assert_eq!(rol(carla.id).await, None);

    // La empresa revoca; el papel del representante legal no se revoca aquí.
    let ruta = |p: &Value, accion: &str| format!("{USUARIOS}/{}/{accion}", p["id"].as_str().unwrap());
    let papel_rosa = v["usuarios"][0].clone();
    let (s, codigo) = api.rechazo(&e.token, "POST", &ruta(&papel_rosa, "revocar"), None).await;
    assert_eq!((s, codigo.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "REPRESENTANTE_LEGAL"));
    let (s, codigo) = api.rechazo(&e.token, "POST", &ruta(&papel_carla, "revocar"), None).await;
    assert_eq!((s, codigo.as_str()), (StatusCode::CONFLICT, "PAPEL_RESPONDIDO"));
    let (s, codigo) = api.rechazo(&ana.token, "POST", &ruta(&papel_ana, "revocar"), None).await;
    assert_eq!((s, codigo.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_SOLO_PERSONA_MORAL"));
    let (s, codigo) = api.rechazo(&pendiente.token, "POST", &ruta(&papel_ana, "revocar"), None).await;
    assert_eq!((s, codigo.as_str()), (StatusCode::NOT_FOUND, "NO_ENCONTRADO"), "un papel de otra empresa no existe");
    let (s, v) = api.post(&e.token, &ruta(&papel_ana, "revocar"), json!({})).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("REVOCADO")), "{v}");
    let (s, v) = api.post(&e.token, &ruta(&papel_ana, "revocar"), json!({})).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("REVOCADO")), "revocar dos veces: {v}");
    assert_eq!(rol(ana.id).await, None);
    let v = api.get(&ana.token, USUARIOS).await;
    assert_eq!(
        (&v["papeles"][0]["estado"], &v["papeles"][0]["empresa"]["cliente_id"]),
        (&json!("REVOCADO"), &json!(e.id.to_string()))
    );
    let (s, v) = api.responder(&ana.token, &papel_ana, "aceptar").await;
    assert_eq!((s, &v["error"]["codigo"]), (StatusCode::CONFLICT, &json!("PAPEL_RESPONDIDO")), "{v}");
    // Revocado, se le puede otorgar otro papel.
    let (s, v) = api.post(&e.token, USUARIOS, otorgar(&ana.email, "AUDITOR_EXTERNO")).await;
    assert_eq!((s, &v["estado"]), (StatusCode::CREATED, &json!("PENDIENTE")), "{v}");

    api.sin_avisos();
}

/// Antes de verificarse, la empresa cambia de representante (el papel del
/// anterior se revoca) y la mesa no verifica con un representante que ya no
/// puede operar.
#[sqlx::test(migrations = "../migrations")]
async fn el_representante_legal_de_la_empresa(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let op = api.operador(&pool).await;
    let rosa = persona(&api, &pool, &cfg, "Rosa").await;
    let ana = persona(&api, &pool, &cfg, "Ana").await;
    let rfc = rfc_moral("DCO150302AB");
    let e = api.registrar_empresa("tesoreria@dorado.mx", None).await;

    let (s, _) = api.post(&e.token, EXPEDIENTE, expediente(&rfc, "2015-03-02", &rosa.email)).await;
    assert_eq!(s, StatusCode::CREATED);
    let papel_rosa = api.papel_en(&rosa.token, e.id).await;
    let (s, _) = api.responder(&rosa.token, &papel_rosa, "aceptar").await;
    assert_eq!(s, StatusCode::OK);

    // Ana en lugar de Rosa: el papel de Rosa se revoca; Ana debe aceptar.
    let (s, v) = api.post(&e.token, EXPEDIENTE, expediente(&rfc, "2015-03-02", &ana.email)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        (&v["expediente"]["representante"]["email"], &v["expediente"]["representante"]["aceptacion"]),
        (&json!(ana.email), &json!("PENDIENTE"))
    );
    let v = api.get(&rosa.token, USUARIOS).await;
    assert_eq!(v["papeles"][0]["estado"], "REVOCADO", "{v}");
    let (s, v) = api.dictaminar(&op, e.id, "VERIFICADA", None).await;
    assert_eq!(
        (s, &v["error"]["codigo"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("REPRESENTANTE_SIN_ACEPTAR")),
        "{v}"
    );
    let papel_ana = api.papel_en(&ana.token, e.id).await;
    let (s, _) = api.responder(&ana.token, &papel_ana, "aceptar").await;
    assert_eq!(s, StatusCode::OK);

    // Sin su KYC, el representante ya no opera: la mesa no verifica.
    revocar_kyc(&pool, ana.id).await;
    let (s, v) = api.dictaminar(&op, e.id, "VERIFICADA", None).await;
    assert_eq!((s, &v["error"]["codigo"]), (StatusCode::UNPROCESSABLE_ENTITY, &json!("REPRESENTANTE_SIN_KYC")), "{v}");
    assert_eq!(
        columna(&pool, "SELECT estado FROM kyc.empresas_perfil WHERE cliente_id = $1", e.id).await.as_deref(),
        Some("EN_REVISION")
    );

    // Ana rechaza la representación: la empresa la invita de nuevo con el mismo envío.
    let otra = api.registrar_empresa("finanzas@plata.mx", None).await;
    let (s, _) =
        api.post(&otra.token, EXPEDIENTE, expediente(&rfc_moral("PLA200115XY"), "2020-01-15", &rosa.email)).await;
    assert_eq!(s, StatusCode::CREATED);
    let papel = api.papel_en(&rosa.token, otra.id).await;
    let (s, _) = api.responder(&rosa.token, &papel, "rechazar").await;
    assert_eq!(s, StatusCode::OK);
    let v = api.get(&otra.token, EXPEDIENTE).await;
    assert_eq!(v["expediente"]["representante"]["aceptacion"], "RECHAZADO");
    let (s, v) =
        api.post(&otra.token, EXPEDIENTE, expediente(&rfc_moral("PLA200115XY"), "2020-01-15", &rosa.email)).await;
    assert_eq!((s, &v["expediente"]["representante"]["aceptacion"]), (StatusCode::OK, &json!("PENDIENTE")), "{v}");
    // Con la fecha del RFC distinta de la constitución, un aviso (no un rechazo).
    let (s, v) =
        api.post(&otra.token, EXPEDIENTE, expediente(&rfc_moral("PLA200115XY"), "2020-01-16", &rosa.email)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["advertencias"].as_array().unwrap().len(), 1, "{v}");

    api.sin_avisos();
}
