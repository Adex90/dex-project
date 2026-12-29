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
use synthetic_capital::{config::Config, kyc::rfc, models::kyc::RolUsuario, routes, AppState};
use uuid::Uuid;

const EXPEDIENTE: &str = "/api/v1/kyc/empresa";
const BENEFICIARIOS: &str = "/api/v1/kyc/empresa/beneficiarios-controladores";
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
        operador_en_servicio(pool, "mesa@synthetic.mx", "operador-de-pruebas-123").await;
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

    /// La empresa declara a un beneficiario controlador (con verificación reforzada).
    async fn declarar(&self, token: &str, cuerpo: Value) -> Value {
        verificar_de_nuevo(&self.app, token).await;
        let (s, v) = self.post(token, BENEFICIARIOS, cuerpo).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        v
    }

    /// Una empresa verificada por el camino completo: registro, expediente con
    /// `representante` (persona física verificada), aceptación, su beneficiario
    /// controlador (0037) y dictamen.
    async fn empresa_verificada(&self, op: &str, email: &str, rfc: &str, constitucion: &str, rep: &Rep) -> Empresa {
        let e = self.registrar_empresa(email, None).await;
        let (s, v) = self.post(&e.token, EXPEDIENTE, expediente(rfc, constitucion, &rep.email)).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        let papel = self.papel_en(&rep.token, e.id).await;
        let (s, v) = self.responder(&rep.token, &papel, "aceptar").await;
        assert_eq!(s, StatusCode::OK, "{v}");
        // Desde otra sesión de la empresa: la suya sigue sin verificación reforzada.
        let otra = self.token(e.id).await;
        self.declarar(&otra, beneficiario("Socia Mayoritaria Prueba", Some(curp("PUSM800101MDFRCC0")), "100")).await;
        let (s, v) = self.dictaminar(op, e.id, "VERIFICADA", None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        e
    }

    /// La empresa otorga un papel a `p` (con sus límites, si es OPERADOR_PAGOS) y `p` lo acepta.
    async fn delegar(&self, e: &Empresa, p: &Rep, mut papel: Value) {
        verificar_de_nuevo(&self.app, &e.token).await;
        papel["email"] = json!(p.email);
        let (s, v) = self.post(&e.token, USUARIOS, papel).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
        let papel = self.papel_en(&p.token, e.id).await;
        assert_eq!(self.responder(&p.token, &papel, "aceptar").await.0, StatusCode::OK);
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

/// Una CURP con su dígito verificador.
fn curp(base: &str) -> String {
    format!("{base}{}", synthetic_capital::kyc::curp::digito_verificador(base).unwrap())
}

/// Un beneficiario controlador por propiedad: mexicano con su CURP o, sin
/// ella, extranjero con pasaporte.
fn beneficiario(nombre: &str, curp: Option<String>, porcentaje: &str) -> Value {
    let mexicano = curp.is_some();
    json!({
        "nombre_completo": nombre,
        "curp": curp,
        "nacionalidad": if mexicano { "MX" } else { "US" },
        "tipo_participacion": "DIRECTA",
        "porcentaje_participacion": porcentaje,
        "mecanismo_control": "PROPIEDAD",
        "documento_tipo": if mexicano { "INE" } else { "PASAPORTE" },
        "documento_numero": format!("DOC-{}", nombre.len() * 7919),
    })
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
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).bind(id).fetch_one(pool).await.unwrap()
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

    // Sin beneficiarios controladores, la mesa no verifica (0037); la empresa los declara.
    let (s, v) = api.dictaminar(&op, id, "VERIFICADA", None).await;
    assert_eq!(
        (s, &v["error"]["codigo"]),
        (StatusCode::UNPROCESSABLE_ENTITY, &json!("BENEFICIARIOS_CONTROLADORES_REQUERIDOS")),
        "{v}"
    );
    let pendientes = api.get(&op, &format!("{MESA}/pendientes")).await;
    assert_eq!(pendientes[0]["beneficiarios_vigentes"], 0, "{pendientes}");
    api.declarar(t, beneficiario("Rosa Prueba Socia", Some(curp("PUSR800101MDFRCS0")), "60")).await;
    api.declarar(t, beneficiario("John Prueba Partner", None, "40")).await;
    let caso = api.get(&op, &format!("{MESA}/{id}")).await;
    assert_eq!(
        (
            caso["beneficiarios_controladores"]["vigentes"].as_array().map(Vec::len),
            &caso["beneficiarios_controladores"]["participacion_vigente"]
        ),
        (Some(2), &json!("100.00")),
        "{caso}"
    );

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
        .rechazo(
            &pendiente.token,
            "POST",
            USUARIOS,
            Some(json!({ "email": ana.email, "rol": "OPERADOR_PAGOS", "limite_operacion": "100", "limite_diario": "100" })),
        )
        .await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_NO_VERIFICADA"));

    let e = api.empresa_verificada(&op, "tesoreria@dorado.mx", &rfc_moral("DCO150302AB"), "2015-03-02", &rosa).await;
    // Un OPERADOR_PAGOS lleva sus límites (0037).
    let otorgar = |email: &str, rol: &str| {
        let mut v = json!({ "email": email, "rol": rol });
        if rol == "OPERADOR_PAGOS" {
            v["limite_operacion"] = json!("50000.00");
            v["limite_diario"] = json!("100000.00");
        }
        v
    };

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

// -----------------------------------------------------------------------------
// 0037: beneficiarios controladores y actuar por la empresa
// -----------------------------------------------------------------------------

/// Los beneficiarios controladores de la empresa: con verificación reforzada,
/// CURP para los mexicanos, la participación vigente en 100 % o menos, sin
/// repetir a nadie; solo altas y bajas; verificada, la empresa conserva al
/// menos uno. Una persona física no tiene beneficiarios controladores.
#[sqlx::test(migrations = "../migrations")]
async fn la_empresa_declara_a_sus_beneficiarios_controladores(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let op = api.operador(&pool).await;
    let rosa = persona(&api, &pool, &cfg, "Rosa").await;
    let e = api.registrar_empresa("tesoreria@dorado.mx", None).await;

    // Antes del expediente, no hay a quién declarar.
    verificar_de_nuevo(&api.app, &e.token).await;
    let socia = beneficiario("Rosa Prueba Socia", Some(curp("PUSR800101MDFRCS0")), "60");
    let (s, c) = api.rechazo(&e.token, "POST", BENEFICIARIOS, Some(socia.clone())).await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_SIN_EXPEDIENTE"));
    let (s, v) = api.post(&e.token, EXPEDIENTE, expediente(&rfc_moral("DCO150302AB"), "2015-03-02", &rosa.email)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    // Declarar pide verificación reforzada (la de una sesión nueva no está abierta).
    let otra = api.token(e.id).await;
    let (s, c) = api.rechazo(&otra, "POST", BENEFICIARIOS, Some(socia.clone())).await;
    assert_eq!((s, c.as_str()), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"));

    // Lo que la tabla no admite, antes de tocar nada.
    let mut sin_curp = socia.clone();
    sin_curp["curp"] = Value::Null;
    let mut curp_mala = socia.clone();
    curp_mala["curp"] = json!("PUSR800101MDFRCS01");
    let mut propiedad_cero = socia.clone();
    propiedad_cero["porcentaje_participacion"] = json!("0");
    let mut otro_sin_describir = socia.clone();
    otro_sin_describir["mecanismo_control"] = json!("OTRO");
    for (caso, cuerpo) in [
        ("mexicana sin CURP", sin_curp),
        ("CURP con otro dígito", curp_mala),
        ("propiedad en cero", propiedad_cero),
        ("otro mecanismo sin describir", otro_sin_describir),
    ] {
        let (s, v) = api.post(&e.token, BENEFICIARIOS, cuerpo).await;
        assert_eq!((s, &v["error"]["codigo"]), (StatusCode::BAD_REQUEST, &json!("VALIDACION")), "{caso}: {v}");
        assert!(!v.to_string().contains("PUSR800101"), "el error no repite la CURP: {v}");
    }

    let r = api.declarar(&e.token, socia.clone()).await;
    assert_eq!(
        (&r["porcentaje_participacion"], &r["registrado_por"]["tipo"], &r["baja"]),
        (&json!("60.00"), &json!("EMPRESA"), &Value::Null),
        "{r}"
    );
    let (s, c) = api.rechazo(&e.token, "POST", BENEFICIARIOS, Some(socia.clone())).await;
    assert_eq!((s, c.as_str()), (StatusCode::CONFLICT, "BENEFICIARIO_CONTROLADOR_DUPLICADO"));
    let (s, c) =
        api.rechazo(&e.token, "POST", BENEFICIARIOS, Some(beneficiario("John Prueba Partner", None, "40.01"))).await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "BENEFICIARIOS_CONTROLADORES_PORCENTAJE"));
    let partner = api.declarar(&e.token, beneficiario("John Prueba Partner", None, "40")).await;
    let mut consejero = beneficiario("Víctor Prueba Consejero", Some(curp("PUCV750505HDFRNC0")), "0");
    consejero["mecanismo_control"] = json!("DESIGNACION_ADMINISTRACION");
    let consejero = api.declarar(&e.token, consejero).await;

    let v = api.get(&e.token, BENEFICIARIOS).await;
    assert_eq!(
        (v["vigentes"].as_array().map(Vec::len), &v["participacion_vigente"], &v["estado_empresa"]),
        (Some(3), &json!("100.00"), &json!("EN_REVISION")),
        "{v}"
    );

    // Una baja, con su motivo; dos veces, no; un beneficiario de otra empresa no existe.
    let baja = |b: &Value| format!("{BENEFICIARIOS}/{}/baja", b["id"].as_str().unwrap());
    let (s, b) = api.post(&e.token, &baja(&consejero), json!({ "motivo": "Dejó el consejo de administración" })).await;
    assert_eq!((s, &b["baja"]["motivo"]), (StatusCode::OK, &json!("Dejó el consejo de administración")), "{b}");
    let (s, c) = api.rechazo(&e.token, "POST", &baja(&consejero), Some(json!({ "motivo": "Otra vez" }))).await;
    assert_eq!((s, c.as_str()), (StatusCode::CONFLICT, "BENEFICIARIO_CONTROLADOR_DADO_DE_BAJA"));
    let otra_empresa = api.registrar_empresa("finanzas@plata.mx", None).await;
    let (s, v) = api
        .post(&otra_empresa.token, EXPEDIENTE, expediente(&rfc_moral("PLA200115XY"), "2020-01-15", &rosa.email))
        .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    verificar_de_nuevo(&api.app, &otra_empresa.token).await;
    let (s, _) = api.rechazo(&otra_empresa.token, "POST", &baja(&partner), Some(json!({ "motivo": "Ajeno" }))).await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Verificada (con su representante y sus beneficiarios), conserva al menos uno.
    let papel = api.papel_en(&rosa.token, e.id).await;
    assert_eq!(api.responder(&rosa.token, &papel, "aceptar").await.0, StatusCode::OK);
    let (s, v) = api.dictaminar(&op, e.id, "VERIFICADA", None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let socia_id = r["id"].clone();
    let (s, _) = api.post(&e.token, &baja(&partner), json!({ "motivo": "Vendió su participación" })).await;
    assert_eq!(s, StatusCode::OK);
    let (s, c) = api
        .rechazo(&e.token, "POST", &baja(&json!({ "id": socia_id })), Some(json!({ "motivo": "Vendió todo" })))
        .await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "BENEFICIARIOS_CONTROLADORES_REQUERIDOS"));
    let v = api.get(&e.token, BENEFICIARIOS).await;
    assert_eq!((v["vigentes"].as_array().map(Vec::len), v["bajas"].as_array().map(Vec::len)), (Some(1), Some(2)));

    // Una persona física no tiene beneficiarios controladores.
    let (s, c) = api.rechazo(&rosa.token, "GET", BENEFICIARIOS, None).await;
    assert_eq!((s, c.as_str()), (StatusCode::UNPROCESSABLE_ENTITY, "EMPRESA_SOLO_PERSONA_MORAL"));

    // Nada de esto va a la bitácora de la aplicación con la CURP.
    api.sin_avisos();
}

/// Con su propia sesión y `X-Empresa-Id`, cada persona opera la bóveda de la
/// empresa con lo que su papel permite: el ADMIN_TESORERIA todo (papeles y
/// beneficiarios incluidos), el OPERADOR_PAGOS pagos y conversiones dentro de
/// sus límites por operación y por día (el oro también cuenta), el
/// AUDITOR_EXTERNO solo lee; sin papel, nada; lo personal nunca se usa a nombre
/// de la empresa; todo queda en la bitácora de la empresa.
#[sqlx::test(migrations = "../migrations")]
async fn cada_papel_actua_por_la_empresa_con_lo_suyo(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let op = api.operador(&pool).await;
    let rosa = persona(&api, &pool, &cfg, "Rosa").await;
    let ana = persona(&api, &pool, &cfg, "Ana").await;
    let beto = persona(&api, &pool, &cfg, "Beto").await;
    let dani = persona(&api, &pool, &cfg, "Dani").await;
    let destino = cliente(&pool, &cfg, "Ernesto").await;
    let e = api.empresa_verificada(&op, "tesoreria@dorado.mx", &rfc_moral("DCO150302AB"), "2015-03-02", &rosa).await;
    depositar(&pool, &cfg, e.cuenta_id, "100000").await;
    let empresa = e.id.to_string();
    let por = |token: &str, metodo: &str, ruta: &str, cuerpo: Option<Value>| {
        let (app, empresa) = (api.app.clone(), empresa.clone());
        let (token, metodo, ruta) = (token.to_owned(), metodo.to_owned(), ruta.to_owned());
        async move { llamar_por_empresa(&app, &metodo, &ruta, &token, &empresa, cuerpo).await }
    };
    let codigo = |v: &Value| v["error"]["codigo"].as_str().unwrap_or_default().to_owned();
    let pago = |monto: &str, clave: &str| json!({ "clabe_destino": destino.cuenta_ifpe.clabe, "monto": monto, "clave_idempotencia": format!("pago-empresa-{clave}") });

    // Los límites van con un OPERADOR_PAGOS, bien formados.
    verificar_de_nuevo(&api.app, &e.token).await;
    for cuerpo in [
        json!({ "email": ana.email, "rol": "OPERADOR_PAGOS" }),
        json!({ "email": ana.email, "rol": "OPERADOR_PAGOS", "limite_operacion": "2000", "limite_diario": "1500" }),
        json!({ "email": ana.email, "rol": "OPERADOR_PAGOS", "limite_operacion": "0", "limite_diario": "1500" }),
        json!({ "email": ana.email, "rol": "OPERADOR_PAGOS", "limite_operacion": "1.001", "limite_diario": "1500" }),
        json!({ "email": beto.email, "rol": "AUDITOR_EXTERNO", "limite_operacion": "1", "limite_diario": "1" }),
    ] {
        let (s, c) = api.rechazo(&e.token, "POST", USUARIOS, Some(cuerpo.clone())).await;
        assert_eq!((s, c.as_str()), (StatusCode::BAD_REQUEST, "VALIDACION"), "{cuerpo}");
    }
    let operador =
        json!({ "email": ana.email, "rol": "OPERADOR_PAGOS", "limite_operacion": "1000", "limite_diario": "1500" });
    let (s, a) = api.post(&e.token, USUARIOS, operador.clone()).await;
    assert_eq!(
        (s, &a["limite_operacion"], &a["limite_diario"]),
        (StatusCode::CREATED, &json!("1000.00"), &json!("1500.00")),
        "{a}"
    );
    let mut otros_limites = operador.clone();
    otros_limites["limite_diario"] = json!("9000");
    let (s, c) = api.rechazo(&e.token, "POST", USUARIOS, Some(otros_limites)).await;
    assert_eq!((s, c.as_str()), (StatusCode::CONFLICT, "PAPEL_VIGENTE"), "otros límites: se revoca y se otorga otro");
    let (s, _) = api.post(&e.token, USUARIOS, json!({ "email": beto.email, "rol": "AUDITOR_EXTERNO" })).await;
    assert_eq!(s, StatusCode::CREATED);
    for p in [&ana, &beto] {
        let papel = api.papel_en(&p.token, e.id).await;
        assert_eq!(api.responder(&p.token, &papel, "aceptar").await.0, StatusCode::OK);
    }

    // Sin papel, nada; una cabecera que no es un id, tampoco.
    let (s, v) = por(&dani.token, "GET", "/api/v1/ifpe/cuenta", None).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE".into()), "{v}");
    let (s, v) = llamar_por_empresa(&api.app, "GET", "/api/v1/ifpe/cuenta", &dani.token, "no-es-un-id", None).await;
    assert_eq!((s, codigo(&v)), (StatusCode::BAD_REQUEST, "VALIDACION".into()), "{v}");

    // El AUDITOR_EXTERNO lee la bóveda, el centro fiscal, el expediente y los papeles de la empresa...
    let (s, cuenta) = por(&beto.token, "GET", "/api/v1/ifpe/cuenta", None).await;
    assert_eq!((s, &cuenta["id"]), (StatusCode::OK, &json!(e.cuenta_id.to_string())), "{cuenta}");
    for ruta in [
        "/api/v1/ifpe/movimientos",
        "/api/v1/wealth/impuestos",
        "/api/v1/kyc/empresa",
        "/api/v1/empresa/usuarios",
        "/api/v1/vault",
    ] {
        let (s, v) = por(&beto.token, "GET", ruta, None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
    }
    let (s, a) = por(&beto.token, "GET", "/api/v1/empresa/actuacion", None).await;
    assert_eq!(
        (s, &a["rol"], &a["permisos"]),
        (
            StatusCode::OK,
            &json!("AUDITOR_EXTERNO"),
            &json!({ "lectura": true, "operacion": false, "administracion": false })
        ),
        "{a}"
    );
    // Cada ruta de lectura de la lista le sirve (sus transacciones son de solo lectura), aunque la
    // empresa aún no tenga cuenta en oro ni movimientos.
    use synthetic_capital::{kyc::empresa::Permiso, routes::actuacion::RUTAS};
    for (metodo, ruta, permiso) in RUTAS {
        if *metodo != "GET" || *permiso != Permiso::Lectura || ruta.contains('{') {
            continue;
        }
        let (s, v) = por(&beto.token, "GET", &format!("/api/v1{ruta}"), None).await;
        assert_ne!(codigo(&v), "ROL_EMPRESA_INSUFICIENTE", "GET {ruta}: {v}");
        // La prueba de reserva de una cuenta que aún no entra a un corte llega en el siguiente.
        assert!(
            s.is_success() || s == StatusCode::NOT_FOUND || codigo(&v) == "PRUEBA_PENDIENTE",
            "GET {ruta}: {s} {v}"
        );
    }
    // ...y nada más: ni cotizar (escribe una cotización), ni pagar, ni delegar.
    verificar_de_nuevo(&api.app, &beto.token).await;
    for (metodo, ruta, cuerpo) in [
        ("GET", "/api/v1/ifpe/oro/cotizacion", None),
        ("GET", "/api/v1/wealth/fx/quote", None),
        ("POST", "/api/v1/ifpe/transferencias", Some(pago("10", "auditor"))),
        ("POST", USUARIOS, Some(json!({ "email": dani.email, "rol": "AUDITOR_EXTERNO" }))),
        ("POST", BENEFICIARIOS, Some(beneficiario("Nadie Prueba", None, "1"))),
    ] {
        let (s, v) = por(&beto.token, metodo, ruta, cuerpo).await;
        assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE".into()), "{metodo} {ruta}: {v}");
    }
    // Lo personal nunca va a nombre de la empresa (ni con un papel).
    for (metodo, ruta) in [
        ("GET", "/api/v1/kyc/expediente"),
        ("POST", "/api/v1/wealth/linked-accounts/link"),
        ("POST", "/api/v1/auth/step-up"),
        ("GET", "/api/v1/kyc/beneficiarios"),
    ] {
        let (s, v) = por(&rosa.token, metodo, ruta, Some(json!({}))).await;
        assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE".into()), "{metodo} {ruta}: {v}");
    }

    // El OPERADOR_PAGOS pide pagos desde la bóveda de la empresa, con su verificación reforzada, y Rosa
    // (ADMIN_TESORERIA) los aprueba (0038)...
    let aprobar = |token: &str, pedido: &Value| {
        let (app, empresa, token, a) =
            (api.app.clone(), empresa.clone(), token.to_owned(), pedido["aprobacion"].clone());
        async move {
            let ruta = format!("/api/v1/empresa/aprobaciones/{}/aprobar", a["id"].as_str().unwrap());
            llamar_por_empresa(&app, "POST", &ruta, &token, &empresa, Some(json!({ "huella": a["huella"] }))).await
        }
    };
    verificar_de_nuevo(&api.app, &rosa.token).await;
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("800", "a1"))).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO".into()), "{v}");
    verificar_de_nuevo(&api.app, &ana.token).await;
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("800", "a1"))).await;
    assert_eq!((s, &v["aprobacion"]["estado"]), (StatusCode::ACCEPTED, &json!("PENDIENTE")), "{v}");
    let primero = v["aprobacion"]["id"].clone();
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("800", "a1"))).await;
    assert_eq!((s, &v["aprobacion"]["id"]), (StatusCode::ACCEPTED, &primero), "la misma clave no pide dos veces: {v}");
    assert_eq!(saldo_ifpe(&pool, destino.cuenta_ifpe.id).await.0, d("0"), "pedir no paga");
    let (s, v) = aprobar(&rosa.token, &v).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("EJECUTADA")), "{v}");
    // ...hasta su límite por operación...
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("1000.01", "a2"))).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "LIMITE_PAPEL_EXCEDIDO".into()), "{v}");
    // ...el oro cuenta en su día (600 pesos de oro)...
    let (s, q) = por(&ana.token, "GET", "/api/v1/ifpe/oro/cotizacion", None).await;
    assert_eq!(s, StatusCode::OK, "{q}");
    let ask: rust_decimal::Decimal = q["ask"].as_str().unwrap().parse().unwrap();
    let mg = (d("600") * d("1000000") / ask).floor() / d("1000");
    let conversion = json!({
        "quote_id": q["quote_id"], "direction": "MXN_TO_GOLD", "amount": "600.00",
        "expected_credit": format!("{mg:.3}"), "idempotency_key": "oro-empresa-a3",
    });
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/oro/convertir", Some(conversion)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    // ...y su límite diario: 800 + 600 + 200 excede 1 500; 100, no.
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("200", "a4"))).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "LIMITE_PAPEL_EXCEDIDO".into()), "{v}");
    let (s, v) = por(&ana.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("100", "a5"))).await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");
    assert_eq!(aprobar(&rosa.token, &v).await.0, StatusCode::OK);
    let (s, a) = por(&ana.token, "GET", "/api/v1/empresa/actuacion", None).await;
    assert_eq!(
        (s, &a["rol"], &a["usado_hoy"], &a["disponible_hoy"], &a["permisos"]["administracion"]),
        (StatusCode::OK, &json!("OPERADOR_PAGOS"), &json!("1500.00"), &json!("0.00"), &json!(false)),
        "{a}"
    );
    // No delega ni declara beneficiarios.
    let (s, v) =
        por(&ana.token, "POST", USUARIOS, Some(json!({ "email": dani.email, "rol": "AUDITOR_EXTERNO" }))).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE".into()), "{v}");
    assert_eq!(saldo_ifpe(&pool, destino.cuenta_ifpe.id).await.0, d("900"));

    // El ADMIN_TESORERIA, sin límites, también pide pagos (si otra persona puede aprobarlos), delega y declara
    // beneficiarios por la empresa.
    let (s, v) = por(&rosa.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("5000", "r1"))).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SIN_SEGUNDO_APROBADOR".into()), "{v}");
    let elena = persona(&api, &pool, &cfg, "Elena").await;
    api.delegar(&e, &elena, json!({ "rol": "ADMIN_TESORERIA" })).await;
    verificar_de_nuevo(&api.app, &elena.token).await;
    let (s, v) = por(&rosa.token, "POST", "/api/v1/ifpe/transferencias", Some(pago("5000", "r1"))).await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");
    assert_eq!(aprobar(&elena.token, &v).await.0, StatusCode::OK);
    let (s, d_papel) =
        por(&rosa.token, "POST", USUARIOS, Some(json!({ "email": dani.email, "rol": "AUDITOR_EXTERNO" }))).await;
    assert_eq!(s, StatusCode::CREATED, "{d_papel}");
    let revocar = format!("{USUARIOS}/{}/revocar", d_papel["id"].as_str().unwrap());
    let (s, v) = por(&rosa.token, "POST", &revocar, None).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("REVOCADO")), "{v}");
    let (s, b) = por(&rosa.token, "POST", BENEFICIARIOS, Some(beneficiario("Nueva Prueba Socia", None, "0.00"))).await;
    // Por propiedad con 0 % no; por derechos de voto, sí.
    assert_eq!((s, codigo(&b)), (StatusCode::BAD_REQUEST, "VALIDACION".into()), "{b}");
    let mut voto = beneficiario("Nueva Prueba Socia", None, "0");
    voto["mecanismo_control"] = json!("DERECHOS_DE_VOTO");
    let (s, b) = por(&rosa.token, "POST", BENEFICIARIOS, Some(voto)).await;
    assert_eq!(
        (s, &b["registrado_por"]),
        (StatusCode::CREATED, &json!({ "tipo": "PERSONA", "email": rosa.email })),
        "{b}"
    );

    // La bitácora de la empresa: quién, con qué papel, qué y por cuánto.
    let bitacora = api.get(&e.token, "/api/v1/empresa/operaciones").await;
    let filas: Vec<(String, String, Value)> = bitacora
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .map(|o| {
            (
                o["persona_email"].as_str().unwrap().to_owned(),
                o["accion"].as_str().unwrap().to_owned(),
                o["monto_mxn"].clone(),
            )
        })
        .collect();
    let monto = |m: &str| json!(m);
    assert_eq!(
        filas,
        vec![
            (ana.email.clone(), "PAGO_SOLICITADO".into(), Value::Null),
            (ana.email.clone(), "MXN_TRANSFERENCIA".into(), monto("800.00")),
            (rosa.email.clone(), "PAGO_APROBADO".into(), Value::Null),
            (ana.email.clone(), "MXN_COMPRA_ORO".into(), monto("600.00")),
            (ana.email.clone(), "ORO_COMPRA_ORO".into(), Value::Null),
            (ana.email.clone(), "PAGO_SOLICITADO".into(), Value::Null),
            (ana.email.clone(), "MXN_TRANSFERENCIA".into(), monto("100.00")),
            (rosa.email.clone(), "PAGO_APROBADO".into(), Value::Null),
            (rosa.email.clone(), "PAGO_SOLICITADO".into(), Value::Null),
            (rosa.email.clone(), "MXN_TRANSFERENCIA".into(), monto("5000.00")),
            (elena.email.clone(), "PAGO_APROBADO".into(), Value::Null),
            (rosa.email.clone(), "PAPEL_OTORGADO".into(), Value::Null),
            (rosa.email.clone(), "PAPEL_REVOCADO".into(), Value::Null),
            (rosa.email.clone(), "BENEFICIARIO_ALTA".into(), Value::Null),
        ],
        "{bitacora}"
    );
    // El AUDITOR_EXTERNO la lee también; la propia empresa no "actúa" por sí misma.
    let (s, v) = por(&beto.token, "GET", "/api/v1/empresa/operaciones", None).await;
    assert_eq!((s, v.as_array().map(Vec::len)), (StatusCode::OK, Some(14)), "{v}");
    let (s, v) = llamar_json(&api.app, "GET", "/api/v1/empresa/actuacion", Some(&e.token), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND, "{v}");

    // Un contrato a nombre de la empresa lo acepta su ADMIN_TESORERIA, desde su sesión.
    let (_, contratos) = llamar_json(&api.app, "GET", "/api/v1/legal/contratos", None, None).await;
    let ifpe = contratos.as_array().unwrap().iter().find(|c| c["codigo"] == "IFPE_CUENTA").unwrap().clone();
    let aceptar = json!({ "version": ifpe["version"], "hash_contenido": ifpe["hash_contenido"] });
    let ruta = "/api/v1/legal/contratos/IFPE_CUENTA/aceptar";
    let (s, v) = por(&ana.token, "POST", ruta, Some(aceptar.clone())).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE".into()), "{v}");
    let (s, v) = por(&rosa.token, "POST", ruta, Some(aceptar)).await;
    assert_eq!((s, &v["aceptado_por"]), (StatusCode::CREATED, &json!(rosa.id.to_string())), "{v}");
    let firmados = api.get(&e.token, "/api/v1/wealth/contratos").await;
    assert_eq!(
        (&firmados[0]["code"], &firmados[0]["accepted_by"]),
        (&json!("IFPE_CUENTA"), &json!({ "kind": "TREASURY_ADMIN", "email": rosa.email })),
        "{firmados}"
    );

    // Revocado, el papel deja de servir en la siguiente petición.
    let usuarios = api.get(&e.token, USUARIOS).await;
    let papel_beto = usuarios["usuarios"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["persona"]["email"] == json!(beto.email))
        .unwrap()
        .clone();
    verificar_de_nuevo(&api.app, &e.token).await;
    let (s, _) =
        api.post(&e.token, &format!("{USUARIOS}/{}/revocar", papel_beto["id"].as_str().unwrap()), json!({})).await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = por(&beto.token, "GET", "/api/v1/ifpe/cuenta", None).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE".into()), "{v}");

    verificar_invariantes(&pool).await;
    api.sin_avisos();
}

// -----------------------------------------------------------------------------
// Cuatro ojos en los pagos de la empresa, y la sesión de cada salida (0038)
// -----------------------------------------------------------------------------

const APROBACIONES: &str = "/api/v1/empresa/aprobaciones";

/// Una empresa con 100 000 pesos: Rosa (su representante) y Elena administran
/// la tesorería; Ana opera pagos (20 000 por operación, 50 000 al día). Todas
/// con su verificación reforzada. Beto es un cliente que recibe.
struct Tesoreria {
    api: Api,
    pool: PgPool,
    cfg: Config,
    empresa: Empresa,
    rosa: Rep,
    elena: Rep,
    ana: Rep,
    beto: synthetic_capital::kyc::Registro,
}

impl Tesoreria {
    async fn nueva(pool: PgPool) -> Self {
        let mut cfg = preparar(&pool).await;
        cfg.spei.transferencias_terceros = true;
        let api = Api::nueva(&pool, cfg.clone());
        let op = api.operador(&pool).await;
        let rosa = persona(&api, &pool, &cfg, "Rosa").await;
        let elena = persona(&api, &pool, &cfg, "Elena").await;
        let ana = persona(&api, &pool, &cfg, "Ana").await;
        let beto = cliente(&pool, &cfg, "Beto").await;
        let rfc = rfc_moral("DCO150302AB");
        let empresa = api.empresa_verificada(&op, "tesoreria@dorado.mx", &rfc, "2015-03-02", &rosa).await;
        depositar(&pool, &cfg, empresa.cuenta_id, "100000").await;
        api.delegar(&empresa, &elena, json!({ "rol": "ADMIN_TESORERIA" })).await;
        let operador = json!({ "rol": "OPERADOR_PAGOS", "limite_operacion": "20000", "limite_diario": "50000" });
        api.delegar(&empresa, &ana, operador).await;
        for p in [&rosa, &elena, &ana] {
            verificar_de_nuevo(&api.app, &p.token).await;
        }
        Self { api, pool, cfg, empresa, rosa, elena, ana, beto }
    }

    async fn por(&self, token: &str, metodo: &str, ruta: &str, cuerpo: Option<Value>) -> (StatusCode, Value) {
        let (s, v) = llamar_por_empresa(&self.api.app, metodo, ruta, token, &self.empresa.id.to_string(), cuerpo).await;
        self.api.vistas.lock().unwrap().push(v.to_string());
        (s, v)
    }

    /// Ana pide una transferencia de `monto` pesos a Beto: la solicitud.
    async fn pedir(&self, monto: &str) -> Value {
        self.pedir_por(&self.ana.token, monto).await
    }

    async fn pedir_por(&self, token: &str, monto: &str) -> Value {
        let cuerpo =
            json!({ "clabe_destino": self.beto.cuenta_ifpe.clabe, "monto": monto, "clave_idempotencia": llave() });
        let (s, v) = self.por(token, "POST", "/api/v1/ifpe/transferencias", Some(cuerpo)).await;
        assert_eq!(s, StatusCode::ACCEPTED, "{v}");
        v["aprobacion"].clone()
    }

    async fn aprobar(&self, token: &str, a: &Value) -> (StatusCode, Value) {
        let ruta = format!("{APROBACIONES}/{}/aprobar", a["id"].as_str().unwrap());
        self.por(token, "POST", &ruta, Some(json!({ "huella": a["huella"] }))).await
    }

    async fn rechazar(&self, token: &str, a: &Value) -> (StatusCode, Value) {
        let ruta = format!("{APROBACIONES}/{}/rechazar", a["id"].as_str().unwrap());
        self.por(token, "POST", &ruta, Some(json!({ "motivo": "No reconozco al proveedor" }))).await
    }

    async fn cancelar(&self, token: &str, a: &Value) -> (StatusCode, Value) {
        self.por(token, "POST", &format!("{APROBACIONES}/{}/cancelar", a["id"].as_str().unwrap()), None).await
    }

    async fn estado(&self, a: &Value) -> Value {
        let (s, v) =
            self.por(&self.rosa.token, "GET", &format!("{APROBACIONES}/{}", a["id"].as_str().unwrap()), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn saldos(&self) -> (rust_decimal::Decimal, rust_decimal::Decimal) {
        (
            saldo_ifpe(&self.pool, self.empresa.cuenta_id).await.0,
            saldo_ifpe(&self.pool, self.beto.cuenta_ifpe.id).await.0,
        )
    }

    /// Los seis caminos que sacan dinero u oro: ruta, tipo y cuerpo. La empresa
    /// ya tiene oro y una cuenta vinculada; la cotización es de `token`.
    async fn seis_salidas(&self, token: &str, por_empresa: Option<Uuid>) -> [(&'static str, &'static str, Value); 6] {
        let (propia, tercero) = ("012180001234567899", "014180001111222239");
        let cuenta = vincular(&self.pool, self.empresa.id, propia).await.unwrap();
        self.comprar_oro("30000").await;
        let cotizar = "/api/v1/ifpe/oro/cotizacion";
        let (_, q) = match por_empresa {
            Some(_) => self.por(token, "GET", cotizar, None).await,
            None => self.api.llamar("GET", cotizar, token, None).await,
        };
        let mg = (d("1000") * d("1000000") / d(q["bid"].as_str().unwrap())).ceil() / d("1000");
        let beto = self.beto.cuenta_ifpe.clabe.as_str();
        [
            (
                "/api/v1/spei/transfer",
                "SPEI_TERCERO",
                json!({ "clabe_destino": tercero, "beneficiario_nombre": "Proveedor Externo", "monto": "1500.00",
                    "concepto": "Factura 81", "referencia_numerica": 81, "clave_idempotencia": llave() }),
            ),
            (
                "/api/v1/wealth/withdraw",
                "RETIRO",
                json!({ "linked_account_id": cuenta, "amount": "700.00", "idempotency_key": llave() }),
            ),
            (
                "/api/v1/ifpe/retiros",
                "RETIRO",
                json!({ "monto": "300.00", "clabe_destino": propia, "clave_idempotencia": llave() }),
            ),
            (
                "/api/v1/wealth/gold/pay-spei",
                "PAGO_ORO_SPEI",
                json!({ "quote_id": q["quote_id"], "amount": "1000.00", "expected_gold_mg": format!("{mg:.3}"),
                    "linked_account_id": cuenta, "idempotency_key": llave() }),
            ),
            (
                "/api/v1/ifpe/transferencias",
                "TRANSFERENCIA_MXN",
                json!({ "clabe_destino": beto, "monto": "250.00", "clave_idempotencia": llave() }),
            ),
            (
                "/api/v1/ifpe/oro/transferencias",
                "TRANSFERENCIA_ORO",
                json!({ "destination_clabe": beto, "amount_mg": "500.000", "idempotency_key": llave() }),
            ),
        ]
    }

    /// La empresa compra oro con `mxn` pesos (convertir no saca nada: no pide aprobación).
    async fn comprar_oro(&self, mxn: &str) {
        let (s, q) = self.por(&self.rosa.token, "GET", "/api/v1/ifpe/oro/cotizacion", None).await;
        assert_eq!(s, StatusCode::OK, "{q}");
        let mg = (d(mxn) * d("1000000") / d(q["ask"].as_str().unwrap())).floor() / d("1000");
        let cuerpo = json!({
            "quote_id": q["quote_id"], "direction": "MXN_TO_GOLD", "amount": mxn,
            "expected_credit": format!("{mg:.3}"), "idempotency_key": llave(),
        });
        let (s, v) = self.por(&self.rosa.token, "POST", "/api/v1/ifpe/oro/convertir", Some(cuerpo)).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
    }

    /// Ana pide pagar `monto` pesos con oro a la cuenta vinculada `cuenta`.
    async fn pedir_con_oro(&self, monto: &str, cuenta: Uuid) -> Value {
        let (_, q) = self.por(&self.ana.token, "GET", "/api/v1/ifpe/oro/cotizacion", None).await;
        let bid = d(q["bid"].as_str().unwrap());
        let mg = (d(monto) * d("1000000") / bid).ceil() / d("1000");
        let cuerpo = json!({
            "quote_id": q["quote_id"], "amount": monto, "expected_gold_mg": format!("{mg:.3}"),
            "linked_account_id": cuenta, "idempotency_key": llave(),
        });
        let (s, v) = self.por(&self.ana.token, "POST", "/api/v1/wealth/gold/pay-spei", Some(cuerpo)).await;
        assert_eq!(s, StatusCode::ACCEPTED, "{v}");
        v["aprobacion"].clone()
    }
}

/// Una clave de idempotencia como la manda un cliente.
fn llave() -> String {
    Uuid::new_v4().to_string()
}

fn codigo_de(v: &Value) -> &str {
    v["error"]["codigo"].as_str().unwrap_or_default()
}

/// `(sesión que lo pidió, sesión que lo cerró)` de una solicitud.
async fn sesiones_de(pool: &PgPool, a: &Value) -> (String, Option<String>) {
    sqlx::query_as(
        "SELECT sesion_creacion_id::text, sesion_cierre_id::text FROM kyc.solicitudes_pago_empresa WHERE id = $1::uuid",
    )
    .bind(a["id"].as_str().unwrap())
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Los seis caminos que sacan dinero u oro: a nombre de la empresa ninguno
/// paga; otra persona lo aprueba y cada salida lleva la sesión de quien aprobó.
#[sqlx::test(migrations = "../migrations")]
async fn cada_salida_de_la_empresa_espera_a_otra_persona(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let casos = t.seis_salidas(&t.ana.token, Some(t.empresa.id)).await;
    let cuantas = "SELECT (SELECT count(*) FROM ifpe.spei_outbound) + (SELECT count(*) FROM ifpe.transferencias_oro) \
                          + (SELECT count(*) FROM ifpe.transacciones WHERE tipo = 'TRANSFERENCIA')";
    let antes = t.saldos().await;
    let mut pedidas = Vec::new();
    for (ruta, tipo, cuerpo) in &casos {
        let (s, v) = t.por(&t.ana.token, "POST", ruta, Some(cuerpo.clone())).await;
        let a = &v["aprobacion"];
        assert_eq!(
            (s, &a["tipo"], &a["estado"]),
            (StatusCode::ACCEPTED, &json!(tipo), &json!("PENDIENTE")),
            "{ruta}: {v}"
        );
        assert_eq!((&a["puede_decidir"], &a["puede_cancelar"]), (&json!(false), &json!(true)), "{v}");
        // La misma clave: la misma solicitud. Con otro importe, no.
        let (s, otra) = t.por(&t.ana.token, "POST", ruta, Some(cuerpo.clone())).await;
        assert_eq!((s, &otra["aprobacion"]["id"]), (StatusCode::ACCEPTED, &a["id"]), "{ruta}: {otra}");
        let mut distinto = cuerpo.clone();
        for campo in ["monto", "amount", "amount_mg"] {
            if distinto.get(campo).is_some() {
                distinto[campo] = json!("1.00");
            }
        }
        let (s, v) = t.por(&t.ana.token, "POST", ruta, Some(distinto)).await;
        assert_eq!((s, codigo_de(&v)), (StatusCode::CONFLICT, "CLAVE_IDEMPOTENCIA_REUTILIZADA"), "{ruta}: {v}");
        pedidas.push(a.clone());
    }
    assert_eq!(sqlx::query_scalar::<_, i64>(cuantas).fetch_one(&pool).await.unwrap(), 0, "nada salió");
    assert_eq!(t.saldos().await, antes);

    let sesion_elena = sesion_de(&t.elena.token);
    for a in &pedidas {
        let (s, v) = t.aprobar(&t.elena.token, a).await;
        assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("EJECUTADA")), "{a}: {v}");
        assert_eq!(v["decidida_por"]["email"], json!(t.elena.email));
        assert_eq!(sesiones_de(&pool, a).await, (sesion_de(&t.ana.token), Some(sesion_elena.clone())));
        // Repetir la aprobación no paga otra vez.
        let (s, v2) = t.aprobar(&t.elena.token, a).await;
        assert_eq!((s, &v2), (StatusCode::OK, &v));
    }
    assert_eq!(sqlx::query_scalar::<_, i64>(cuantas).fetch_one(&pool).await.unwrap(), 6);
    // Pesos: 1 500 + 700 + 300 + 250 (el pago con oro entra y sale); Beto recibe 250.
    assert_eq!(t.saldos().await, (antes.0 - d("2750"), d("250")));

    // Cada salida lleva la sesión de quien la aprobó, y su renglón de la bitácora.
    let sesiones: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT sesion_id::text FROM ifpe.spei_outbound UNION ALL SELECT sesion_id::text FROM ifpe.transferencias_oro \
         UNION ALL SELECT sesion_id::text FROM ifpe.pagos_oro_spei \
         UNION ALL SELECT sesion_id::text FROM ifpe.transacciones WHERE tipo IN ('TRANSFERENCIA', 'RETIRO')",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(sesiones, vec![Some(sesion_elena); 4 + 1 + 1 + 1 + 4]);
    let ligadas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM kyc.solicitudes_pago_empresa s JOIN kyc.operaciones_empresa o ON o.id = s.operacion_id \
          WHERE o.accion = 'PAGO_APROBADO' AND o.usuario_id = s.decidida_por AND o.referencia_id = s.id \
            AND num_nonnulls(s.spei_outbound_id, s.transaccion_id, s.transferencia_oro_id) = 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(ligadas, 6);
    // Los límites que cuentan son los de Ana, que los pidió.
    let (_, a) = t.por(&t.ana.token, "GET", "/api/v1/empresa/actuacion", None).await;
    assert!(d(a["usado_hoy"].as_str().unwrap()) >= d("3750"), "{a}");
    verificar_invariantes(&pool).await;
    t.api.sin_avisos();
}

/// La cuenta de la empresa no pide pagos por ninguno de los seis caminos, ni
/// aprueba, rechaza o cancela los de nadie: solo lee. La base de datos lo repite.
#[sqlx::test(migrations = "../migrations")]
async fn la_cuenta_de_la_empresa_no_pide_ni_decide_pagos(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let casos = t.seis_salidas(&t.empresa.token, None).await;
    verificar_de_nuevo(&t.api.app, &t.empresa.token).await;
    let antes = t.saldos().await;
    for (ruta, _, cuerpo) in casos {
        let (s, v) = t.api.post(&t.empresa.token, ruta, cuerpo).await;
        assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "EMPRESA_NO_PIDE_PAGOS"), "{ruta}: {v}");
    }
    let (pedidas, avisos): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM kyc.solicitudes_pago_empresa), (SELECT count(*) FROM kyc.avisos_pago_empresa)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((pedidas, avisos), (0, 0));

    let a = t.pedir("100").await;
    for (accion, cuerpo) in [
        ("aprobar", json!({ "huella": a["huella"] })),
        ("rechazar", json!({ "motivo": "No lo reconozco" })),
        ("cancelar", json!({})),
    ] {
        let ruta = format!("{APROBACIONES}/{}/{accion}", a["id"].as_str().unwrap());
        let (s, v) = t.api.post(&t.empresa.token, &ruta, cuerpo).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{accion}: {v}");
    }
    let vista = t.api.get(&t.empresa.token, APROBACIONES).await;
    assert_eq!((&vista[0]["id"], &vista[0]["estado"]), (&a["id"], &json!("PENDIENTE")), "la lee: {vista}");
    assert_eq!((&vista[0]["puede_decidir"], &vista[0]["puede_cancelar"]), (&json!(false), &json!(false)));
    assert_eq!(t.saldos().await, antes);

    // Aunque el backend se equivocara: la función no la acepta y la tabla tampoco.
    let sesion = sesion_de(&t.empresa.token);
    let pedir = format!(
        "SELECT * FROM kyc.solicitar_pago_empresa('{0}', 'TRANSFERENCIA_MXN', \
                '{{\"clabe\": \"{1}\", \"monto\": \"5.00\", \"concepto\": null}}', 5, 'x-1', '{sesion}')",
        t.empresa.id, t.beto.cuenta_ifpe.clabe
    );
    let e = como(&pool, synthetic_capital::db::Rol::Kyc, &pedir).await.unwrap_err();
    assert!(e.contains("SC_EMPRESA_NO_PIDE_PAGOS"), "{e}");
    let e = sqlx::query(
        "INSERT INTO kyc.solicitudes_pago_empresa (empresa_id, tipo, carga, monto_mxn, clave_idempotencia, creada_por, \
                sesion_creacion_id) \
         SELECT empresa_id, tipo, carga, monto_mxn, 'x-2', empresa_id, $1::uuid FROM kyc.solicitudes_pago_empresa",
    )
    .bind(&sesion)
    .execute(&pool)
    .await
    .unwrap_err()
    .to_string();
    assert!(e.contains("ck_pago_empresa_persona"), "{e}");
}

const NOTIFICACIONES: &str = "/api/v1/wealth/notifications";

/// `(tipo, solicitud)` de los avisos de pagos de empresa de `p`, del más nuevo al más antiguo.
async fn avisos(t: &Tesoreria, p: &Rep) -> Vec<(String, String)> {
    let v = t.api.get(&p.token, NOTIFICACIONES).await;
    let suyos = v["notifications"].as_array().unwrap().iter().filter(|n| n["id"].as_str().unwrap().starts_with("pe-"));
    suyos
        .map(|n| {
            assert_eq!(
                (&n["category"], &n["name"]),
                (&json!("TRANSFERS"), &json!("Dorado Comercial, S.A. de C.V.")),
                "{n}"
            );
            (n["kind"].as_str().unwrap().to_owned(), n["reference_id"].as_str().unwrap().to_owned())
        })
        .collect()
}

/// Sin correo configurado: quienes pueden aprobar se enteran en la aplicación
/// cuando se pide un pago, y quien lo pidió, cuando se resuelve.
#[sqlx::test(migrations = "../migrations")]
async fn cada_quien_recibe_su_aviso_sin_correo(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    assert!(t.cfg.correo.is_none(), "sin proveedor de correo");
    let id = |a: &Value| a["id"].as_str().unwrap().to_owned();
    let uno = |tipo: &str, a: &Value| (tipo.to_owned(), id(a));

    // Ana (OPERADOR_PAGOS) pide: se enteran Rosa y Elena, no ella ni Beto ni la empresa.
    let pagado = t.pedir("1000").await;
    for p in [&t.rosa, &t.elena] {
        assert_eq!(avisos(&t, p).await, [uno("PAYMENT_NEEDS_APPROVAL", &pagado)]);
    }
    assert_eq!(avisos(&t, &t.ana).await, []);
    // Repetir la misma petición no avisa otra vez, y Rosa no se avisa a sí misma de lo que pide.
    let rechazado = t.pedir_por(&t.rosa.token, "200").await;
    assert_eq!(avisos(&t, &t.rosa).await.len(), 1);
    assert_eq!(
        avisos(&t, &t.elena).await,
        [uno("PAYMENT_NEEDS_APPROVAL", &rechazado), uno("PAYMENT_NEEDS_APPROVAL", &pagado)]
    );

    // Quien pidió se entera de lo que pasó: aprobado, rechazado...
    assert_eq!(t.aprobar(&t.elena.token, &pagado).await.0, StatusCode::OK);
    assert_eq!(avisos(&t, &t.ana).await, [uno("COMPANY_PAYMENT_APPROVED", &pagado)]);
    assert_eq!(t.rechazar(&t.elena.token, &rechazado).await.0, StatusCode::OK);
    assert_eq!(avisos(&t, &t.rosa).await[0], uno("COMPANY_PAYMENT_REJECTED", &rechazado));
    // ...vencido...
    let vencido = t.pedir("300").await;
    adelantar_un_dia(&pool, &vencido).await;
    assert_eq!(synthetic_capital::kyc::aprobaciones::vencer(&pool).await.unwrap(), 1);
    assert_eq!(avisos(&t, &t.ana).await[0], uno("COMPANY_PAYMENT_EXPIRED", &vencido));
    // ...o que no pudo hacerse. El motivo no va en el aviso.
    let grande = t.pedir_por(&t.rosa.token, "90000").await;
    let chico = t.pedir("15000").await;
    assert_eq!(t.aprobar(&t.elena.token, &grande).await.0, StatusCode::OK);
    assert_eq!(t.aprobar(&t.elena.token, &chico).await.0, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(avisos(&t, &t.ana).await[0], uno("COMPANY_PAYMENT_FAILED", &chico));
    let v = t.api.get(&t.ana.token, NOTIFICACIONES).await;
    assert!(!v.to_string().contains("SALDO_INSUFICIENTE") && !v.to_string().contains("reconozco"), "{v}");
    // Cancelar lo propio no avisa a nadie.
    let cancelado = t.pedir("10").await;
    let antes = avisos(&t, &t.ana).await;
    assert_eq!(t.cancelar(&t.ana.token, &cancelado).await.0, StatusCode::OK);
    assert_eq!(avisos(&t, &t.ana).await, antes);

    // Se marcan leídos como cualquier otro.
    let (s, v) = t.api.post(&t.ana.token, "/api/v1/wealth/notifications/read", json!({})).await;
    assert_eq!((s, &v["unread"]["transfers"]), (StatusCode::OK, &json!(0)), "{v}");
    // Quien ya no puede aprobar no recibe los siguientes.
    let usuarios = t.api.get(&t.empresa.token, USUARIOS).await;
    let papel = usuarios["usuarios"].as_array().unwrap().iter().find(|p| p["persona"]["email"] == json!(t.elena.email));
    let revocar = format!("{USUARIOS}/{}/revocar", papel.unwrap()["id"].as_str().unwrap());
    verificar_de_nuevo(&t.api.app, &t.empresa.token).await;
    assert_eq!(t.api.post(&t.empresa.token, &revocar, json!({})).await.0, StatusCode::OK);
    let antes = (avisos(&t, &t.elena).await.len(), avisos(&t, &t.rosa).await.len());
    t.pedir("20").await;
    assert_eq!((avisos(&t, &t.elena).await.len(), avisos(&t, &t.rosa).await.len()), (antes.0, antes.1 + 1));
    let beto = t.api.token(t.beto.cliente.id).await;
    for token in [&t.empresa.token, &beto] {
        assert!(!t.api.get(token, NOTIFICACIONES).await.to_string().contains("\"pe-"));
    }
    t.api.sin_avisos();
}

/// Ninguna salida nueva sin la sesión que la ordena (riesgo 36), ni de una
/// persona ni de una empresa: las cuatro funciones que sacan dinero u oro la
/// exigen, y las decisiones también.
#[sqlx::test(migrations = "../migrations")]
async fn sin_sesion_no_sale_nada(pool: PgPool) {
    use synthetic_capital::{db, ledger, oro, patrimonio, spei::outbound, AppError};
    let t = Tesoreria::nueva(pool.clone()).await;
    depositar(&pool, &t.cfg, t.beto.cuenta_ifpe.id, "5000").await;
    let cuentas = [
        (t.beto.cliente.id, vincular(&pool, t.beto.cliente.id, "014180001111222239").await.unwrap()),
        (t.empresa.id, vincular(&pool, t.empresa.id, "012180001234567899").await.unwrap()),
    ];
    let destino = cliente(&pool, &t.cfg, "Carla").await.cuenta_ifpe.clabe;
    let clave = || format!("cli:{}", Uuid::new_v4());
    let cfg = &t.cfg;
    for (cliente_id, cuenta) in cuentas {
        let mxn = ledger::Transferencia {
            cliente_origen_id: cliente_id,
            clabe_destino: destino.clone(),
            monto: d("10"),
            concepto: None,
            clave_idempotencia: clave(),
        };
        let retiro = patrimonio::SolicitudRetiro {
            cliente_id,
            cuenta_vinculada_id: cuenta,
            monto: d("10"),
            clave_idempotencia: clave(),
        };
        let de_oro = oro::transferencias::TransferenciaOro {
            cliente_origen_id: cliente_id,
            clabe_destino: destino.clone(),
            monto_mg: d("1"),
            concepto: None,
            clave_idempotencia: clave(),
        };
        let con_oro = oro::pago_spei::SolicitudPagoOro {
            cliente_id,
            cotizacion_id: Uuid::new_v4(),
            monto: d("10"),
            esperado_mg: d("1"),
            destino: oro::pago_spei::DestinoPago::Vinculada(cuenta),
            concepto: None,
            referencia_numerica: None,
            clave_idempotencia: clave(),
        };
        let spei = outbound::SolicitudSpei {
            cliente_id,
            clabe_destino: "014180001111222239".into(),
            beneficiario_nombre: Some("Proveedor Externo".into()),
            beneficiario_rfc_curp: None,
            monto: d("10"),
            concepto: Some("Factura".into()),
            referencia_numerica: Some(1),
            clave_idempotencia: clave(),
            cuenta_vinculada_id: None,
        };
        // Sin alcance de salida, y con uno sin sesión.
        for sin_alcance in [true, false] {
            let salidas = async {
                [
                    ledger::transferir(&pool, &cfg.pld, &mxn).await.map(drop),
                    outbound::solicitar(&pool, &cfg.pld, &cfg.spei, &spei).await.map(drop),
                    patrimonio::retirar(&pool, cfg, &retiro).await.map(drop),
                    oro::transferencias::transferir(&pool, cfg, &de_oro).await.map(drop),
                    oro::pago_spei::pagar(&pool, cfg, &con_oro).await.map(drop),
                ]
            };
            let r = if sin_alcance { salidas.await } else { db::con_sesion(Uuid::nil(), salidas).await };
            for (n, r) in r.into_iter().enumerate() {
                assert!(matches!(r, Err(AppError::NoAutenticado)), "salida {n} de {cliente_id}: {r:?}");
            }
        }
    }
    let salidas = "SELECT (SELECT count(*) FROM ifpe.spei_outbound) + (SELECT count(*) FROM ifpe.transferencias_oro) \
                          + (SELECT count(*) FROM ifpe.pagos_oro_spei) \
                          + (SELECT count(*) FROM ifpe.transacciones WHERE tipo IN ('RETIRO', 'TRANSFERENCIA'))";
    assert_eq!(sqlx::query_scalar::<_, i64>(salidas).fetch_one(&pool).await.unwrap(), 0);

    // Pedir, aprobar, rechazar y cancelar un pago de la empresa, sin sesión: la base de datos no lo acepta.
    let a = t.pedir("100").await;
    let (id, empresa, ana, elena) = (a["id"].as_str().unwrap(), t.empresa.id, t.ana.id, t.elena.id);
    let huella = a["huella"].as_str().unwrap();
    for (actor, sql) in [
        (
            ana,
            format!(
                "SELECT * FROM kyc.solicitar_pago_empresa('{empresa}', 'TRANSFERENCIA_MXN', \
                        '{{\"clabe\": \"{destino}\", \"monto\": \"5.00\", \"concepto\": null}}', 5, 'x-3', NULL)"
            ),
        ),
        (elena, format!("SELECT kyc.revisar_aprobacion_pago('{id}', '{empresa}', '{elena}', NULL, '{huella}')")),
        (elena, format!("SELECT kyc.rechazar_pago_empresa('{id}', '{empresa}', NULL, 'No lo reconozco')")),
        (ana, format!("SELECT kyc.cancelar_pago_empresa('{id}', '{empresa}', NULL)")),
    ] {
        let sql = format!("SELECT set_config('sc.actor_empresa', '{actor}', true); {sql}");
        let e = como(&pool, db::Rol::Kyc, &sql).await.unwrap_err();
        assert!(e.contains("SC_STEP_UP_REQUERIDO") || e.contains("SC_PAGO_EMPRESA_SESION"), "{sql}: {e}");
    }
    assert_eq!(t.estado(&a).await["estado"], json!("PENDIENTE"));
    verificar_invariantes(&pool).await;
}

/// Quien pide un pago nunca lo decide: ni desde otra sesión, ni con otro papel.
#[sqlx::test(migrations = "../migrations")]
async fn quien_pide_un_pago_no_lo_aprueba(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let antes = t.saldos().await;
    // Rosa administra la tesorería y pide; ni con otra sesión verificada lo aprueba o rechaza.
    let de_rosa = t.pedir_por(&t.rosa.token, "1000").await;
    let otra_sesion = token_verificado(&t.api.estado, &t.api.app, t.rosa.id).await;
    for token in [&t.rosa.token, &otra_sesion] {
        for (s, v) in [t.aprobar(token, &de_rosa).await, t.rechazar(token, &de_rosa).await] {
            assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "CUATRO_OJOS"), "{v}");
        }
    }
    // Ana pide como OPERADOR_PAGOS; con el papel de administradora sigue siendo quien lo pidió.
    let de_ana = t.pedir("500").await;
    let (s, v) = t.aprobar(&t.ana.token, &de_ana).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE"), "{v}");
    let usuarios = t.api.get(&t.empresa.token, USUARIOS).await;
    let papel = usuarios["usuarios"].as_array().unwrap().iter().find(|p| p["persona"]["email"] == json!(t.ana.email));
    let revocar = format!("{USUARIOS}/{}/revocar", papel.unwrap()["id"].as_str().unwrap());
    assert_eq!(t.api.post(&t.empresa.token, &revocar, json!({})).await.0, StatusCode::OK);
    t.api.delegar(&t.empresa, &t.ana, json!({ "rol": "ADMIN_TESORERIA" })).await;
    let (s, v) = t.aprobar(&t.ana.token, &de_ana).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "CUATRO_OJOS"), "{v}");
    // Aprobar pide confirmar la identidad en esa misma sesión, y ser de esta empresa.
    let sin_ventana = t.api.token(t.elena.id).await;
    let (s, v) = t.aprobar(&sin_ventana, &de_rosa).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"), "{v}");
    let ajeno = token_verificado(&t.api.estado, &t.api.app, t.beto.cliente.id).await;
    let ruta = format!("{APROBACIONES}/{}", de_rosa["id"].as_str().unwrap());
    let (s, _) = t.api.llamar("GET", &ruta, &ajeno, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(t.saldos().await, antes);
    // Otra persona sí.
    assert_eq!(t.aprobar(&t.elena.token, &de_rosa).await.0, StatusCode::OK);
    assert_eq!(t.aprobar(&t.rosa.token, &de_ana).await.0, StatusCode::OK);
    assert_eq!(t.saldos().await.1, d("1500"));
    verificar_invariantes(&pool).await;
}

/// Lo que se paga es lo que se pidió: la copia no cambia, y la aprobación es de
/// lo que se tiene en pantalla.
#[sqlx::test(migrations = "../migrations")]
async fn lo_pedido_no_cambia_antes_de_pagarse(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let a = t.pedir("1000").await;
    let id = a["id"].as_str().unwrap();
    let cambio = format!(
        "UPDATE kyc.solicitudes_pago_empresa SET carga = jsonb_set(carga, '{{monto}}', '\"9000.00\"') WHERE id = '{id}'"
    );
    for rol in [synthetic_capital::db::Rol::Kyc, synthetic_capital::db::Rol::Ifpe, synthetic_capital::db::Rol::Oro] {
        assert!(como(&pool, rol, &cambio).await.unwrap_err().contains("permission denied"));
    }
    for sql in [cambio.clone(), format!("DELETE FROM kyc.solicitudes_pago_empresa WHERE id = '{id}'")] {
        let e = sqlx::raw_sql(sqlx::AssertSqlSafe(sql.as_str())).execute(&pool).await.unwrap_err().to_string();
        assert!(e.contains("SC_PAGO_EMPRESA_INMUTABLE"), "{e}");
    }
    let mut otra = a.clone();
    otra["huella"] = json!("0".repeat(64));
    let (s, v) = t.aprobar(&t.elena.token, &otra).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::CONFLICT, "PAGO_EMPRESA_DISTINTO"), "{v}");
    // Aunque el dueño del esquema la alterara saltándose el trigger, su huella ya no cuadra: no se paga.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "BEGIN; ALTER TABLE kyc.solicitudes_pago_empresa DISABLE TRIGGER trg_pago_empresa_proteger; {cambio}; \
         SET CONSTRAINTS ALL IMMEDIATE; ALTER TABLE kyc.solicitudes_pago_empresa ENABLE TRIGGER trg_pago_empresa_proteger; COMMIT;"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let (s, v) = t.aprobar(&t.elena.token, &a).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::INTERNAL_SERVER_ERROR, "INTEGRIDAD"), "{v}");
    assert_eq!(t.saldos().await.1, d("0"));
    assert_eq!(t.estado(&a).await["estado"], json!("PENDIENTE"));
}

/// Varias aprobaciones a la vez pagan una sola vez.
#[sqlx::test(migrations = "../migrations")]
async fn aprobar_a_la_vez_paga_una_sola_vez(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let propia = vincular(&pool, t.empresa.id, "012180001234567899").await.unwrap();
    t.comprar_oro("20000").await;
    let antes = t.saldos().await.0;
    let mut pagado = d("0");
    for ronda in 0..4 {
        // Una transferencia y un pago con oro, que pide su propia cotización en cada aprobación.
        let (a, pesos) = if ronda % 2 == 0 {
            (t.pedir("1000").await, d("1000"))
        } else {
            (t.pedir_con_oro("1000.00", propia).await, d("0"))
        };
        pagado += pesos;
        let r = tokio::join!(
            t.aprobar(&t.rosa.token, &a),
            t.aprobar(&t.elena.token, &a),
            t.aprobar(&t.rosa.token, &a),
            t.aprobar(&t.elena.token, &a),
            t.rechazar(&t.elena.token, &a)
        );
        let aprobaciones = [&r.0, &r.1, &r.2, &r.3];
        let estado = t.estado(&a).await["estado"].clone();
        for (s, v) in aprobaciones {
            assert!(
                *s == StatusCode::OK && v["estado"] == json!("EJECUTADA")
                    || (*s, codigo_de(v)) == (StatusCode::CONFLICT, "PAGO_EMPRESA_NO_PENDIENTE"),
                "{s} {v}"
            );
        }
        if r.4 .0 == StatusCode::OK {
            assert_eq!(estado, json!("RECHAZADA"));
            pagado -= pesos;
        } else {
            assert_eq!(estado, json!("EJECUTADA"));
            assert!(aprobaciones.iter().any(|(s, _)| *s == StatusCode::OK));
        }
    }
    let (empresa, beto) = t.saldos().await;
    assert_eq!((empresa, beto), (antes - pagado, pagado));
    let (salidas, ejecutadas): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM ifpe.spei_outbound) \
                + (SELECT count(*) FROM ifpe.transacciones WHERE tipo = 'TRANSFERENCIA'), \
                (SELECT count(*) FROM kyc.solicitudes_pago_empresa WHERE estado = 'EJECUTADA')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(salidas, ejecutadas);
    verificar_invariantes(&pool).await;
}

/// Pasan 24 horas para la solicitud (el dueño del esquema mueve sus fechas).
async fn adelantar_un_dia(pool: &PgPool, a: &Value) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "BEGIN; ALTER TABLE kyc.solicitudes_pago_empresa DISABLE TRIGGER trg_pago_empresa_proteger; \
         UPDATE kyc.solicitudes_pago_empresa SET creada_en = creada_en - interval '24 hours', \
                expira_en = expira_en - interval '24 hours' WHERE id = '{}'; \
         SET CONSTRAINTS ALL IMMEDIATE; ALTER TABLE kyc.solicitudes_pago_empresa ENABLE TRIGGER trg_pago_empresa_proteger; COMMIT;",
        a["id"].as_str().unwrap()
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Rechazada, cancelada o vencida, no se paga nunca.
#[sqlx::test(migrations = "../migrations")]
async fn lo_rechazado_cancelado_o_vencido_no_se_paga(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let antes = t.saldos().await;
    let (rechazada, cancelada, vencida) = (t.pedir("100").await, t.pedir("200").await, t.pedir("300").await);

    let (s, v) = t.rechazar(&t.elena.token, &rechazada).await;
    assert_eq!(
        (s, &v["estado"], &v["motivo"]),
        (StatusCode::OK, &json!("RECHAZADA"), &json!("No reconozco al proveedor")),
        "{v}"
    );
    assert_eq!(sesiones_de(&pool, &rechazada).await.1, Some(sesion_de(&t.elena.token)));
    let sin_motivo = format!("{APROBACIONES}/{}/rechazar", cancelada["id"].as_str().unwrap());
    let (s, v) = t.por(&t.elena.token, "POST", &sin_motivo, Some(json!({ "motivo": " " }))).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{v}");

    // Solo Ana, que la pidió, la cancela.
    let (s, v) = t.cancelar(&t.elena.token, &cancelada).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "PAGO_EMPRESA_AJENO"), "{v}");
    let (s, v) = t.cancelar(&t.ana.token, &cancelada).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("CANCELADA")), "{v}");
    assert_eq!(sesiones_de(&pool, &cancelada).await.1, Some(sesion_de(&t.ana.token)));

    adelantar_un_dia(&pool, &vencida).await;
    // Ya no se aprueba, aunque la tarea todavía no la haya marcado.
    let (s, v) = t.aprobar(&t.elena.token, &vencida).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::CONFLICT, "PAGO_EMPRESA_VENCIDO"), "{v}");
    assert_eq!(t.estado(&vencida).await["estado"], json!("VENCIDA"));
    assert_eq!(synthetic_capital::kyc::aprobaciones::vencer(&pool).await.unwrap(), 1);
    assert_eq!(synthetic_capital::kyc::aprobaciones::vencer(&pool).await.unwrap(), 0);

    for a in [&rechazada, &cancelada, &vencida] {
        let (s, v) = t.aprobar(&t.elena.token, a).await;
        assert_eq!((s, codigo_de(&v)), (StatusCode::CONFLICT, "PAGO_EMPRESA_NO_PENDIENTE"), "{v}");
        let (s, _) = t.rechazar(&t.rosa.token, a).await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(t.cancelar(&t.ana.token, a).await.0, StatusCode::CONFLICT);
    }
    assert_eq!(t.saldos().await, antes);
    let (_, lista) = t.por(&t.rosa.token, "GET", APROBACIONES, None).await;
    assert_eq!(lista.as_array().unwrap().len(), 3, "{lista}");
}

/// Al aprobar se revisa todo otra vez, con lo que hay en ese momento.
#[sqlx::test(migrations = "../migrations")]
async fn al_aprobar_se_revisa_todo_otra_vez(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let propia = vincular(&pool, t.empresa.id, "012180001234567899").await.unwrap();
    t.comprar_oro("20000").await;
    let precio = |expresion: &'static str| {
        let pool = pool.clone();
        async move {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE ifpe.precios_oro SET {expresion}, precio_en = now() WHERE metal = 'XAU'"
            )))
            .execute(&pool)
            .await
            .unwrap();
        }
    };

    // Sin precio del oro, sigue pendiente; con uno 0.4 % menor, se paga (el máximo lleva 0.5 %).
    let oro = t.pedir_con_oro("5000.00", propia).await;
    precio("operable = FALSE").await;
    let (s, v) = t.aprobar(&t.elena.token, &oro).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::SERVICE_UNAVAILABLE, "ORO_NO_DISPONIBLE"), "{v}");
    assert_eq!(t.estado(&oro).await["estado"], json!("PENDIENTE"));
    precio("operable = TRUE, precio_gramo = round(precio_gramo * 0.996, 4)").await;
    let (s, v) = t.aprobar(&t.elena.token, &oro).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("EJECUTADA")), "{v}");
    let vendido: rust_decimal::Decimal = sqlx::query_scalar(
        "SELECT c.monto_mg FROM ifpe.pagos_oro_spei p JOIN ifpe.conversiones_oro c ON c.id = p.conversion_oro_id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let carga = &oro["carga"];
    assert!(
        vendido > d(carga["oro_esperado_mg"].as_str().unwrap())
            && vendido <= d(carga["oro_maximo_mg"].as_str().unwrap())
    );

    let esperado = d(carga["oro_esperado_mg"].as_str().unwrap());
    let maximo = d(carga["oro_maximo_mg"].as_str().unwrap());
    assert!(maximo <= esperado * d("1.005") && maximo > esperado * d("1.004999"), "{carga}");

    // Con un precio 0.6 % menor pediría más oro del aprobado: no se paga y queda FALLIDA.
    let oro = t.pedir_con_oro("5000.00", propia).await;
    precio("precio_gramo = round(precio_gramo * 0.994, 4)").await;
    let (s, v) = t.aprobar(&t.elena.token, &oro).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "ORO_MAXIMO_EXCEDIDO"), "{v}");
    let v = t.estado(&oro).await;
    assert_eq!((&v["estado"], &v["codigo_fallo"]), (&json!("FALLIDA"), &json!("ORO_MAXIMO_EXCEDIDO")), "{v}");
    let ventas: i64 = sqlx::query_scalar("SELECT count(*) FROM ifpe.pagos_oro_spei").fetch_one(&pool).await.unwrap();
    assert_eq!(ventas, 1, "no se vendió oro");
    // Pedido otra vez, a la cotización de ahora, se paga.
    let oro = t.pedir_con_oro("500.00", propia).await;
    assert_eq!(t.aprobar(&t.elena.token, &oro).await.0, StatusCode::OK);
    // La base de datos no guarda un máximo mayor, lo pida quien lo pida.
    let e = sqlx::query(
        "INSERT INTO kyc.solicitudes_pago_empresa (empresa_id, tipo, carga, monto_mxn, clave_idempotencia, creada_por, \
                sesion_creacion_id) \
         SELECT empresa_id, tipo, jsonb_set(carga, '{oro_maximo_mg}', to_jsonb(((carga ->> 'oro_esperado_mg')::numeric * 1.006)::text)), \
                monto_mxn, 'x-oro', creada_por, sesion_creacion_id FROM kyc.solicitudes_pago_empresa WHERE id = $1::uuid",
    )
    .bind(oro["id"].as_str().unwrap())
    .execute(&pool)
    .await
    .unwrap_err()
    .to_string();
    assert!(e.contains("ck_pago_empresa_oro_maximo"), "{e}");

    // El saldo de ahora: 80 000. Rosa pide 70 000 y Ana 20 000; el segundo ya no cabe.
    let grande = t.pedir_por(&t.rosa.token, "70000").await;
    let chico = t.pedir("20000").await;
    assert_eq!(t.aprobar(&t.elena.token, &grande).await.0, StatusCode::OK);
    let (s, v) = t.aprobar(&t.elena.token, &chico).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE"), "{v}");
    assert_eq!(t.estado(&chico).await["estado"], json!("FALLIDA"));
    let (s, v) = t.aprobar(&t.elena.token, &chico).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::CONFLICT, "PAGO_EMPRESA_NO_PENDIENTE"), "{v}");

    // El límite por día de Ana (50 000) cuenta lo que ya se pagó: dos de 20 000 caben, tres no.
    depositar(&pool, &t.cfg, t.empresa.cuenta_id, "100000").await;
    // (ya usó unos 5 550 del oro)
    let tres = [t.pedir("20000").await, t.pedir("20000").await, t.pedir("20000").await];
    assert_eq!(t.aprobar(&t.elena.token, &tres[0]).await.0, StatusCode::OK);
    assert_eq!(t.aprobar(&t.elena.token, &tres[1]).await.0, StatusCode::OK);
    let (s, v) = t.aprobar(&t.elena.token, &tres[2]).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "LIMITE_PAPEL_EXCEDIDO"), "{v}");

    // Si quien lo pidió ya no tiene papel, tampoco.
    let a = t.pedir("10").await;
    let usuarios = t.api.get(&t.empresa.token, USUARIOS).await;
    let papel = usuarios["usuarios"].as_array().unwrap().iter().find(|p| p["persona"]["email"] == json!(t.ana.email));
    let revocar = format!("{USUARIOS}/{}/revocar", papel.unwrap()["id"].as_str().unwrap());
    assert_eq!(t.api.post(&t.empresa.token, &revocar, json!({})).await.0, StatusCode::OK);
    let (s, v) = t.aprobar(&t.elena.token, &a).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "ROL_EMPRESA_INSUFICIENTE"), "{v}");
    assert_eq!(t.estado(&a).await["estado"], json!("FALLIDA"));
    verificar_invariantes(&pool).await;
    t.api.sin_avisos();
}

/// Un congelamiento preventivo no se delata: se pide igual, y al aprobar
/// responde lo de siempre.
#[sqlx::test(migrations = "../migrations")]
async fn un_pago_bloqueado_por_pld_no_delata_nada(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let a = t.pedir("1000").await;
    congelar_por_estructuracion(&pool, &t.cfg, t.empresa.cuenta_id).await;
    let otra = t.pedir("2000").await;
    for a in [&a, &otra] {
        let (s, v) = t.aprobar(&t.elena.token, a).await;
        assert_eq!((s, codigo_de(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "OPERACION_NO_DISPONIBLE"), "{v}");
        let v = t.estado(a).await;
        assert_eq!((&v["estado"], &v["codigo_fallo"]), (&json!("FALLIDA"), &json!("OPERACION_NO_DISPONIBLE")), "{v}");
    }
    assert_eq!(t.saldos().await.1, d("0"));
    t.api.sin_avisos();
}

/// Una persona física paga como antes, sin aprobación, y su sesión queda en la
/// orden y en el movimiento.
#[sqlx::test(migrations = "../migrations")]
async fn una_persona_fisica_paga_sola_y_su_sesion_queda_registrada(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let cuenta = vincular(&pool, ana.cliente.id, "012180001234567899").await.unwrap();
    let token = token_verificado(&api.estado, &api.app, ana.cliente.id).await;
    let transferencia =
        json!({ "clabe_destino": beto.cuenta_ifpe.clabe, "monto": "100", "clave_idempotencia": llave() });
    let retiro = json!({ "linked_account_id": cuenta, "amount": "200.00", "idempotency_key": llave() });
    let (s, v) = api.post(&token, "/api/v1/ifpe/transferencias", transferencia).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert!(v["transaccion"]["id"].is_string() && v.get("aprobacion").is_none(), "{v}");
    assert!(!v.to_string().contains(&sesion_de(&token)), "la sesión no sale en la respuesta: {v}");
    let (s, v) = api.post(&token, "/api/v1/wealth/withdraw", retiro).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let sesiones: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT tipo, sesion_id::text FROM ifpe.transacciones UNION ALL SELECT 'ORDEN', sesion_id::text FROM ifpe.spei_outbound \
          ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let mia = Some(sesion_de(&token));
    assert_eq!(
        sesiones,
        vec![
            ("DEPOSITO".into(), None),
            ("ORDEN".into(), mia.clone()),
            ("RETIRO".into(), mia.clone()),
            ("TRANSFERENCIA".into(), mia),
        ]
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM kyc.solicitudes_pago_empresa")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    // La sesión de una orden no cambia, y la base de datos exige su ventana: sin ella no hay salida.
    let e = sqlx::query("UPDATE ifpe.spei_outbound SET sesion_id = NULL").execute(&pool).await.unwrap_err().to_string();
    assert!(e.contains("SC_SPEI_INMUTABLE"), "{e}");
    let sin_ventana: Uuid = sesion_de(&api.token(ana.cliente.id).await).parse().unwrap();
    let t = synthetic_capital::ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: d("1"),
        concepto: None,
        clave_idempotencia: format!("cli:{}:{}", ana.cliente.id, clave()),
    };
    let e = synthetic_capital::db::con_sesion(sin_ventana, synthetic_capital::ledger::transferir(&pool, &cfg.pld, &t))
        .await
        .unwrap_err();
    assert_eq!(e.codigo(), "STEP_UP_REQUERIDO");
    verificar_invariantes(&pool).await;
}

// -----------------------------------------------------------------------------
// Documentos y cambio de representante (0039)
// -----------------------------------------------------------------------------

const DOCUMENTOS: &str = "/api/v1/kyc/empresa/documentos";
const REPRESENTANTE: &str = "/api/v1/kyc/empresa/representante";
const PROPUESTAS: &str = "/api/v1/empresa/representaciones";
const RELEVOS: &str = "/api/v1/operaciones/kyc/representantes";

/// Los datos de un poder notarial en PDF.
fn poder(sha: char) -> Value {
    json!({ "tipo": "PODER_NOTARIAL", "nombre_archivo": "poder-2026.pdf", "mime": "application/pdf",
            "tamano_bytes": 482_113, "sha256": sha.to_string().repeat(64) })
}

/// Un operador más de la mesa, con su ventana de verificación reforzada abierta.
async fn de_la_mesa(api: &Api, pool: &PgPool, nombre: &str) -> (Uuid, String) {
    let email = format!("{nombre}@synthetic.mx");
    operador_en_servicio(pool, &email, "operador-de-pruebas-123").await;
    let id: Uuid =
        sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = $1").bind(&email).fetch_one(pool).await.unwrap();
    activar_mfa(&api.estado, id).await;
    let token = token_de(&api.estado, id, RolUsuario::Operador, true).await;
    abrir_ventana(pool, &api.estado, &token).await;
    (id, token)
}

/// (c) La empresa pide, la persona acepta, un operador revisa y OTRO aprueba. El
/// anterior deja de mandar en ese instante, y todo queda en la historia.
#[sqlx::test(migrations = "../migrations")]
async fn cambiar_al_representante_pide_dos_operadores_y_deja_historia(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let op = api.operador(&pool).await;
    let rosa = persona(&api, &pool, &cfg, "Rosa").await;
    let nora = persona(&api, &pool, &cfg, "Nora").await;
    let luis = persona(&api, &pool, &cfg, "Luis").await;
    let e = api.empresa_verificada(&op, "tesoreria@dorado.mx", &rfc_moral("DCO150302AB"), "2015-03-02", &rosa).await;
    api.delegar(&e, &nora, json!({ "rol": "AUDITOR_EXTERNO" })).await;
    let empresa = api.token(e.id).await;
    let cambio = |email: &str, documento: &Value| json!({ "email": email, "poder_numero_escritura": "777/1", "poder_fecha": "2026-05-04", "documento_poder_id": documento });

    // El documento: con verificación reforzada, sin archivo, y la base de datos pone dónde se guarda.
    assert_eq!(api.rechazo(&empresa, "POST", DOCUMENTOS, Some(poder('a'))).await.1, "STEP_UP_REQUERIDO");
    verificar_de_nuevo(&api.app, &empresa).await;
    let (s, doc) = api.post(&empresa, DOCUMENTOS, poder('a')).await;
    assert_eq!(s, StatusCode::CREATED, "{doc}");
    assert_eq!(api.rechazo(&empresa, "POST", DOCUMENTOS, Some(poder('a'))).await.1, "DOCUMENTO_REGISTRADO");
    let mut ajeno = poder('b');
    ajeno["clave_almacenamiento"] = json!("../../otra");
    assert_eq!(api.rechazo(&empresa, "POST", DOCUMENTOS, Some(ajeno)).await.0, StatusCode::BAD_REQUEST);
    let guardado: String =
        sqlx::query_scalar("SELECT clave_almacenamiento FROM kyc.documentos_empresa").fetch_one(&pool).await.unwrap();
    assert_eq!(guardado, format!("empresas/{}/documentos/{}", e.id, doc["id"].as_str().unwrap()));
    for sql in ["UPDATE kyc.documentos_empresa SET sha256 = repeat('0', 64)", "DELETE FROM kyc.documentos_empresa"] {
        let err = sqlx::query(sql).execute(&pool).await.expect_err(sql).to_string();
        assert!(err.contains("SC_LEDGER_INMUTABLE"), "{err}");
    }

    // La pide la empresa; el nombrado no es el actual ni alguien sin cuenta, y el poder es suyo.
    assert_eq!(
        api.rechazo(&empresa, "POST", REPRESENTANTE, Some(cambio(&rosa.email, &doc["id"]))).await.1,
        "REPRESENTANTE_INVALIDO"
    );
    assert_eq!(
        api.rechazo(&empresa, "POST", REPRESENTANTE, Some(cambio("nadie@example.mx", &doc["id"]))).await.1,
        "PERSONA_NO_REGISTRADA"
    );
    assert_eq!(
        api.rechazo(&empresa, "POST", REPRESENTANTE, Some(cambio(&nora.email, &json!(Uuid::new_v4())))).await.1,
        "REPRESENTANTE_INVALIDO"
    );
    let (s, v) = api.post(&empresa, REPRESENTANTE, cambio(&nora.email, &doc["id"])).await;
    assert_eq!(
        (s, &v["estado"], &v["nuevo"]["nombre"]),
        (StatusCode::CREATED, &json!("SOLICITADA"), &json!("")),
        "{v}"
    );
    assert_eq!(
        api.rechazo(&empresa, "POST", REPRESENTANTE, Some(cambio(&luis.email, &doc["id"]))).await.1,
        "CAMBIO_REPRESENTANTE_ACTIVO"
    );
    let (id, huella) = (v["id"].as_str().unwrap().to_owned(), json!({ "huella": v["huella"] }));
    let ruta = |que: &str| format!("{RELEVOS}/{id}/{que}");

    // Sin su aceptación no llega a la mesa; y solo ella la da.
    let (ana_id, ana) = de_la_mesa(&api, &pool, "ana.mesa").await;
    let (beto_id, beto) = de_la_mesa(&api, &pool, "beto.mesa").await;
    assert_eq!(api.get(&ana, RELEVOS).await, json!([]));
    assert_eq!(api.rechazo(&ana, "POST", &ruta("revisar"), Some(huella.clone())).await.1, "REPRESENTANTE_SIN_ACEPTAR");
    verificar_de_nuevo(&api.app, &luis.token).await;
    assert_eq!(
        api.rechazo(&luis.token, "POST", &format!("{PROPUESTAS}/{id}/aceptar"), None).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(api.get(&luis.token, PROPUESTAS).await, json!([]));
    verificar_de_nuevo(&api.app, &nora.token).await;
    let (s, v) = api.llamar("POST", &format!("{PROPUESTAS}/{id}/aceptar"), &nora.token, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");

    // Aprobar pide que otro lo haya revisado; quien revisó no aprueba.
    assert_eq!(
        api.rechazo(&beto, "POST", &ruta("aprobar"), Some(huella.clone())).await.1,
        "CAMBIO_REPRESENTANTE_SIN_REVISAR"
    );
    assert_eq!(api.rechazo(&op, "POST", &ruta("revisar"), Some(huella.clone())).await.1, "STEP_UP_REQUERIDO");
    let (s, v) = api.post(&ana, &ruta("revisar"), huella.clone()).await;
    assert_eq!((s, &v["estado"], &v["puede_aprobar"]), (StatusCode::OK, &json!("REVISADA"), &json!(false)), "{v}");
    assert_eq!(
        api.rechazo(&ana, "POST", &ruta("aprobar"), Some(huella.clone())).await,
        (StatusCode::FORBIDDEN, "CUATRO_OJOS".into())
    );
    let otra_de_ana = token_de(&api.estado, ana_id, RolUsuario::Operador, true).await;
    let sesion = abrir_ventana(&pool, &api.estado, &otra_de_ana).await;
    assert_eq!(api.rechazo(&otra_de_ana, "POST", &ruta("aprobar"), Some(huella.clone())).await.1, "CUATRO_OJOS");
    // Ni el dueño del esquema: la restricción no lo admite, y el expediente no cambia por otro camino.
    for (sql, dice) in [
        (
            format!("UPDATE kyc.cambios_representante SET estado = 'APROBADA', cerrada_por = '{ana_id}', sesion_cierre_id = '{sesion}', cerrada_en = now()"),
            "ck_cambio_representante_cuatro_ojos",
        ),
        (format!("UPDATE kyc.empresas_perfil SET representante_cliente_id = '{}'", nora.id), "SC_EMPRESA_INVALIDA"),
        ("UPDATE kyc.usuarios_empresa SET estado = 'REVOCADO', revocado_por = empresa_id WHERE es_representante".into(), "SC_EMPRESA_INVALIDA"),
        ("UPDATE kyc.cambios_representante SET poder_numero_escritura = '1'".into(), "SC_CAMBIO_REPRESENTANTE_INMUTABLE"),
        ("DELETE FROM kyc.cambios_representante".into(), "SC_CAMBIO_REPRESENTANTE_INMUTABLE"),
    ] {
        let err = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).execute(&pool).await.expect_err(&sql).to_string();
        assert!(err.contains(dice), "{sql}: {err}");
    }
    assert_eq!(api.get(&rosa.token, USUARIOS).await["papeles"][0]["estado"], "ACTIVO");

    let (s, v) = api.post(&beto, &ruta("aprobar"), huella.clone()).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("EJECUTADA")), "{v}");
    assert_eq!(api.rechazo(&beto, "POST", &ruta("aprobar"), Some(huella)).await.1, "CAMBIO_REPRESENTANTE_CERRADO");

    // Nora manda y Rosa no; la empresa sigue operando, y nadie borró a Rosa.
    let x = api.get(&empresa, EXPEDIENTE).await["expediente"]["representante"].clone();
    assert_eq!(
        (&x["email"], &x["poder_numero_escritura"], &x["aceptacion"]),
        (&json!(nora.email), &json!("777/1"), &json!("ACTIVO"))
    );
    let papeles = api.get(&empresa, USUARIOS).await["usuarios"].clone();
    let estados: Vec<(String, bool, String)> = papeles
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            let t = |c: &str| p[c].as_str().unwrap().to_owned();
            (p["persona"]["email"].as_str().unwrap().to_owned(), p["es_representante"] == true, t("estado"))
        })
        .collect();
    assert_eq!(
        estados,
        [
            (rosa.email.clone(), true, "REVOCADO".to_owned()),
            (nora.email.clone(), false, "REVOCADO".to_owned()),
            (nora.email.clone(), true, "ACTIVO".to_owned()),
        ]
    );
    let por = |t: String| {
        let app = api.app.clone();
        async move { llamar_por_empresa(&app, "GET", "/api/v1/empresa/actuacion", &t, &e.id.to_string(), None).await.0 }
    };
    assert_eq!((por(rosa.token.clone()).await, por(nora.token.clone()).await), (StatusCode::FORBIDDEN, StatusCode::OK));
    let opera: bool = sqlx::query_scalar("SELECT kyc.puede_operar($1)").bind(e.id).fetch_one(&pool).await.unwrap();
    assert!(opera);
    let h = &api.get(&empresa, REPRESENTANTE).await[0];
    assert_eq!((&h["anterior"]["email"], &h["poder_anterior_numero"]), (&json!(rosa.email), &json!("12345/2")));
    let pasos: Vec<(String, Option<Uuid>)> =
        sqlx::query_as("SELECT paso, persona_id FROM nucleo.pasos_cuatro_ojos ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        pasos,
        [
            ("SOLICITADA".to_owned(), Some(e.id)),
            ("ACEPTADA".to_owned(), Some(nora.id)),
            ("REVISADA".to_owned(), Some(ana_id)),
            ("EJECUTADA".to_owned(), Some(beto_id)),
        ]
    );
    let caso = api.get(&ana, &format!("{MESA}/{}", e.id)).await;
    assert_eq!(
        (caso["documentos"].as_array().unwrap().len(), caso["cambios_representante"].as_array().unwrap().len()),
        (1, 1)
    );

    // La consola dice quién dio cada paso; la empresa no sabe qué operador fue.
    let quienes = |v: &Value| -> Vec<Option<String>> {
        v["pasos"].as_array().unwrap().iter().map(|p| p["persona"].as_str().map(str::to_owned)).collect()
    };
    let de = |email: &str| Some(email.to_owned());
    assert_eq!(
        quienes(&caso["cambios_representante"][0]),
        [de("tesoreria@dorado.mx"), de(&nora.email), de("ana.mesa@synthetic.mx"), de("beto.mesa@synthetic.mx")]
    );
    assert_eq!(quienes(h), [None, de(&nora.email), None, None]);

    // Otro cambio, rechazado: el motivo lo lee la empresa y no delata nada; el expediente queda igual.
    let (s, v) = api.post(&empresa, REPRESENTANTE, cambio(&luis.email, &doc["id"])).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let rechazar = format!("{RELEVOS}/{}/rechazar", v["id"].as_str().unwrap());
    assert_eq!(
        api.rechazo(&ana, "POST", &rechazar, Some(json!({ "motivo": "alerta de lavado de dinero" }))).await.1,
        "KYC_MOTIVO"
    );
    let (s, v) = api.post(&ana, &rechazar, json!({ "motivo": "El poder no trae la fecha de la escritura." })).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("RECHAZADA")), "{v}");
    assert_eq!(api.get(&empresa, EXPEDIENTE).await["expediente"]["representante"]["email"], json!(nora.email));
    api.sin_avisos();
}

// -----------------------------------------------------------------------------
// Los contratos vigentes, antes de operar (0039, riesgo 72)
// -----------------------------------------------------------------------------

/// Publica una versión nueva, como lo hace el dueño del esquema.
async fn publicar(pool: &PgPool, codigo: &str, version: &str) {
    sqlx::query(
        "INSERT INTO kyc.contratos_legales (codigo, version, titulo, texto, vigente_desde, es_demostracion) \
         VALUES ($1, $2, 'Contrato de prueba', repeat('Texto de prueba del contrato. ', 10) || $2, now(), FALSE)",
    )
    .bind(codigo)
    .bind(version)
    .execute(pool)
    .await
    .unwrap();
}

/// Acepta la versión vigente de `codigo` con la sesión de `token`.
async fn aceptar_contrato(app: &axum::Router, token: &str, codigo: &str, empresa: Option<Uuid>) {
    let (_, v) = llamar_json(app, "GET", "/api/v1/legal/contratos", None, None).await;
    let c = v.as_array().unwrap().iter().find(|c| c["codigo"] == codigo).unwrap();
    let ruta = format!("/api/v1/legal/contratos/{codigo}/aceptar");
    let cuerpo = Some(json!({ "version": c["version"], "hash_contenido": c["hash_contenido"] }));
    let (s, v) = match empresa {
        Some(e) => llamar_por_empresa(app, "POST", &ruta, token, &e.to_string(), cuerpo).await,
        None => llamar_json(app, "POST", &ruta, Some(token), cuerpo).await,
    };
    assert_eq!(s, StatusCode::CREATED, "{v}");
}

/// (d) Con la exigencia encendida, sin la versión vigente aceptada no se mueve
/// dinero ni se opera; al aceptarla, sí; y una versión nueva vuelve a pedirla.
#[sqlx::test(migrations = "../migrations")]
async fn sin_aceptar_el_contrato_vigente_no_se_opera(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    cfg.contratos_exigidos = true;
    cfg.spei.transferencias_terceros = true;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = token_verificado(&api.estado, &api.app, ana.cliente.id).await;
    let transferir = || json!({ "clabe_destino": beto.cuenta_ifpe.clabe, "monto": "10.00", "clave_idempotencia": Uuid::new_v4().to_string() });
    const TRANSFERIR: &str = "/api/v1/ifpe/transferencias";
    const PENDIENTES: &str = "/api/v1/legal/contratos/pendientes";

    // Sin un texto del área legal (los de demostración no cuentan fuera de MODO_DEMO) no hay qué
    // aceptar: no se pide, y el arranque lo grita.
    use synthetic_capital::kyc::contratos;
    let mut sin_demo = cfg.clone();
    sin_demo.modo_demo = false;
    let faltan = contratos::avisar_sin_publicar(&pool, &sin_demo).await.unwrap();
    assert_eq!(faltan.len(), 4, "{faltan:?}");
    contratos::exigir(&pool, &sin_demo, ana.cliente.id, contratos::PARA_ORO).await.unwrap();
    assert!(contratos::exigir(&pool, &cfg, ana.cliente.id, contratos::PARA_ORO).await.is_err());
    for codigo in ["IFPE_CUENTA", "FIDEICOMISO_ORO", "BROKER_MERCADO", "SOFOM_MUTUO", "AVISO_PRIVACIDAD"] {
        publicar(&pool, codigo, "2026-01").await;
    }
    let v = api.get(&token, PENDIENTES).await;
    assert_eq!(
        (&v["exigidos"], v["pendientes"].as_array().unwrap().len()),
        (&json!(true), 4),
        "sin el aviso de privacidad: {v}"
    );

    // Cada ruta que mueve dinero u oro, o que opera. Ninguna llega a mirar nada más.
    let id = Uuid::new_v4();
    let (pesos, oro) = (json!({ "amount": "10.00", "idempotency_key": "x-0001" }), json!({ "quote_id": id }));
    let con = |base: &Value, mas: Value| {
        let mut v = base.clone();
        v.as_object_mut().unwrap().extend(mas.as_object().unwrap().clone());
        v
    };
    let rutas = [
        (TRANSFERIR, transferir()),
        (
            "/api/v1/ifpe/retiros",
            json!({ "clabe_destino": "012180001234567899", "monto": "10.00", "clave_idempotencia": "x-0001" }),
        ),
        (
            "/api/v1/spei/transfer",
            json!({ "clabe_destino": "012180001234567899", "beneficiario_nombre": "Beto", "monto": "10.00", "clave_idempotencia": "x-0001" }),
        ),
        ("/api/v1/wealth/withdraw", con(&pesos, json!({ "linked_account_id": id }))),
        (
            "/api/v1/wealth/gold/pay-spei",
            con(&pesos, json!({ "quote_id": id, "expected_gold_mg": "1", "linked_account_id": id })),
        ),
        (
            "/api/v1/wealth/fx/convert",
            con(&pesos, json!({ "quote_id": id, "direction": "MXN_TO_USD", "expected_credit": "1" })),
        ),
        (
            "/api/v1/ifpe/oro/convertir",
            con(&con(&pesos, oro), json!({ "direction": "MXN_TO_GOLD", "expected_credit": "1" })),
        ),
        (
            "/api/v1/ifpe/oro/transferencias",
            json!({ "destination_clabe": beto.cuenta_ifpe.clabe, "amount_mg": "1", "idempotency_key": "x-0001" }),
        ),
        (
            "/api/v1/market/order",
            json!({ "ticker": "AUG1", "side": "buy", "amount": "10.00", "idempotency_key": "x-0001" }),
        ),
        ("/api/v1/sofom/mutuos", json!({ "monto": "1000.00", "plazo_dias": 28, "clave_idempotencia": "x-0001" })),
    ];
    for (ruta, cuerpo) in &rutas {
        let r = api.rechazo(&token, "POST", ruta, Some(cuerpo.clone())).await;
        assert_eq!(r, (StatusCode::FORBIDDEN, "CONTRATO_PENDIENTE".into()), "{ruta}");
    }
    let plan = format!("/api/v1/market/savings-plans/{id}/resume");
    assert_eq!(api.rechazo(&token, "POST", &plan, None).await.1, "CONTRATO_PENDIENTE");
    // Leer, y el dinero que llega, nunca lo piden.
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "100").await;
    api.get(&token, "/api/v1/ifpe/cuenta").await;

    // Aceptado el de la cuenta, el dinero se mueve; el oro pide además el suyo.
    aceptar_contrato(&api.app, &token, "IFPE_CUENTA", None).await;
    assert_eq!(api.post(&token, TRANSFERIR, transferir()).await.0, StatusCode::CREATED);
    for (ruta, cuerpo) in &rutas[6..] {
        assert_eq!(api.rechazo(&token, "POST", ruta, Some(cuerpo.clone())).await.1, "CONTRATO_PENDIENTE", "{ruta}");
    }
    for codigo in ["FIDEICOMISO_ORO", "BROKER_MERCADO", "SOFOM_MUTUO"] {
        aceptar_contrato(&api.app, &token, codigo, None).await;
    }
    for (ruta, cuerpo) in &rutas {
        assert_ne!(api.rechazo(&token, "POST", ruta, Some(cuerpo.clone())).await.1, "CONTRATO_PENDIENTE", "{ruta}");
    }
    assert_eq!(api.get(&token, PENDIENTES).await["pendientes"], json!([]));

    // Una versión nueva: otra vez, hasta aceptarla.
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    publicar(&pool, "IFPE_CUENTA", "2026-02").await;
    let v = api.get(&token, PENDIENTES).await;
    assert_eq!(
        (&v["pendientes"][0]["codigo"], &v["pendientes"][0]["version"]),
        (&json!("IFPE_CUENTA"), &json!("2026-02"))
    );
    assert_eq!(api.rechazo(&token, "POST", TRANSFERIR, Some(transferir())).await.1, "CONTRATO_PENDIENTE");
    aceptar_contrato(&api.app, &token, "IFPE_CUENTA", None).await;
    assert_eq!(api.post(&token, TRANSFERIR, transferir()).await.0, StatusCode::CREATED);

    // Apagada (como nace), nadie lo pide.
    cfg.contratos_exigidos = false;
    let libre = Api::nueva(&pool, cfg.clone());
    let de_beto = token_verificado(&libre.estado, &libre.app, beto.cliente.id).await;
    assert_eq!(libre.get(&de_beto, PENDIENTES).await, json!({ "exigidos": false, "pendientes": [] }));
    let regreso = json!({ "clabe_destino": ana.cuenta_ifpe.clabe, "monto": "5.00", "clave_idempotencia": Uuid::new_v4().to_string() });
    assert_eq!(libre.post(&de_beto, TRANSFERIR, regreso).await.0, StatusCode::CREATED);
}

/// Una empresa: lo acepta su ADMIN_TESORERIA por ella, y si el contrato cambia
/// entre pedir y aprobar un pago, el pago espera; no se pierde.
#[sqlx::test(migrations = "../migrations")]
async fn la_empresa_acepta_antes_de_pedir_y_de_aprobar(pool: PgPool) {
    let t = Tesoreria::nueva(pool.clone()).await;
    let mut cfg = t.cfg.clone();
    cfg.contratos_exigidos = true;
    let app = Api::nueva(&pool, cfg).app;
    let empresa = t.empresa.id.to_string();
    let por = async |token: &str, ruta: &str, cuerpo: Value| {
        llamar_por_empresa(&app, "POST", ruta, token, &empresa, Some(cuerpo)).await
    };
    publicar(&pool, "IFPE_CUENTA", "2026-01").await;
    let pago = json!({ "clabe_destino": t.beto.cuenta_ifpe.clabe, "monto": "100.00", "clave_idempotencia": llave() });
    let (s, v) = por(&t.ana.token, "/api/v1/ifpe/transferencias", pago.clone()).await;
    assert_eq!((s, codigo_de(&v)), (StatusCode::FORBIDDEN, "CONTRATO_PENDIENTE"));
    // Que Ana lo acepte para sí misma no obliga a la empresa; y por ella solo acepta quien administra.
    aceptar_contrato(&app, &t.ana.token, "IFPE_CUENTA", None).await;
    assert_eq!(
        codigo_de(&por(&t.ana.token, "/api/v1/ifpe/transferencias", pago.clone()).await.1),
        "CONTRATO_PENDIENTE"
    );
    aceptar_contrato(&app, &t.elena.token, "IFPE_CUENTA", Some(t.empresa.id)).await;
    let (s, v) = por(&t.ana.token, "/api/v1/ifpe/transferencias", pago).await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");

    let a = v["aprobacion"].clone();
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    publicar(&pool, "IFPE_CUENTA", "2026-02").await;
    let aprobar = format!("{APROBACIONES}/{}/aprobar", a["id"].as_str().unwrap());
    let huella = json!({ "huella": a["huella"] });
    assert_eq!(codigo_de(&por(&t.rosa.token, &aprobar, huella.clone()).await.1), "CONTRATO_PENDIENTE");
    assert_eq!(t.estado(&a).await["estado"], "PENDIENTE");
    aceptar_contrato(&app, &t.rosa.token, "IFPE_CUENTA", Some(t.empresa.id)).await;
    let (s, v) = por(&t.rosa.token, &aprobar, huella).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("EJECUTADA")), "{v}");
    verificar_invariantes(&pool).await;
}
