//! Lo que agregó la migración 0040, por la API y contra la base de datos: la sesión
//! obligatoria de cada pago, el retiro de los factores perdidos de un cliente, las notas
//! con plantilla o segunda persona, los reclamos de depósito, las declaraciones tardías y
//! los estados de cuenta guardados.
//!
//! Lo demás está con su tema: las llaves del personal en `llaves.rs`, la bandeja de salida
//! y los recordatorios en `avisos.rs`, los totales de actividad en
//! `comun::verificar_invariantes` (los comprueba cada prueba que lo llama) y la migración
//! sobre datos de 0039 en `migraciones.rs`.

mod comun;

use axum::{http::StatusCode, Router};
use comun::*;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    auth::retiros,
    config::Config,
    db::Rol,
    kyc::Registro,
    models::kyc::RolUsuario,
    patrimonio::{actividad, documentos},
    routes,
    spei::{
        self,
        inbound::{Origen, SiNoAcreditable},
    },
    AppState,
};
use uuid::Uuid;

struct Banco {
    app: Router,
    estado: AppState,
    pool: PgPool,
    cfg: Config,
}

async fn banco(pool: &PgPool) -> Banco {
    let cfg = preparar(pool).await;
    let estado = AppState::nuevo(pool.clone(), cfg.clone());
    Banco { app: routes::router(estado.clone()), estado, pool: pool.clone(), cfg }
}

/// Alguien del personal con su sesión.
struct Persona {
    id: Uuid,
    token: String,
}

impl Banco {
    async fn llamar(&self, metodo: &str, ruta: &str, token: &str, cuerpo: Option<Value>) -> (StatusCode, Value) {
        llamar_json(&self.app, metodo, &format!("/api/v1{ruta}"), Some(token), cuerpo).await
    }

    async fn get(&self, ruta: &str, token: &str) -> Value {
        let (s, v) = self.llamar("GET", ruta, token, None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }

    async fn post(&self, ruta: &str, token: &str, cuerpo: Value) -> (StatusCode, Value) {
        self.llamar("POST", ruta, token, Some(cuerpo)).await
    }

    /// Un operador con su segundo factor y su contraseña ya cambiada.
    async fn operador(&self, nombre: &str) -> Persona {
        let email = format!("{}@operaciones.mx", nombre.to_lowercase());
        operador_en_servicio(&self.pool, &email, "operador-de-pruebas-123").await;
        let id = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = $1")
            .bind(&email)
            .fetch_one(&self.pool)
            .await
            .unwrap();
        activar_mfa(&self.estado, id).await;
        Persona { id, token: token_de(&self.estado, id, RolUsuario::Operador, true).await }
    }

    async fn ventana(&self, p: &Persona) {
        abrir_ventana(&self.pool, &self.estado, &p.token).await;
    }

    async fn cliente(&self, nombre: &str) -> (Registro, String) {
        let r = cliente(&self.pool, &self.cfg, nombre).await;
        let token = token_de(&self.estado, r.cliente.id, RolUsuario::Cliente, false).await;
        (r, token)
    }

    async fn sql(&self, sql: &'static str) {
        sqlx::raw_sql(sql).execute(&self.pool).await.unwrap();
    }

    async fn valor<T>(&self, sql: &'static str) -> T
    where
        T: for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres> + Send + Unpin,
    {
        sqlx::query_scalar(sql).fetch_one(&self.pool).await.unwrap()
    }

    async fn avisos(&self, token: &str, clase: &str) -> usize {
        let v = self.get("/wealth/notifications", token).await;
        v["notifications"].as_array().unwrap().iter().filter(|n| n["kind"] == clase).count()
    }
}

fn codigo(v: &Value) -> &str {
    v["error"]["codigo"].as_str().unwrap_or("sin error")
}

// -----------------------------------------------------------------------------
// Riesgo 36: la sesión de cada pago
// -----------------------------------------------------------------------------

/// La base de datos rechaza un pago personal nuevo sin sesión, también uno con fecha de antes de 0040.
#[sqlx::test(migrations = "../migrations")]
async fn la_base_de_datos_no_acepta_un_pago_sin_sesion(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, _) = b.cliente("Ana").await;
    depositar(&pool, &b.cfg, ana.cuenta_ifpe.id, "5000").await;
    retirar(&pool, &b.cfg, ana.cliente.id, "200", "012180001234567899", None, &clave()).await.unwrap();
    for creado_en in ["now()", "now() - interval '5 years'"] {
        let copia = format!(
            "INSERT INTO ifpe.spei_outbound SELECT (jsonb_populate_record(o, jsonb_build_object( \
                'id', gen_random_uuid(), 'sesion_id', NULL, 'creado_en', {creado_en}))).* FROM ifpe.spei_outbound o"
        );
        let e = sqlx::query(sqlx::AssertSqlSafe(copia)).execute(&pool).await.unwrap_err();
        assert!(e.to_string().contains("SC_SALIDA_SIN_SESION"), "{creado_en}: {e}");
    }
    // En las cuatro tablas, y sin revisar las filas anteriores.
    let reglas: Vec<(String, bool)> = sqlx::query_as(
        "SELECT conname::text, convalidated FROM pg_constraint \
          WHERE conname IN ('ck_ifpe_tx_sesion', 'ck_spei_outbound_sesion', 'ck_transferencias_oro_sesion', \
                            'ck_pagos_oro_spei_sesion') ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(reglas.len(), 4, "{reglas:?}");
    assert!(reglas.iter().all(|(_, validada)| !validada), "NOT VALID: {reglas:?}");
}

// -----------------------------------------------------------------------------
// Riesgo 48: los factores perdidos
// -----------------------------------------------------------------------------

const EVIDENCIA: &str = "Videollamada con su INE y pregunta de seguridad.";

/// Deja la espera de 24 horas en el pasado, como dueño del esquema.
async fn cumplir_la_espera(b: &Banco) {
    b.sql(
        "ALTER TABLE kyc.retiros_factor DISABLE TRIGGER USER; \
         UPDATE kyc.retiros_factor SET solicitado_en = solicitado_en - interval '2 days', \
                decidido_en = decidido_en - interval '2 days', efectivo_desde = efectivo_desde - interval '2 days'; \
         ALTER TABLE kyc.retiros_factor ENABLE TRIGGER USER;",
    )
    .await;
}

#[sqlx::test(migrations = "../migrations")]
async fn dos_operadores_y_un_dia_retiran_los_factores_perdidos(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    activar_mfa(&b.estado, ana.cliente.id).await;
    let token_mfa = token_de(&b.estado, ana.cliente.id, RolUsuario::Cliente, true).await;
    assert_eq!(b.llamar("GET", "/auth/factor-recovery", &token, None).await.0, StatusCode::UNAUTHORIZED);
    let (olga, omar) = (b.operador("Olga").await, b.operador("Omar").await);
    let pedido = json!({ "email": "ANA@example.mx", "alcance": "TODOS", "evidencia": EVIDENCIA });

    // Un cliente no; un operador, con su verificación reforzada.
    assert_eq!(b.post("/operaciones/factores", &token_mfa, pedido.clone()).await.0, StatusCode::FORBIDDEN);
    let (s, v) = b.post("/operaciones/factores", &olga.token, pedido.clone()).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"));
    b.ventana(&olga).await;
    // Solo de un cliente, y solo lo que tiene.
    let mut otro = pedido.clone();
    otro["email"] = json!("omar@operaciones.mx");
    assert_eq!(b.post("/operaciones/factores", &olga.token, otro).await.0, StatusCode::NOT_FOUND);
    let mut llaves = pedido.clone();
    llaves["alcance"] = json!("PASSKEYS");
    assert_eq!(codigo(&b.post("/operaciones/factores", &olga.token, llaves).await.1), "RETIRO_FACTOR_SIN_FACTOR");
    let (s, r) = b.post("/operaciones/factores", &olga.token, pedido.clone()).await;
    assert_eq!((s, r["estado"].as_str()), (StatusCode::CREATED, Some("SOLICITADO")), "{r}");
    assert_eq!(r["puede_decidir"], json!(false));
    let (s, v) = b.post("/operaciones/factores", &olga.token, pedido).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "RETIRO_FACTOR_ABIERTO"));

    // Quien lo pide no lo decide; otro sí, sobre lo que tiene en pantalla.
    let decidir = format!("/operaciones/factores/{}/decidir", r["id"].as_str().unwrap());
    let si = json!({ "aprobar": true, "huella": r["huella"] });
    let (s, v) = b.post(&decidir, &olga.token, si.clone()).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "CUATRO_OJOS"));
    b.ventana(&omar).await;
    let (s, v) = b.post(&decidir, &omar.token, json!({ "aprobar": true, "huella": "0".repeat(64) })).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "RETIRO_FACTOR_DISTINTO"));
    let (s, v) = b.post(&decidir, &omar.token, si.clone()).await;
    assert_eq!((s, v["estado"].as_str()), (StatusCode::OK, Some("EN_ESPERA")), "{v}");
    assert_eq!(b.post(&decidir, &omar.token, si).await.0, StatusCode::CONFLICT);

    // El dueño se entera, sin saber quién ni con qué evidencia.
    let mio = b.get("/auth/factor-recovery", &token_mfa).await;
    assert_eq!((&mio["recovery_id"], &mio["scope"]), (&r["id"], &json!("TODOS")));
    let texto = b.get("/wealth/notifications", &token_mfa).await.to_string() + &mio.to_string();
    assert!(!texto.contains("Videollamada") && !texto.contains("operaciones.mx"), "{texto}");
    assert_eq!(b.avisos(&token_mfa, "FACTOR_REMOVAL_REQUESTED").await, 1);
    assert_eq!(b.avisos(&token_mfa, "FACTOR_REMOVAL_DECIDED").await, 1);

    // Nada pasa antes de las 24 horas; después, sí, una vez.
    assert_eq!(retiros::ejecutar_vencidos(&b.estado).await.unwrap(), 0);
    assert!(b.valor::<bool>("SELECT mfa_enabled FROM kyc.credenciales cr JOIN kyc.clientes c ON c.id = cr.cliente_id WHERE email = 'ana@example.mx'").await);
    cumplir_la_espera(&b).await;
    assert_eq!(retiros::ejecutar_vencidos(&b.estado).await.unwrap(), 1);
    assert_eq!(retiros::ejecutar_vencidos(&b.estado).await.unwrap(), 0);
    assert_eq!(b.llamar("GET", "/auth/factor-recovery", &token_mfa, None).await.0, StatusCode::UNAUTHORIZED);
    let entrada = json!({ "email": "ana@example.mx", "password": PASSWORD_CLIENTE });
    let (s, v) = llamar_json(&b.app, "POST", "/api/v1/auth/login", None, Some(entrada)).await;
    assert_eq!((s, v["estado"].as_str()), (StatusCode::OK, Some("OK")), "entra con su contraseña: {v}");
    let eventos = eventos_de(&pool, ana.cliente.id).await;
    for e in ["FACTOR_RETIRO_SOLICITADO", "FACTOR_RETIRO_DECIDIDO", "FACTOR_RETIRADO", "MFA_DESACTIVADO"] {
        assert_eq!(eventos.iter().filter(|x| *x == e).count(), 1, "{e}: {eventos:?}");
    }
    // Cada paso, con su persona; el último lo dio el sistema.
    let pasos: Vec<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT paso, persona_id FROM nucleo.pasos_cuatro_ojos WHERE asunto = 'RETIRO_FACTOR' ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        pasos,
        [
            ("SOLICITADA".to_owned(), Some(olga.id)),
            ("APROBADA".to_owned(), Some(omar.id)),
            ("EJECUTADA".to_owned(), None)
        ]
    );
}

async fn eventos_de(pool: &PgPool, cliente: Uuid) -> Vec<String> {
    sqlx::query_scalar("SELECT evento FROM kyc.eventos_autenticacion WHERE cliente_id = $1 ORDER BY id")
        .bind(cliente)
        .fetch_all(pool)
        .await
        .unwrap()
}

#[sqlx::test(migrations = "../migrations")]
async fn el_dueno_cancela_el_retiro_y_un_operador_que_se_fue_lo_anula(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, _) = b.cliente("Ana").await;
    let (_, token_beto) = b.cliente("Beto").await;
    activar_mfa(&b.estado, ana.cliente.id).await;
    let token = token_de(&b.estado, ana.cliente.id, RolUsuario::Cliente, true).await;
    let (olga, omar) = (b.operador("Olga").await, b.operador("Omar").await);
    b.ventana(&olga).await;
    b.ventana(&omar).await;
    let aprobar = async || {
        let pedido = json!({ "email": "ana@example.mx", "alcance": "TOTP", "evidencia": EVIDENCIA });
        let (s, r) = b.post("/operaciones/factores", &olga.token, pedido).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        let id = r["id"].as_str().unwrap().to_owned();
        let si = json!({ "aprobar": true, "huella": r["huella"] });
        let (s, v) = b.post(&format!("/operaciones/factores/{id}/decidir"), &omar.token, si).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        id
    };

    // Lo cancela su dueño, no otro cliente; y ya no se ejecuta.
    let id = aprobar().await;
    let cancelar = format!("/auth/factor-recovery/{id}/cancel");
    assert_eq!(b.llamar("POST", &cancelar, &token_beto, None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(b.llamar("POST", &cancelar, &token, None).await.0, StatusCode::NO_CONTENT);
    assert_eq!(b.llamar("POST", &cancelar, &token, None).await.0, StatusCode::CONFLICT);
    assert_eq!(b.get("/auth/factor-recovery", &token).await, Value::Null);
    assert_eq!(b.avisos(&token, "FACTOR_REMOVAL_CANCELLED").await, 1);

    // Uno aprobado por quien ya no es operador se cancela al vencer.
    aprobar().await;
    cumplir_la_espera(&b).await;
    b.sql("UPDATE kyc.credenciales SET rol = 'AUDITOR' WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'omar@operaciones.mx')").await;
    assert_eq!(retiros::ejecutar_vencidos(&b.estado).await.unwrap(), 1);
    assert_eq!(b.get("/auth/factor-recovery", &token).await, Value::Null, "su sesión sigue, con su TOTP");
    assert_eq!(b.valor::<i64>("SELECT count(*) FROM kyc.retiros_factor WHERE ejecutado_en IS NOT NULL").await, 0);

    // Nadie de la aplicación los escribe a mano, ni sus eventos.
    let e = como(&pool, Rol::Auth, "UPDATE kyc.retiros_factor SET aprobado = true").await.unwrap_err();
    assert!(e.contains("permission denied"), "{e}");
    let falso = "INSERT INTO kyc.eventos_autenticacion (cliente_id, evento) \
                 SELECT id, 'FACTOR_RETIRADO' FROM kyc.clientes WHERE email = 'ana@example.mx'";
    let e = como(&pool, Rol::Auth, falso).await.unwrap_err();
    assert!(e.contains("row-level security"), "{e}");
}

// -----------------------------------------------------------------------------
// Riesgo 44: las notas que lee el cliente
// -----------------------------------------------------------------------------

/// Una aclaración de un depósito de Ana; devuelve su id.
async fn aclaracion(b: &Banco, r: &Registro, token: &str) -> String {
    depositar(&b.pool, &b.cfg, r.cuenta_ifpe.id, "100.00").await;
    let lista = b.get("/wealth/spei/transfers", token).await;
    let cuerpo = json!({ "transfer_id": lista["transfers"][0]["transfer_id"], "direction": "incoming", "reason": "delayed",
                         "description": null, "idempotency_key": Uuid::new_v4() });
    let (s, a) = b.post("/wealth/spei/disputes", token, cuerpo).await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
    a["clarification_id"].as_str().unwrap().to_owned()
}

#[sqlx::test(migrations = "../migrations")]
async fn una_nota_es_de_una_plantilla_o_la_aprueba_otro_operador(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let (olga, omar) = (b.operador("Olga").await, b.operador("Omar").await);
    let (oficial_id, _) = oficial(&pool, "Carla").await;
    activar_mfa(&b.estado, oficial_id).await;
    let carla =
        Persona { id: oficial_id, token: token_de(&b.estado, oficial_id, RolUsuario::Cumplimiento, true).await };

    // Las plantillas las aprueba cumplimiento, con verificación reforzada, y son neutrales.
    let plantilla = |texto: &str| json!({ "codigo": "ABONO_CONFIRMADO", "texto": texto });
    let texto = "El banco receptor confirmó el abono.";
    assert_eq!(b.get("/operaciones/notas/plantillas", &olga.token).await, json!([]), "ninguna de fábrica");
    b.ventana(&olga).await;
    assert_eq!(b.post("/aml/notas/plantillas", &olga.token, plantilla(texto)).await.0, StatusCode::FORBIDDEN);
    let (s, v) = b.post("/aml/notas/plantillas", &carla.token, plantilla(texto)).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"));
    b.ventana(&carla).await;
    let (_, v) = b.post("/aml/notas/plantillas", &carla.token, plantilla("Hay una alerta en tu cuenta.")).await;
    assert_eq!(codigo(&v), "ACLARACION_NOTA");
    assert_eq!(b.post("/aml/notas/plantillas", &carla.token, plantilla(texto)).await.0, StatusCode::CREATED);
    let (s, v) = b.post("/aml/notas/plantillas", &carla.token, plantilla(texto)).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "PLANTILLA_DUPLICADA"));

    // Con una plantilla, cambia en el momento.
    let id = aclaracion(&b, &ana, &token).await;
    let ruta = format!("/operaciones/spei/aclaraciones/{id}");
    let (s, v) = b.post(&ruta, &olga.token, json!({ "estado": "RESUELTA", "plantilla": "ABONO_CONFIRMADO" })).await;
    assert_eq!((s, v["nota_resolucion"].as_str()), (StatusCode::OK, Some(texto)), "{v}");

    // De texto libre, no: espera a otra persona, y el cliente todavía no la ve.
    let id = aclaracion(&b, &ana, &token).await;
    let ruta = format!("/operaciones/spei/aclaraciones/{id}");
    let libre = json!({ "estado": "RESUELTA", "nota": "Tu depósito es de la nómina de noviembre." });
    let (s, v) = b.post(&ruta, &olga.token, libre.clone()).await;
    assert_eq!(s, StatusCode::ACCEPTED, "{v}");
    let nota = &v["nota_por_aprobar"];
    assert_eq!((nota["puede_aprobar"].as_bool(), nota["estado_final"].as_str()), (Some(false), Some("RESUELTA")));
    let del_cliente = b.get("/wealth/spei/disputes", &token).await;
    assert_eq!(del_cliente["clarifications"][0]["status"], json!("open"));
    assert!(!del_cliente.to_string().contains("nómina"));
    assert_eq!(codigo(&b.post(&ruta, &omar.token, libre).await.1), "NOTA_PENDIENTE");
    let decidir = |que: &str| format!("/operaciones/notas/{}/{que}", nota["id"].as_str().unwrap());
    let huella = json!({ "huella": nota["huella"] });
    let (s, v) = b.post(&decidir("aprobar"), &olga.token, huella.clone()).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "CUATRO_OJOS"));
    let (_, v) = b.post(&decidir("aprobar"), &omar.token, json!({ "huella": "0".repeat(64) })).await;
    assert_eq!(codigo(&v), "NOTA_DISTINTA");
    assert_eq!(b.get("/operaciones/notas", &omar.token).await[0]["puede_aprobar"], json!(true));
    assert_eq!(b.post(&decidir("aprobar"), &omar.token, huella.clone()).await.0, StatusCode::NO_CONTENT);
    assert_eq!(b.post(&decidir("aprobar"), &omar.token, huella).await.0, StatusCode::CONFLICT);
    let del_cliente = b.get("/wealth/spei/disputes", &token).await;
    assert_eq!(del_cliente["clarifications"][0]["status"], json!("resolved"));
    let quien: (Uuid, Uuid) = sqlx::query_as(
        "SELECT p.operador_id, a.nota_aprobada_por FROM ifpe.aclaraciones_spei a \
           JOIN ifpe.aclaraciones_pasos p ON p.aclaracion_id = a.id AND p.estado_nuevo = 'RESUELTA' WHERE a.id = $1::uuid",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(quien, (olga.id, omar.id), "quién la escribió y quién la aprobó");

    // Rechazada, el caso sigue abierto; y una plantilla retirada ya no sirve.
    let id = aclaracion(&b, &ana, &token).await;
    let ruta = format!("/operaciones/spei/aclaraciones/{id}");
    let (_, v) =
        b.post(&ruta, &olga.token, json!({ "estado": "RECHAZADA", "nota": "No procede tu aclaración." })).await;
    let rechazar = format!("/operaciones/notas/{}/rechazar", v["nota_por_aprobar"]["id"].as_str().unwrap());
    assert_eq!(b.llamar("POST", &rechazar, &omar.token, None).await.0, StatusCode::NO_CONTENT);
    assert_eq!(b.get(&ruta, &olga.token).await["estado"], json!("ABIERTA"));
    let retirar = "/aml/notas/plantillas/ABONO_CONFIRMADO/retirar";
    assert_eq!(b.llamar("POST", retirar, &carla.token, None).await.0, StatusCode::OK);
    let (s, _) = b.post(&ruta, &olga.token, json!({ "estado": "RESUELTA", "plantilla": "ABONO_CONFIRMADO" })).await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Ni el rol de la consola se salta la regla con SQL.
    let directo = format!(
        "SELECT set_config('sc.operador_id', '{}', true); \
         UPDATE ifpe.aclaraciones_spei SET estado = 'RESUELTA', nota_resolucion = 'Una nota sin aprobar.' WHERE id = '{id}'",
        olga.id
    );
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql("SET LOCAL ROLE sc_spei").execute(&mut *tx).await.unwrap();
    let e = sqlx::raw_sql(sqlx::AssertSqlSafe(directo)).execute(&mut *tx).await.unwrap_err();
    assert!(e.to_string().contains("SC_NOTA_SIN_APROBAR"), "{e}");
}

// -----------------------------------------------------------------------------
// Riesgo 46: el depósito que no llegó
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn un_reclamo_de_deposito_de_principio_a_fin(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let (beto, token_beto) = b.cliente("Beto").await;
    let olga = b.operador("Olga").await;
    let hoy = spei::hoy_cdmx();
    let pedido = |rastreo: &str, monto: &str, k: &str| {
        json!({ "tracking_key": rastreo, "sent_on": hoy, "amount": monto,
                                                               "sender_bank": "012", "idempotency_key": k })
    };
    let ruta = "/wealth/spei/deposit-claims";

    // El que sí está: dice cuál y no abre nada.
    spei_recibido(&b, &ana, "LLEGO1", "150.00").await;
    let (s, v) = b.post(ruta, &token, pedido("llego1", "150.00", "reclamo-0")).await;
    assert_eq!((s, v["status"].as_str(), &v["claim"]), (StatusCode::OK, Some("credited"), &Value::Null), "{v}");

    // El que no: un reclamo con folio; repetir la clave es el mismo; otra clave, ya hay uno.
    let (s, v) = b.post(ruta, &token, pedido("perdido1", "900.5", "reclamo-1")).await;
    assert_eq!((s, v["status"].as_str()), (StatusCode::CREATED, Some("not_found")), "{v}");
    let r = v["claim"].clone();
    assert_eq!((&r["number"], &r["tracking_key"], &r["status"]), (&json!(1), &json!("PERDIDO1"), &json!("open")));
    let (s, v) = b.post(ruta, &token, pedido("PERDIDO1", "900.50", "reclamo-1")).await;
    assert_eq!((s, &v["claim"]["claim_id"]), (StatusCode::OK, &r["claim_id"]));
    assert_eq!(b.post(ruta, &token, pedido("OTRO", "1", "reclamo-1")).await.0, StatusCode::CONFLICT);
    let (s, v) = b.post(ruta, &token, pedido("PERDIDO1", "900.50", "reclamo-2")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "RECLAMO_ACTIVO"));
    assert_eq!(b.get(ruta, &token_beto).await, json!({ "claims": [] }), "cada quien ve los suyos");

    // El operador lo revisa. El de otro cliente con la misma clave no es el suyo, y no se le ofrece.
    let ajeno = spei_recibido(&b, &beto, "PERDIDO1", "900.50").await;
    let caso = format!("/operaciones/spei/reclamos-deposito/{}", r["claim_id"].as_str().unwrap());
    assert_eq!(b.llamar("GET", &caso, &token, None).await.0, StatusCode::FORBIDDEN);
    assert_eq!(b.get("/operaciones/spei/reclamos-deposito", &olga.token).await.as_array().unwrap().len(), 1);
    assert_eq!(b.post(&caso, &olga.token, json!({ "estado": "EN_REVISION" })).await.0, StatusCode::OK);
    assert_eq!(b.get(&caso, &olga.token).await["coincidencias"], json!([]));
    b.sql(
        "INSERT INTO ifpe.plantillas_nota (codigo, texto, aprobada_por) \
         SELECT 'DEPOSITO_LOCALIZADO', 'Encontramos tu depósito; ya está en tu cuenta.', id FROM kyc.clientes LIMIT 1",
    )
    .await;
    let cerrar =
        |id: Uuid| json!({ "estado": "LOCALIZADO", "spei_inbound_id": id, "plantilla": "DEPOSITO_LOCALIZADO" });
    assert_eq!(codigo(&b.post(&caso, &olga.token, cerrar(ajeno)).await.1), "RECLAMO_DEPOSITO_AJENO");
    let (s, _) = b.post(&caso, &olga.token, json!({ "estado": "NO_LOCALIZADO" })).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "cerrar lleva nota");

    // Llega (de otro banco emisor, con esa clave): se localiza.
    let suyo = spei_recibido_de(&b, &ana, "40014", "PERDIDO1", "900.50").await;
    assert_eq!(b.get(&caso, &olga.token).await["coincidencias"][0]["id"], json!(suyo));
    let (s, v) = b.post(&caso, &olga.token, cerrar(suyo)).await;
    assert_eq!((s, v["estado"].as_str()), (StatusCode::OK, Some("LOCALIZADO")), "{v}");
    assert_eq!(v["pasos"].as_array().unwrap().len(), 3);
    assert_eq!(v["pasos"][2]["operador_email"], json!("olga@operaciones.mx"));
    assert_eq!(codigo(&b.post(&caso, &olga.token, cerrar(suyo)).await.1), "RECLAMO_CERRADO");
    let mio = &b.get(ruta, &token).await["claims"][0];
    assert_eq!((&mio["status"], &mio["transfer_id"]), (&json!("found"), &json!(suyo)));
    assert_eq!(mio["resolution_note"], json!("Encontramos tu depósito; ya está en tu cuenta."));
}

async fn spei_recibido(b: &Banco, r: &Registro, rastreo: &str, monto: &str) -> Uuid {
    spei_recibido_de(b, r, "40012", rastreo, monto).await
}

/// Un SPEI abonado por el camino real.
async fn spei_recibido_de(b: &Banco, r: &Registro, banco: &str, rastreo: &str, monto: &str) -> Uuid {
    let mut a = abono(&r.cuenta_ifpe.clabe, monto, rastreo);
    a.identidad.institucion_emisora = banco.into();
    spei::inbound::abonar(&b.pool, &b.cfg.pld, &b.cfg.spei, &a, Origen::Webhook, SiNoAcreditable::Rechazar)
        .await
        .unwrap();
    sqlx::query_scalar(
        "SELECT id FROM ifpe.spei_inbound WHERE clave_rastreo = $1 AND cuenta_id = $2 AND institucion_emisora = $3",
    )
    .bind(rastreo)
    .bind(r.cuenta_ifpe.id)
    .bind(banco)
    .fetch_one(&b.pool)
    .await
    .unwrap()
}

// -----------------------------------------------------------------------------
// Riesgo 24: las declaraciones que nadie pidió
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_anterior_a_0017_declara_sin_reabrir_su_expediente(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let (_, token_beto) = b.cliente("Beto").await;
    let olga = b.operador("Olga").await;
    b.sql(
        "ALTER TABLE kyc.kyc_perfiles DISABLE TRIGGER USER; \
         UPDATE kyc.kyc_perfiles SET ocupacion = NULL, origen_recursos = NULL, declara_pep = NULL \
          WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'ana@example.mx'); \
         ALTER TABLE kyc.kyc_perfiles ENABLE TRIGGER USER;",
    )
    .await;
    assert_eq!(b.get("/kyc/expediente", &token).await["declaraciones"], json!("FALTANTES"));
    let faltan = async || b.get("/operaciones/kyc/declaraciones-faltantes", &olga.token).await["total"].clone();
    assert_eq!(faltan().await, json!(1));

    let d = |ocupacion: &str| json!({ "ocupacion": ocupacion, "origen_recursos": "SALARIO", "declara_pep": true });
    assert_eq!(b.post("/kyc/declaraciones", &token, d("x")).await.0, StatusCode::BAD_REQUEST);
    let (s, v) = b.post("/kyc/declaraciones", &token_beto, d("Economista")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "DECLARACION_NO_APLICA"), "Beto ya las hizo");
    let (s, v) = b.post("/kyc/declaraciones", &token, d("  Ingeniera   civil ")).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!((&v["declaraciones"], &v["estado_kyc"]), (&json!("COMPLEMENTARIAS"), &json!("VERIFICADO")));
    assert_eq!(v["declaraciones_complementarias"]["ocupacion"], json!("Ingeniera civil"));
    assert_eq!(b.post("/kyc/declaraciones", &token, d("Otra cosa")).await.0, StatusCode::CONFLICT, "una sola vez");
    assert_eq!(faltan().await, json!(0));
    let caso = b.get(&format!("/operaciones/kyc/{}", ana.cliente.id), &olga.token).await;
    assert_eq!(caso["declaraciones_complementarias"]["declara_pep"], json!(true));

    // Como al verificarse: PEP sube el riesgo. Al cliente no se le dice.
    let (pep, riesgo): (bool, String) =
        sqlx::query_as("SELECT es_pep, nivel_riesgo_pld FROM kyc.clientes WHERE id = $1")
            .bind(ana.cliente.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((pep, riesgo.as_str()), (true, "ALTO"));
    assert!(!v.to_string().contains("riesgo"), "{v}");
}

// -----------------------------------------------------------------------------
// Riesgos 28 y 52: lo que ya no se vuelve a sumar
// -----------------------------------------------------------------------------

/// Pasa todo el ledger a hace dos meses (y sus hashes, que no se comprueban aquí).
const HACE_DOS_MESES: &str = "\
    ALTER TABLE ifpe.transacciones DISABLE TRIGGER USER; \
    UPDATE ifpe.transacciones SET creado_en = creado_en - interval '62 days'; \
    ALTER TABLE ifpe.transacciones ENABLE TRIGGER USER;";

#[sqlx::test(migrations = "../migrations")]
async fn un_mes_cerrado_se_guarda_una_vez_y_se_lee_igual(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let (beto, _) = b.cliente("Beto").await;
    depositar(&pool, &b.cfg, ana.cuenta_ifpe.id, "5000.10").await;
    let t = synthetic_capital::ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: d("100"),
        concepto: None,
        clave_idempotencia: clave(),
    };
    transferir_mxn(&pool, &b.cfg.pld, &t).await.unwrap();
    b.sql(HACE_DOS_MESES).await;
    depositar(&pool, &b.cfg, ana.cuenta_ifpe.id, "1").await;

    let guardados = "SELECT count(*) FROM ifpe.estados_cuenta";
    let lista = b.get("/wealth/documentos", &token).await;
    let cuentas: Vec<&Value> =
        lista["documents"].as_array().unwrap().iter().filter(|x| x["kind"] == "account_statement").collect();
    assert_eq!(cuentas.len(), 2, "{lista}");
    assert_eq!(b.valor::<i64>(guardados).await, 1, "el cerrado; el del mes en curso, no");
    let cerrado = cuentas.iter().find(|x| x["provisional"] == false).unwrap();
    let ruta = format!("/wealth/documentos/{}", cerrado["id"].as_str().unwrap());

    // Guardado o recién calculado, el mismo JSON y la misma referencia.
    let leido = b.get(&ruta, &token).await;
    assert_eq!(leido["reference"], cerrado["reference"]);
    b.sql(
        "ALTER TABLE ifpe.estados_cuenta DISABLE TRIGGER USER; DELETE FROM ifpe.estados_cuenta; \
         ALTER TABLE ifpe.estados_cuenta ENABLE TRIGGER USER;",
    )
    .await;
    let calculado = b.get(&ruta, &token).await;
    assert_eq!(calculado, leido);
    assert_eq!(b.valor::<i64>(guardados).await, 1, "leerlo también lo guarda");
    let mut otra = b.get("/wealth/documentos", &token).await;
    // El del mes en curso termina «ahora»: cambia en cada lectura.
    let sin_hora = |v: &mut Value| {
        for x in v["documents"].as_array_mut().unwrap() {
            if x["provisional"] == true {
                x["date"] = Value::Null;
            }
        }
    };
    let mut lista = lista.clone();
    sin_hora(&mut otra);
    sin_hora(&mut lista);
    assert_eq!(otra, lista);

    // No cambia; y uno que no es el de los ledgers no se guarda.
    let e = sqlx::query("UPDATE ifpe.estados_cuenta SET periodo = periodo").execute(&pool).await.unwrap_err();
    assert!(e.to_string().contains("SC_LEDGER_INMUTABLE"), "{e}");
    for cambio in ["'{closing_balance}', '\"9999.00\"'", "'{reference}', to_jsonb(repeat('0', 64))"] {
        let sql = format!(
            "WITH e AS (SELECT * FROM ifpe.estados_cuenta) \
             INSERT INTO ifpe.estados_cuenta (cliente_id, periodo, contenido, referencia, secuencia_ifpe, secuencia_mercado) \
             SELECT cliente_id, periodo, jsonb_set(contenido, {cambio}), referencia, secuencia_ifpe, secuencia_mercado FROM e"
        );
        let e = sqlx::query(sqlx::AssertSqlSafe(sql)).execute(&pool).await.unwrap_err();
        assert!(e.to_string().contains("SC_ESTADO_CUENTA_DISTINTO"), "{e}");
    }
    let documentos::Documento::EstadoCuenta(e) =
        documentos::obtener(&pool, ana.cliente.id, cerrado["id"].as_str().unwrap()).await.unwrap()
    else {
        panic!("un estado de cuenta")
    };
    assert_eq!((e.closing_balance, e.credits, e.debits), (d("4900.10"), d("5000.10"), d("100")));
}

/// Los totales de una cuenta anterior a 0040 se siembran una vez; antes y después, la respuesta es la misma.
#[sqlx::test(migrations = "../migrations")]
async fn los_totales_de_actividad_dicen_lo_mismo_con_y_sin_sembrar(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, _) = b.cliente("Ana").await;
    depositar(&pool, &b.cfg, ana.cuenta_ifpe.id, "5000").await;
    // Un envío que regresa cuenta como retiro, no como depósito.
    let orden = retirar(&pool, &b.cfg, ana.cliente.id, "200", "012180001234567899", None, &clave()).await.unwrap();
    let rechazo = spei::outbound::Evento::Rechazada { causa: 1, motivo: "cuenta inexistente".into() };
    spei::outbound::aplicar(&pool, &b.cfg.spei, orden.orden.id, &rechazo).await.unwrap();
    let totales = async || {
        let a = actividad::listar(&pool, ana.cliente.id, actividad::Filtro::Todo, None, None).await.unwrap();
        serde_json::to_value(a.totals).unwrap()
    };
    let al_dia = totales().await;
    assert_eq!((&al_dia["deposits"]["count"], &al_dia["withdrawals"]["count"]), (&json!(1), &json!(2)), "{al_dia}");
    verificar_invariantes(&pool).await;

    b.sql("DELETE FROM ifpe.totales_actividad").await;
    assert_eq!(totales().await, al_dia, "sin sembrar, suma el historial");
    depositar(&pool, &b.cfg, ana.cuenta_ifpe.id, "10").await;
    assert_eq!(b.valor::<i64>("SELECT count(*) FROM ifpe.totales_actividad").await, 0, "un pago no suma la historia");
    assert!(actividad::sembrar_totales(&pool).await.unwrap() > 0);
    assert_eq!(actividad::sembrar_totales(&pool).await.unwrap(), 0);
    assert_eq!(totales().await["deposits"]["count"], json!(2));
    verificar_invariantes(&pool).await;
    // Ningún rol de la aplicación los escribe.
    let e = como(&pool, Rol::Ifpe, "UPDATE ifpe.totales_actividad SET cuantos = 0").await.unwrap_err();
    assert!(e.contains("permission denied"), "{e}");
}
