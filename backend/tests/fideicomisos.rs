//! La consola del oro en fideicomiso (`/operaciones/oro/*`, riesgo 62): quién
//! la ve, qué revisa antes de un registro (series repetidas, totales, hash
//! canónico, oro de los clientes sin respaldo, lo de demostración) y que nada
//! se escribe por la API. La sentencia que devuelve la corre el dueño del
//! esquema, como en DEPLOYMENT.md §10.11: aquí se corre igual, y el corte de
//! reserva pasa con los lingotes y la constancia registrados.

mod comun;

use axum::http::StatusCode;
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::{Connection, Executor, PgConnection, PgPool};
use synthetic_capital::{
    config::Config,
    db::Rol,
    models::{ifpe::LingoteCorte, kyc::RolUsuario},
    reserva, routes, AppState,
};
use uuid::Uuid;

const FIDEICOMISOS: &str = "/api/v1/operaciones/oro/fideicomisos";
const OTRO_HASH: &str = "ab00000000000000000000000000000000000000000000000000000000000000";
const DOCUMENTO: &str = "cd00000000000000000000000000000000000000000000000000000000000000";

struct Consola {
    app: axum::Router,
    estado: AppState,
    operador: String,
}

impl Consola {
    /// Con un operador propio, con su segundo factor.
    async fn nueva(pool: &PgPool, cfg: Config) -> Self {
        let estado = AppState::nuevo(pool.clone(), cfg);
        let app = routes::router(estado.clone());
        let id = operador(pool, &format!("mesa-{}", Uuid::new_v4().simple())).await;
        activar_mfa(&estado, id).await;
        let operador = token_de(&estado, id, RolUsuario::Operador, true).await;
        Self { app, estado, operador }
    }

    async fn ver(&self, ruta: &str) -> Value {
        let (s, v) = llamar_json(&self.app, "GET", ruta, Some(&self.operador), None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }

    async fn revisar(&self, id: Uuid, que: &str, cuerpo: Value) -> (StatusCode, Value) {
        let ruta = format!("{FIDEICOMISOS}/{id}/{que}/revision");
        llamar_json(&self.app, "POST", &ruta, Some(&self.operador), Some(cuerpo)).await
    }

    async fn rechazo(&self, id: Uuid, que: &str, cuerpo: Value) -> (u16, String, String) {
        let (s, v) = self.revisar(id, que, cuerpo).await;
        assert!(!s.is_success(), "debía rechazarse: {v}");
        let texto = |c: &str| v["error"][c].as_str().unwrap_or_default().to_owned();
        (s.as_u16(), texto("codigo"), texto("mensaje"))
    }

    async fn revisado(&self, id: Uuid, que: &str, cuerpo: Value) -> Value {
        let (s, v) = self.revisar(id, que, cuerpo).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(v["registrado"], false, "{v}");
        v
    }
}

async fn operador(pool: &PgPool, usuario: &str) -> Uuid {
    let email = format!("{usuario}@synthetic.mx");
    operador_en_servicio(pool, &email, "operador-de-pruebas-123").await;
    sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = $1").bind(email).fetch_one(pool).await.unwrap()
}

/// Un fideicomiso real vacío, como lo da de alta el dueño del esquema.
async fn fideicomiso(pool: &PgPool, folio: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso) \
         VALUES ('Fiduciaria de Pruebas', $1) RETURNING id",
    )
    .bind(folio)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn lingote(serie: &str, refinador: &str, mg: &str) -> Value {
    json!({ "numero_serie": serie, "refinador": refinador, "ley": "999.9", "peso_fino_mg": mg,
            "ubicacion_boveda": "Bóveda 1, anaquel 2" })
}

fn lote(lingotes: &[Value], n: usize, mg: &str) -> Value {
    json!({ "lingotes": lingotes, "num_lingotes": n, "peso_fino_total_mg": mg })
}

fn constancia(fecha: &str, n: usize, mg: &str, hash: Option<&str>) -> Value {
    json!({ "fecha_constancia": fecha, "num_lingotes": n, "peso_fino_total_mg": mg, "hash_inventario": hash,
            "documento_sha256": DOCUMENTO, "referencia_documento": "Constancia 1/2026" })
}

/// La sentencia, como la corre el DBA: su propia conexión de dueño del esquema.
async fn correr(pool: &PgPool, revision: &Value) -> Result<(), String> {
    let mut con: PgConnection = PgConnection::connect_with(&pool.connect_options()).await.unwrap();
    let r = con
        .execute(sqlx::AssertSqlSafe(revision["sentencia"].as_str().unwrap()))
        .await
        .map(|_| ())
        .map_err(|e| e.to_string());
    con.close().await.unwrap();
    r
}

async fn filas(pool: &PgPool) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM ifpe.reserva_oro), (SELECT count(*) FROM ifpe.lingotes_fideicomiso), \
                (SELECT count(*) FROM ifpe.constancias_fideicomiso)",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn hash_de_la_base(pool: &PgPool) -> String {
    sqlx::query_scalar("SELECT ifpe.hash_inventario_lingotes()::text").fetch_one(pool).await.unwrap()
}

#[sqlx::test(migrations = "../migrations")]
async fn solo_el_personal_la_ve_y_solo_el_operador_revisa(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let (oficial_id, _) = oficial(&pool, "olga").await;
    let (auditor_id, _) = auditor(&pool, "aldo").await;
    let c = Consola::nueva(&pool, cfg).await;
    let id = fideicomiso(&pool, "FID-1").await;
    // Sin segundo factor inscrito, ni el operador pasa.
    let sin_mfa = operador(&pool, "sin-mfa").await;
    for id in [oficial_id, auditor_id] {
        activar_mfa(&c.estado, id).await;
    }

    let t_cliente = token_de(&c.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    let t_oficial = token_de(&c.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    let t_auditor = token_de(&c.estado, auditor_id, RolUsuario::Auditor, true).await;
    let t_sin_mfa = token_de(&c.estado, sin_mfa, RolUsuario::Operador, false).await;

    let uno = format!("{FIDEICOMISOS}/{id}");
    let lotes = format!("{uno}/lingotes/revision");
    let constancias = format!("{uno}/constancias/revision");
    let cuerpo_lote = lote(&[lingote("AB1001", "Refinadora Uno", "1000")], 1, "1000");
    let retiros = format!("{uno}/retiros/revision");
    let cuerpo_constancia = constancia("2026-01-31", 0, "0", None);
    let rutas = [
        ("GET", FIDEICOMISOS, None),
        ("GET", uno.as_str(), None),
        ("POST", lotes.as_str(), Some(cuerpo_lote)),
        ("POST", retiros.as_str(), Some(json!({ "lingotes": [Uuid::new_v4()] }))),
        ("POST", constancias.as_str(), Some(cuerpo_constancia)),
    ];
    for (metodo, ruta, cuerpo) in rutas {
        let casos = [
            (None, 401, "NO_AUTENTICADO"),
            (Some(&t_cliente), 403, "PROHIBIDO"),
            (Some(&t_oficial), 403, "PROHIBIDO"),
            (Some(&t_sin_mfa), 403, "MFA_REQUERIDO"),
            (Some(&t_auditor), if metodo == "GET" { 200 } else { 403 }, if metodo == "GET" { "" } else { "PROHIBIDO" }),
            (Some(&c.operador), 200, ""),
        ];
        for (n, (token, esperado, codigo)) in casos.into_iter().enumerate() {
            let (s, v) = llamar_json(&c.app, metodo, ruta, token.map(String::as_str), cuerpo.clone()).await;
            // El operador llega a la revisión: ese lingote no existe.
            let (esperado, codigo) = match (esperado, ruta.ends_with("/retiros/revision")) {
                (200, true) => (409, "LINGOTE_FUERA_DE_CUSTODIA"),
                _ => (esperado, codigo),
            };
            let recibido = (s.as_u16(), v["error"]["codigo"].as_str().unwrap_or_default());
            assert_eq!(recibido, (esperado, codigo), "{metodo} {ruta}, caso {n}: {v}");
        }
    }
    let (s, _) =
        llamar_json(&c.app, "GET", &format!("{FIDEICOMISOS}/{}", Uuid::new_v4()), Some(&c.operador), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

/// Por qué la consola revisa y no registra: ningún rol de la aplicación escribe
/// estas tablas. Si una migración lo cambia, este módulo debe cambiar con ella.
#[sqlx::test(migrations = "../migrations")]
async fn ningun_rol_de_la_aplicacion_registra(pool: PgPool) {
    preparar(&pool).await;
    for rol in Rol::TODOS {
        for sql in [
            "INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso) VALUES ('X', 'X')",
            "INSERT INTO ifpe.lingotes_fideicomiso (numero_serie) VALUES ('AB1001')",
            "UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO'",
            "DELETE FROM ifpe.lingotes_fideicomiso",
            "INSERT INTO ifpe.constancias_fideicomiso (num_lingotes) VALUES (1)",
            "DELETE FROM ifpe.constancias_fideicomiso",
            "INSERT INTO ifpe.tarifas_custodia (tasa_anual_pb) VALUES (1)",
        ] {
            let e = como(&pool, rol, sql).await.expect_err(sql);
            assert!(e.contains("permission denied"), "{}: {sql}: {e}", rol.nombre());
        }
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn un_lote_con_errores_no_pasa_la_revision(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Consola::nueva(&pool, cfg).await;
    let id = fideicomiso(&pool, "FID-1").await;
    let alta = lote(
        &[lingote("AB1001", "Refinadora Uno", "1000.125"), lingote("AB1002", "Refinadora Uno", "2000")],
        2,
        "3000.125",
    );
    let r = c.revisado(id, "lingotes", alta).await;
    correr(&pool, &r).await.unwrap();
    // AB1002 sale del fideicomiso: su serie no vuelve.
    sqlx::query("UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE numero_serie = 'AB1002'")
        .execute(&pool)
        .await
        .unwrap();
    let antes = filas(&pool).await;

    let bueno = || lingote("AB2001", "Refinadora Uno", "500");
    // Series repetidas: en el lote, registrada (con otra escritura de la refinadora) y retirada.
    for repetido in [
        lote(&[bueno(), bueno()], 2, "1000"),
        lote(&[bueno(), lingote("AB1001", "REFINADORA  uno", "500")], 2, "1000"),
        lote(&[lingote("AB1002", "Refinadora Uno", "2000")], 1, "2000"),
    ] {
        let (s, codigo, m) = c.rechazo(id, "lingotes", repetido).await;
        assert_eq!((s, codigo.as_str()), (409, "LINGOTE_DUPLICADO"), "{m}");
    }
    // La misma serie de otra refinadora es otro lingote.
    c.revisado(id, "lingotes", lote(&[lingote("AB1001", "Refinadora Dos", "500")], 1, "500")).await;

    // Los totales de la fiduciaria: el peso, el número y el hash.
    let mut con_hash = lote(&[bueno()], 1, "500");
    con_hash["hash_inventario"] = json!(OTRO_HASH);
    for descuadrado in [lote(&[bueno()], 1, "500.001"), lote(&[bueno()], 2, "500"), con_hash] {
        let (s, codigo, m) = c.rechazo(id, "lingotes", descuadrado).await;
        assert_eq!((s, codigo.as_str()), (422, "INVENTARIO_NO_CUADRA"), "{m}");
    }

    // La forma de cada lingote; el mensaje dice cuál.
    let con = |campo: &str, valor: &str| {
        let mut l = bueno();
        l[campo] = json!(valor);
        l
    };
    for malo in [
        con("ley", "995.0"),
        con("ley", "999.99"),
        con("peso_fino_mg", "0"),
        con("peso_fino_mg", "-500"),
        con("peso_fino_mg", "0.0001"),
        con("numero_serie", "ab2001"),
        con("numero_serie", "AB'); DROP"),
        con("refinador", "Uno|Dos"),
        con("ubicacion_boveda", " "),
    ] {
        let total = malo["peso_fino_mg"].as_str().unwrap().to_owned();
        let (s, codigo, m) = c.rechazo(id, "lingotes", lote(std::slice::from_ref(&malo), 1, &total)).await;
        assert_eq!((s, codigo.as_str()), (400, "VALIDACION"), "{malo}: {m}");
        assert!(m.contains("lingote 1"), "{m}");
    }
    let (s, ..) = c.rechazo(id, "lingotes", lote(&[], 0, "0")).await;
    assert_eq!(s, 400);

    assert_eq!(filas(&pool).await, antes, "la revisión no escribe");
}

/// Del lote a la constancia y al corte: el hash de la revisión es el de
/// `reserva`, el de la base de datos y el que se publica.
#[sqlx::test(migrations = "../migrations")]
async fn lo_revisado_se_registra_y_el_corte_de_reserva_pasa(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c = Consola::nueva(&pool, cfg).await;
    let id = fideicomiso(&pool, "FID-1").await;
    let antes = filas(&pool).await;

    // Desordenados, con acentos y con texto que rompería una sentencia descuidada.
    let barras = [
        ("ZZ-9", "Refinadora Uno", "1000.125"),
        ("AB1001", "Órfebres $sc$ D'Or", "999900"),
        ("AB1001", "Refinadora Uno", "2000"),
    ];
    let lingotes: Vec<Value> = barras.iter().map(|(s, r, mg)| lingote(s, r, mg)).collect();
    let r = c.revisado(id, "lingotes", lote(&lingotes, 3, "1002900.125")).await;
    assert_eq!(filas(&pool).await, antes, "la revisión no escribe");
    assert_eq!((&r["num_lingotes"], &r["lingotes_mg"]), (&json!(3), &json!("1002900.12500000")));

    // El hash del fideicomiso, con `reserva::hash_inventario` sobre los lingotes en su orden.
    let en_orden: Vec<LingoteCorte> = [barras[2], barras[0], barras[1]]
        .iter()
        .map(|(serie, refinador, mg)| LingoteCorte {
            indice: 0,
            lingote_id: Uuid::nil(),
            reserva_oro_id: id,
            institucion_fiduciaria: "Fiduciaria de Pruebas".into(),
            folio_fideicomiso: "FID-1".into(),
            refinador: (*refinador).into(),
            numero_serie: (*serie).into(),
            ley: d("999.9"),
            peso_fino_mg: d(mg),
            es_demostracion: false,
        })
        .collect();
    let hash_fideicomiso = reserva::hash_inventario(&en_orden);
    assert_eq!(r["hash_fideicomiso"], json!(hash_fideicomiso));

    // Si el inventario cambió desde la revisión, la sentencia no registra nada.
    let otro = c.revisado(id, "lingotes", lote(&[lingote("CC3003", "Refinadora Tres", "10")], 1, "10")).await;
    correr(&pool, &r).await.unwrap();
    assert_eq!(json!(hash_de_la_base(&pool).await), r["hash_inventario"], "el mismo hash en la base de datos");
    let e = correr(&pool, &otro).await.expect_err("se revisó con otro inventario");
    assert!(e.contains("no es el que se revisó"), "{e}");
    // Y repetida, choca con la serie.
    let e = correr(&pool, &r).await.expect_err("ya registrado");
    assert!(e.contains("ux_lingotes_serie"), "{e}");
    assert_eq!(filas(&pool).await, (antes.0, antes.1 + 3, antes.2));

    // La constancia declara lo que hay: con otro peso, número o hash no pasa.
    for descuadrada in [
        constancia("2026-01-31", 3, "1002900.124", None),
        constancia("2026-01-31", 2, "1002900.125", None),
        constancia("2026-01-31", 3, "1002900.125", Some(OTRO_HASH)),
    ] {
        let (s, codigo, m) = c.rechazo(id, "constancias", descuadrada).await;
        assert_eq!((s, codigo.as_str()), (422, "INVENTARIO_NO_CUADRA"), "{m}");
    }
    let (s, ..) = c.rechazo(id, "constancias", constancia("2999-01-01", 3, "1002900.125", None)).await;
    assert_eq!(s, 400, "una fecha futura");
    let buena = || constancia("2026-01-31", 3, "1002900.125", Some(&hash_fideicomiso));
    let r = c.revisado(id, "constancias", buena()).await;
    correr(&pool, &r).await.unwrap();
    let (s, codigo, _) = c.rechazo(id, "constancias", buena()).await;
    assert_eq!((s, codigo.as_str()), (409, "CONSTANCIA_DUPLICADA"));

    // Un corte completo: el hash publicado es el revisado y la constancia coincide.
    let corte = reserva::generar_corte(&pool).await.unwrap();
    let oro = corte.oro.clone().expect("el árbol del oro");
    assert_eq!(json!(oro.hash_inventario), r["hash_inventario"]);
    assert!(oro.total_lingotes_mg >= oro.total_reserva_mg && oro.total_reserva_mg == oro.total_pasivo_mg);
    let publicado = reserva::inventario_de_corte(&pool, corte.id).await.unwrap();
    let f = publicado.fideicomisos.iter().find(|f| f.folio_fideicomiso == "FID-1").unwrap();
    assert_eq!((f.constancia_coincide, &f.hash_inventario, f.es_demostracion), (Some(true), &hash_fideicomiso, false));

    // Y la consola lo muestra todo.
    let v = c.ver(FIDEICOMISOS).await;
    assert_eq!((&v["registro_en_consola"], &v["reserva_100"]), (&json!(false), &json!(true)));
    assert_eq!(v["hash_inventario"], json!(oro.hash_inventario));
    assert_eq!((&v["ultimo_corte"]["id"], &v["ultimo_corte"]["coincide"]), (&json!(corte.id), &json!(true)));
    assert_eq!(v["tarifas"], json!([{ "tasa_anual_pb": 40, "vigente_desde": "2026-01-01", "vigente": true }]));
    let resumen = v["fideicomisos"].as_array().unwrap().iter().find(|f| f["id"] == json!(id)).unwrap();
    assert_eq!((&resumen["constancia_coincide"], &resumen["es_demostracion"]), (&json!(true), &json!(false)));
    let v = c.ver(&format!("{FIDEICOMISOS}/{id}")).await;
    assert_eq!(v["constancias"].as_array().unwrap().len(), 1);
    assert_eq!(v["lingotes"].as_array().unwrap().len(), 3);
    assert!(v["lingotes"].as_array().unwrap().iter().all(|l| l["en_ultimo_corte"] == true), "{v}");
}

/// El oro de los clientes nunca queda sin lingotes: retirar el que lo respalda
/// se rechaza en la transacción, y la consola muestra cuánto está libre.
#[sqlx::test(migrations = "../migrations")]
async fn no_sale_un_lingote_que_respalda_oro_de_clientes(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "10000").await;
    let c = Consola::nueva(&pool, cfg).await;
    let token = token_de(&c.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    let (_, q) = llamar_json(&c.app, "GET", "/api/v1/ifpe/oro/cotizacion", Some(&token), None).await;
    let compra = json!({ "quote_id": q["quote_id"], "direction": "MXN_TO_GOLD", "amount": "1000.00",
                         "expected_credit": "423.414", "idempotency_key": Uuid::new_v4().to_string() });
    let (s, v) = llamar_json(&c.app, "POST", "/api/v1/ifpe/oro/convertir", Some(&token), Some(compra)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    let v = c.ver(FIDEICOMISOS).await;
    let demo = &v["fideicomisos"][0];
    let mg = |campo: &str| d(demo[campo].as_str().unwrap());
    assert_eq!((mg("clientes_mg"), mg("libre_mg")), (d("423.414"), d("4999500") - d("423.414")));
    assert_eq!(d(v["clientes_mg"].as_str().unwrap()), d("423.414"));

    // La revisión lo dice antes: cuatro de los cinco lingotes pueden salir; el quinto, no.
    let demo_id: Uuid = demo["id"].as_str().unwrap().parse().unwrap();
    let v = c.ver(&format!("{FIDEICOMISOS}/{demo_id}")).await;
    let ids: Vec<Value> = v["lingotes"].as_array().unwrap().iter().map(|l| l["id"].clone()).collect();
    let (s, codigo, m) = c.rechazo(demo_id, "retiros", json!({ "lingotes": ids })).await;
    assert_eq!((s, codigo.as_str()), (422, "LINGOTES_RESPALDO_100"), "{m}");
    let r = c.revisado(demo_id, "retiros", json!({ "lingotes": ids[1..] })).await;
    assert_eq!((&r["num_lingotes"], d(r["libre_mg"].as_str().unwrap())), (&json!(1), d("999900") - d("423.414")));
    let (s, ..) = c.rechazo(demo_id, "retiros", json!({ "lingotes": [ids[0], ids[0]] })).await;
    assert_eq!(s, 400, "un lingote repetido");

    let retirar = "UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE es_demostracion";
    let e = sqlx::query(retirar).execute(&pool).await.expect_err("sin respaldo").to_string();
    assert!(e.contains("SC_LINGOTES_RESPALDO_100"), "{e}");
    for borrar in ["DELETE FROM ifpe.lingotes_fideicomiso", "DELETE FROM ifpe.constancias_fideicomiso"] {
        let n = filas(&pool).await;
        let _ = sqlx::query(borrar).execute(&pool).await;
        assert_eq!(filas(&pool).await, n, "{borrar}");
    }
    let en_custodia: Decimal =
        sqlx::query_scalar("SELECT sum(peso_fino_mg) FROM ifpe.lingotes_fideicomiso WHERE estado = 'EN_CUSTODIA'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(en_custodia, d("4999500"));

    // Con una compra sin terminar, el retiro espera: si no, los dos pasarían sin respaldo.
    let mut compra = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM ifpe.reserva_oro WHERE id = $1 FOR NO KEY UPDATE")
        .bind(demo_id)
        .execute(&mut *compra)
        .await
        .unwrap();
    let mut impaciente = r.clone();
    impaciente["sentencia"] = json!(format!("SET lock_timeout = '300ms'; {}", r["sentencia"].as_str().unwrap()));
    let e = correr(&pool, &impaciente).await.expect_err("la compra tiene el fideicomiso");
    assert!(e.contains("lock timeout"), "{e}");
    compra.rollback().await.unwrap();

    // El retiro revisado sí pasa, y deja el inventario que se revisó.
    correr(&pool, &r).await.unwrap();
    assert_eq!(json!(hash_de_la_base(&pool).await), r["hash_inventario"]);
    let (s, codigo, _) = c.rechazo(demo_id, "retiros", json!({ "lingotes": ids[1..] })).await;
    assert_eq!((s, codigo.as_str()), (409, "LINGOTE_FUERA_DE_CUSTODIA"));
    reserva::generar_corte(&pool).await.unwrap();
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn lo_de_demostracion_no_se_confunde_con_lo_real(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let real = fideicomiso(&pool, "FID-1").await;
    let demo: Uuid =
        sqlx::query_scalar("SELECT id FROM ifpe.reserva_oro WHERE es_demostracion").fetch_one(&pool).await.unwrap();
    let otro = lote(&[lingote("DEMO-KB-0099", "Refinadora de demostración", "999900")], 1, "999900");
    let con_demo = Consola::nueva(&pool, cfg.clone()).await;
    let sin_demo = Consola::nueva(&pool, Config { modo_demo: false, ..cfg }).await;

    // Con MODO_DEMO se revisa, marcado como lo que es.
    let r = con_demo.revisado(demo, "lingotes", otro.clone()).await;
    assert_eq!(r["es_demostracion"], true);
    assert!(r["sentencia"].as_str().unwrap().contains("DEMOSTRACIÓN"), "{r}");
    // Sin MODO_DEMO el fideicomiso se ve, marcado y fuera de uso, y no recibe nada.
    let v = sin_demo.ver(FIDEICOMISOS).await;
    let marca = |id: Uuid| {
        let f = v["fideicomisos"].as_array().unwrap().iter().find(|f| f["id"] == json!(id)).unwrap();
        (f["es_demostracion"].as_bool().unwrap(), f["en_uso"].as_bool().unwrap())
    };
    assert_eq!((marca(demo), marca(real)), ((true, false), (false, true)));
    assert_eq!(v["modo_demo"], false);
    let (s, codigo, _) = sin_demo.rechazo(demo, "lingotes", otro.clone()).await;
    assert_eq!((s, codigo.as_str()), (422, "FIDEICOMISO_DE_DEMOSTRACION"));
    let (s, codigo, _) = sin_demo.rechazo(demo, "constancias", constancia("2026-01-31", 5, "4999500", None)).await;
    assert_eq!((s, codigo.as_str()), (422, "FIDEICOMISO_DE_DEMOSTRACION"));
    // Una serie de demostración no entra a un fideicomiso real.
    for c in [&con_demo, &sin_demo] {
        let mut l = lingote("DEMO-KB-0099", "Refinadora Uno", "999900");
        l["ubicacion_boveda"] = json!("Bóveda 1");
        let (s, codigo, _) = c.rechazo(real, "lingotes", lote(&[l], 1, "999900")).await;
        assert_eq!((s, codigo.as_str()), (422, "FIDEICOMISO_DE_DEMOSTRACION"));
    }
    // Ni a uno inactivo.
    sqlx::query("UPDATE ifpe.reserva_oro SET activa = FALSE WHERE id = $1").bind(real).execute(&pool).await.unwrap();
    let (s, codigo, _) =
        con_demo.rechazo(real, "lingotes", lote(&[lingote("AB1001", "Refinadora Uno", "1")], 1, "1")).await;
    assert_eq!((s, codigo.as_str()), (422, "FIDEICOMISO_INACTIVO"));
}
