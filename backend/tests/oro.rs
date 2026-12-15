//! Oro asignado en fideicomiso (migración 0036, `oro`) por la API: la
//! cotización del XAU/MXN por gramo con su diferencial y su vigencia, la
//! conversión exacta con pesos y con dólares en los cuatro sentidos con su
//! recibo, la cuenta en oro y sus movimientos, los lotes fiscales (costo
//! promedio), la bóveda y la actividad con su oro, las transferencias de oro
//! entre clientes (sin comisión y con verificación reforzada), la
//! idempotencia, los rechazos, un cliente congelado, los fideicomisos (de
//! demostración y reales, con sus lingotes) y el ledger del oro encadenado.
//! Las reglas de la base de datos están en
//! tests/db/0036_fideicomiso_oro_y_b2b.sql.

mod comun;

use axum::http::StatusCode;
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{config::Config, ledger::hash, models::kyc::RolUsuario, routes, AppState};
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
    let (s, v) = api.convertir(&token, conversion(&q, "GOLD_TO_MXN", "100.000", "233.82", "r4")).await;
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
    let r2 = api.convertido(&token, conversion(&q2, "GOLD_TO_MXN", "1000.000", "2338.25", "c2")).await;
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
    let r = api.convertido(&token, con_dolares(&q, &fx, "GOLD_TO_USD", "155.770", "19.68", "u2")).await;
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
    let (s, v) = api.convertir(&token, conversion(&q, "GOLD_TO_MXN", "1.000", "2.33", "n3")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    // Lo que no compra un microgramo, ni el oro que no vale un centavo.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_GOLD", "0.01", "0.004", "n4")).await;
    assert_eq!(s, StatusCode::CREATED, "un centavo sí compra 4 µg: {v}");
    let q = api.cotizacion(&token).await;
    let (s, v) = api.convertir(&token, conversion(&q, "GOLD_TO_MXN", "0.004", "0.01", "n5")).await;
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
        let (s, v) = api.convertir(&token, cuerpo.clone()).await;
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
    let (s, v) = api.convertir(&token, conversion(&q, "GOLD_TO_MXN", "1270.243", "2970.14", "l4")).await;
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
