//! Oro asignado en fideicomiso (migración 0036, `oro`) por la API: la
//! cotización del XAU/MXN por gramo con su diferencial y su vigencia, la
//! conversión exacta con pesos y con dólares en los cuatro sentidos con su
//! recibo, la cuenta en oro y sus movimientos, los lotes fiscales (costo
//! promedio), la bóveda y la actividad con su oro, las transferencias de oro
//! entre clientes (sin comisión y con verificación reforzada), la
//! idempotencia, los rechazos, un cliente congelado, los fideicomisos (de
//! demostración y reales, con sus lingotes), el ledger del oro encadenado y
//! la prueba de reserva del oro (su árbol, la lista de lingotes de cada corte
//! con las constancias de la fiduciaria y la prueba de inclusión del cliente)
//! y la comisión mensual de custodia que cobra la tarea periódica (una vez por
//! mes cerrado, en oro, con su lote fiscal; en espera mientras la bóveda está
//! congelada o el precio no se ofrece; condonada en lo que el saldo no
//! alcanza) y el pago SPEI con oro (la vista previa con su enajenación, la
//! venta exacta, el lote fiscal, el RETIRO y la orden SPEI en una sola
//! transacción, con verificación reforzada; a una cuenta vinculada o, con el
//! interruptor, a un tercero; la idempotencia, los rechazos sin escrituras y
//! un cliente congelado). Las reglas de la base de datos están en
//! tests/db/0036_fideicomiso_oro_y_b2b.sql.

mod comun;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use chrono::{Days, NaiveDate};
use comun::*;
use http_body_util::BodyExt;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    aml::{oficial, AccionResolucion, SolicitudCongelamiento, SolicitudDecision, SolicitudResolucion},
    auth::Usuario,
    config::Config,
    ledger::hash,
    models::kyc::RolUsuario,
    oro::custodia::{self, Cobro, MesPendiente, ResumenCustodia},
    reserva::{self, SolicitudOro, SolicitudVerificacion},
    routes, AppState,
};
use tower::ServiceExt;
use uuid::Uuid;

const COTIZAR: &str = "/api/v1/ifpe/oro/cotizacion";
const CONVERTIR: &str = "/api/v1/ifpe/oro/convertir";
const TRANSFERIR: &str = "/api/v1/ifpe/oro/transferencias";
const CUENTA: &str = "/api/v1/ifpe/oro/cuenta";
const MOVIMIENTOS: &str = "/api/v1/ifpe/oro/movimientos";
const COTIZAR_FX: &str = "/api/v1/wealth/fx/quote";
const CONVERTIR_FX: &str = "/api/v1/wealth/fx/convert";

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

    /// Con la verificación reforzada (0022) ya hecha.
    async fn token_reforzado(&self, cliente_id: Uuid) -> String {
        token_verificado(&self.estado, &self.app, cliente_id).await
    }

    async fn llamar(
        &self,
        metodo: &str,
        ruta: &str,
        token: Option<&str>,
        cuerpo: Option<Value>,
    ) -> (StatusCode, Value) {
        llamar_json(&self.app, metodo, ruta, token, cuerpo).await
    }

    /// Una cotización del oro (200).
    async fn cotizacion(&self, token: &str) -> Value {
        let (s, v) = self.llamar("GET", COTIZAR, Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    /// Una cotización del USD/MXN (200).
    async fn cotizacion_fx(&self, token: &str) -> Value {
        let (s, v) = self.llamar("GET", COTIZAR_FX, Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn convertir(&self, token: &str, cuerpo: Value) -> (StatusCode, Value) {
        self.llamar("POST", CONVERTIR, Some(token), Some(cuerpo)).await
    }

    /// Una conversión que debe ejecutarse (201).
    async fn convertido(&self, token: &str, cuerpo: Value) -> Value {
        let (s, v) = self.convertir(token, cuerpo.clone()).await;
        assert_eq!(s, StatusCode::CREATED, "{cuerpo} -> {v}");
        v
    }

    async fn transferir(&self, token: &str, cuerpo: Value) -> (StatusCode, Value) {
        self.llamar("POST", TRANSFERIR, Some(token), Some(cuerpo)).await
    }

    async fn get(&self, token: &str, ruta: &str) -> Value {
        let (s, v) = self.llamar("GET", ruta, Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }
}

fn conversion(q: &Value, direction: &str, amount: &str, expected: &str, key: &str) -> Value {
    json!({
        "quote_id": q["quote_id"],
        "direction": direction,
        "amount": amount,
        "expected_credit": expected,
        // Las claves válidas tienen de 8 a 64 caracteres.
        "idempotency_key": format!("oro-prueba-{key}"),
    })
}

fn con_dolares(q: &Value, fx: &Value, direction: &str, amount: &str, expected: &str, key: &str) -> Value {
    let mut c = conversion(q, direction, amount, expected, key);
    c["fx_quote_id"] = fx["quote_id"].clone();
    c
}

fn transferencia(clabe: &str, mg: &str, concepto: Option<&str>, key: &str) -> Value {
    let mut t = json!({
        "destination_clabe": clabe,
        "amount_mg": mg,
        "idempotency_key": format!("oro-envio-{key}"),
    });
    if let Some(c) = concepto {
        t["concept"] = json!(c);
    }
    t
}

fn codigo(v: &Value) -> String {
    v["error"]["codigo"].as_str().unwrap_or_default().to_owned()
}

/// Nada en una respuesta al cliente delata PLD (aviso indebido).
fn sin_aviso(v: &Value) {
    let texto = v.to_string().to_lowercase();
    for palabra in
        ["aml", "pld", "alerta", "cumplimiento", "uif", "sospech", "congel", "preventiv", "riesgo", "retenid"]
    {
        assert!(!texto.contains(palabra), "«{palabra}» en una respuesta al cliente: {v}");
    }
}

async fn saldo_oro(pool: &PgPool, cliente: Uuid) -> Decimal {
    sqlx::query_scalar("SELECT coalesce((SELECT saldo_mg FROM ifpe.cuentas_oro WHERE cliente_id = $1), 0)")
        .bind(cliente)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// `(evento, motivo, cantidad, importe, costo liberado, ganancia, saldo después, costo después)` por secuencia.
type Lote = (String, String, Decimal, Option<Decimal>, Option<Decimal>, Option<Decimal>, Decimal, Decimal);

async fn lotes(pool: &PgPool, cliente: Uuid) -> Vec<Lote> {
    sqlx::query_as(
        "SELECT evento, motivo, cantidad_mg, importe_mxn, costo_liberado, ganancia, saldo_mg_despues, \
                costo_total_despues \
           FROM kyc.lotes_fiscales_oro WHERE cliente_id = $1 ORDER BY secuencia",
    )
    .bind(cliente)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// La reserva de cada fideicomiso: `(folio, de demostración, saldo)`.
async fn fideicomisos(pool: &PgPool) -> Vec<(String, bool, Decimal)> {
    sqlx::query_as("SELECT folio_fideicomiso, es_demostracion, saldo_mg FROM ifpe.reserva_oro ORDER BY creado_en, id")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// La cotización `id` venció hace un segundo (el dueño del esquema, sin su trigger).
async fn vencer_cotizacion(pool: &PgPool, id: &str) {
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "ALTER TABLE ifpe.cotizaciones_oro DISABLE TRIGGER trg_ifpe_cotizaciones_oro_inmutable",
        "UPDATE ifpe.cotizaciones_oro SET emitida_en = now() - interval '31 seconds', \
         vence_en = now() - interval '1 second' WHERE id = $1::uuid",
        "ALTER TABLE ifpe.cotizaciones_oro ENABLE TRIGGER trg_ifpe_cotizaciones_oro_inmutable",
    ] {
        let q = sqlx::query(sql);
        let q = if sql.contains("$1") { q.bind(id) } else { q };
        q.execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
}

/// Un fideicomiso real (no de demostración) con un lingote de `peso_mg`, como
/// lo da de alta operación: el dueño del esquema.
async fn fideicomiso_real(pool: &PgPool, folio: &str, serie: &str, peso_mg: &str) -> Uuid {
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso) \
         VALUES ('Fiduciaria de Pruebas', $1) RETURNING id",
    )
    .bind(folio)
    .fetch_one(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO ifpe.lingotes_fideicomiso (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, \
                numero_serie, refinador, peso_fino_mg, ubicacion_boveda) \
         VALUES ($1, 'Fiduciaria de Pruebas', $2, $3, 'Refinadora de Pruebas', $4::numeric, 'Bóveda 1, anaquel 2')",
    )
    .bind(id)
    .bind(folio)
    .bind(serie)
    .bind(peso_mg)
    .execute(pool)
    .await
    .unwrap();
    id
}

// -----------------------------------------------------------------------------
// Cotización
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn cotiza_el_gramo_con_su_diferencial_y_la_reusa_mientras_vale(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    // 2 350 MXN por gramo, 50 pb por lado: 2 361.75 y 2 338.25.
    let q = api.cotizacion(&token).await;
    assert_eq!(q["pair"], "XAU/MXN");
    assert_eq!((&q["mid"], &q["bid"], &q["ask"]), (&json!("2350.0000"), &json!("2338.2500"), &json!("2361.7500")));
    assert_eq!(
        (&q["spread_bps"], &q["source"], &q["valid_for_seconds"]),
        (&json!(50), &json!("simulated"), &json!(30))
    );
    assert!(q["expires_at"].as_str().unwrap() > q["issued_at"].as_str().unwrap(), "{q}");
    let campos: Vec<&String> = q.as_object().unwrap().keys().collect();
    assert_eq!(
        campos,
        [
            "ask",
            "bid",
            "expires_at",
            "issued_at",
            "mid",
            "pair",
            "price_as_of",
            "quote_id",
            "source",
            "spread_bps",
            "valid_for_seconds"
        ],
        "{q}"
    );

    // Mientras le queda vida y el precio no cambia, es la misma.
    assert_eq!(api.cotizacion(&token).await["quote_id"], q["quote_id"]);
    // Otro precio, otra cotización.
    sqlx::query("UPDATE ifpe.precios_oro SET precio_gramo = 2400.0000, precio_en = now() WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    let nueva = api.cotizacion(&token).await;
    assert_ne!(nueva["quote_id"], q["quote_id"]);
    assert_eq!(
        (&nueva["mid"], &nueva["bid"], &nueva["ask"]),
        (&json!("2400.0000"), &json!("2388.0000"), &json!("2412.0000"))
    );
    // Cada cliente, las suyas.
    let beto = cliente(&pool, &cfg, "Beto").await;
    let suya = api.cotizacion(&api.token(beto.cliente.id).await).await;
    assert_ne!(suya["quote_id"], nueva["quote_id"]);

    // Sin sesión, 401; el personal no cotiza ni ve cuentas en oro.
    assert_eq!(api.llamar("GET", COTIZAR, None, None).await.0, StatusCode::UNAUTHORIZED);
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    let staff = token_de(&api.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    for ruta in [COTIZAR, CUENTA, MOVIMIENTOS] {
        assert_eq!(api.llamar("GET", ruta, Some(&staff), None).await.0, StatusCode::FORBIDDEN, "{ruta}");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_modo_demo_solo_un_precio_real_y_solo_lingotes_reales(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    cfg.modo_demo = false;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token(ana.cliente.id).await;

    // Un precio simulado no se cotiza fuera de demostración, ni la cuenta lo ofrece.
    let (s, v) = api.llamar("GET", COTIZAR, Some(&token), None).await;
    assert_eq!((s, codigo(&v)), (StatusCode::SERVICE_UNAVAILABLE, "ORO_NO_DISPONIBLE".into()), "{v}");
    assert_eq!(api.get(&token, CUENTA).await["price"]["tradable"], false);
    sqlx::query("UPDATE ifpe.precios_oro SET fuente = 'ORACULO', precio_en = now() WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    let q = api.cotizacion(&token).await;
    assert_eq!(q["source"], "oracle");
    assert_eq!(api.get(&token, CUENTA).await["price"]["tradable"], true);

    // El fideicomiso de demostración no existe para la operación real: sin un
    // fideicomiso real con lingotes, no hay oro que comprar.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "r1")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "ORO_SIN_EXISTENCIAS".into()), "{v}");

    // Con un lingote real de 1 g, la compra va a ese fideicomiso...
    fideicomiso_real(&pool, "F-PRUEBA-0001", "PR-0001", "1000").await;
    let q = api.cotizacion(&token).await;
    let r = api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "r2")).await;
    assert_eq!(r["credit"], json!({ "currency": "XAU_MG", "amount": "423.414" }));
    assert_eq!(
        fideicomisos(&pool).await,
        [("DEMO-FID-0001".to_owned(), true, Decimal::ZERO), ("F-PRUEBA-0001".to_owned(), false, d("423.414"))]
    );
    // ...y lo que excede sus lingotes libres (576.586 mg) no se compra.
    let q = api.cotizacion(&token).await;
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "1400.00", "592.780", "r3")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "ORO_SIN_EXISTENCIAS".into()), "{v}");
    // Un oráculo viejo, o un precio fuera de operación, no cotizan.
    sqlx::query("UPDATE ifpe.precios_oro SET precio_en = now() - interval '10 minutes' WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(api.llamar("GET", COTIZAR, Some(&token), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    sqlx::query("UPDATE ifpe.precios_oro SET precio_en = now(), operable = FALSE WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(api.llamar("GET", COTIZAR, Some(&token), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    // Y con la cotización ya emitida tampoco se vende: el precio no se ofrece.
    let (s, v) = api
        .convertir(&api.token_reforzado(ana.cliente.id).await, conversion(&q, "GOLD_TO_MXN", "100.000", "233.82", "r4"))
        .await;
    assert_eq!((s, codigo(&v)), (StatusCode::SERVICE_UNAVAILABLE, "ORO_NO_DISPONIBLE".into()), "{v}");
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("423.414"));
    verificar_invariantes(&pool).await;
}

// -----------------------------------------------------------------------------
// Conversión
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn compra_y_venta_exactas_con_su_recibo_su_cuenta_sus_lotes_y_su_ledger(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token(ana.cliente.id).await;

    // Antes de tener oro: la cuenta existe en la API, vacía, con el precio y la comisión de custodia.
    let c = api.get(&token, CUENTA).await;
    assert_eq!(
        (&c["account_id"], &c["balance_mg"], &c["value_mxn"]),
        (&json!(null), &json!("0.000"), &json!("0.00000000"))
    );
    assert_eq!(c["fineness"], "999.9");
    assert_eq!(c["custody_fee"], json!({ "annual_bps": 40, "since": "2026-01-01" }));
    // Sin oro todavía no hay comisión que estimar.
    assert_eq!(c["month_fee"], Value::Null);
    assert_eq!(api.get(&token, MOVIMIENTOS).await, json!([]));

    // 10 000.00 MXN a 2 361.75: ⌊10^9 / 2 361.75⌋ µg = 4 234.148 mg; 49.7522 MXN de diferencial.
    let q = api.cotizacion(&token).await;
    let r = api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "10000.00", "4234.148", "c1")).await;
    assert_eq!(r["direction"], "MXN_TO_GOLD");
    assert_eq!(r["debit"], json!({ "currency": "MXN", "amount": "10000.00000000" }));
    assert_eq!(r["credit"], json!({ "currency": "XAU_MG", "amount": "4234.148" }));
    assert_eq!(
        r["gold"],
        json!({
            "quote_id": q["quote_id"],
            "side": "buy",
            "price_per_gram": "2361.7500",
            "mid_per_gram": "2350.0000",
            "spread_bps": 50,
            "spread_cost_mxn": "49.75220000",
            "mxn": "10000.00000000",
            "mg": "4234.148",
        })
    );
    assert_eq!(r["fx"], json!(null));
    assert_eq!(
        r["balances"],
        json!({ "mxn_available": "10000.00000000", "gold_mg": "4234.148", "usd_available": null })
    );
    assert_eq!((r["ledger"]["gold"]["sequence"].as_i64(), r["ledger"]["usd"].as_null()), (Some(1), Some(())));
    let mxn = r["ledger"]["mxn"].as_array().unwrap();
    assert_eq!(mxn.len(), 1, "{r}");
    let (tipo, tx_hash, monto): (String, String, Decimal) =
        sqlx::query_as("SELECT tipo, tx_hash, monto FROM ifpe.transacciones WHERE secuencia = $1")
            .bind(mxn[0]["sequence"].as_i64().unwrap())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((tipo.as_str(), tx_hash.as_str(), monto), ("COMPRA_ORO", mxn[0]["hash"].as_str().unwrap(), d("10000")));
    // PLD evaluó la compra en línea, en el canal COMPRA_ORO.
    let canales: Vec<String> = evaluaciones_de(&pool, ana.cliente.id).await.into_iter().map(|e| e.0).collect();
    assert!(canales.iter().any(|c| c == "COMPRA_ORO"), "{canales:?}");

    // 1 000.000 mg a 2 338.25: 2 338.25 MXN; 11.75 MXN de diferencial.
    let q2 = api.cotizacion(&token).await;
    assert_ne!(q2["quote_id"], q["quote_id"], "una cotización usada no se reusa");
    // Vender no se deshace: sin verificación reforzada no sale un gramo.
    let (s, v) = api.convertir(&token, conversion(&q2, "GOLD_TO_MXN", "1000.000", "2338.25", "c2")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO".into()), "{v}");
    let r2 = api
        .convertido(
            &api.token_reforzado(ana.cliente.id).await,
            conversion(&q2, "GOLD_TO_MXN", "1000.000", "2338.25", "c2"),
        )
        .await;
    assert_eq!(r2["debit"], json!({ "currency": "XAU_MG", "amount": "1000.000" }));
    assert_eq!(r2["credit"], json!({ "currency": "MXN", "amount": "2338.25000000" }));
    assert_eq!(
        (&r2["gold"]["side"], &r2["gold"]["price_per_gram"], &r2["gold"]["spread_cost_mxn"]),
        (&json!("sell"), &json!("2338.2500"), &json!("11.75000000"))
    );
    assert_eq!(
        r2["balances"],
        json!({ "mxn_available": "12338.25000000", "gold_mg": "3234.148", "usd_available": null })
    );
    assert_eq!(r2["ledger"]["gold"]["sequence"], 2);
    // Vender oro no se evalúa: es el oro del cliente que regresa a pesos.
    let canales: Vec<String> = evaluaciones_de(&pool, ana.cliente.id).await.into_iter().map(|e| e.0).collect();
    assert_eq!(canales.iter().filter(|c| c.contains("ORO")).count(), 1, "{canales:?}");

    // La cuenta en oro: 3 234.148 mg, a la media 7 600.24 MXN (al centavo hacia abajo).
    let c = api.get(&token, CUENTA).await;
    assert_eq!((&c["balance_mg"], &c["value_mxn"]), (&json!("3234.148"), &json!("7600.24000000")));
    // La comisión del mes, la misma que cobraría su cierre si nada cambiara.
    let esperada: Decimal = sqlx::query_scalar(
        "SELECT comision_mg FROM ifpe.comision_custodia_oro($1, date_trunc('month', ifpe.dia_cdmx(now()))::date)",
    )
    .bind(cuenta_oro(&pool, ana.cliente.id).await)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(c["month_fee"]["fee_mg"].as_str().unwrap().parse::<Decimal>().unwrap(), esperada);
    assert!(c["account_id"].is_string(), "{c}");
    assert_eq!(
        (&c["price"]["mid"], &c["price"]["bid"], &c["price"]["ask"], &c["price"]["tradable"]),
        (&json!("2350.0000"), &json!("2338.2500"), &json!("2361.7500"), &json!(true))
    );
    // Sus movimientos, del más reciente al más viejo, con lo que los explica.
    let m = api.get(&token, MOVIMIENTOS).await;
    let resumen: Vec<String> = m
        .as_array()
        .unwrap()
        .iter()
        .map(|x| {
            format!(
                "{}/{}/{}/{}/{}/{}",
                x["type"].as_str().unwrap(),
                x["direction"].as_str().unwrap(),
                x["amount_mg"].as_str().unwrap(),
                x["mxn_amount"].as_str().unwrap(),
                x["price_per_gram"].as_str().unwrap(),
                x["spei_payment"]
            )
        })
        .collect();
    assert_eq!(
        resumen,
        [
            "VENTA_ORO/debit/1000.000/2338.25000000/2338.2500/false",
            "COMPRA_ORO/credit/4234.148/10000.00000000/2361.7500/false"
        ]
    );
    let pagina = api.get(&token, &format!("{MOVIMIENTOS}?limit=1&before=2")).await;
    assert_eq!((pagina.as_array().unwrap().len(), &pagina[0]["sequence"]), (1, &json!(1)));
    let (s, _) = api.llamar("GET", &format!("{MOVIMIENTOS}?pagina=2"), Some(&token), None).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Los lotes fiscales: la compra a su costo y la venta con el costo promedio que libera
    // (10 000 × 1 000 / 4 234.148 = 2 361.75022696) y su pérdida nominal.
    assert_eq!(
        lotes(&pool, ana.cliente.id).await,
        [
            (
                "ADQUISICION".to_owned(),
                "COMPRA".to_owned(),
                d("4234.148"),
                Some(d("10000")),
                None,
                None,
                d("4234.148"),
                d("10000")
            ),
            (
                "ENAJENACION".to_owned(),
                "VENTA".to_owned(),
                d("1000"),
                Some(d("2338.25")),
                Some(d("2361.75022696")),
                Some(d("-23.50022696")),
                d("3234.148"),
                d("7638.24977304")
            ),
        ]
    );

    // La bóveda: el oro, su valor a la media y el total que lo incluye.
    let b = api.get(&token, "/api/v1/vault").await;
    assert_eq!(
        (&b["balance"]["gold_mg"], &b["balance"]["gold_mxn"], &b["balance"]["gold_price_per_gram"]),
        (&json!("3234.148"), &json!("7600.24000000"), &json!("2350.0000")),
        "{b}"
    );
    assert_eq!(b["balance"]["available_cash"], "12338.25000000");
    assert_eq!(b["balance"]["total_mxn"], "19938.49000000");
    // Lo no ganado: su valor a la media menos el costo promedio de su último
    // lote (7638.24977304), en pesos y en por ciento de ese costo.
    assert_eq!(
        (
            &b["balance"]["unrealized_pnl_mxn"],
            &b["balance"]["cost_basis_mxn"],
            &b["balance"]["unrealized_pnl_percentage"]
        ),
        (&json!("-38.00977304"), &json!("7638.24977304"), &json!("-0.50")),
        "{b}"
    );

    // La actividad: cada conversión con su oro y su precio, como operación.
    let a = api.get(&token, "/api/v1/wealth/activity").await;
    let oro: Vec<String> = a["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e.get("gold_mg").is_some())
        .map(|e| {
            assert!(e.get("fx_currency").is_none() && e.get("fx_amount").is_none(), "{e}");
            format!(
                "{}/{}/{}/{}/{}/{}",
                e["category"].as_str().unwrap(),
                e["kind"].as_str().unwrap(),
                e["direction"].as_str().unwrap(),
                e["amount"].as_str().unwrap(),
                e["gold_mg"].as_str().unwrap(),
                e["gold_price_per_gram"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(
        oro,
        [
            "TRADES/GOLD_SELL/in/2338.25000000/1000.00000000/2338.2500",
            "TRADES/GOLD_BUY/out/10000.00000000/4234.14800000/2361.7500"
        ]
    );
    assert_eq!(a["totals"]["trades"]["count"], 2);

    // Ledgers íntegros, saldos justificados, reserva en oro al 100 % y respaldada por lingotes.
    let cadena = hash::verificar_cadena_oro(&pool).await.unwrap();
    assert!(cadena.valido && cadena.movimientos_verificados == 2 && cadena.cabeza_coincide, "{cadena:?}");
    assert!(hash::verificar_cadena_ifpe(&pool).await.unwrap().valido);
    verificar_invariantes(&pool).await;
    assert_eq!(fideicomisos(&pool).await, [("DEMO-FID-0001".to_owned(), true, d("3234.148"))]);
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("12338.25"));
}

#[sqlx::test(migrations = "../migrations")]
async fn con_dolares_los_dos_tramos_van_juntos_y_cada_uno_muestra_su_diferencial(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "10000").await;
    let token = api.token(ana.cliente.id).await;
    // Ana compra 54.03 USD con 1 000 MXN (tests/divisas.rs).
    let fx = api.cotizacion_fx(&token).await;
    let (s, v) = api
        .llamar(
            "POST",
            CONVERTIR_FX,
            Some(&token),
            Some(json!({ "quote_id": fx["quote_id"], "direction": "MXN_TO_USD", "amount": "1000.00",
                         "expected_credit": "54.03", "idempotency_key": "fx-previo-0001" })),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    // 20.00 USD a 18.3946 = 367.89 MXN, que a 2 361.75 compran 155.770 mg.
    let q = api.cotizacion(&token).await;
    let fx = api.cotizacion_fx(&token).await;
    let r = api.convertido(&token, con_dolares(&q, &fx, "USD_TO_GOLD", "20.00", "155.770", "u1")).await;
    assert_eq!(r["debit"], json!({ "currency": "USD", "amount": "20.00000000" }));
    assert_eq!(r["credit"], json!({ "currency": "XAU_MG", "amount": "155.770" }));
    assert_eq!(
        (&r["fx"]["direction"], &r["fx"]["rate"], &r["fx"]["usd"], &r["fx"]["mxn"], &r["fx"]["spread_cost_mxn"]),
        (&json!("USD_TO_MXN"), &json!("18.3946"), &json!("20.00000000"), &json!("367.89000000"), &json!("1.11000000"))
    );
    assert_eq!(r["fx"]["quote_id"], fx["quote_id"]);
    assert_eq!(
        (&r["gold"]["side"], &r["gold"]["mxn"], &r["gold"]["mg"], &r["gold"]["spread_cost_mxn"]),
        (&json!("buy"), &json!("367.89000000"), &json!("155.770"), &json!("1.83050000"))
    );
    // Los pesos del cambio entran y salen en seguida: la bóveda en pesos no cambia.
    assert_eq!(
        r["balances"],
        json!({ "mxn_available": "9000.00000000", "gold_mg": "155.770", "usd_available": "34.03000000" })
    );
    let tipos: Vec<String> = {
        let mut t = Vec::new();
        for e in r["ledger"]["mxn"].as_array().unwrap() {
            let tipo: String = sqlx::query_scalar("SELECT tipo FROM ifpe.transacciones WHERE secuencia = $1")
                .bind(e["sequence"].as_i64().unwrap())
                .fetch_one(&pool)
                .await
                .unwrap();
            t.push(tipo);
        }
        t
    };
    assert_eq!(tipos, ["VENTA_DIVISAS", "COMPRA_ORO"]);
    assert!(r["ledger"]["usd"]["sequence"].is_i64(), "{r}");

    // Los 155.770 mg a 2 338.25 = 364.22 MXN, que a 18.5054 compran 19.68 USD.
    let q = api.cotizacion(&token).await;
    let fx = api.cotizacion_fx(&token).await;
    let r = api
        .convertido(
            &api.token_reforzado(ana.cliente.id).await,
            con_dolares(&q, &fx, "GOLD_TO_USD", "155.770", "19.68", "u2"),
        )
        .await;
    assert_eq!(r["debit"], json!({ "currency": "XAU_MG", "amount": "155.770" }));
    assert_eq!(r["credit"], json!({ "currency": "USD", "amount": "19.68000000" }));
    assert_eq!(
        (&r["gold"]["side"], &r["gold"]["mxn"], &r["gold"]["spread_cost_mxn"]),
        (&json!("sell"), &json!("364.22000000"), &json!("1.83950000"))
    );
    assert_eq!(
        (&r["fx"]["direction"], &r["fx"]["rate"], &r["fx"]["usd"], &r["fx"]["spread_cost_mxn"]),
        (&json!("MXN_TO_USD"), &json!("18.5054"), &json!("19.68000000"), &json!("1.12400000"))
    );
    assert_eq!(
        r["balances"],
        json!({ "mxn_available": "9000.00000000", "gold_mg": "0.000", "usd_available": "53.71000000" })
    );
    // PLD: la compra de oro (con los pesos de los dólares) y la compra de dólares (con los del oro).
    let canales: Vec<String> = evaluaciones_de(&pool, ana.cliente.id).await.into_iter().map(|e| e.0).collect();
    assert_eq!(canales.iter().filter(|c| *c == "COMPRA_ORO").count(), 1, "{canales:?}");
    assert_eq!(canales.iter().filter(|c| *c == "COMPRA_DIVISAS").count(), 2, "{canales:?}");

    // El tramo en dólares es una conversión de divisas con su propia clave, ligada a la del oro.
    let claves: Vec<String> =
        sqlx::query_scalar("SELECT clave_idempotencia FROM ifpe.conversiones_divisas ORDER BY creado_en")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(claves.len(), 3);
    assert!(claves[1].ends_with("oro-prueba-u1:fx") && claves[2].ends_with("oro-prueba-u2:fx"), "{claves:?}");
    // Sin dólares en una conversión con pesos, o sin la cotización del USD/MXN con dólares: 400.
    let q = api.cotizacion(&token).await;
    let (s, _) = api.convertir(&token, con_dolares(&q, &fx, "MXN_TO_GOLD", "100.00", "42.341", "u3")).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = api.convertir(&token, conversion(&q, "USD_TO_GOLD", "1.00", "7.786", "u4")).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // Más dólares de los que tiene (53.71).
    let fx = api.cotizacion_fx(&token).await;
    let (s, v) = api.convertir(&token, con_dolares(&q, &fx, "USD_TO_GOLD", "53.72", "1.000", "u5")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    assert!(hash::verificar_cadena_divisas(&pool).await.unwrap().valido);
    assert!(hash::verificar_cadena_oro(&pool).await.unwrap().valido);
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn una_clave_repetida_devuelve_su_conversion_y_una_cotizacion_sirve_una_vez(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    let cuerpo = conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "idem");
    let r = api.convertido(&token, cuerpo.clone()).await;
    // La misma: 200, el mismo recibo, nada se mueve dos veces.
    let (s, otra) = api.convertir(&token, cuerpo.clone()).await;
    assert_eq!(s, StatusCode::OK, "{otra}");
    assert_eq!(otra["conversion_id"], r["conversion_id"]);
    assert_eq!(otra["ledger"], r["ledger"]);
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("423.414"));
    // La misma clave para otra conversión: 409.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "2000.00", "846.829", "idem")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "CLAVE_IDEMPOTENCIA_REUTILIZADA".into()), "{v}");
    // La cotización ya usada, con otra clave: 409.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "otra")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "ORO_COTIZACION_USADA".into()), "{v}");
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("423.414"));
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("4000"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn lo_que_no_convierte(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;

    // Otro importe del que el cliente vio: nunca se ejecuta otro.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "100.00", "42.342", "n1")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "ORO_IMPORTE_DISTINTO".into()), "{v}");
    // Más pesos de los que tiene, u oro que no tiene.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "1000.01", "423.419", "n2")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    let (s, v) = api
        .convertir(&api.token_reforzado(ana.cliente.id).await, conversion(&q, "GOLD_TO_MXN", "1.000", "2.33", "n3"))
        .await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    // Lo que no compra un microgramo, ni el oro que no vale un centavo.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "0.01", "0.004", "n4")).await;
    assert_eq!(s, StatusCode::CREATED, "un centavo sí compra 4 µg: {v}");
    let q = api.cotizacion(&token).await;
    let (s, v) = api
        .convertir(&api.token_reforzado(ana.cliente.id).await, conversion(&q, "GOLD_TO_MXN", "0.004", "0.01", "n5"))
        .await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "MONTO_INSUFICIENTE".into()), "{v}");
    // Fracciones de centavo o de µg, cero, un campo de más o uno que falta, otra dirección: 400.
    for cuerpo in [
        conversion(&q, "MXN_TO_GOLD", "100.005", "42.341", "n6"),
        conversion(&q, "GOLD_TO_MXN", "0.0045", "0.01", "n7"),
        conversion(&q, "MXN_TO_GOLD", "0", "0", "n8"),
        conversion(&q, "MXN_TO_GOLD", "-100.00", "42.341", "n9"),
        json!({ "quote_id": q["quote_id"], "direction": "MXN_TO_GOLD", "amount": "100.00", "expected_credit": "42.341",
                "idempotency_key": "oro-prueba-n10", "price": "1" }),
        json!({ "quote_id": q["quote_id"], "direction": "MXN_TO_GOLD", "amount": "100.00",
                "idempotency_key": "oro-prueba-n11" }),
        conversion(&q, "MXN_TO_SILVER", "100.00", "42.341", "n12"),
        conversion(&q, "MXN_TO_GOLD", "100.00", "42.341", "corta"),
    ] {
        let mut cuerpo = cuerpo;
        if cuerpo["idempotency_key"] == "oro-prueba-corta" {
            cuerpo["idempotency_key"] = json!("corta");
        }
        // El de venta llega ya verificado, para que lo rechace su cifra.
        let (s, v) = api.convertir(&api.token_reforzado(ana.cliente.id).await, cuerpo.clone()).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{cuerpo} -> {v}");
    }
    // Una cotización vencida: 409, se pide otra.
    vencer_cotizacion(&pool, q["quote_id"].as_str().unwrap()).await;
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "100.00", "42.341", "n13")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "ORO_COTIZACION_VENCIDA".into()), "{v}");
    // La cotización de otro cliente no existe para Ana.
    let beto = cliente(&pool, &cfg, "Beto").await;
    let ajena = api.cotizacion(&api.token(beto.cliente.id).await).await;
    let (s, _) = api.convertir(&token, conversion(&ajena, "MXN_TO_GOLD", "100.00", "42.341", "n14")).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Un cliente sin verificar no convierte.
    let carla = cliente_sin_kyc(&pool, &cfg, "Carla").await;
    let t_carla = api.token(carla.cliente.id).await;
    let suya = api.cotizacion(&t_carla).await;
    let (s, v) = api.convertir(&t_carla, conversion(&suya, "MXN_TO_GOLD", "100.00", "42.341", "n15")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "KYC_NO_VERIFICADO".into()), "{v}");
    // Solo se movió el centavo que compró 4 µg.
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("0.004"));
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("999.99"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_lingotes_libres_no_hay_compra_y_la_venta_siempre_sale(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "10000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "l1")).await;

    // Operación retira cuatro de los cinco lingotes de demostración: queda uno
    // de 999.9 g, del que 423.414 mg ya son de Ana. Retirar el último dejaría
    // su oro sin respaldo: la base de datos no lo deja.
    sqlx::query(
        "UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' \
          WHERE numero_serie IN ('DEMO-KB-0002', 'DEMO-KB-0003', 'DEMO-KB-0004', 'DEMO-KB-0005')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let e = sqlx::query("UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE numero_serie = 'DEMO-KB-0001'")
        .execute(&pool)
        .await
        .expect_err("sin lingotes, el oro de Ana quedaría sin respaldo")
        .to_string();
    assert!(e.contains("SC_LINGOTES_RESPALDO_100"), "{e}");

    // Lo que cabe en el lingote que queda se compra.
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "2000.00", "846.829", "l2")).await;
    // Con el fideicomiso inactivo ya no se compra, pero se vende: el cliente siempre puede salir.
    sqlx::query("UPDATE ifpe.reserva_oro SET activa = FALSE WHERE es_demostracion").execute(&pool).await.unwrap();
    let q = api.cotizacion(&token).await;
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "100.00", "42.341", "l3")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "ORO_SIN_EXISTENCIAS".into()), "{v}");
    let (s, v) = api
        .convertir(
            &api.token_reforzado(ana.cliente.id).await,
            conversion(&q, "GOLD_TO_MXN", "1270.243", "2970.14", "l4"),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, Decimal::ZERO);
    assert_eq!(fideicomisos(&pool).await, [("DEMO-FID-0001".to_owned(), true, Decimal::ZERO)]);
    verificar_invariantes(&pool).await;
}

// -----------------------------------------------------------------------------
// Transferencias de oro
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn transferencias_de_oro_sin_comision_con_verificacion_reforzada(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "10000.00", "4234.148", "t0")).await;
    let cuerpo = transferencia(&beto.cuenta_ifpe.clabe, "1000.000", Some("  Regalo de cumpleaños  "), "t1");

    // Sin la verificación reforzada, 403: el oro sale de la cuenta.
    let (s, v) = api.transferir(&token, cuerpo.clone()).await;
    assert_eq!((s, codigo(&v)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO".into()), "{v}");

    // Con ella: al instante, sin comisión, valuada a la media (1 g × 2 350 = 2 350.00 MXN).
    let reforzado = api.token_reforzado(ana.cliente.id).await;
    let (s, r) = api.transferir(&reforzado, cuerpo.clone()).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    assert_eq!(r["destination_clabe"], beto.cuenta_ifpe.clabe);
    assert_eq!(
        (&r["amount_mg"], &r["fee_mg"], &r["concept"]),
        (&json!("1000.000"), &json!("0.000"), &json!("Regalo de cumpleaños"))
    );
    assert_eq!(
        (&r["reference_price_per_gram"], &r["reference_value_mxn"], &r["balance_mg"]),
        (&json!("2350.0000"), &json!("2350.00000000"), &json!("3234.148"))
    );
    assert_eq!(r["ledger"]["sequence"], 2);
    // Nada del beneficiario sale en el recibo, más que la CLABE que Ana escribió.
    let campos: Vec<&String> = r.as_object().unwrap().keys().collect();
    assert_eq!(
        campos,
        [
            "amount_mg",
            "balance_mg",
            "concept",
            "destination_clabe",
            "executed_at",
            "fee_mg",
            "ledger",
            "reference_price_per_gram",
            "reference_value_mxn",
            "transfer_id"
        ]
    );
    // La misma clave: 200 con la misma transferencia; otra transferencia con ella, 409.
    let (s, otra) = api.transferir(&reforzado, cuerpo.clone()).await;
    assert_eq!((s, &otra["transfer_id"]), (StatusCode::OK, &r["transfer_id"]), "{otra}");
    let (s, v) = api
        .transferir(&reforzado, transferencia(&beto.cuenta_ifpe.clabe, "2.000", Some("Regalo de cumpleaños"), "t1"))
        .await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "CLAVE_IDEMPOTENCIA_REUTILIZADA".into()), "{v}");

    // Los dos, con su oro; los pesos y la reserva no se movieron.
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("3234.148"));
    assert_eq!(saldo_oro(&pool, beto.cliente.id).await, d("1000"));
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("10000"));
    assert_eq!(fideicomisos(&pool).await, [("DEMO-FID-0001".to_owned(), true, d("4234.148"))]);
    // Beto lo ve en su cuenta y en sus movimientos, con el concepto de Ana.
    let t_beto = api.token(beto.cliente.id).await;
    let c = api.get(&t_beto, CUENTA).await;
    assert_eq!((&c["balance_mg"], &c["value_mxn"]), (&json!("1000.000"), &json!("2350.00000000")));
    let m = api.get(&t_beto, MOVIMIENTOS).await;
    assert_eq!(m.as_array().unwrap().len(), 1, "{m}");
    assert_eq!(
        (&m[0]["type"], &m[0]["direction"], &m[0]["amount_mg"], &m[0]["mxn_amount"], &m[0]["concept"]),
        (
            &json!("TRANSFERENCIA_ORO"),
            &json!("credit"),
            &json!("1000.000"),
            &json!("2350.00000000"),
            &json!("Regalo de cumpleaños")
        )
    );
    let m = api.get(&reforzado, MOVIMIENTOS).await;
    assert_eq!((&m[0]["type"], &m[0]["direction"]), (&json!("TRANSFERENCIA_ORO"), &json!("debit")));

    // PLD evaluó las dos partes con la entidad ORO y el valor a la media.
    let de_ana = evaluaciones_de(&pool, ana.cliente.id).await;
    assert!(de_ana.iter().any(|e| e.0 == "ORO_ENVIADO"), "{de_ana:?}");
    let de_beto = evaluaciones_de(&pool, beto.cliente.id).await;
    assert!(de_beto.iter().any(|e| e.0 == "ORO_RECIBIDO"), "{de_beto:?}");
    // Los lotes: Ana enajena a valor de referencia; Beto adquiere a ese valor.
    let l_ana = lotes(&pool, ana.cliente.id).await;
    assert_eq!(
        (l_ana[1].0.as_str(), l_ana[1].1.as_str(), l_ana[1].2, l_ana[1].3),
        ("ENAJENACION", "TRANSFERENCIA_ENVIADA", d("1000"), Some(d("2350")))
    );
    assert_eq!(
        lotes(&pool, beto.cliente.id).await,
        [(
            "ADQUISICION".to_owned(),
            "TRANSFERENCIA_RECIBIDA".to_owned(),
            d("1000"),
            Some(d("2350")),
            None,
            None,
            d("1000"),
            d("2350")
        )]
    );

    // Lo que no se transfiere.
    for (cuerpo, esperado, codigo_esperado) in [
        // A sí misma.
        (transferencia(&ana.cuenta_ifpe.clabe, "1.000", None, "t2"), StatusCode::BAD_REQUEST, "VALIDACION"),
        // A una CLABE válida que no es de la bóveda.
        (transferencia("072180000000000013", "1.000", None, "t3"), StatusCode::NOT_FOUND, "NO_ENCONTRADO"),
        // Más oro del que tiene.
        (
            transferencia(&beto.cuenta_ifpe.clabe, "3234.149", None, "t4"),
            StatusCode::UNPROCESSABLE_ENTITY,
            "SALDO_INSUFICIENTE",
        ),
        // Oro que no vale un centavo a la media.
        (
            transferencia(&beto.cuenta_ifpe.clabe, "0.004", None, "t5"),
            StatusCode::UNPROCESSABLE_ENTITY,
            "MONTO_INSUFICIENTE",
        ),
        // Fracciones de µg, cero, una CLABE inválida, un concepto con controles.
        (transferencia(&beto.cuenta_ifpe.clabe, "1.0005", None, "t6"), StatusCode::BAD_REQUEST, "VALIDACION"),
        (transferencia(&beto.cuenta_ifpe.clabe, "0", None, "t7"), StatusCode::BAD_REQUEST, "VALIDACION"),
        (transferencia("072180000000000014", "1.000", None, "t8"), StatusCode::BAD_REQUEST, "VALIDACION"),
        (transferencia(&beto.cuenta_ifpe.clabe, "1.000", Some("a\u{7}b"), "t9"), StatusCode::BAD_REQUEST, "VALIDACION"),
    ] {
        let (s, v) = api.transferir(&reforzado, cuerpo.clone()).await;
        assert_eq!((s, codigo(&v).as_str()), (esperado, codigo_esperado), "{cuerpo} -> {v}");
    }
    // Un beneficiario sin KYC no recibe, con la misma respuesta neutra.
    let carla = cliente_sin_kyc(&pool, &cfg, "Carla").await;
    let (s, v) = api.transferir(&reforzado, transferencia(&carla.cuenta_ifpe.clabe, "1.000", None, "t10")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "DESTINO_NO_ACREDITABLE".into()), "{v}");
    sin_aviso(&v);

    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("3234.148"));
    let cadena = hash::verificar_cadena_oro(&pool).await.unwrap();
    assert!(cadena.valido && cadena.movimientos_verificados == 2, "{cadena:?}");
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_congelado_no_saca_oro_pero_lo_recibe(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    depositar(&pool, &cfg, beto.cuenta_ifpe.id, "5000").await;
    let token = api.token(ana.cliente.id).await;
    let t_beto = api.token_reforzado(beto.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "z1")).await;
    let qb = api.cotizacion(&t_beto).await;
    api.convertido(&t_beto, conversion(&qb, "MXN_TO_GOLD", "1000.00", "423.414", "z2")).await;

    congelar_por_estructuracion(&pool, &cfg, ana.cuenta_ifpe.id).await;
    let reforzado = api.token_reforzado(ana.cliente.id).await;
    // Cotizar no mueve dinero: sigue permitido, y su cuenta en oro se ve como siempre.
    let q = api.cotizacion(&reforzado).await;
    let c = api.get(&reforzado, CUENTA).await;
    assert_eq!(c["balance_mg"], "423.414");
    sin_aviso(&c);
    // Comprar, vender o enviar oro: el error constante, sin una palabra del congelamiento.
    for (s, v) in [
        api.convertir(&reforzado, conversion(&q, "MXN_TO_GOLD", "100.00", "42.341", "z3")).await,
        api.convertir(&reforzado, conversion(&q, "GOLD_TO_MXN", "100.000", "233.82", "z4")).await,
        api.transferir(&reforzado, transferencia(&beto.cuenta_ifpe.clabe, "100.000", None, "z5")).await,
    ] {
        assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "OPERACION_NO_DISPONIBLE".into()), "{v}");
        sin_aviso(&v);
    }
    // La compra y el envío intentados quedaron en PLD como bloqueados.
    let evaluaciones = evaluaciones_de(&pool, ana.cliente.id).await;
    for canal in ["COMPRA_ORO", "ORO_ENVIADO"] {
        assert!(evaluaciones.iter().any(|e| e.0 == canal && e.1 == "BLOQUEADA"), "{canal}: {evaluaciones:?}");
    }
    // Recibir oro sí: queda en su cuenta, inmóvil.
    let (s, v) = api.transferir(&t_beto, transferencia(&ana.cuenta_ifpe.clabe, "100.000", None, "z6")).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("523.414"));
    assert_eq!(saldo_oro(&pool, beto.cliente.id).await, d("323.414"));
    verificar_invariantes(&pool).await;
}

// -----------------------------------------------------------------------------
// Auditoría
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn el_ledger_del_oro_se_audita_y_se_rompe_a_la_vista(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token_reforzado(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "2000.00", "846.829", "a1")).await;
    let (s, v) = api.transferir(&token, transferencia(&beto.cuenta_ifpe.clabe, "46.829", None, "a2")).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    // El auditor, por la API: la cadena completa, con sus saldos conciliados.
    let (auditor_id, _) = auditor(&pool, "Aldo").await;
    activar_mfa(&api.estado, auditor_id).await;
    let t_auditor = token_de(&api.estado, auditor_id, RolUsuario::Auditor, true).await;
    let r = api.get(&t_auditor, "/api/v1/auditoria/ledger/oro").await;
    assert_eq!(
        (&r["ledger"], &r["valido"], &r["movimientos_verificados"]),
        (&json!("ORO"), &json!(true), &json!(2)),
        "{r}"
    );
    assert_eq!(r["cabeza_coincide"], true);
    // Un cliente no audita.
    assert_eq!(api.llamar("GET", "/api/v1/auditoria/ledger/oro", Some(&token), None).await.0, StatusCode::FORBIDDEN);

    // Alterar un movimiento (como dueño del esquema, sin su trigger) rompe la cadena.
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "ALTER TABLE ifpe.transacciones_oro DISABLE TRIGGER trg_ifpe_tx_oro_inmutable",
        "UPDATE ifpe.transacciones_oro SET monto_mg = 46.830 WHERE secuencia = 2",
        "ALTER TABLE ifpe.transacciones_oro ENABLE TRIGGER trg_ifpe_tx_oro_inmutable",
    ] {
        sqlx::query(sql).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
    let r = hash::verificar_cadena_oro(&pool).await.unwrap();
    assert!(!r.valido, "{r:?}");
    let falla = r.falla.expect("la ruptura");
    assert_eq!(falla.secuencia, 2, "{falla:?}");
}

// -----------------------------------------------------------------------------
// Proof of Reserve del oro
// -----------------------------------------------------------------------------

/// Una constancia de la fiduciaria del fideicomiso de demostración, `dias`
/// días después de la fecha del corte, como la registra operación (el dueño
/// del esquema).
async fn constancia(pool: &PgPool, corte: &serde_json::Value, dias: i32, lingotes: i32, hash: Option<&str>) {
    sqlx::query(
        "INSERT INTO ifpe.constancias_fideicomiso (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg, \
                hash_inventario, documento_sha256, referencia_documento) \
         SELECT id, ($1::timestamptz AT TIME ZONE 'America/Mexico_City')::date + $2, $3, 999900 * $3, $4, \
                repeat('d', 64), 'Constancia de custodia ' || folio_fideicomiso \
           FROM ifpe.reserva_oro WHERE folio_fideicomiso = 'DEMO-FID-0001'",
    )
    .bind(corte["creado_en"].as_str().unwrap())
    .bind(dias)
    .bind(lingotes)
    .bind(hash)
    .execute(pool)
    .await
    .unwrap();
}

#[sqlx::test(migrations = "../migrations")]
async fn el_corte_compromete_el_oro_y_sus_lingotes_y_la_prueba_del_cliente_lo_incluye(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    for (r, monto, mg, clave) in [(&ana, "10000.00", "4234.148", "r1"), (&beto, "1000.00", "423.414", "r2")] {
        depositar(&pool, &cfg, r.cuenta_ifpe.id, "20000").await;
        let token = api.token(r.cliente.id).await;
        let q = api.cotizacion(&token).await;
        api.convertido(&token, conversion(&q, "MXN_TO_GOLD", monto, mg, clave)).await;
    }

    // El corte: dos hojas, el pasivo igual a la reserva, los cinco lingotes de
    // demostración (999 900 mg cada uno) y el ancla en la cabeza del ledger del oro.
    let corte = reserva::generar_corte(&pool).await.unwrap();
    let oro = corte.oro.clone().expect("el árbol del oro");
    assert_eq!(
        (oro.metal.as_str(), oro.num_hojas, oro.total_pasivo_mg, oro.total_reserva_mg),
        ("XAU", 2, d("4657.562"), d("4657.562"))
    );
    assert_eq!((oro.num_lingotes, oro.total_lingotes_mg, oro.secuencia_ledger), (5, d("4999500"), 2));
    let vivo: String = sqlx::query_scalar("SELECT ifpe.hash_inventario_lingotes()").fetch_one(&pool).await.unwrap();
    assert_eq!(oro.hash_inventario, vivo);
    let cadena = hash::verificar_cadena_oro(&pool).await.unwrap();
    assert!(cadena.valido && cadena.anclas_verificadas == 1, "{cadena:?}");

    // La prueba de Ana lleva su hoja en oro (por su bóveda MXN), válida.
    let token = api.token(ana.cliente.id).await;
    let p = api.get(&token, "/api/v1/reserva/prueba").await;
    assert_eq!(p["valida"], true, "{p}");
    assert_eq!(p["corte"]["id"], json!(corte.id));
    assert_eq!(
        (&p["oro"]["valida"], &p["oro"]["hoja"]["cuenta_id"], &p["oro"]["hoja"]["saldo_mg"]),
        (&json!(true), &json!(ana.cuenta_ifpe.id), &json!("4234.14800000"))
    );
    assert_eq!(p["saldo_actual_oro_mg"], "4234.14800000");
    assert_eq!(p["corte"]["oro"]["total_pasivo_mg"], "4657.56200000");
    assert_eq!(p["corte"]["oro"]["hash_inventario"], json!(oro.hash_inventario));

    // La verificación pública con la prueba del oro; un µg de más la invalida.
    let solicitud = json!({
        "corte_id": p["corte"]["id"],
        "hoja": p["hoja"],
        "ruta": p["ruta"],
        "oro": { "hoja": p["oro"]["hoja"], "ruta": p["oro"]["ruta"] },
    });
    let (s, r) = api.llamar("POST", "/api/v1/reserva/verificar", None, Some(solicitud.clone())).await;
    assert_eq!((s, &r["valida"], &r["oro"]["valida"]), (StatusCode::OK, &json!(true), &json!(true)), "{r}");
    assert_eq!(r["oro"]["total_publicado_mg"], "4657.56200000");
    let mut falsa = solicitud.clone();
    falsa["oro"]["hoja"]["saldo_mg"] = json!("4234.14900000");
    let (_, r) = api.llamar("POST", "/api/v1/reserva/verificar", None, Some(falsa)).await;
    assert_eq!((&r["valida"], &r["oro"]["valida"]), (&json!(false), &json!(false)), "{r}");
    // Beto no tiene la ruta de Ana: su hoja con la ruta de ella no verifica.
    let p_beto = reserva::prueba_de_cliente(&pool, &api.estado.cortes, beto.cliente.id, 0).await.unwrap();
    let o_beto = p_beto.oro.clone().expect("la hoja en oro de Beto");
    assert_eq!((o_beto.hoja.saldo_mg, p_beto.saldo_actual_oro_mg), (d("423.414"), d("423.414")));
    let cruzada = SolicitudVerificacion {
        corte_id: corte.id,
        hoja: p_beto.hoja.clone(),
        ruta: p_beto.ruta.clone(),
        posiciones: vec![],
        divisas: vec![],
        oro: Some(SolicitudOro {
            hoja: o_beto.hoja.clone(),
            ruta: serde_json::from_value::<Vec<reserva::PasoJson>>(p["oro"]["ruta"].clone()).unwrap(),
        }),
    };
    let r = reserva::verificar_prueba(&pool, &cruzada).await.unwrap();
    assert!(!r.valida && r.oro.is_some_and(|o| !o.valida));

    // La lista pública de lingotes del corte, sin su ubicación: con ella
    // cualquiera recalcula el hash publicado del inventario.
    let ruta = format!("/api/v1/reserva/cortes/{}/lingotes", corte.id);
    let (s, inv) = api.llamar("GET", &ruta, None, None).await;
    assert_eq!(s, StatusCode::OK, "{inv}");
    assert_eq!(
        (&inv["hash_inventario"], &inv["num_lingotes"], &inv["total_lingotes_mg"], &inv["total_reserva_mg"]),
        (&json!(oro.hash_inventario), &json!(5), &json!("4999500.00000000"), &json!("4657.56200000"))
    );
    assert_eq!(
        inv["lingotes"][0],
        json!({
            "indice": 0,
            "institucion_fiduciaria": "Fiduciaria de demostración",
            "folio_fideicomiso": "DEMO-FID-0001",
            "refinador": "Refinadora de demostración",
            "numero_serie": "DEMO-KB-0001",
            "ley": "999.9",
            "peso_fino_mg": "999900.00000000",
            "es_demostracion": true,
        })
    );
    assert!(!inv.to_string().contains("anaquel"), "la ubicación no se publica: {inv}");
    let mut campos = vec!["SC-POR-v1:lingotes".to_string(), "5".to_string()];
    for l in inv["lingotes"].as_array().unwrap() {
        for c in ["institucion_fiduciaria", "folio_fideicomiso", "refinador", "numero_serie", "ley", "peso_fino_mg"] {
            campos.push(l[c].as_str().unwrap().to_string());
        }
        campos.push((if l["es_demostracion"] == true { "DEMOSTRACION" } else { "CUSTODIA" }).to_string());
    }
    let refs: Vec<&str> = campos.iter().map(String::as_str).collect();
    assert_eq!(hash::hash_campos(&refs), oro.hash_inventario, "el hash se recalcula desde la lista publicada");
    let series: Vec<&str> =
        inv["lingotes"].as_array().unwrap().iter().map(|l| l["numero_serie"].as_str().unwrap()).collect();
    assert_eq!(series, ["DEMO-KB-0001", "DEMO-KB-0002", "DEMO-KB-0003", "DEMO-KB-0004", "DEMO-KB-0005"]);
    // Un fideicomiso, de demostración, irrevocable, aún sin constancia.
    let f = &inv["fideicomisos"][0];
    assert_eq!(inv["fideicomisos"].as_array().unwrap().len(), 1, "{inv}");
    assert_eq!(
        (&f["folio_fideicomiso"], &f["tipo_contrato"], &f["irrevocable"], &f["es_demostracion"]),
        (&json!("DEMO-FID-0001"), &json!("ADMINISTRACION_Y_CUSTODIA"), &json!(true), &json!(true))
    );
    assert_eq!((&f["num_lingotes"], &f["lingotes_mg"]), (&json!(5), &json!("4999500.00000000")));
    assert_eq!(f["hash_inventario"], inv["hash_inventario"], "un solo fideicomiso: su parte es todo el inventario");
    assert_eq!((&f["constancia"], &f["constancia_coincide"]), (&json!(null), &json!(null)));

    // Las constancias de la fiduciaria: la última con fecha hasta la del corte,
    // comparada con la lista del corte.
    let el_corte = api.llamar("GET", &format!("/api/v1/reserva/cortes/{}", corte.id), None, None).await.1;
    constancia(&pool, &el_corte, -1, 4, None).await;
    let f = api.llamar("GET", &ruta, None, None).await.1["fideicomisos"][0].clone();
    assert_eq!((&f["constancia"]["num_lingotes"], &f["constancia_coincide"]), (&json!(4), &json!(false)), "{f}");
    constancia(&pool, &el_corte, 0, 5, Some(oro.hash_inventario.as_str())).await;
    constancia(&pool, &el_corte, 1, 7, None).await;
    let f = api.llamar("GET", &ruta, None, None).await.1["fideicomisos"][0].clone();
    assert_eq!(
        (&f["constancia"]["num_lingotes"], &f["constancia"]["peso_fino_total_mg"], &f["constancia_coincide"]),
        (&json!(5), &json!("4999500.00000000"), &json!(true)),
        "{f}"
    );
    assert_eq!(f["constancia"]["documento_sha256"], "d".repeat(64));

    // El estado en tiempo real: el pasivo en oro, su reserva y los lingotes que la respaldan.
    let (_, e) = api.llamar("GET", "/api/v1/reserva/estado", None, None).await;
    assert_eq!(
        (&e["oro"]["pasivo_clientes_mg"], &e["oro"]["activo_reserva_mg"], &e["oro"]["reserva_100"]),
        (&json!("4657.56200000"), &json!("4657.56200000"), &json!(true)),
        "{e}"
    );
    assert_eq!((&e["oro"]["num_lingotes"], &e["oro"]["lingotes_mg"]), (&json!(5), &json!("4999500.00000000")));
    assert_eq!(
        (&e["oro"]["fideicomisos"][0]["folio_fideicomiso"], &e["oro"]["fideicomisos"][0]["reserva_mg"]),
        (&json!("DEMO-FID-0001"), &json!("4657.56200000"))
    );
    assert_eq!(e["oro"]["ledger"]["ultima_secuencia"], 2);
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_oro_el_corte_publica_el_arbol_vacio_y_los_lingotes(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "100").await;
    let corte = reserva::generar_corte(&pool).await.unwrap();
    let oro = corte.oro.expect("el árbol del oro, vacío");
    assert_eq!((oro.num_hojas, oro.total_pasivo_mg, oro.num_lingotes, oro.secuencia_ledger), (0, d("0"), 5, 0));
    assert_eq!(oro.merkle_root, "05631a395df54919f9e3c5861adc71ec82eb883513c53c3fea2ce14d7998e89d");
    let p = reserva::prueba_de_cliente(&pool, &api.estado.cortes, ana.cliente.id, 0).await.unwrap();
    assert!(p.valida && p.oro.is_none() && p.saldo_actual_oro_mg == d("0"), "{p:?}");
    // Un corte que no existe no tiene lingotes.
    let (s, _) = api.llamar("GET", &format!("/api/v1/reserva/cortes/{}/lingotes", Uuid::new_v4()), None, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrations = "../migrations")]
async fn una_hoja_del_oro_o_un_lingote_alterados_despues_se_detectan(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "t1")).await;
    let corte = reserva::generar_corte(&pool).await.unwrap();

    // Como dueño del esquema, sin el trigger que lo impide.
    async fn alterar(pool: &PgPool, tabla: &str, trigger: &str, sql: &str, corte: Uuid) {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!("ALTER TABLE ifpe.{tabla} DISABLE TRIGGER {trigger}")))
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(sql)).bind(corte).execute(&mut *tx).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!("ALTER TABLE ifpe.{tabla} ENABLE TRIGGER {trigger}")))
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let prueba = || async { reserva::prueba_de_cliente(&pool, &Default::default(), ana.cliente.id, 0).await };
    assert!(prueba().await.unwrap().valida);

    // Un saldo en oro alterado en el corte: la reconstrucción del árbol lo detecta.
    alterar(
        &pool,
        "cortes_reserva_hojas_oro",
        "trg_cortes_hojas_oro_inmutable",
        "UPDATE ifpe.cortes_reserva_hojas_oro SET saldo_mg = saldo_mg + 1 WHERE corte_id = $1",
        corte.id,
    )
    .await;
    assert_eq!(prueba().await.unwrap_err().codigo(), "INTEGRIDAD");
    alterar(
        &pool,
        "cortes_reserva_hojas_oro",
        "trg_cortes_hojas_oro_inmutable",
        "UPDATE ifpe.cortes_reserva_hojas_oro SET saldo_mg = saldo_mg - 1 WHERE corte_id = $1",
        corte.id,
    )
    .await;
    assert!(prueba().await.unwrap().valida);

    // Un número de serie cambiado en la lista publicada: ya no da el hash del inventario.
    alterar(
        &pool,
        "cortes_reserva_lingotes_oro",
        "trg_cortes_lingotes_oro_inmutable",
        "UPDATE ifpe.cortes_reserva_lingotes_oro SET numero_serie = 'DEMO-KB-9999' \
          WHERE corte_id = $1 AND numero_serie = 'DEMO-KB-0005'",
        corte.id,
    )
    .await;
    assert_eq!(prueba().await.unwrap_err().codigo(), "INTEGRIDAD");
}

// -----------------------------------------------------------------------------
// Comisión de custodia (almacenaje y seguro)
// -----------------------------------------------------------------------------

/// El primer día del mes de hace `k` meses en la Ciudad de México y sus días.
async fn mes(pool: &PgPool, k: i32) -> (NaiveDate, i64) {
    sqlx::query_as(
        "SELECT p, ((p + interval '1 month')::date - p)::int8 \
           FROM (SELECT (date_trunc('month', ifpe.dia_cdmx(now())::timestamp) - make_interval(months => $1))::date \
                        AS p) s",
    )
    .bind(k)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// La comisión de un mes sobre la suma de los saldos de cierre de cada día
/// (mg·día): 40 pb anuales, Actual/365, al µg hacia abajo.
fn comision(suma_cierres_mg: i64) -> Decimal {
    Decimal::new(suma_cierres_mg * 40 * 1000 / 3_650_000, 3)
}

/// Lo cobrado a la media de la semilla (2350 MXN/g), al centavo hacia abajo.
fn valor(mg: Decimal) -> Decimal {
    (mg * d("2350") / d("1000")).round_dp_with_strategy(2, RoundingStrategy::ToZero)
}

/// Un depósito físico de `mg` a la cuenta en oro del cliente, a mediodía de
/// la Ciudad de México de `dia` (un mes ya cerrado), al fideicomiso de
/// demostración. Como en la suite de SQL, el dueño del esquema encadena el
/// movimiento a mano: el trigger que lo encadena le pondría la fecha de hoy.
/// Abre la cuenta en oro si el cliente no la tiene.
async fn deposito_fisico_pasado(pool: &PgPool, cliente_id: Uuid, cuenta_ifpe_id: Uuid, mg: &str, dia: NaiveDate) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("INSERT INTO ifpe.cuentas_oro (cliente_id, cuenta_ifpe_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(cliente_id)
        .bind(cuenta_ifpe_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let (cuenta, reserva): (Uuid, Uuid) = sqlx::query_as(
        "SELECT (SELECT id FROM ifpe.cuentas_oro WHERE cliente_id = $1), \
                (SELECT id FROM ifpe.reserva_oro WHERE es_demostracion)",
    )
    .bind(cliente_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let id = Uuid::new_v4();
    sqlx::query("ALTER TABLE ifpe.transacciones_oro DISABLE TRIGGER trg_ifpe_tx_oro_encadenar")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (sql, fila) in [
        ("UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + $2::numeric WHERE id = $1", cuenta),
        ("UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + $2::numeric WHERE id = $1", reserva),
    ] {
        sqlx::query(sql).bind(fila).bind(mg).execute(&mut *tx).await.unwrap();
    }
    sqlx::query(
        "INSERT INTO ifpe.transacciones_oro (id, secuencia, tipo, cuenta_destino_id, reserva_oro_id, monto_mg, \
                                             clave_idempotencia, hash_anterior, tx_hash, creado_en) \
         SELECT (x).id, (x).secuencia, (x).tipo, (x).cuenta_destino_id, (x).reserva_oro_id, (x).monto_mg, \
                (x).clave_idempotencia, (x).hash_anterior, nucleo.sha256_hex(ifpe.payload_canonico_oro(x)), \
                (x).creado_en \
           FROM (SELECT ROW($1::uuid, c.ultima_secuencia + 1, 'DEPOSITO_ORO', NULL::uuid, $2::uuid, $3::uuid, \
                            $4::numeric, NULL::uuid, 'fisico:' || $1::text, c.ultimo_hash, repeat('0', 64), \
                            ($5::date + interval '18 hours') AT TIME ZONE 'UTC')::ifpe.transacciones_oro AS x \
                   FROM ifpe.ledger_oro_cabeza c WHERE c.id) s",
    )
    .bind(id)
    .bind(cuenta)
    .bind(reserva)
    .bind(mg)
    .bind(dia)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE ifpe.ledger_oro_cabeza c SET ultima_secuencia = t.secuencia, ultimo_hash = t.tx_hash \
           FROM ifpe.transacciones_oro t WHERE c.id AND t.id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .unwrap();
    // Las reglas diferidas se revisan antes de volver a encender el trigger
    // (no se altera una tabla con eventos pendientes).
    for sql in [
        "SET CONSTRAINTS ALL IMMEDIATE",
        "SET CONSTRAINTS ALL DEFERRED",
        "ALTER TABLE ifpe.transacciones_oro ENABLE TRIGGER trg_ifpe_tx_oro_encadenar",
    ] {
        sqlx::query(sql).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
}

/// `(periodo, días, tasa, comisión, cobrado, condonado, precio, valor, con movimiento)` por mes.
type FilaCobro = (NaiveDate, i32, i32, Decimal, Decimal, Decimal, Option<Decimal>, Option<Decimal>, bool);

async fn cobros(pool: &PgPool, cliente: Uuid) -> Vec<FilaCobro> {
    sqlx::query_as(
        "SELECT periodo, dias, tasa_anual_pb, comision_mg, cobrado_mg, condonado_mg, precio_referencia, valor_mxn, \
                tx_oro_id IS NOT NULL \
           FROM ifpe.cobros_custodia_oro WHERE cliente_id = $1 ORDER BY periodo",
    )
    .bind(cliente)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn cuenta_oro(pool: &PgPool, cliente: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM ifpe.cuentas_oro WHERE cliente_id = $1")
        .bind(cliente)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test(migrations = "../migrations")]
async fn la_custodia_se_cobra_en_oro_una_vez_por_mes_cerrado_con_su_lote(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let rosa = cliente(&pool, &cfg, "Rosa").await;
    let (hace_dos, dias_dos) = mes(&pool, 2).await;
    let (hace_uno, dias_uno) = mes(&pool, 1).await;
    // 100 g desde el primer día de hace dos meses y 20 g más desde el día 10 del mes pasado.
    deposito_fisico_pasado(&pool, rosa.cliente.id, rosa.cuenta_ifpe.id, "100000", hace_dos).await;
    deposito_fisico_pasado(&pool, rosa.cliente.id, rosa.cuenta_ifpe.id, "20000", hace_uno + Days::new(9)).await;
    let c2 = comision(100_000 * dias_dos);
    let c1 = comision(100_000 * dias_uno + 20_000 * (dias_uno - 9));
    assert!(c2 > Decimal::ZERO && c1 > c2, "{c2} {c1}");

    // La pasada cobra los dos meses cerrados, del más viejo al más reciente; el mes en curso no.
    let r = custodia::cobrar_pendientes(&pool, &cfg, 1_000).await.unwrap();
    assert_eq!(r, ResumenCustodia { pendientes: 2, cobrados: 2, ..Default::default() });
    let precio = Some(d("2350"));
    assert_eq!(
        cobros(&pool, rosa.cliente.id).await,
        [
            (hace_dos, dias_dos as i32, 40, c2, c2, Decimal::ZERO, precio, Some(valor(c2)), true),
            (hace_uno, dias_uno as i32, 40, c1, c1, Decimal::ZERO, precio, Some(valor(c1)), true),
        ]
    );
    // Sale de su cuenta y de la reserva del fideicomiso: pasivo = reserva.
    let resto = d("120000") - c2 - c1;
    assert_eq!(saldo_oro(&pool, rosa.cliente.id).await, resto);
    assert_eq!(fideicomisos(&pool).await, [("DEMO-FID-0001".to_string(), true, resto)]);
    // Cada cobro es una enajenación a valor de referencia, al costo promedio (2.35 MXN/mg).
    let l = lotes(&pool, rosa.cliente.id).await;
    assert_eq!(l.len(), 4, "{l:?}");
    for (lote, (cobrado, saldo)) in l[2..].iter().zip([(c2, d("120000") - c2), (c1, resto)]) {
        let costo = cobrado * d("2.35");
        assert_eq!(
            lote,
            &(
                "ENAJENACION".to_string(),
                "COMISION_CUSTODIA".to_string(),
                cobrado,
                Some(valor(cobrado)),
                Some(costo),
                Some(valor(cobrado) - costo),
                saldo,
                saldo * d("2.35")
            )
        );
    }
    // Su dueña lo ve en sus movimientos, valuado.
    let token = api.token(rosa.cliente.id).await;
    let m = api.get(&token, MOVIMIENTOS).await;
    assert_eq!(m.as_array().unwrap().len(), 4, "{m}");
    for (x, cobrado) in m.as_array().unwrap()[..2].iter().zip([c1, c2]) {
        assert_eq!(
            (&x["type"], &x["direction"], &x["amount_mg"], &x["mxn_amount"], &x["price_per_gram"]),
            (
                &json!("COMISION_CUSTODIA_AUC"),
                &json!("debit"),
                &json!(format!("{:.3}", cobrado)),
                &json!(format!("{:.8}", valor(cobrado))),
                &json!("2350.0000")
            ),
            "{m}"
        );
    }

    // Una segunda pasada no encuentra nada, y el mismo mes no se cobra dos veces.
    assert_eq!(custodia::cobrar_pendientes(&pool, &cfg, 1_000).await.unwrap(), ResumenCustodia::default());
    let cuenta = cuenta_oro(&pool, rosa.cliente.id).await;
    let otra = custodia::cobrar(&pool, &cfg, MesPendiente { cuenta_oro_id: cuenta, periodo: hace_uno }).await;
    assert_eq!(otra.unwrap(), Cobro::YaCobrado);
    assert_eq!(saldo_oro(&pool, rosa.cliente.id).await, resto);
    let cadena = hash::verificar_cadena_oro(&pool).await.unwrap();
    assert!(cadena.valido && cadena.movimientos_verificados == 4, "{cadena:?}");
    verificar_invariantes(&pool).await;
}

/// Un oficial de cumplimiento para la consola (sin HTTP: la sesión no se consulta).
async fn oficial_de_cumplimiento(pool: &PgPool, nombre: &str) -> Usuario {
    Usuario {
        cliente_id: oficial(pool, nombre).await.0,
        rol: RolUsuario::Cumplimiento,
        mfa: true,
        sesion_id: Uuid::new_v4(),
        step_up_hasta: None,
        actuando: None,
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn una_boveda_congelada_espera_su_cobro_y_lo_paga_al_levantarse(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let c1 = oficial_de_cumplimiento(&pool, "Uno").await;
    let c2 = oficial_de_cumplimiento(&pool, "Dos").await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    let (hace_uno, dias) = mes(&pool, 1).await;
    deposito_fisico_pasado(&pool, ana.cliente.id, ana.cuenta_ifpe.id, "50000", hace_uno).await;
    let esperada = comision(50_000 * dias);

    // Congelada, su mes espera: sin cobro, sin movimiento, y sigue pendiente.
    let congelamiento = oficial::congelar_manual(
        &pool,
        &c1,
        ana.cliente.id,
        &SolicitudCongelamiento {
            motivo: "Instrucción de la autoridad competente recibida por oficio; congelamiento preventivo.".into(),
            alerta_id: None,
            clave_idempotencia: Uuid::new_v4().to_string(),
        },
    )
    .await
    .unwrap();
    for _ in 0..2 {
        let r = custodia::cobrar_pendientes(&pool, &cfg, 1_000).await.unwrap();
        assert_eq!(r, ResumenCustodia { pendientes: 1, en_espera: 1, ..Default::default() });
    }
    assert!(cobros(&pool, ana.cliente.id).await.is_empty());
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("50000"));

    // Levantado con cuatro ojos: sin un precio que se ofrezca, todavía espera.
    let alerta: Uuid = congelamiento["alerta"]["id"].as_str().unwrap().parse().unwrap();
    for (accion, dictamen) in [
        (AccionResolucion::Tomar, None),
        (
            AccionResolucion::FalsoPositivo,
            Some("Expediente revisado completo: el oficio no se refiere a la clienta; sin indicios."),
        ),
    ] {
        let s = SolicitudResolucion {
            accion,
            dictamen: dictamen.map(Into::into),
            tipo_reporte: None,
            urgente: None,
            congelar: None,
            tipo_levantamiento: None,
            clave_idempotencia: Uuid::new_v4().to_string(),
        };
        oficial::resolver_alerta(&pool, &c1, alerta, &s).await.unwrap();
    }
    let solicitud: Uuid = sqlx::query_scalar(
        "SELECT s.id FROM aml.solicitudes_levantamiento s JOIN aml.alertas a ON a.congelamiento_id = s.congelamiento_id \
          WHERE a.id = $1 AND s.estado = 'PENDIENTE'",
    )
    .bind(alerta)
    .fetch_one(&pool)
    .await
    .unwrap();
    let decision = SolicitudDecision {
        aprobar: true,
        comentario: "Revisado el expediente completo.".into(),
        clave_idempotencia: Uuid::new_v4().to_string(),
    };
    oficial::decidir_levantamiento(&pool, &c2, solicitud, &decision).await.unwrap();
    assert_eq!(estado_cuenta(&pool, ana.cuenta_ifpe.id).await, "ACTIVA");
    sqlx::query("UPDATE ifpe.precios_oro SET precio_en = now(), operable = FALSE WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    let r = custodia::cobrar_pendientes(&pool, &cfg, 1_000).await.unwrap();
    assert_eq!(r, ResumenCustodia { pendientes: 1, en_espera: 1, ..Default::default() });
    assert!(cobros(&pool, ana.cliente.id).await.is_empty());

    // Con el precio de vuelta, la siguiente pasada lo cobra completo.
    sqlx::query("UPDATE ifpe.precios_oro SET precio_en = now(), operable = TRUE WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    let r = custodia::cobrar_pendientes(&pool, &cfg, 1_000).await.unwrap();
    assert_eq!(r, ResumenCustodia { pendientes: 1, cobrados: 1, ..Default::default() });
    let precio = Some(d("2350"));
    assert_eq!(
        cobros(&pool, ana.cliente.id).await,
        [(hace_uno, dias as i32, 40, esperada, esperada, Decimal::ZERO, precio, Some(valor(esperada)), true)]
    );
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("50000") - esperada);
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn si_el_saldo_no_alcanza_se_cobra_lo_que_hay_y_el_resto_se_condona(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    let carla = cliente(&pool, &cfg, "Carla").await;
    let (hace_uno, dias) = mes(&pool, 1).await;
    deposito_fisico_pasado(&pool, ana.cliente.id, ana.cuenta_ifpe.id, "1000", hace_uno).await;
    deposito_fisico_pasado(&pool, carla.cliente.id, carla.cuenta_ifpe.id, "1000", hace_uno).await;
    let esperada = comision(1_000 * dias);
    assert!(esperada > d("0.100"), "{esperada}");

    // Este mes Ana envía a Beto todo menos 0.100 mg, y Carla todo su oro.
    for (quien, mg, clave) in [(&ana, "999.900", "k1"), (&carla, "1000.000", "k2")] {
        let token = api.token_reforzado(quien.cliente.id).await;
        let (s, v) = api.transferir(&token, transferencia(&beto.cuenta_ifpe.clabe, mg, None, clave)).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
    }

    // Ana paga lo que le queda y se le condona el resto; a Carla, toda. Beto
    // recibió su oro este mes: todavía no tiene un mes cerrado.
    let r = custodia::cobrar_pendientes(&pool, &cfg, 1_000).await.unwrap();
    assert_eq!(r, ResumenCustodia { pendientes: 2, cobrados: 1, sin_cargo: 1, ..Default::default() });
    let precio = Some(d("2350"));
    let poco = d("0.100");
    assert_eq!(
        cobros(&pool, ana.cliente.id).await,
        [(hace_uno, dias as i32, 40, esperada, poco, esperada - poco, precio, Some(d("0.23")), true)]
    );
    assert_eq!(
        cobros(&pool, carla.cliente.id).await,
        [(hace_uno, dias as i32, 40, esperada, Decimal::ZERO, esperada, None, None, false)]
    );
    assert!(cobros(&pool, beto.cliente.id).await.is_empty());
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, Decimal::ZERO);
    assert_eq!(saldo_oro(&pool, carla.cliente.id).await, Decimal::ZERO);
    assert_eq!(saldo_oro(&pool, beto.cliente.id).await, d("1999.900"));
    // Solo lo cobrado es enajenación: el lote de Ana, y ninguno para Carla.
    let l = lotes(&pool, ana.cliente.id).await;
    assert_eq!((l.last().unwrap().1.as_str(), l.last().unwrap().2), ("COMISION_CUSTODIA", poco), "{l:?}");
    let l = lotes(&pool, carla.cliente.id).await;
    assert!(l.iter().all(|x| x.1 != "COMISION_CUSTODIA"), "{l:?}");
    // Al pedirlo otra vez, cada mes ya está cobrado.
    for quien in [&ana, &carla] {
        let cuenta = cuenta_oro(&pool, quien.cliente.id).await;
        let otra = custodia::cobrar(&pool, &cfg, MesPendiente { cuenta_oro_id: cuenta, periodo: hace_uno }).await;
        assert_eq!(otra.unwrap(), Cobro::YaCobrado);
    }
    verificar_invariantes(&pool).await;
}

// -----------------------------------------------------------------------------
// Pago SPEI con oro
// -----------------------------------------------------------------------------

const PAGAR: &str = "/api/v1/wealth/gold/pay-spei";
const PREVIA: &str = "/api/v1/wealth/gold/pay-spei/preview";
/// Cuentas de otros bancos (con su dígito verificador).
const EXTERNA: &str = "012180001234567899";
const PROVEEDOR: &str = "002010077777777771";

impl Api {
    /// El cuerpo de un GET que no es JSON (el CSV, el PDF).
    async fn bytes(&self, token: &str, ruta: &str) -> Vec<u8> {
        let req = Request::builder()
            .method("GET")
            .uri(ruta)
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{ruta}");
        resp.into_body().collect().await.unwrap().to_bytes().to_vec()
    }

    async fn pagar(&self, token: &str, cuerpo: Value) -> (StatusCode, Value) {
        self.llamar("POST", PAGAR, Some(token), Some(cuerpo)).await
    }

    async fn vista_previa(&self, token: &str, q: &Value, amount: &str) -> (StatusCode, Value) {
        let ruta = format!("{PREVIA}?quote_id={}&amount={amount}", q["quote_id"].as_str().unwrap());
        self.llamar("GET", &ruta, Some(token), None).await
    }
}

/// Un pago de `amount` pesos que vende `expected_mg` de oro, a `destino`
/// (`linked_account_id` o `beneficiary`).
fn pago(q: &Value, amount: &str, expected_mg: &str, destino: Value, key: &str) -> Value {
    let mut p = json!({
        "quote_id": q["quote_id"],
        "amount": amount,
        "expected_gold_mg": expected_mg,
        "idempotency_key": format!("oro-pago-{key}"),
    });
    for (k, v) in destino.as_object().unwrap() {
        p[k] = v.clone();
    }
    p
}

/// `(ventas PAGO_SPEI, órdenes SPEI, pagos con oro)` del cliente.
async fn pagos_con_oro(pool: &PgPool, cliente: Uuid) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM ifpe.conversiones_oro WHERE cliente_id = $1 AND motivo = 'PAGO_SPEI'), \
                (SELECT count(*) FROM ifpe.spei_outbound WHERE cliente_id = $1), \
                (SELECT count(*) FROM ifpe.pagos_oro_spei WHERE cliente_id = $1)",
    )
    .bind(cliente)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[sqlx::test(migrations = "../migrations")]
async fn paga_por_spei_con_el_oro_exacto_y_registra_su_enajenacion(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "10000.00", "4234.148", "p0")).await;
    let vinculada = vincular(&pool, ana.cliente.id, EXTERNA).await.unwrap();

    // El oro sube: la media a 2 500.00 y la compra (bid) a 2 487.50.
    sqlx::query("UPDATE ifpe.precios_oro SET precio_gramo = 2500.0000, precio_en = now() WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    let q = api.cotizacion(&token).await;

    // La vista previa: ⌈1 000.00 / 2.4875⌉ µg = 402.011 mg dan 1 000.00 (el µg de más vale menos de un
    // centavo); liberan 10 000 × 402.011 / 4 234.148 = 949.44957049 de costo: 50.55042951 de ganancia
    // nominal. No escribe nada.
    let (s, previa) = api.vista_previa(&token, &q, "1000.00").await;
    assert_eq!(s, StatusCode::OK, "{previa}");
    assert_eq!(
        previa,
        json!({
            "quote_id": q["quote_id"],
            "expires_at": q["expires_at"],
            "amount": "1000.00000000",
            "gold": {
                "quote_id": q["quote_id"],
                "side": "sell",
                "price_per_gram": "2487.5000",
                "mid_per_gram": "2500.0000",
                "spread_bps": 50,
                "spread_cost_mxn": "5.02750000",
                "mxn": "1000.00000000",
                "mg": "402.011",
            },
            "excess_mxn": "0.00000000",
            "balance_mg": "4234.148",
            "balance_after_mg": "3832.137",
            "disposition": {
                "gold_mg": "402.011",
                "proceeds_mxn": "1000.00000000",
                "cost_basis_mxn": "949.44957049",
                "gain_mxn": "50.55042951",
                "average_cost_per_gram": "2361.75000000",
                "method": "weighted_average",
            },
        })
    );
    assert_eq!(pagos_con_oro(&pool, ana.cliente.id).await, (0, 0, 0));

    // Sin la verificación reforzada, 403: el oro y el dinero salen de la bóveda.
    let cuerpo = pago(&q, "1000.00", "402.011", json!({ "linked_account_id": vinculada }), "p1");
    let (s, r) = api.pagar(&token, cuerpo.clone()).await;
    assert_eq!((s, codigo(&r)), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO".into()), "{r}");

    // Con ella: la venta exacta, la enajenación que la vista previa anunció y la orden SPEI en proceso.
    let reforzado = api.token_reforzado(ana.cliente.id).await;
    let (s, r) = api.pagar(&reforzado, cuerpo.clone()).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    assert_eq!((&r["amount"], &r["excess_mxn"]), (&json!("1000.00000000"), &json!("0.00000000")));
    assert_eq!((&r["gold"], &r["disposition"]), (&previa["gold"], &previa["disposition"]));
    let t = &r["transfer"];
    let (rastreo, nombre, banco, estado): (String, String, String, String) = sqlx::query_as(
        "SELECT clave_rastreo, beneficiario_nombre, banco_receptor, estado FROM ifpe.spei_outbound WHERE id = $1::uuid",
    )
    .bind(t["id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(estado, "PENDIENTE");
    assert_eq!(
        t,
        &json!({
            "id": t["id"],
            "status": "processing",
            "tracking_key": rastreo,
            "amount": "1000.00000000",
            "beneficiary_name": nombre,
            "beneficiary_clabe": EXTERNA,
            "bank": banco,
            "concept": "RETIRO A CUENTA PROPIA",
            "numeric_reference": 1,
            "linked_account_id": vinculada,
            "requested_at": t["requested_at"],
        })
    );
    // La bóveda: 10 000 + 1 000 de la venta - 1 000 del envío; el oro, 4 234.148 - 402.011.
    assert_eq!(r["balances"], json!({ "mxn_available": "10000.00000000", "gold_mg": "3832.137" }));
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("10000"));
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("3832.137"));

    // Los movimientos: la venta y el RETIRO en el ledger MXN, en orden; la salida del oro en el suyo.
    let mut movimientos = Vec::new();
    for m in r["ledger"]["mxn"].as_array().unwrap() {
        let (tipo, monto, hash): (String, Decimal, String) =
            sqlx::query_as("SELECT tipo, monto, tx_hash FROM ifpe.transacciones WHERE secuencia = $1")
                .bind(m["sequence"].as_i64().unwrap())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(m["hash"], json!(hash));
        movimientos.push((tipo, monto));
    }
    assert_eq!(movimientos, [("VENTA_ORO".to_owned(), d("1000")), ("RETIRO".to_owned(), d("1000"))]);
    assert_eq!(r["ledger"]["gold"]["sequence"], 2);
    let m = api.get(&token, MOVIMIENTOS).await;
    assert_eq!(
        (&m[0]["type"], &m[0]["amount_mg"], &m[0]["spei_payment"]),
        (&json!("VENTA_ORO"), &json!("402.011"), &json!(true)),
        "{m}"
    );

    // En la base de datos: la venta con motivo PAGO_SPEI, la orden y el pago que las une.
    let (motivo, orden, monto_pago, excedente): (String, Uuid, Decimal, Decimal) = sqlx::query_as(
        "SELECT cv.motivo, p.spei_outbound_id, p.monto_pago, p.excedente_mxn FROM ifpe.pagos_oro_spei p \
           JOIN ifpe.conversiones_oro cv ON cv.id = p.conversion_oro_id WHERE p.id = $1::uuid",
    )
    .bind(r["payment_id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((motivo.as_str(), monto_pago, excedente), ("PAGO_SPEI", d("1000"), d("0")));
    assert_eq!(json!(orden), t["id"]);
    // El lote fiscal: una enajenación a precio pactado con el costo promedio que liberó.
    assert_eq!(
        lotes(&pool, ana.cliente.id).await.pop().unwrap(),
        (
            "ENAJENACION".to_owned(),
            "PAGO_SPEI".to_owned(),
            d("402.011"),
            Some(d("1000")),
            Some(d("949.44957049")),
            Some(d("50.55042951")),
            d("3832.137"),
            d("9050.55042951")
        )
    );
    let base: String = sqlx::query_scalar(
        "SELECT base_importe FROM kyc.lotes_fiscales_oro WHERE cliente_id = $1 ORDER BY secuencia DESC LIMIT 1",
    )
    .bind(ana.cliente.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(base, "PRECIO_PACTADO");
    // PLD evaluó el envío (SPEI_ENVIADO), no la venta.
    let canales: Vec<String> = evaluaciones_de(&pool, ana.cliente.id).await.into_iter().map(|e| e.0).collect();
    assert_eq!(canales.iter().filter(|c| *c == "SPEI_ENVIADO").count(), 1, "{canales:?}");
    assert_eq!(canales.iter().filter(|c| c.contains("ORO")).count(), 1, "{canales:?}");
    // El rastreador de envíos lo muestra como cualquier otro.
    let envios = api.get(&token, "/api/v1/wealth/spei/transfers").await;
    assert!(envios.to_string().contains(&rastreo), "{envios}");

    // La misma clave: 200 con el mismo pago; otro pago con ella, 409; la cotización ya se usó.
    let (s, otra) = api.pagar(&reforzado, cuerpo.clone()).await;
    assert_eq!((s, &otra), (StatusCode::OK, &r));
    let mut distinto = cuerpo.clone();
    distinto["amount"] = json!("999.00");
    let (s, v) = api.pagar(&reforzado, distinto).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "CLAVE_IDEMPOTENCIA_REUTILIZADA".into()), "{v}");
    let (s, v) =
        api.pagar(&reforzado, pago(&q, "1000.00", "402.011", json!({ "linked_account_id": vinculada }), "p2")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "ORO_COTIZACION_USADA".into()), "{v}");
    // La clave de otra operación (la compra del principio) tampoco sirve.
    let q = api.cotizacion(&token).await;
    let mut reusada = pago(&q, "100.00", "40.202", json!({ "linked_account_id": vinculada }), "x");
    reusada["idempotency_key"] = json!("oro-prueba-p0");
    let (s, v) = api.pagar(&reforzado, reusada).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "CLAVE_IDEMPOTENCIA_REUTILIZADA".into()), "{v}");
    assert_eq!(pagos_con_oro(&pool, ana.cliente.id).await, (1, 1, 1));

    // Ledgers íntegros, saldos justificados, reserva en oro al 100 % y respaldada por lingotes.
    assert!(hash::verificar_cadena_oro(&pool).await.unwrap().valido);
    assert!(hash::verificar_cadena_ifpe(&pool).await.unwrap().valido);
    verificar_invariantes(&pool).await;
    assert_eq!(fideicomisos(&pool).await, [("DEMO-FID-0001".to_owned(), true, d("3832.137"))]);
}

#[sqlx::test(migrations = "../migrations")]
async fn con_terceros_paga_al_proveedor_con_su_nombre(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let mut con_terceros = cfg.clone();
    con_terceros.spei.transferencias_terceros = true;
    let api = Api::nueva(&pool, con_terceros);
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token_reforzado(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "10000.00", "4234.148", "t0")).await;

    // 2 500.00 a la compra de 2 338.25: 1 069.176 mg; liberan 2 525.12666066 de costo (pérdida nominal).
    let q = api.cotizacion(&token).await;
    let tercero = json!({
        "beneficiary": { "clabe": PROVEEDOR, "name": "Proveedora del Centro", "rfc_curp": "pce010101ab1" },
        "concept": "Factura 1234",
        "numeric_reference": 1234,
    });
    let (s, r) = api.pagar(&token, pago(&q, "2500.00", "1069.176", tercero.clone(), "t1")).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    assert_eq!(
        (&r["transfer"]["beneficiary_clabe"], &r["transfer"]["linked_account_id"], &r["transfer"]["numeric_reference"]),
        (&json!(PROVEEDOR), &json!(null), &json!(1234))
    );
    let (nombre, rfc, concepto): (String, Option<String>, String) = sqlx::query_as(
        "SELECT beneficiario_nombre, beneficiario_rfc_curp, concepto FROM ifpe.spei_outbound WHERE id = $1::uuid",
    )
    .bind(r["transfer"]["id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((&r["transfer"]["beneficiary_name"], &r["transfer"]["concept"]), (&json!(nombre), &json!(concepto)));
    assert_eq!(rfc.as_deref(), Some("PCE010101AB1"));
    assert_eq!(
        (&r["disposition"]["cost_basis_mxn"], &r["disposition"]["gain_mxn"], &r["gold"]["spread_cost_mxn"]),
        (&json!("2525.12666066"), &json!("-25.12666066"), &json!("12.56360000"))
    );
    assert_eq!(r["balances"], json!({ "mxn_available": "10000.00000000", "gold_mg": "3164.972" }));

    // A una CLABE de la bóveda no: el oro se transfiere sin SPEI (y sin comisión).
    let q = api.cotizacion(&token).await;
    let propia = json!({ "beneficiary": { "clabe": beto.cuenta_ifpe.clabe, "name": "Beto" } });
    let (s, v) = api.pagar(&token, pago(&q, "100.00", "42.768", propia, "t2")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "CLABE_PROPIA".into()), "{v}");
    assert_eq!(pagos_con_oro(&pool, ana.cliente.id).await, (1, 1, 1));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn lo_que_no_paga_con_oro(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token_reforzado(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "n0")).await;
    let vinculada = vincular(&pool, ana.cliente.id, EXTERNA).await.unwrap();
    let de_beto = vincular(&pool, beto.cliente.id, PROVEEDOR).await.unwrap();
    let a_la_vinculada = json!({ "linked_account_id": vinculada });
    let q = api.cotizacion(&token).await;

    let casos = [
        // El oro que el cliente vio no es el que se vende: 100.00 venden 42.768 mg.
        (pago(&q, "100.00", "42.767", a_la_vinculada.clone(), "n1"), StatusCode::CONFLICT, "ORO_IMPORTE_DISTINTO"),
        // 1 000.00 venden 427.671 mg y tiene 423.414.
        (
            pago(&q, "1000.00", "427.671", a_la_vinculada.clone(), "n2"),
            StatusCode::UNPROCESSABLE_ENTITY,
            "SALDO_INSUFICIENTE",
        ),
        // A un tercero, sin SPEI_TRANSFERENCIAS_TERCEROS.
        (
            pago(&q, "100.00", "42.768", json!({ "beneficiary": { "clabe": PROVEEDOR, "name": "Proveedor" } }), "n3"),
            StatusCode::UNPROCESSABLE_ENTITY,
            "TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES",
        ),
        // La cuenta vinculada de otro cliente no existe para Ana.
        (
            pago(&q, "100.00", "42.768", json!({ "linked_account_id": de_beto }), "n4"),
            StatusCode::NOT_FOUND,
            "NO_ENCONTRADO",
        ),
        // Ni los dos destinos ni ninguno; centavos y µg como máximo; campos conocidos.
        (
            pago(
                &q,
                "100.00",
                "42.768",
                json!({ "linked_account_id": vinculada, "beneficiary": { "clabe": PROVEEDOR, "name": "Proveedor" } }),
                "n5",
            ),
            StatusCode::BAD_REQUEST,
            "VALIDACION",
        ),
        (pago(&q, "100.00", "42.768", json!({}), "n6"), StatusCode::BAD_REQUEST, "VALIDACION"),
        (pago(&q, "100.001", "42.768", a_la_vinculada.clone(), "n7"), StatusCode::BAD_REQUEST, "VALIDACION"),
        (pago(&q, "100.00", "42.7681", a_la_vinculada.clone(), "n8"), StatusCode::BAD_REQUEST, "VALIDACION"),
        (
            pago(&q, "100.00", "42.768", json!({ "linked_account_id": vinculada, "fee": "0" }), "n9"),
            StatusCode::BAD_REQUEST,
            "VALIDACION",
        ),
    ];
    for (cuerpo, status, error) in casos {
        let (s, v) = api.pagar(&token, cuerpo.clone()).await;
        assert_eq!((s, codigo(&v).as_str()), (status, error), "{cuerpo} -> {v}");
    }
    // La vista previa avisa lo mismo antes: sin oro suficiente, 422; una cotización ajena, 404.
    let (s, v) = api.vista_previa(&token, &q, "1000.00").await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    let t_beto = api.token(beto.cliente.id).await;
    let (s, v) = api.vista_previa(&t_beto, &q, "100.00").await;
    assert_eq!((s, codigo(&v)), (StatusCode::NOT_FOUND, "NO_ENCONTRADO".into()), "{v}");
    // Una cotización vencida no paga.
    vencer_cotizacion(&pool, q["quote_id"].as_str().unwrap()).await;
    let (s, v) = api.pagar(&token, pago(&q, "100.00", "42.768", a_la_vinculada.clone(), "n10")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "ORO_COTIZACION_VENCIDA".into()), "{v}");

    // Nada se escribió: ni venta, ni orden, ni pago, ni lote; el oro, intacto.
    assert_eq!(pagos_con_oro(&pool, ana.cliente.id).await, (0, 0, 0));
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("423.414"));
    assert_eq!(lotes(&pool, ana.cliente.id).await.len(), 1);
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_congelado_no_paga_con_oro(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "1000.00", "423.414", "f0")).await;
    let vinculada = vincular(&pool, ana.cliente.id, EXTERNA).await.unwrap();

    congelar_por_estructuracion(&pool, &cfg, ana.cuenta_ifpe.id).await;
    let reforzado = api.token_reforzado(ana.cliente.id).await;
    // La vista previa no mueve nada: sigue permitida, sin una palabra del congelamiento.
    let q = api.cotizacion(&reforzado).await;
    let (s, previa) = api.vista_previa(&reforzado, &q, "100.00").await;
    assert_eq!(s, StatusCode::OK, "{previa}");
    sin_aviso(&previa);
    // Pagar: el error constante; PLD registró el envío intentado como bloqueado.
    let (s, v) =
        api.pagar(&reforzado, pago(&q, "100.00", "42.768", json!({ "linked_account_id": vinculada }), "f1")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "OPERACION_NO_DISPONIBLE".into()), "{v}");
    sin_aviso(&v);
    let evaluaciones = evaluaciones_de(&pool, ana.cliente.id).await;
    assert!(evaluaciones.iter().any(|e| e.0 == "SPEI_ENVIADO" && e.1 == "BLOQUEADA"), "{evaluaciones:?}");
    // Ni la venta ni la orden: el oro sigue en su cuenta.
    assert_eq!(pagos_con_oro(&pool, ana.cliente.id).await, (0, 0, 0));
    assert_eq!(saldo_oro(&pool, ana.cliente.id).await, d("423.414"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn el_centro_fiscal_muestra_la_enajenacion_del_pago_con_oro(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token_reforzado(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    api.convertido(&token, conversion(&q, "MXN_TO_GOLD", "10000.00", "4234.148", "s0")).await;
    let vinculada = vincular(&pool, ana.cliente.id, EXTERNA).await.unwrap();
    sqlx::query("UPDATE ifpe.precios_oro SET precio_gramo = 2500.0000, precio_en = now() WHERE metal = 'XAU'")
        .execute(&pool)
        .await
        .unwrap();
    let q = api.cotizacion(&token).await;
    let (s, r) =
        api.pagar(&token, pago(&q, "1000.00", "402.011", json!({ "linked_account_id": vinculada }), "s1")).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");

    // El resumen del ejercicio: la compra (adquisición) y el pago (enajenación) con su costo promedio.
    let centro = api.get(&token, "/api/v1/wealth/impuestos").await;
    let g = &centro["summary"]["gold"];
    assert_eq!(
        (&g["treatment"], &g["method"], &g["acquisitions"], &g["acquired_mg"], &g["acquisition_cost"]),
        (&json!("annual_return"), &json!("weighted_average"), &json!(1), &json!("4234.148"), &json!("10000.00000000"))
    );
    assert_eq!(
        (&g["dispositions"], &g["disposed_mg"], &g["proceeds"], &g["cost_basis"]),
        (&json!(1), &json!("402.011"), &json!("1000.00000000"), &json!("949.44957049"))
    );
    assert_eq!(
        (&g["gains"], &g["losses"], &g["net_result"], &g["outflows"]),
        (&json!("50.55042951"), &json!("0.00000000"), &json!("50.55042951"), &json!(0))
    );
    let razones: Vec<(&str, &str)> = g["by_reason"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["reason"].as_str().unwrap(), m["event"].as_str().unwrap()))
        .collect();
    assert_eq!(razones, [("purchase", "acquisition"), ("spei_payment", "disposition")]);
    assert_eq!(
        (&g["holding_mg"], &g["holding_cost"], &g["average_cost_per_gram"]),
        (&json!("3832.137"), &json!("9050.55042951"), &json!("2361.75000000"))
    );
    assert_eq!(centro["summary"]["reference"].as_str().map(str::len), Some(64));

    // La exportación contable: la venta lleva su lote y la sigue el envío SPEI.
    let csv = String::from_utf8(api.bytes(&token, "/api/v1/wealth/impuestos/export.csv").await).unwrap();
    let filas: Vec<Vec<String>> = csv
        .split("\r\n")
        .skip(1)
        .filter(|f| !f.is_empty())
        .map(|f| f.replace("\"Allocated gold, 999.9 (trust)\"", "ORO").split(',').map(str::to_owned).collect())
        .collect();
    let i = filas.iter().position(|f| f[1] == "gold_sell").unwrap_or_else(|| panic!("{csv}"));
    let venta = &filas[i];
    assert_eq!(
        venta[2..12],
        [
            "XAU-00000002",
            "XAU",
            "ORO",
            "commodity",
            "0.402011",
            "2487.50",
            "1000.00",
            "0.00",
            "949.44957049",
            "50.55042951"
        ]
    );
    assert_eq!((filas[i + 1][1].as_str(), filas[i + 1][8].as_str()), ("withdrawal", "-1000.00"));
    let compra = filas.iter().find(|f| f[1] == "gold_buy").unwrap();
    assert_eq!(compra[6..12], ["4.234148", "2361.75", "-10000.00", "0.00", "", ""]);

    // La constancia: la enajenación, a su precio pactado; y en el PDF.
    let c = api.get(&token, "/api/v1/wealth/impuestos/constancia").await;
    assert_eq!(c["version"], "SC-CONSTANCIA-v2");
    assert_eq!(
        c["gold"]["dispositions"],
        json!([{
            "date": c["gold"]["dispositions"][0]["date"],
            "reason": "spei_payment",
            "mg": "402.011",
            "basis": "agreed_price",
            "price_per_gram": "2487.5000",
            "proceeds": "1000.00000000",
            "cost_basis": "949.44957049",
            "result": "50.55042951",
            "gold_ledger_sequence": 2,
        }])
    );
    assert_eq!((&c["gold"]["net_result"], &c["gold"]["holding_mg"]), (&json!("50.55042951"), &json!("3832.137")));
    let pdf = api.bytes(&token, "/api/v1/wealth/impuestos/constancia.pdf").await;
    let texto = synthetic_capital::pdf::textos(&pdf).join("\n");
    for esperado in ["ORO ASIGNADO", "Pago SPEI", "402.011", "949.44957049", "+50.55042951", "3,832.137 mg"] {
        assert!(texto.contains(esperado), "la constancia dice «{esperado}»: {texto}");
    }
}
