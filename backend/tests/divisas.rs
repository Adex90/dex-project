//! Divisas (roadmap 6, migración 0030, `divisas`) por la API: la cotización
//! del USD/MXN con su diferencial y su vigencia, la conversión exacta en los
//! dos sentidos con su recibo, la bóveda con sus dólares, la actividad, el
//! ledger en dólares encadenado, el corte de reserva con su árbol en dólares y
//! la prueba del cliente, la idempotencia, los rechazos, el aislamiento y un
//! cliente congelado. Las reglas de la base de datos están en
//! tests/db/0030_divisas_usd.sql.

mod comun;

use std::sync::Arc;

use axum::http::StatusCode;
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{
    config::Config,
    ledger::hash,
    models::kyc::RolUsuario,
    reserva::{self, CacheCortes, SolicitudDivisa, SolicitudVerificacion},
    routes, AppState,
};
use uuid::Uuid;

const COTIZAR: &str = "/api/v1/wealth/fx/quote";
const CONVERTIR: &str = "/api/v1/wealth/fx/convert";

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

    async fn cotizar(&self, token: Option<&str>) -> (StatusCode, Value) {
        llamar_json(&self.app, "GET", COTIZAR, token, None).await
    }

    /// Una cotización (200).
    async fn cotizacion(&self, token: &str) -> Value {
        let (s, v) = self.cotizar(Some(token)).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn convertir(&self, token: &str, cuerpo: Value) -> (StatusCode, Value) {
        llamar_json(&self.app, "POST", CONVERTIR, Some(token), Some(cuerpo)).await
    }

    async fn get(&self, token: &str, ruta: &str) -> Value {
        let (s, v) = llamar_json(&self.app, "GET", ruta, Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {v}");
        v
    }
}

fn conversion(quote: &Value, direction: &str, amount: &str, expected: &str, key: &str) -> Value {
    json!({
        "quote_id": quote["quote_id"],
        "direction": direction,
        "amount": amount,
        "expected_credit": expected,
        // Las claves válidas tienen de 8 a 64 caracteres.
        "idempotency_key": format!("fx-prueba-{key}"),
    })
}

async fn saldo_usd(pool: &PgPool, cliente: Uuid) -> Decimal {
    sqlx::query_scalar(
        "SELECT coalesce((SELECT saldo_disponible FROM ifpe.cuentas_divisas WHERE cliente_id = $1 AND moneda = 'USD'), 0)",
    )
    .bind(cliente)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// La cotización `id` venció hace un segundo (el dueño del esquema, sin su trigger).
async fn vencer_cotizacion(pool: &PgPool, id: &str) {
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "ALTER TABLE ifpe.cotizaciones_divisas DISABLE TRIGGER trg_ifpe_cotizaciones_inmutable",
        "UPDATE ifpe.cotizaciones_divisas SET emitida_en = now() - interval '31 seconds', \
         vence_en = now() - interval '1 second' WHERE id = $1::uuid",
        "ALTER TABLE ifpe.cotizaciones_divisas ENABLE TRIGGER trg_ifpe_cotizaciones_inmutable",
    ] {
        let q = sqlx::query(sql);
        let q = if sql.contains("$1") { q.bind(id) } else { q };
        q.execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
}

#[sqlx::test(migrations = "../migrations")]
async fn cotiza_la_tasa_vigente_con_su_diferencial_y_la_reusa_mientras_vale(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let q = api.cotizacion(&token).await;
    assert_eq!(q["pair"], "USD/MXN");
    assert_eq!((&q["mid"], &q["bid"], &q["ask"]), (&json!("18.4500"), &json!("18.3946"), &json!("18.5054")));
    assert_eq!(q["spread_bps"], 30);
    assert_eq!(q["source"], "simulated");
    assert_eq!(q["valid_for_seconds"], 30);
    let emitida = q["issued_at"].as_str().unwrap();
    let vence = q["expires_at"].as_str().unwrap();
    assert!(vence > emitida, "{q}");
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
            "quote_id",
            "rate_as_of",
            "source",
            "spread_bps",
            "valid_for_seconds"
        ],
        "{q}"
    );

    // Mientras le queda vida y la tasa no cambia, es la misma.
    assert_eq!(api.cotizacion(&token).await["quote_id"], q["quote_id"]);
    // Otra tasa, otra cotización.
    sqlx::query("UPDATE ifpe.tasas_cambio SET tasa_media = 18.6000, tasa_en = now() WHERE moneda = 'USD'")
        .execute(&pool)
        .await
        .unwrap();
    let nueva = api.cotizacion(&token).await;
    assert_ne!(nueva["quote_id"], q["quote_id"]);
    assert_eq!(
        (&nueva["mid"], &nueva["bid"], &nueva["ask"]),
        (&json!("18.6000"), &json!("18.5442"), &json!("18.6558"))
    );
    // Cada cliente, las suyas.
    let beto = cliente(&pool, &cfg, "Beto").await;
    let suya = api.cotizacion(&api.token(beto.cliente.id).await).await;
    assert_ne!(suya["quote_id"], nueva["quote_id"]);

    // Sin sesión, 401; el personal no cotiza.
    assert_eq!(api.cotizar(None).await.0, StatusCode::UNAUTHORIZED);
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    let staff = token_de(&api.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    assert_eq!(api.cotizar(Some(&staff)).await.0, StatusCode::FORBIDDEN);
}

#[sqlx::test(migrations = "../migrations")]
async fn sin_modo_demo_solo_cotiza_una_tasa_real_y_fresca(pool: PgPool) {
    let mut cfg = preparar(&pool).await;
    cfg.modo_demo = false;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = api.token(ana.cliente.id).await;

    let (s, v) = api.cotizar(Some(&token)).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("FX_NO_DISPONIBLE")), "{v}");
    sqlx::query("UPDATE ifpe.tasas_cambio SET fuente = 'ORACULO', tasa_en = now() WHERE moneda = 'USD'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(api.cotizacion(&token).await["source"], "oracle");
    // Una tasa del oráculo más vieja que su antigüedad máxima ya no cotiza.
    sqlx::query("UPDATE ifpe.tasas_cambio SET tasa_en = now() - interval '10 minutes' WHERE moneda = 'USD'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(api.cotizar(Some(&token)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    // Ni una fuera de operación.
    sqlx::query("UPDATE ifpe.tasas_cambio SET tasa_en = now(), operable = FALSE WHERE moneda = 'USD'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(api.cotizar(Some(&token)).await.0, StatusCode::SERVICE_UNAVAILABLE);
}

#[sqlx::test(migrations = "../migrations")]
async fn compra_y_venta_de_dolares_exactas_con_su_recibo_su_boveda_y_su_ledger(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "20000").await;
    let token = api.token(ana.cliente.id).await;
    let seq_antes: i64 = sqlx::query_scalar("SELECT seq FROM ifpe.cuentas WHERE id = $1")
        .bind(ana.cuenta_ifpe.id)
        .fetch_one(&pool)
        .await
        .unwrap();

    // 1 000.00 MXN a 18.5054: 54.03 USD; 3.1465 MXN de diferencial frente a la media.
    let q = api.cotizacion(&token).await;
    let (s, r) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "1000.00", "54.03", "fx-1")).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    assert_eq!(r["direction"], "MXN_TO_USD");
    assert_eq!(r["debit"], json!({ "currency": "MXN", "amount": "1000.00000000" }));
    assert_eq!(r["credit"], json!({ "currency": "USD", "amount": "54.03000000" }));
    assert_eq!((&r["rate"], &r["mid"], &r["spread_bps"]), (&json!("18.5054"), &json!("18.4500"), &json!(30)));
    assert_eq!(r["spread_cost_mxn"], "3.14650000");
    assert_eq!(r["quote_id"], q["quote_id"]);
    assert_eq!(r["balances"], json!({ "mxn_available": "19000.00000000", "usd_available": "54.03000000" }));
    assert_eq!(r["ledger"]["usd"]["sequence"], 1);
    let tx_mxn: (String, String, Decimal) =
        sqlx::query_as("SELECT tipo, tx_hash, monto FROM ifpe.transacciones WHERE secuencia = $1")
            .bind(r["ledger"]["mxn"]["sequence"].as_i64().unwrap())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        (tx_mxn.0.as_str(), tx_mxn.1.as_str(), tx_mxn.2),
        ("COMPRA_DIVISAS", r["ledger"]["mxn"]["hash"].as_str().unwrap(), d("1000"))
    );
    // La versión de la bóveda subió (una vez): el WebSocket envía la nueva.
    let seq: i64 = sqlx::query_scalar("SELECT seq FROM ifpe.cuentas WHERE id = $1")
        .bind(ana.cuenta_ifpe.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(seq, seq_antes + 1);
    // PLD la evaluó en línea en el canal COMPRA_DIVISAS.
    let canales: Vec<String> = evaluaciones_de(&pool, ana.cliente.id).await.into_iter().map(|e| e.0).collect();
    assert!(canales.iter().any(|c| c == "COMPRA_DIVISAS"), "{canales:?}");

    // 20.00 USD a 18.3946: 367.89 MXN (⌊367.892⌋); 1.11 MXN de diferencial.
    let q2 = api.cotizacion(&token).await;
    assert_ne!(q2["quote_id"], q["quote_id"], "una cotización usada no se reusa");
    let (s, r2) = api.convertir(&token, conversion(&q2, "USD_TO_MXN", "20.00", "367.89", "fx-2")).await;
    assert_eq!(s, StatusCode::CREATED, "{r2}");
    assert_eq!(r2["debit"], json!({ "currency": "USD", "amount": "20.00000000" }));
    assert_eq!(r2["credit"], json!({ "currency": "MXN", "amount": "367.89000000" }));
    assert_eq!((&r2["rate"], &r2["spread_cost_mxn"]), (&json!("18.3946"), &json!("1.11000000")));
    assert_eq!(r2["balances"], json!({ "mxn_available": "19367.89000000", "usd_available": "34.03000000" }));
    assert_eq!(r2["ledger"]["usd"]["sequence"], 2);

    // La bóveda: los dólares, su valor a la media (34.03 × 18.45 = 627.8535) y el total que los incluye.
    let b = api.get(&token, "/api/v1/vault").await;
    assert_eq!(b["balance"]["usd_cash"], "34.03000000", "{b}");
    assert_eq!(b["balance"]["usd_cash_mxn"], "627.85350000");
    assert_eq!(b["balance"]["usd_mxn_rate"], "18.4500");
    assert_eq!(b["balance"]["available_cash"], "19367.89000000");
    assert_eq!(b["balance"]["total_mxn"], "19995.74350000");

    // La actividad: cada conversión con sus dólares y su tasa, y cuadra con el efectivo en pesos.
    let a = api.get(&token, "/api/v1/wealth/activity").await;
    let fx: Vec<String> = a["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e.get("conversion_id").is_some())
        .map(|e| {
            format!(
                "{}/{}/{}/{}/{}/{}",
                e["category"].as_str().unwrap(),
                e["kind"].as_str().unwrap(),
                e["direction"].as_str().unwrap(),
                e["amount"].as_str().unwrap(),
                e["fx_amount"].as_str().unwrap(),
                e["fx_rate"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(
        fx,
        [
            "TRADES/FX_TO_MXN/in/367.89000000/20.00000000/18.3946",
            "TRADES/FX_TO_USD/out/1000.00000000/54.03000000/18.5054"
        ]
    );
    assert_eq!(a["totals"]["trades"]["count"], 2);

    // Ledgers íntegros, saldos justificados, custodia en dólares al 100 %.
    let cadena = hash::verificar_cadena_divisas(&pool).await.unwrap();
    assert!(cadena.valido && cadena.movimientos_verificados == 2 && cadena.saldos_conciliados >= 3, "{cadena:?}");
    assert!(hash::verificar_cadena_ifpe(&pool).await.unwrap().valido);
    verificar_invariantes(&pool).await;
    let estado = reserva::estado_actual(&pool, true, true).await.unwrap();
    let usd = &estado.divisas[0];
    assert_eq!(
        (usd.moneda.as_str(), usd.pasivo_clientes, usd.activo_reserva, usd.reserva_100),
        ("USD", d("34.03"), d("34.03"), true)
    );
    assert_eq!(saldo_usd(&pool, ana.cliente.id).await, d("34.03"));
}

#[sqlx::test(migrations = "../migrations")]
async fn una_clave_repetida_devuelve_su_conversion_y_una_cotizacion_sirve_una_vez(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    let cuerpo = conversion(&q, "MXN_TO_USD", "100.00", "5.40", "fx-idem");
    let (s, r) = api.convertir(&token, cuerpo.clone()).await;
    assert_eq!(s, StatusCode::CREATED, "{r}");
    // La misma: 200, el mismo recibo, nada se mueve dos veces.
    let (s, otra) = api.convertir(&token, cuerpo.clone()).await;
    assert_eq!(s, StatusCode::OK, "{otra}");
    assert_eq!(otra["conversion_id"], r["conversion_id"]);
    assert_eq!(saldo_usd(&pool, ana.cliente.id).await, d("5.40"));
    // La misma clave para otra conversión: 409.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "200.00", "10.80", "fx-idem")).await;
    assert_eq!(
        (s, v["error"]["codigo"].as_str()),
        (StatusCode::CONFLICT, Some("CLAVE_IDEMPOTENCIA_REUTILIZADA")),
        "{v}"
    );
    // La cotización ya usada, con otra clave: 409.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "100.00", "5.40", "fx-otra")).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::CONFLICT, Some("FX_COTIZACION_USADA")), "{v}");
    assert_eq!(saldo_usd(&pool, ana.cliente.id).await, d("5.40"));
}

#[sqlx::test(migrations = "../migrations")]
async fn lo_que_no_convierte(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    let codigo = |v: &Value| v["error"]["codigo"].as_str().unwrap_or_default().to_owned();

    // Otro importe del que el cliente vio: nunca se ejecuta otro.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "100.00", "5.41", "r1")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "FX_IMPORTE_DISTINTO".into()), "{v}");
    // Más pesos de los que tiene, o dólares que no tiene.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "1000.01", "54.03", "r2")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    let (s, v) = api.convertir(&token, conversion(&q, "USD_TO_MXN", "1.00", "18.39", "r3")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "SALDO_INSUFICIENTE".into()), "{v}");
    // Lo que no compra un centavo de dólar.
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "0.18", "0.01", "r4")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "MONTO_INSUFICIENTE".into()), "{v}");
    // Fracciones de centavo, cero, un campo de más o uno que falta: 400.
    for cuerpo in [
        conversion(&q, "MXN_TO_USD", "100.005", "5.40", "r5"),
        conversion(&q, "MXN_TO_USD", "0", "0", "r6"),
        json!({ "quote_id": q["quote_id"], "direction": "MXN_TO_USD", "amount": "100.00", "expected_credit": "5.40",
                "idempotency_key": "fx-prueba-r7", "rate": "1" }),
        json!({ "quote_id": q["quote_id"], "direction": "MXN_TO_USD", "amount": "100.00", "idempotency_key": "fx-prueba-r8" }),
        json!({ "quote_id": q["quote_id"], "direction": "EUR_TO_MXN", "amount": "100.00", "expected_credit": "5.40",
                "idempotency_key": "fx-prueba-r9" }),
    ] {
        let (s, v) = api.convertir(&token, cuerpo.clone()).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{cuerpo} -> {v}");
    }
    // Una cotización vencida: 409, se pide otra.
    vencer_cotizacion(&pool, q["quote_id"].as_str().unwrap()).await;
    let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "100.00", "5.40", "r10")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::CONFLICT, "FX_COTIZACION_VENCIDA".into()), "{v}");
    // La cotización de otro cliente no existe para Ana.
    let beto = cliente(&pool, &cfg, "Beto").await;
    let ajena = api.cotizacion(&api.token(beto.cliente.id).await).await;
    let (s, _) = api.convertir(&token, conversion(&ajena, "MXN_TO_USD", "100.00", "5.40", "r11")).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Un cliente sin verificar no convierte.
    let carla = cliente_sin_kyc(&pool, &cfg, "Carla").await;
    let t_carla = api.token(carla.cliente.id).await;
    let suya = api.cotizacion(&t_carla).await;
    let (s, v) = api.convertir(&t_carla, conversion(&suya, "MXN_TO_USD", "100.00", "5.40", "r12")).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "KYC_NO_VERIFICADO".into()), "{v}");
    // Nada se movió.
    assert_eq!(saldo_usd(&pool, ana.cliente.id).await, Decimal::ZERO);
    assert_eq!(saldo_ifpe(&pool, ana.cuenta_ifpe.id).await.0, d("1000"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn un_cliente_congelado_cotiza_pero_no_convierte_en_ningun_sentido(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "3000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    let (s, _) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "1000.00", "54.03", "c1")).await;
    assert_eq!(s, StatusCode::CREATED);

    congelar_por_estructuracion(&pool, &cfg, ana.cuenta_ifpe.id).await;
    // Cotizar no mueve dinero: sigue permitido, sin una palabra del congelamiento.
    let q = api.cotizacion(&token).await;
    for (cuerpo, clave) in [
        (conversion(&q, "MXN_TO_USD", "100.00", "5.40", "c2"), "c2"),
        (conversion(&q, "USD_TO_MXN", "10.00", "183.94", "c3"), "c3"),
    ] {
        let (s, v) = api.convertir(&token, cuerpo).await;
        assert_eq!(
            (s, v["error"]["codigo"].as_str()),
            (StatusCode::UNPROCESSABLE_ENTITY, Some("OPERACION_NO_DISPONIBLE")),
            "{clave}: {v}"
        );
    }
    // La compra intentada quedó en PLD como bloqueada; los dólares, intactos.
    let bloqueadas: Vec<(String, String, String, Option<String>)> = evaluaciones_de(&pool, ana.cliente.id).await;
    assert!(bloqueadas.iter().any(|e| e.0 == "COMPRA_DIVISAS" && e.1 == "BLOQUEADA"), "{bloqueadas:?}");
    assert_eq!(saldo_usd(&pool, ana.cliente.id).await, d("54.03"));
    verificar_invariantes(&pool).await;
}

#[sqlx::test(migrations = "../migrations")]
async fn el_corte_compromete_los_dolares_y_la_prueba_del_cliente_los_incluye(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    for (r, monto, usd, clave) in [(&ana, "1000.00", "54.03", "p1"), (&beto, "2000.00", "108.07", "p2")] {
        depositar(&pool, &cfg, r.cuenta_ifpe.id, "5000").await;
        let token = api.token(r.cliente.id).await;
        let q = api.cotizacion(&token).await;
        let (s, v) = api.convertir(&token, conversion(&q, "MXN_TO_USD", monto, usd, clave)).await;
        assert_eq!(s, StatusCode::CREATED, "{v}");
    }

    let corte = reserva::generar_corte(&pool).await.unwrap();
    let usd = corte.divisas.first().expect("el árbol en dólares");
    assert_eq!(
        (usd.moneda.as_str(), usd.num_hojas, usd.total_pasivo, usd.total_reserva, usd.secuencia_ledger),
        ("USD", 2, d("162.10"), d("162.10"), 2)
    );
    let cache = Arc::new(CacheCortes::default());
    let p = reserva::prueba_de_cliente(&pool, &cache, ana.cliente.id, 0).await.unwrap();
    assert!(p.valida, "{p:?}");
    let hoja = &p.divisas.first().expect("la hoja en dólares de Ana").hoja;
    assert_eq!((hoja.moneda.as_str(), hoja.cuenta_id, hoja.saldo), ("USD", ana.cuenta_ifpe.id, d("54.03")));
    assert_eq!(p.saldo_actual_usd, d("54.03"));

    // La verificación pública, con la hoja en dólares; un centavo de más la invalida.
    let solicitud = SolicitudVerificacion {
        corte_id: p.corte.id,
        hoja: p.hoja.clone(),
        ruta: p.ruta.clone(),
        posiciones: vec![],
        divisas: p.divisas.iter().map(|x| SolicitudDivisa { hoja: x.hoja.clone(), ruta: x.ruta.clone() }).collect(),
        oro: None,
    };
    let r = reserva::verificar_prueba(&pool, &solicitud).await.unwrap();
    assert!(r.valida && r.divisas.len() == 1 && r.divisas[0].valida, "{r:?}");
    let mut falsa = solicitud.clone();
    falsa.divisas[0].hoja.saldo += d("0.01");
    let r = reserva::verificar_prueba(&pool, &falsa).await.unwrap();
    assert!(!r.valida && !r.divisas[0].valida, "{r:?}");

    // El ancla del árbol en dólares está en la cadena.
    let cadena = hash::verificar_cadena_divisas(&pool).await.unwrap();
    assert!(cadena.valido && cadena.anclas_verificadas == 1, "{cadena:?}");
    // Por la API pública: el corte declara su árbol en dólares.
    let v = api.get(&api.token(ana.cliente.id).await, "/api/v1/reserva/cortes/ultimo").await;
    assert_eq!(v["divisas"][0]["moneda"], "USD", "{v}");
    assert_eq!(v["divisas"][0]["total_reserva"], "162.10000000");
}

#[sqlx::test(migrations = "../migrations")]
async fn los_dolares_de_cada_cliente_son_solo_suyos(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let api = Api::nueva(&pool, cfg.clone());
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "1000").await;
    let token = api.token(ana.cliente.id).await;
    let q = api.cotizacion(&token).await;
    let (s, _) = api.convertir(&token, conversion(&q, "MXN_TO_USD", "1000.00", "54.03", "i1")).await;
    assert_eq!(s, StatusCode::CREATED);

    let t_beto = api.token(beto.cliente.id).await;
    let b = api.get(&t_beto, "/api/v1/vault").await;
    assert_eq!(
        (&b["balance"]["usd_cash"], &b["balance"]["usd_cash_mxn"]),
        (&json!("0.00000000"), &json!("0.00000000"))
    );
    let a = api.get(&t_beto, "/api/v1/wealth/activity").await;
    assert_eq!(a["entries"], json!([]));
    // Beto no usa la cotización de Ana.
    let (s, _) = api.convertir(&t_beto, conversion(&q, "MXN_TO_USD", "1.00", "0.05", "i2")).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}
