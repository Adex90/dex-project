//! La actividad financiera del cliente (roadmap 23, migración 0029,
//! `patrimonio::actividad`) por la API: cada clase de movimiento de la bóveda
//! con lo que le da sentido (el SPEI, la orden, el contrato a plazo), los
//! filtros, las páginas, los totales de la misma foto que cuadran con el
//! saldo, los rechazos, el aislamiento y un cliente congelado que no se entera
//! por aquí. Las reglas de la base de datos están en
//! tests/db/0029_perfil_inversionista_actividad.sql.

mod comun;

use std::collections::BTreeSet;

use axum::http::StatusCode;
use chrono::Utc;
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    config::Config,
    kyc::Registro,
    ledger,
    mercado::{pendiente, planes},
    models::kyc::RolUsuario,
    routes,
    sofom::{credito, puente},
    spei::outbound,
    AppState,
};
use uuid::Uuid;

const RUTA: &str = "/api/v1/wealth/activity";
const CLABE_BBVA: &str = "012180001234567899";
/// Un proveedor en Santander (014), a nombre de un tercero.
const CLABE_PROVEEDOR: &str = "014180001111222239";

struct Api {
    app: axum::Router,
    estado: AppState,
}

impl Api {
    fn nueva(pool: &PgPool, cfg: Config) -> Self {
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado }
    }

    async fn token(&self, cliente_id: Uuid) -> String {
        token_de(&self.estado, cliente_id, RolUsuario::Cliente, false).await
    }

    async fn get(&self, token: Option<&str>, ruta: &str) -> (StatusCode, Value) {
        llamar_json(&self.app, "GET", ruta, token, None).await
    }

    /// La actividad (200), con la consulta que se le pase.
    async fn actividad(&self, token: &str, consulta: &str) -> Value {
        let ruta = if consulta.is_empty() { RUTA.to_owned() } else { format!("{RUTA}?{consulta}") };
        let (s, v) = self.get(Some(token), &ruta).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }

    async fn ordenar(&self, token: &str, cuerpo: Value) {
        let (s, v) = llamar_json(&self.app, "POST", "/api/v1/market/order", Some(token), Some(cuerpo)).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
    }
}

/// `kind/direction/amount` de cada movimiento, en el orden en que llegan.
fn clases(v: &Value) -> Vec<String> {
    v["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .map(|e| {
            format!(
                "{}/{}/{}",
                e["kind"].as_str().unwrap(),
                e["direction"].as_str().unwrap(),
                d(e["amount"].as_str().unwrap()).normalize()
            )
        })
        .collect()
}

fn entradas(v: &Value) -> &Vec<Value> {
    v["entries"].as_array().expect("entries")
}

/// El movimiento del ledger con ese id; falla si no está una sola vez.
fn movimiento(v: &Value, id: Uuid) -> &Value {
    let encontrados: Vec<&Value> = entradas(v).iter().filter(|e| e["id"] == json!(id)).collect();
    assert_eq!(encontrados.len(), 1, "se esperaba un solo {id} en {v}");
    encontrados[0]
}

fn error(v: &Value) -> &str {
    v["error"]["codigo"].as_str().unwrap_or_default()
}

/// El oráculo mueve el precio (como dueño del esquema).
async fn precio(pool: &PgPool, ticker: &str, nuevo: &str) {
    sqlx::query("UPDATE mercado.activos SET precio = $2::numeric WHERE ticker = $1")
        .bind(ticker)
        .bind(nuevo)
        .execute(pool)
        .await
        .unwrap();
}

/// El saldo total de la bóveda: disponible + retenido + comprometido.
async fn saldo_total(pool: &PgPool, cuenta: Uuid) -> Decimal {
    sqlx::query_scalar("SELECT saldo_disponible + saldo_bloqueado + saldo_comprometido FROM ifpe.cuentas WHERE id = $1")
        .bind(cuenta)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Lo que informa el liquidador sobre una orden SPEI (como el webhook de STP).
async fn evento_spei(pool: &PgPool, cfg: &Config, orden: Uuid, evento: outbound::Evento) {
    outbound::aplicar(pool, &cfg.spei, orden, &evento).await.unwrap();
}

/// Lo que hizo Ana en su bóveda, de las órdenes y el contrato a los SPEI.
struct Escenario {
    api: Api,
    ana: Registro,
    beto: Registro,
    deposito: Uuid,
    retiro: Uuid,
    pago: Uuid,
    contrato: Uuid,
}

/// Un depósito; compras de mercado, límite y de un plan de ahorro; una venta;
/// un retiro liquidado; un pago a un tercero que regresó; una transferencia a
/// Beto; y una inversión a plazo fijo que venció y se pagó.
async fn escenario(pool: &PgPool) -> Escenario {
    let cfg = preparar(pool).await;
    let api = Api::nueva(pool, cfg.clone());
    let ana = cliente(pool, &cfg, "Ana").await;
    let beto = cliente(pool, &cfg, "Beto").await;
    let token = api.token(ana.cliente.id).await;
    precio(pool, "AUG1", "1600").await;

    let deposito = depositar(pool, &cfg, ana.cuenta_ifpe.id, "20000").await.transaccion.id;
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "1600.00", "idempotency_key": "act-mercado" }),
    )
    .await;
    // Una compra límite por debajo del precio: el motor la ejecuta cuando baja.
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "1000.00", "idempotency_key": "act-limite",
                "order_type": "limit", "limit_price": "1550" }),
    )
    .await;
    precio(pool, "AUG1", "1540").await;
    let r = pendiente::disparar(pool, &cfg).await.unwrap();
    assert_eq!((r.ejecutadas, r.errores), (1, 0));
    // Un plan de ahorro: su primera compra vence al crearlo.
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "500.00", "idempotency_key": "act-plan",
                "order_type": "savings_plan", "frequency": "weekly" }),
    )
    .await;
    planes::ejecutar_vencidos(pool, &cfg).await.unwrap();
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "sell", "amount": "300.00", "idempotency_key": "act-venta" }),
    )
    .await;

    // Un retiro a su BBVA, que se liquida.
    let retiro = retirar(pool, &cfg, ana.cliente.id, "1000", CLABE_BBVA, None, "act-retiro").await.unwrap().orden.id;
    let aceptada = outbound::Evento::Aceptada {
        id_proveedor: Some(format!("p-{retiro}")),
        fecha_operacion: Some(Utc::now().date_naive()),
    };
    evento_spei(pool, &cfg, retiro, aceptada).await;
    evento_spei(pool, &cfg, retiro, outbound::Evento::Liquidada { fecha_operacion: Some(Utc::now().date_naive()) })
        .await;
    // Un pago a un tercero que el banco receptor regresa (con una causa que no debe salir).
    let pago = solicitar_spei(
        pool,
        &cfg.pld,
        &cfg.spei,
        &outbound::SolicitudSpei {
            cliente_id: ana.cliente.id,
            clabe_destino: CLABE_PROVEEDOR.into(),
            beneficiario_nombre: Some("Proveedor Externo".into()),
            beneficiario_rfc_curp: None,
            monto: d("2000"),
            concepto: Some("Factura 118".into()),
            referencia_numerica: Some(118),
            clave_idempotencia: clave(),
            cuenta_vinculada_id: None,
        },
    )
    .await
    .unwrap()
    .orden
    .id;
    let aceptado = outbound::Evento::Aceptada {
        id_proveedor: Some(format!("p-{pago}")),
        fecha_operacion: Some(Utc::now().date_naive()),
    };
    evento_spei(pool, &cfg, pago, aceptado).await;
    evento_spei(pool, &cfg, pago, outbound::Evento::Liquidada { fecha_operacion: Some(Utc::now().date_naive()) }).await;
    evento_spei(pool, &cfg, pago, outbound::Evento::Devuelta { causa: 1, motivo: "cuenta inexistente".into() }).await;

    // Una transferencia a Beto.
    transferir_mxn(
        pool,
        &cfg.pld,
        &ledger::Transferencia {
            cliente_origen_id: ana.cliente.id,
            clabe_destino: beto.cuenta_ifpe.clabe.clone(),
            monto: d("1500"),
            concepto: Some("Renta de diciembre".into()),
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap();

    // Un mutuo a 28 días que vence y se paga.
    let contrato = puente::invertir(
        pool,
        &cfg.pld,
        &puente::SolicitudMutuo {
            cliente_id: ana.cliente.id,
            monto: d("5000"),
            plazo_dias: 28,
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap()
    .contrato
    .id;
    envejecer_mutuo(pool, contrato, 30).await;
    credito::aportar_capital(pool, d("1000"), Some("Capital inicial".into()), clave()).await.unwrap();
    puente::liquidar(pool, contrato, None).await.unwrap();

    Escenario { api, ana, beto, deposito, retiro, pago, contrato }
}

/// Las órdenes de Ana, en orden: (id, movimiento del ledger, cantidad, precio).
async fn ordenes(pool: &PgPool, cliente: Uuid) -> Vec<(Uuid, Uuid, Decimal, Decimal)> {
    sqlx::query_as(
        "SELECT id, tx_ifpe_id, cantidad, precio FROM mercado.ordenes WHERE cliente_id = $1 ORDER BY secuencia",
    )
    .bind(cliente)
    .fetch_all(pool)
    .await
    .unwrap()
}

// -----------------------------------------------------------------------------
// Lo que aparece
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn una_cuenta_nueva_no_tiene_actividad(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let v = api.actividad(&api.token(ana.cliente.id).await, "").await;
    assert_eq!((&v["entries"], &v["next_cursor"]), (&json!([]), &Value::Null));
    let cero = json!({ "count": 0, "inflow": "0.00000000", "outflow": "0.00000000" });
    assert_eq!(
        v["totals"],
        json!({ "all": cero, "deposits": cero, "withdrawals": cero, "trades": cero, "yield": cero }),
        "{v}"
    );
    assert!(v["as_of"].is_string());
}

#[sqlx::test(migrations = "../migrations")]
async fn cada_clase_de_movimiento_con_lo_que_le_da_sentido(pool: PgPool) {
    let e = escenario(&pool).await;
    let token = e.api.token(e.ana.cliente.id).await;
    let v = e.api.actividad(&token, "").await;

    // De lo más reciente a lo más antiguo, en el orden del ledger.
    let tipos: Vec<String> = clases(&v).iter().map(|c| c.rsplit_once('/').unwrap().0.to_owned()).collect();
    assert_eq!(
        tipos,
        [
            "FIXED_TERM_MATURITY/in",
            "FIXED_TERM_INVESTMENT/out",
            "TRANSFER_OUT/out",
            "WITHDRAWAL_RETURNED/in",
            "PAYMENT/out",
            "WITHDRAWAL/out",
            "SELL/in",
            "BUY/out",
            "BUY/out",
            "BUY/out",
            "DEPOSIT/in",
        ],
        "{v}"
    );
    let secuencias: Vec<i64> = entradas(&v).iter().map(|m| m["sequence"].as_i64().unwrap()).collect();
    assert!(secuencias.windows(2).all(|p| p[0] > p[1]), "{secuencias:?}");
    // Cada monto es el del ledger, exacto.
    for m in entradas(&v) {
        let monto: Decimal = sqlx::query_scalar("SELECT monto FROM ifpe.transacciones WHERE id = $1")
            .bind(Uuid::parse_str(m["id"].as_str().unwrap()).unwrap())
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(d(m["amount"].as_str().unwrap()), monto, "{m}");
    }

    // El depósito: quién lo envió, su banco, sus 4 últimos y el SPEI del rastreador.
    let dep = movimiento(&v, e.deposito);
    let spei: Uuid = sqlx::query_scalar("SELECT id FROM ifpe.spei_inbound WHERE transaccion_id = $1")
        .bind(e.deposito)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        (&dep["category"], &dep["counterparty"], &dep["bank"], &dep["account_last4"], &dep["transfer_id"]),
        (&json!("DEPOSITS"), &json!("ORDENANTE DE PRUEBA"), &json!("012"), &json!("7899"), &json!(spei)),
        "{dep}"
    );
    assert_eq!(dep["bank_name"], "BBVA México");
    assert!(dep.get("ticker").is_none() && dep.get("order_id").is_none() && dep.get("contract_folio").is_none());

    // Las órdenes: de mercado, límite, del plan y la venta, con su activo, cantidad y precio.
    let ords = ordenes(&pool, e.ana.cliente.id).await;
    assert_eq!(ords.len(), 4);
    for ((orden, tx, cantidad, precio), tipo) in ords.iter().zip(["market", "limit", "savings_plan", "market"]) {
        let m = movimiento(&v, *tx);
        assert_eq!(
            (&m["category"], &m["ticker"], &m["asset_name"], &m["order_type"], &m["order_id"]),
            (&json!("TRADES"), &json!("AUG1"), &json!("Tokenized gold, 1 g"), &json!(tipo), &json!(orden)),
            "{m}"
        );
        assert_eq!((d(m["quantity"].as_str().unwrap()), d(m["price"].as_str().unwrap())), (*cantidad, *precio));
        assert!(m.get("counterparty").is_none() && m.get("transfer_id").is_none(), "{m}");
    }
    assert_eq!(movimiento(&v, ords[1].1)["price"], "1540.00000000", "la límite se ejecutó al bajar el precio");

    // El retiro, el pago y su devolución: el SPEI del rastreador, sin causa ni concepto.
    let tx_de = |orden: Uuid, columna: &str| {
        let pool = pool.clone();
        let consulta = format!("SELECT {columna} FROM ifpe.spei_outbound WHERE id = $1");
        async move {
            sqlx::query_scalar::<_, Uuid>(sqlx::AssertSqlSafe(consulta.as_str()))
                .bind(orden)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    };
    let retiro = movimiento(&v, tx_de(e.retiro, "tx_retiro_id").await);
    assert_eq!(
        (&retiro["kind"], &retiro["bank"], &retiro["account_last4"], &retiro["transfer_id"]),
        (&json!("WITHDRAWAL"), &json!("012"), &json!("7899"), &json!(e.retiro))
    );
    assert!(retiro["counterparty"].is_string(), "el titular de la cuenta vinculada: {retiro}");
    let pago = movimiento(&v, tx_de(e.pago, "tx_retiro_id").await);
    let devuelto = movimiento(&v, tx_de(e.pago, "tx_reverso_id").await);
    for m in [pago, devuelto] {
        assert_eq!(
            (&m["category"], &m["counterparty"], &m["bank"], &m["account_last4"], &m["transfer_id"]),
            (&json!("WITHDRAWALS"), &json!("Proveedor Externo"), &json!("014"), &json!("2239"), &json!(e.pago)),
            "{m}"
        );
    }
    assert_eq!((&pago["kind"], &devuelto["kind"]), (&json!("PAYMENT"), &json!("WITHDRAWAL_RETURNED")));
    assert_eq!((&pago["bank_name"], &devuelto["bank_name"]), (&json!("Santander"), &json!("Santander")));

    // La transferencia a otro cliente no lo nombra.
    let transferencia = entradas(&v).iter().find(|m| m["kind"] == "TRANSFER_OUT").unwrap();
    for campo in ["counterparty", "bank", "bank_name", "account_last4", "transfer_id"] {
        assert!(transferencia.get(campo).is_none(), "{transferencia}");
    }

    // El plazo fijo: folio, plazo, tasa, vencimiento y principal; al vencer, el interés.
    let (folio, tasa, vence, interes, tx_aporte): (i64, Decimal, chrono::NaiveDate, Decimal, Uuid) = sqlx::query_as(
        "SELECT folio, tasa_anual, fecha_vencimiento, interes_pagado, tx_aportacion_ifpe_id \
           FROM sofom.contratos_mutuo WHERE id = $1",
    )
    .bind(e.contrato)
    .fetch_one(&pool)
    .await
    .unwrap();
    let inversion = movimiento(&v, tx_aporte);
    assert_eq!(
        (&inversion["contract_folio"], &inversion["term_days"], &inversion["maturity_date"], &inversion["principal"]),
        (&json!(folio), &json!(28), &json!(vence), &json!("5000.00000000")),
        "{inversion}"
    );
    assert_eq!(d(inversion["annual_rate"].as_str().unwrap()), tasa);
    assert!(inversion.get("interest").is_none());
    let vencimiento = entradas(&v).iter().find(|m| m["kind"] == "FIXED_TERM_MATURITY").unwrap();
    assert_eq!((&vencimiento["category"], &vencimiento["contract_folio"]), (&json!("YIELD"), &json!(folio)));
    assert!(interes > Decimal::ZERO);
    assert_eq!(d(vencimiento["interest"].as_str().unwrap()), interes);
    // El ISR que la SOFOM retuvo (LISR art. 54; 0033): llega el neto.
    let isr = isr_esperado(&pool, e.contrato, interes).await;
    assert!(isr > Decimal::ZERO && isr < interes, "{isr} de {interes}");
    assert_eq!(d(vencimiento["isr_withheld"].as_str().unwrap()), isr);
    assert_eq!(d(vencimiento["amount"].as_str().unwrap()), d("5000") + interes - isr, "principal más interés neto");

    // Nada del concepto libre ni de la causa de la devolución.
    let texto = v.to_string().to_lowercase();
    for palabra in ["factura", "renta de", "inexistente", "devoluci", "\"prueba\"", "concepto"] {
        assert!(!texto.contains(palabra), "la actividad dice «{palabra}»: {texto}");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn los_totales_cuadran_con_la_boveda_y_cada_quien_ve_lo_suyo(pool: PgPool) {
    let e = escenario(&pool).await;
    let (token_ana, token_beto) = (e.api.token(e.ana.cliente.id).await, e.api.token(e.beto.cliente.id).await);
    let v = e.api.actividad(&token_ana, "").await;
    let t = &v["totals"];
    let (entra, sale) = (d(t["all"]["inflow"].as_str().unwrap()), d(t["all"]["outflow"].as_str().unwrap()));
    assert_eq!(entra - sale, saldo_total(&pool, e.ana.cuenta_ifpe.id).await, "lo que entró menos lo que salió");
    assert_eq!(
        ["all", "deposits", "withdrawals", "trades", "yield"].map(|c| t[c]["count"].as_i64().unwrap()),
        [11, 1, 4, 4, 2],
        "{t}"
    );
    // Cada categoría suma lo suyo.
    let suma = |categoria: &str, sentido: &str| {
        entradas(&v)
            .iter()
            .filter(|m| m["category"] == categoria && m["direction"] == sentido)
            .map(|m| d(m["amount"].as_str().unwrap()))
            .sum::<Decimal>()
    };
    for (categoria, clave) in
        [("DEPOSITS", "deposits"), ("WITHDRAWALS", "withdrawals"), ("TRADES", "trades"), ("YIELD", "yield")]
    {
        assert_eq!(d(t[clave]["inflow"].as_str().unwrap()), suma(categoria, "in"), "{clave}");
        assert_eq!(d(t[clave]["outflow"].as_str().unwrap()), suma(categoria, "out"), "{clave}");
    }

    // Riesgo 52: los totales recordados y los de un proceso nuevo son los mismos,
    // también después de más movimientos.
    let cfg = (*e.api.estado.config).clone();
    let en_frio = async || Api::nueva(&pool, cfg.clone()).actividad(&token_ana, "").await["totals"].clone();
    assert_eq!(e.api.actividad(&token_ana, "").await["totals"], *t);
    assert_eq!(en_frio().await, *t);
    depositar(&pool, &cfg, e.ana.cuenta_ifpe.id, "123.45").await;
    let despues = e.api.actividad(&token_ana, "category=DEPOSITS&limit=1").await["totals"].clone();
    assert_eq!((despues["all"]["count"].as_i64(), despues["deposits"]["count"].as_i64()), (Some(12), Some(2)));
    assert_eq!(despues, en_frio().await);

    // Beto ve solo la transferencia que recibió, sin el nombre de Ana.
    let b = e.api.actividad(&token_beto, "").await;
    assert_eq!(clases(&b), ["TRANSFER_IN/in/1500"]);
    assert_eq!(b["entries"][0]["category"], "DEPOSITS");
    assert!(b["entries"][0].get("counterparty").is_none(), "{b}");
    assert_eq!(b["totals"]["all"]["count"], 1);
    assert!(!b.to_string().contains(&e.ana.cliente.id.to_string()));
    // La misma transferencia es una fila de cada uno, con el mismo id del ledger.
    let de_ana = entradas(&v).iter().find(|m| m["kind"] == "TRANSFER_OUT").unwrap();
    assert_eq!(de_ana["id"], b["entries"][0]["id"]);
}

#[sqlx::test(migrations = "../migrations")]
async fn los_filtros_y_las_paginas(pool: PgPool) {
    let e = escenario(&pool).await;
    let token = e.api.token(e.ana.cliente.id).await;
    let todo = e.api.actividad(&token, "").await;
    assert_eq!(e.api.actividad(&token, "category=ALL").await["entries"], todo["entries"]);

    // Cada filtro, solo su categoría; los totales no dependen del filtro.
    for (filtro, categoria, cuantos) in
        [("DEPOSITS", "DEPOSITS", 1), ("WITHDRAWALS", "WITHDRAWALS", 4), ("TRADES", "TRADES", 4), ("YIELD", "YIELD", 2)]
    {
        let v = e.api.actividad(&token, &format!("category={filtro}")).await;
        assert_eq!(entradas(&v).len(), cuantos, "{filtro}: {v}");
        assert!(entradas(&v).iter().all(|m| m["category"] == categoria), "{filtro}: {v}");
        assert_eq!(v["totals"], todo["totals"]);
    }

    // De dos en dos con el cursor: la misma lista, sin repetir ni saltar nada.
    let mut vistos = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let consulta = match &cursor {
            Some(c) => format!("limit=2&cursor={c}"),
            None => "limit=2".to_owned(),
        };
        let pagina = e.api.actividad(&token, &consulta).await;
        assert!(entradas(&pagina).len() <= 2);
        vistos.extend(entradas(&pagina).iter().map(|m| m["id"].as_str().unwrap().to_owned()));
        match pagina["next_cursor"].as_str() {
            Some(c) => cursor = Some(c.to_owned()),
            None => break,
        }
    }
    let completos: Vec<String> = entradas(&todo).iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(vistos, completos);
    assert_eq!(vistos.iter().collect::<BTreeSet<_>>().len(), 11);
    // El filtro también pagina.
    let p1 = e.api.actividad(&token, "category=TRADES&limit=3").await;
    let c = p1["next_cursor"].as_str().expect("hay más operaciones").to_owned();
    let p2 = e.api.actividad(&token, &format!("category=TRADES&limit=3&cursor={c}")).await;
    assert_eq!((entradas(&p1).len(), entradas(&p2).len(), &p2["next_cursor"]), (3, 1, &Value::Null));

    // Lo que no se entiende: 400.
    for consulta in [
        "limit=0",
        "limit=201",
        "cursor=abc",
        "cursor=0",
        "cursor=-5",
        "category=deposits",
        "category=RETIROS",
        "category=HOLDS",
        "campo=1",
    ] {
        let (s, v) = e.api.get(Some(&token), &format!("{RUTA}?{consulta}")).await;
        assert_eq!((s, error(&v)), (StatusCode::BAD_REQUEST, "VALIDACION"), "{consulta}: {v}");
    }
    let (s, _) = e.api.get(Some(&token), &format!("{RUTA}?limit=200")).await;
    assert_eq!(s, StatusCode::OK, "200 es el máximo");
}

#[sqlx::test(migrations = "../migrations")]
async fn solo_el_cliente(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    // Sin sesión, nadie.
    let (s, _) = api.get(None, RUTA).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    // El personal interno no tiene actividad de cliente.
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    activar_mfa(&api.estado, oficial_id).await;
    let token = token_de(&api.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    let (s, v) = api.get(Some(&token), RUTA).await;
    assert_eq!((s, error(&v)), (StatusCode::FORBIDDEN, "PROHIBIDO"), "{v}");
    // Un cliente sin identidad verificada ve la suya (vacía).
    let carla = cliente_sin_kyc(&pool, &cfg, "Carla").await;
    let v = api.actividad(&api.token(carla.cliente.id).await, "").await;
    assert_eq!(v["entries"], json!([]));
}

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_congelado_ve_su_actividad_como_cualquiera(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, beto.cuenta_ifpe.id, "5000").await;
    // Tres SPEI estructurados: la cuenta se congela y el patrón se retiene.
    congelar_por_estructuracion(&pool, &cfg, ana.cuenta_ifpe.id).await;
    assert!(congelamiento_activo(&pool, ana.cliente.id).await.is_some());
    // Beto le transfiere: la entrada se retiene sin que nadie lo note.
    transferir_mxn(
        &pool,
        &cfg.pld,
        &ledger::Transferencia {
            cliente_origen_id: beto.cliente.id,
            clabe_destino: ana.cuenta_ifpe.clabe.clone(),
            monto: d("700"),
            concepto: None,
            clave_idempotencia: clave(),
        },
    )
    .await
    .unwrap();
    let retenciones: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ifpe.transacciones WHERE tipo = 'RETENCION' AND $1 IN (cuenta_origen_id, cuenta_destino_id)",
    )
    .bind(ana.cuenta_ifpe.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(retenciones >= 1, "hay retenciones en su ledger");

    let v = api.actividad(&api.token(ana.cliente.id).await, "").await;
    assert_eq!(
        clases(&v),
        ["TRANSFER_IN/in/700", "DEPOSIT/in/145000", "DEPOSIT/in/145000", "DEPOSIT/in/145000"],
        "solo lo que entró, sin las retenciones"
    );
    // Lo retenido sigue siendo suyo: la actividad cuadra con el saldo total.
    let entra = d(v["totals"]["all"]["inflow"].as_str().unwrap());
    assert_eq!(entra, saldo_total(&pool, ana.cuenta_ifpe.id).await);
    let texto = v.to_string().to_lowercase();
    for palabra in [
        "aml",
        "pld",
        "alert",
        "cumplimiento",
        "uif",
        "sospech",
        "congel",
        "frozen",
        "preventiv",
        "retenc",
        "retenid",
        "hold",
    ] {
        assert!(!texto.contains(palabra), "la actividad dice «{palabra}»: {texto}");
    }
}
