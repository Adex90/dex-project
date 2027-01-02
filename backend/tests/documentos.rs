//! Buzón de documentos (`/api/v1/wealth/documentos`): comprobantes de
//! operación y estados de cuenta derivados de los ledgers, con su sello de
//! reserva. Las cifras se comparan con la base de datos, no con lo que el
//! propio backend calculó.

mod comun;

use axum::http::StatusCode;
use comun::*;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::PgPool;
use synthetic_capital::{models::kyc::RolUsuario, reserva, routes, AppState};
use uuid::Uuid;

struct Api {
    app: axum::Router,
    estado: AppState,
}

impl Api {
    async fn nueva(pool: &PgPool) -> Self {
        let cfg = preparar(pool).await;
        let estado = AppState::nuevo(pool.clone(), cfg);
        Self { app: routes::router(estado.clone()), estado }
    }

    async fn get(&self, token: &str, ruta: &str) -> (StatusCode, Value) {
        llamar_json(&self.app, "GET", ruta, Some(token), None).await
    }

    async fn documentos(&self, token: &str) -> Value {
        let (s, v) = self.get(token, "/api/v1/wealth/documentos").await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn documento(&self, token: &str, id: &str) -> Value {
        let (s, v) = self.get(token, &format!("/api/v1/wealth/documentos/{id}")).await;
        assert_eq!(s, StatusCode::OK, "{id}: {v}");
        v
    }

    /// GET sin interpretar: estado, cabeceras y bytes (los PDF).
    async fn crudo(&self, token: &str, ruta: &str) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        self.pedir_crudo("GET", token, ruta).await
    }

    async fn pedir_crudo(&self, metodo: &str, token: &str, ruta: &str) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let req = axum::http::Request::builder()
            .method(metodo)
            .uri(ruta)
            .header("authorization", format!("Bearer {token}"))
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let (status, cabeceras) = (resp.status(), resp.headers().clone());
        (status, cabeceras, resp.into_body().collect().await.unwrap().to_bytes().to_vec())
    }

    /// Un PDF que debe responder 200, con sus cabeceras de descarga.
    async fn pdf(&self, token: &str, ruta: &str) -> (String, Vec<u8>, String) {
        let (s, h, bytes) = self.crudo(token, ruta).await;
        assert_eq!(s, StatusCode::OK, "{ruta}: {}", String::from_utf8_lossy(&bytes));
        let cabecera = |n: &str| h.get(n).map(|v| v.to_str().unwrap().to_owned()).unwrap_or_default();
        assert_eq!(cabecera("content-type"), "application/pdf");
        assert_eq!(cabecera("cache-control"), "no-store");
        assert!(bytes.starts_with(b"%PDF-1.7"), "{ruta}");
        let resumen = cabecera("x-document-digest");
        assert!(resumen.len() == 64 && resumen.chars().all(|c| c.is_ascii_hexdigit()), "{resumen}");
        let texto = synthetic_capital::pdf::textos(&bytes).join("\n");
        assert!(texto.contains(&resumen), "el PDF lleva su resumen: {texto}");
        // Un HEAD dice cuánto pesa y cuántas páginas tiene sin bajarlo.
        let (s, h, vacio) = self.pedir_crudo("HEAD", token, ruta).await;
        assert_eq!(s, StatusCode::OK);
        assert!(vacio.is_empty());
        assert_eq!(h["content-length"].to_str().unwrap(), bytes.len().to_string());
        assert_eq!(h["x-page-count"].to_str().unwrap(), synthetic_capital::pdf::paginas(&bytes).to_string());
        (cabecera("content-disposition"), bytes, resumen)
    }

    async fn ordenar(&self, token: &str, cuerpo: Value) -> Value {
        let (s, v) = llamar_json(&self.app, "POST", "/api/v1/market/order", Some(token), Some(cuerpo)).await;
        assert!(s.is_success(), "{v}");
        v
    }
}

/// Una orden ejecutada y su pata IFPE, como están en la base de datos.
#[derive(sqlx::FromRow)]
struct OrdenEnBase {
    id: Uuid,
    secuencia: i64,
    cantidad: Decimal,
    precio: Decimal,
    monto: Decimal,
    comision: Decimal,
    tx_hash: String,
    secuencia_ifpe: i64,
    hash_ifpe: String,
}

fn d(v: &Value) -> Decimal {
    v.as_str().unwrap_or_else(|| panic!("no es un decimal en texto: {v}")).parse().unwrap()
}

/// El mes de la Ciudad de México (UTC−6) de ahora: "2026-11".
fn mes_en_curso() -> String {
    (chrono::Utc::now() - chrono::Duration::hours(6)).format("%Y-%m").to_string()
}

#[sqlx::test(migrations = "../migrations")]
async fn comprobantes_y_estado_de_cuenta_de_operaciones_reales(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "25000").await;

    // Una compra de mercado, una límite que se ejecuta al colocarse y una venta.
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "1250.00", "idempotency_key": "doc-compra-1" }),
    )
    .await;
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "800.00", "idempotency_key": "doc-limite-1",
                "order_type": "limit", "limit_price": "1700" }),
    )
    .await;
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "sell", "amount": "500.00", "idempotency_key": "doc-venta-1" }),
    )
    .await;

    // Lo que dice la base de datos.
    let ordenes: Vec<OrdenEnBase> = sqlx::query_as(
        "SELECT o.id, o.secuencia, o.cantidad, o.precio, o.monto, o.comision, o.tx_hash, \
                t.secuencia AS secuencia_ifpe, t.tx_hash AS hash_ifpe \
         FROM mercado.ordenes o JOIN ifpe.transacciones t ON t.id = o.tx_ifpe_id \
         WHERE o.cliente_id = $1 ORDER BY o.secuencia",
    )
    .bind(ana.cliente.id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(ordenes.len(), 3);

    // La lista: tres comprobantes y el estado de cuenta del mes, el más reciente primero.
    let lista = api.documentos(&token).await;
    let docs = lista["documents"].as_array().unwrap();
    assert_eq!(lista["truncated"], false);
    let comprobantes: Vec<&Value> = docs.iter().filter(|x| x["kind"] == "trade_confirmation").collect();
    let estados: Vec<&Value> = docs.iter().filter(|x| x["kind"] == "account_statement").collect();
    assert_eq!((comprobantes.len(), estados.len()), (3, 1), "{lista}");
    assert_eq!(comprobantes[0]["id"], format!("co_{}", ordenes[2].id), "el más reciente primero");
    assert_eq!(comprobantes[0]["folio"], format!("CO-{:08}", ordenes[2].secuencia));
    assert_eq!(comprobantes[0]["reference"], ordenes[2].tx_hash, "la referencia es el hash de la orden en su ledger");
    let periodo = mes_en_curso();
    assert_eq!(
        (&estados[0]["id"], &estados[0]["provisional"]),
        (&json!(format!("ec_{periodo}")), &json!(true)),
        "el mes en curso es provisional"
    );

    // Un comprobante: las cifras exactas de la orden, sin comisión.
    let OrdenEnBase {
        id,
        secuencia,
        cantidad,
        precio,
        monto,
        comision,
        tx_hash: hash,
        secuencia_ifpe: sec_ifpe,
        hash_ifpe,
    } = &ordenes[0];
    let c = api.documento(&token, &format!("co_{id}")).await;
    assert_eq!(
        (&c["kind"], &c["side"], &c["ticker"], &c["order_type"], &c["price_source"]),
        (&json!("trade_confirmation"), &json!("buy"), &json!("AUG1"), &json!("market"), &json!("simulated"))
    );
    assert_eq!((d(&c["quantity"]), d(&c["price"]), d(&c["gross_amount"])), (*cantidad, *precio, *monto));
    assert_eq!((d(&c["commission"]), *comision), (Decimal::ZERO, Decimal::ZERO), "cero comisión");
    assert_eq!(d(&c["net_amount"]), *monto);
    assert_eq!(
        (&c["market_sequence"], &c["reference"], &c["settlement_sequence"], &c["settlement_hash"]),
        (&json!(secuencia), &json!(hash), &json!(sec_ifpe), &json!(hash_ifpe))
    );
    assert_eq!(c["account_clabe_last4"], &ana.cuenta_ifpe.clabe[14..]);
    assert_eq!(c["reserve_seal"]["status"], "pending", "ningún corte lo cubre todavía");
    // La límite y la venta.
    let limite = api.documento(&token, &format!("co_{}", ordenes[1].id)).await;
    assert_eq!((&limite["order_type"], d(&limite["limit_price"])), (&json!("limit"), Decimal::from(1700)));
    let venta = api.documento(&token, &format!("co_{}", ordenes[2].id)).await;
    assert_eq!(venta["side"], "sell");
    assert_eq!(d(&venta["realized_pnl"]), d(&venta["net_amount"]) - d(&venta["cost_basis"]));

    // El estado de cuenta cuadra con la bóveda y con el ledger.
    let e = api.documento(&token, &format!("ec_{periodo}")).await;
    let (disponible, bloqueado, comprometido): (Decimal, Decimal, Decimal) =
        sqlx::query_as("SELECT saldo_disponible, saldo_bloqueado, saldo_comprometido FROM ifpe.cuentas WHERE id = $1")
            .bind(ana.cuenta_ifpe.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let total = disponible + bloqueado + comprometido;
    assert_eq!(d(&e["opening_balance"]), Decimal::ZERO, "primer mes de la cuenta");
    assert_eq!(d(&e["closing_balance"]), total, "el saldo final es el de la bóveda");
    assert_eq!(d(&e["closing_breakdown"]["available"]), disponible);
    assert_eq!(d(&e["credits"]) - d(&e["debits"]), total);
    let asientos = e["entries"].as_array().unwrap();
    let tipos: Vec<&str> = asientos.iter().map(|a| a["kind"].as_str().unwrap()).collect();
    assert_eq!(tipos, ["deposit", "market_buy", "market_buy", "market_sell"], "sin las reclasificaciones internas");
    assert_eq!(d(&asientos[3]["balance"]), total, "el saldo corre hasta el final");
    assert_eq!(asientos[1]["ticker"], "AUG1");
    assert_eq!((&e["trades"]["buys"], &e["trades"]["sells"]), (&json!(2), &json!(1)));
    assert_eq!(d(&e["trades"]["commission"]), Decimal::ZERO);
    let posicion: Decimal =
        sqlx::query_scalar("SELECT cantidad FROM mercado.posiciones WHERE cliente_id = $1 AND ticker = 'AUG1'")
            .bind(ana.cliente.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((&e["positions"][0]["ticker"], d(&e["positions"][0]["quantity"])), (&json!("AUG1"), posicion));
    assert_eq!(e["account_clabe"], ana.cuenta_ifpe.clabe);
    // La referencia se recalcula solo con el JSON (SC-EDC-v1).
    assert_eq!(e["reference"], referencia_recalculada(&e), "{}", e["reference_inputs"]);
    // Determinista: la misma referencia en cada lectura.
    let otra_vez = api.documento(&token, &format!("ec_{periodo}")).await;
    assert_eq!(otra_vez["reference"], e["reference"]);
    assert_eq!(e["reserve_seal"]["status"], "pending");

    // Un corte de Proof of Reserve los sella: su raíz ya incluye todo.
    let corte = reserva::generar_corte(&pool).await.unwrap();
    let c = api.documento(&token, &format!("co_{id}")).await;
    let sello = &c["reserve_seal"];
    assert_eq!(
        (&sello["status"], &sello["snapshot_id"], &sello["root"], &sello["reserve_ratio"]),
        (&json!("sealed"), &json!(corte.id), &json!(corte.merkle_root), &json!("100.00"))
    );
    assert!(
        sello["ledger_anchor"].as_i64().unwrap() >= *sec_ifpe && sello["market_anchor"].as_i64().unwrap() >= *secuencia
    );
    let e = api.documento(&token, &format!("ec_{periodo}")).await;
    assert_eq!(
        (&e["reserve_seal"]["status"], &e["reserve_seal"]["root"]),
        (&json!("sealed"), &json!(corte.merkle_root))
    );
}

/// Un retiro enseña la clave de rastreo de su SPEI, nunca la CLABE de destino
/// (que es lo que guarda el ledger): ni en el estado de cuenta, en JSON y en
/// PDF, ni en el CSV del centro fiscal.
#[sqlx::test(migrations = "../migrations")]
async fn ningun_documento_ensena_la_clabe_de_destino(pool: PgPool) {
    use synthetic_capital::pdf::textos;
    const DESTINO: &str = "012180001234567899";
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "25000").await;
    let orden = retirar(&pool, &cfg, ana.cliente.id, "1500", DESTINO, None, "clabe-retiro").await.unwrap().orden;

    let periodo = mes_en_curso();
    let estado = api.documento(&token, &format!("ec_{periodo}")).await;
    let asientos = estado["entries"].as_array().unwrap();
    let retiro = asientos.iter().find(|a| a["kind"] == "withdrawal").expect("el retiro está en el estado");
    assert_eq!(retiro["tracking_key"], orden.clave_rastreo);
    for a in asientos {
        let clave = a["tracking_key"].as_str().unwrap_or_default();
        assert!(!(clave.len() == 18 && clave.bytes().all(|b| b.is_ascii_digit())), "una CLABE como rastreo: {a}");
    }
    assert!(!estado.to_string().contains(DESTINO), "{estado}");

    let (_, bytes, _) = api.pdf(&token, &format!("/api/v1/wealth/documentos/ec_{periodo}/pdf")).await;
    let pdf = textos(&bytes).join("\n");
    assert!(pdf.contains(&orden.clave_rastreo), "{pdf}");
    assert!(!pdf.contains(DESTINO), "{pdf}");

    let (s, _, csv) = api.crudo(&token, "/api/v1/wealth/impuestos/export.csv").await;
    assert_eq!(s, StatusCode::OK);
    let csv = String::from_utf8(csv.to_vec()).unwrap();
    assert!(csv.contains(&orden.clave_rastreo), "{csv}");
    assert!(!csv.contains(DESTINO), "{csv}");
}

/// El estado de un mes corto cabe en una hoja, con su sello y su huella; uno
/// largo sigue en las que necesite, sin perder renglones.
#[sqlx::test(migrations = "../migrations")]
async fn el_estado_corto_cabe_en_una_hoja(pool: PgPool) {
    use synthetic_capital::{
        oro::{
            self,
            conversion::{self, Direccion, SolicitudConversionOro},
        },
        pdf::{paginas, textos},
    };
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    // Cinco movimientos: tres abonos, una compra de oro y un retiro.
    for monto in ["25000", "430.55", "990.10"] {
        depositar(&pool, &cfg, ana.cuenta_ifpe.id, monto).await;
    }
    let q = oro::cotizar(&pool, &cfg, ana.cliente.id).await.unwrap();
    conversion::convertir(
        &pool,
        &cfg,
        &SolicitudConversionOro {
            cliente_id: ana.cliente.id,
            cotizacion_id: q.id,
            cotizacion_divisas_id: None,
            direccion: Direccion::MxnAOro,
            monto: Decimal::from(1000),
            esperado: "423.414".parse().unwrap(),
            clave_idempotencia: "hoja-compra-oro".into(),
        },
    )
    .await
    .unwrap();
    retirar(&pool, &cfg, ana.cliente.id, "1500", "012180001234567899", None, "hoja-retiro").await.unwrap();
    reserva::generar_corte(&pool).await.unwrap();

    let ruta = format!("/api/v1/wealth/documentos/ec_{}/pdf", mes_en_curso());
    let (_, bytes, _) = api.pdf(&token, &ruta).await;
    let texto = textos(&bytes).join("\n");
    assert_eq!(paginas(&bytes), 1, "{texto}");
    assert!(texto.contains("HUELLA DEL DOCUMENTO") && texto.contains("Anclas del corte"), "{texto}");
    // El corte llega justo hasta el documento: las anclas no se repiten.
    assert!(!texto.contains("Cubre hasta"), "{texto}");

    for _ in 0..39 {
        depositar(&pool, &cfg, ana.cuenta_ifpe.id, "10").await;
    }
    let (_, bytes, _) = api.pdf(&token, &ruta).await;
    let texto = textos(&bytes).join("\n");
    assert!(paginas(&bytes) >= 2, "{texto}");
    for secuencia in ["#1", "#44"] {
        assert!(texto.lines().any(|l| l == secuencia), "falta el movimiento {secuencia}: {texto}");
    }
    assert!(texto.contains("HUELLA DEL DOCUMENTO"), "{texto}");
}

/// Los PDF del servidor: las cifras exactas del documento, el resumen SHA-256
/// de su JSON (el que sirve la API) y la raíz Merkle del corte que lo sella.
#[sqlx::test(migrations = "../migrations")]
async fn los_pdf_llevan_las_cifras_su_resumen_y_el_sello(pool: PgPool) {
    use synthetic_capital::{ledger::hash::sha256_hex, patrimonio::pdf::pesos, pdf::textos};
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    let token = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "25000").await;
    api.ordenar(
        &token,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "1250.00", "idempotency_key": "pdf-compra-1" }),
    )
    .await;
    let orden: OrdenEnBase = sqlx::query_as(
        "SELECT o.id, o.secuencia, o.cantidad, o.precio, o.monto, o.comision, o.tx_hash, \
                t.secuencia AS secuencia_ifpe, t.tx_hash AS hash_ifpe \
         FROM mercado.ordenes o JOIN ifpe.transacciones t ON t.id = o.tx_ifpe_id WHERE o.cliente_id = $1",
    )
    .bind(ana.cliente.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let corte = reserva::generar_corte(&pool).await.unwrap();

    // El comprobante: su resumen es el SHA-256 de los bytes de su JSON.
    let id = format!("co_{}", orden.id);
    let (s, _, json) = api.crudo(&token, &format!("/api/v1/wealth/documentos/{id}")).await;
    assert_eq!(s, StatusCode::OK);
    let (disposicion, bytes, resumen) = api.pdf(&token, &format!("/api/v1/wealth/documentos/{id}/pdf")).await;
    assert_eq!(resumen, sha256_hex(&json), "el resumen es el del JSON que sirve la API");
    let folio = format!("CO-{:08}", orden.secuencia);
    assert_eq!(disposicion, format!("attachment; filename=\"synthetic-capital-{folio}.pdf\""));
    let texto = textos(&bytes).join("\n");
    for esperado in [
        folio.as_str(),
        "Confirmación de operación",
        "AUG1",
        &orden.cantidad.normalize().to_string(),
        &pesos(orden.precio),
        &pesos(orden.monto),
        &orden.tx_hash,
        &orden.hash_ifpe,
        &corte.merkle_root,
        "Sellado: un corte de reserva publicado cubre este documento",
    ] {
        assert!(texto.contains(esperado), "el comprobante dice «{esperado}»: {texto}");
    }
    // Determinista: los mismos bytes en cada descarga.
    assert_eq!(api.pdf(&token, &format!("/api/v1/wealth/documentos/{id}/pdf")).await.1, bytes);

    // El estado de cuenta del mes: el saldo de la bóveda y la redacción neutral.
    let (_, bytes, _) = api.pdf(&token, &format!("/api/v1/wealth/documentos/ec_{}/pdf", mes_en_curso())).await;
    let texto = textos(&bytes).join("\n");
    let (disponible, bloqueado, comprometido): (Decimal, Decimal, Decimal) =
        sqlx::query_as("SELECT saldo_disponible, saldo_bloqueado, saldo_comprometido FROM ifpe.cuentas WHERE id = $1")
            .bind(ana.cuenta_ifpe.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    for esperado in [
        "Estado de cuenta".to_owned(),
        "Provisional".to_owned(),
        pesos(disponible + bloqueado + comprometido),
        "Fondos en espera (siguen totalmente respaldados)".to_owned(),
        // La CLABE, agrupada: banco, plaza, cuenta y dígito de control.
        {
            let c = &ana.cuenta_ifpe.clabe;
            format!("{} {} {} {}", &c[..3], &c[3..6], &c[6..17], &c[17..])
        },
        corte.merkle_root.clone(),
    ] {
        assert!(texto.contains(&esperado), "el estado de cuenta dice «{esperado}»: {texto}");
    }
    let minusculas = texto.to_lowercase();
    for palabra in ["aml", "pld", "frozen", "congel", "suspicious", "alert", "compliance", "uif"] {
        assert!(!minusculas.contains(palabra), "el PDF dice «{palabra}»");
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn cada_quien_ve_sus_documentos(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    let t_ana = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    let t_beto = token_de(&api.estado, beto.cliente.id, RolUsuario::Cliente, false).await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "5000").await;
    api.ordenar(
        &t_ana,
        json!({ "ticker": "AUG1", "side": "buy", "amount": "1000.00", "idempotency_key": "doc-ana-1" }),
    )
    .await;
    let de_ana = api.documentos(&t_ana).await;
    let comprobante =
        de_ana["documents"].as_array().unwrap().iter().find(|x| x["kind"] == "trade_confirmation").unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();

    assert_eq!(api.documentos(&t_beto).await["documents"], json!([]), "Beto aún no tiene actividad");
    for ruta in [
        format!("/api/v1/wealth/documentos/{comprobante}"),
        "/api/v1/wealth/documentos/co_no-es-uuid".into(),
        "/api/v1/wealth/documentos/ec_2026-13".into(),
        format!("/api/v1/wealth/documentos/ec_{}", mes_en_curso()),
        "/api/v1/wealth/documentos/xx_1".into(),
    ] {
        let (s, v) = api.get(&t_beto, &ruta).await;
        assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::NOT_FOUND, Some("NO_ENCONTRADO")), "{ruta}: {v}");
        // Ni su PDF.
        let (s, v) = api.get(&t_beto, &format!("{ruta}/pdf")).await;
        assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::NOT_FOUND, Some("NO_ENCONTRADO")), "{ruta}/pdf");
    }
    let (s, _) = llamar_json(&api.app, "GET", "/api/v1/wealth/documentos", None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (oficial_id, _) = oficial(&pool, "Olga").await;
    activar_mfa(&api.estado, oficial_id).await;
    let t_oficial = token_de(&api.estado, oficial_id, RolUsuario::Cumplimiento, true).await;
    let (s, _) = api.get(&t_oficial, "/api/v1/wealth/documentos").await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = api.get(&t_oficial, &format!("/api/v1/wealth/documentos/{comprobante}/pdf")).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "el personal no descarga los documentos del cliente");
    let (s, _) =
        llamar_json(&api.app, "GET", &format!("/api/v1/wealth/documentos/{comprobante}/pdf"), None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

/// Riesgo 28: un estado de cuenta se arma con su mes y lo anterior ya sumado. Las
/// cifras y la referencia son las de leer todo el historial, que es lo que hace la
/// lista cuando su ventana lo cubre.
#[sqlx::test(migrations = "../migrations")]
async fn un_mes_suelto_da_las_mismas_cifras_que_el_historial_completo(pool: PgPool) {
    let api = Api::nueva(&pool).await;
    let cfg = api.estado.config.clone();
    let ana = cliente(&pool, &cfg, "Ana").await;
    let beto = cliente(&pool, &cfg, "Beto").await;
    let token = token_de(&api.estado, ana.cliente.id, RolUsuario::Cliente, false).await;
    depositar(&pool, &cfg, ana.cuenta_ifpe.id, "25000").await;
    for (i, (lado, ticker, monto)) in
        [("buy", "AUG1", "1250.00"), ("buy", "AGT1", "900.00"), ("sell", "AUG1", "400.00"), ("buy", "AUG1", "75.50")]
            .into_iter()
            .enumerate()
    {
        let orden =
            json!({ "ticker": ticker, "side": lado, "amount": monto, "idempotency_key": format!("mes-{i}-clave") });
        api.ordenar(&token, orden).await;
        depositar(&pool, &cfg, ana.cuenta_ifpe.id, &format!("{}.10", 100 + i)).await;
    }
    // Una orden pendiente (comprometido), una transferencia y una retención.
    let limite = json!({ "ticker": "AUG1", "side": "buy", "amount": "300.00", "idempotency_key": "mes-limite",
                         "order_type": "limit", "limit_price": "1" });
    api.ordenar(&token, limite).await;
    let t = synthetic_capital::ledger::Transferencia {
        cliente_origen_id: ana.cliente.id,
        clabe_destino: beto.cuenta_ifpe.clabe.clone(),
        monto: "250".parse().unwrap(),
        concepto: None,
        clave_idempotencia: clave(),
    };
    synthetic_capital::ledger::transferir(&pool, &cfg.pld, &t).await.unwrap();
    let r = synthetic_capital::ledger::Retencion {
        cuenta_id: ana.cuenta_ifpe.id,
        monto: "111".parse().unwrap(),
        motivo: "prueba".into(),
        liberar: false,
        clave_idempotencia: clave(),
    };
    synthetic_capital::ledger::retener(&pool, &r).await.unwrap();
    // Repartidos en el tiempo: cada tres movimientos, un mes; el primero, hace seis años.
    sqlx::raw_sql(
        "ALTER TABLE ifpe.transacciones DISABLE TRIGGER USER; ALTER TABLE mercado.ordenes DISABLE TRIGGER USER; \
         UPDATE ifpe.transacciones t SET creado_en = n.en FROM ( \
             SELECT id, CASE WHEN i = 1 THEN now() - interval '6 years' \
                             ELSE now() - make_interval(months => ((max(i) OVER () - i) / 3)::int) END AS en \
               FROM (SELECT id, row_number() OVER (ORDER BY secuencia) AS i FROM ifpe.transacciones) x) n \
          WHERE n.id = t.id; \
         UPDATE mercado.ordenes o SET creado_en = t.creado_en FROM ifpe.transacciones t WHERE t.id = o.tx_ifpe_id; \
         ALTER TABLE ifpe.transacciones ENABLE TRIGGER USER; ALTER TABLE mercado.ordenes ENABLE TRIGGER USER;",
    )
    .execute(&pool)
    .await
    .unwrap();

    let lista = api.documentos(&token).await;
    let estados = |v: &Value| -> Vec<Value> {
        v["documents"].as_array().unwrap().iter().filter(|x| x["kind"] == "account_statement").cloned().collect()
    };
    let recientes = estados(&lista);
    assert!(recientes.len() >= 4, "{recientes:#?}");
    // El de hace seis años queda en la ventana anterior.
    let antes = lista["older_statements_before"].as_str().expect("hay uno más viejo").to_owned();
    let (s, vieja) = api.get(&token, &format!("/api/v1/wealth/documentos?before={antes}")).await;
    assert_eq!((s, estados(&vieja).len()), (StatusCode::OK, 1), "{vieja}");
    assert_eq!(vieja["older_statements_before"], Value::Null);

    // El resumen de cada mes, contra el documento suelto.
    let todos: Vec<Value> = recientes.iter().chain(&estados(&vieja)).cloned().collect();
    let mut cierre_previo: Option<Value> = None;
    for resumen in todos.iter().rev() {
        let doc = api.documento(&token, resumen["id"].as_str().unwrap()).await;
        assert_eq!(doc["reference"], resumen["reference"], "{}", resumen["id"]);
        assert_eq!(doc["closing_balance"], resumen["amount"], "{}", resumen["id"]);
        // La cadena de meses: cada uno abre con lo que cerró el anterior.
        if let Some(previo) = cierre_previo.replace(doc["closing_balance"].clone()) {
            assert_eq!(d(&doc["opening_balance"]), d(&previo), "{}", resumen["id"]);
        }
    }
    // El último, contra la base de datos: el saldo, lo retenido, lo comprometido y las tenencias.
    let ultimo = api.documento(&token, recientes[0]["id"].as_str().unwrap()).await;
    let (disponible, retenido, comprometido): (Decimal, Decimal, Decimal) =
        sqlx::query_as("SELECT saldo_disponible, saldo_bloqueado, saldo_comprometido FROM ifpe.cuentas WHERE id = $1")
            .bind(ana.cuenta_ifpe.id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let b = &ultimo["closing_breakdown"];
    assert_eq!(
        (d(&b["available"]), d(&b["on_hold"]), d(&b["held_for_orders"])),
        (disponible, retenido, comprometido),
        "{ultimo}"
    );
    let tenencias: Vec<(String, Decimal)> = sqlx::query_as(
        "SELECT ticker::text, sum(CASE lado WHEN 'COMPRA' THEN cantidad ELSE -cantidad END) FROM mercado.ordenes \
          WHERE cliente_id = $1 GROUP BY ticker ORDER BY ticker",
    )
    .bind(ana.cliente.id)
    .fetch_all(&pool)
    .await
    .unwrap();
    let posiciones: Vec<(String, Decimal)> = ultimo["positions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["ticker"].as_str().unwrap().to_owned(), d(&p["quantity"])))
        .collect();
    assert_eq!(posiciones, tenencias);

    for mala in ["2026-13", "ayer", "2026-1", ""] {
        let (s, v) = api.get(&token, &format!("/api/v1/wealth/documentos?before={mala}")).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{mala:?}: {v}");
    }
}

/// SC-EDC-v1 rehecho con lo que sirve la API, como lo haría quien no confía en ella.
fn referencia_recalculada(e: &Value) -> Value {
    let entradas = &e["reference_inputs"];
    let texto = |v: &Value| v.as_str().unwrap().to_owned();
    let mut campos = vec![
        texto(&entradas["version"]),
        texto(&entradas["client_id"]),
        texto(&entradas["account_id"]),
        texto(&e["period"]),
    ];
    let desglose = &e["closing_breakdown"];
    for cifra in [
        &e["opening_balance"],
        &e["closing_balance"],
        &desglose["available"],
        &desglose["on_hold"],
        &desglose["held_for_orders"],
    ] {
        campos.push(d(cifra).normalize().to_string());
    }
    for lista in ["movement_entries", "order_entries"] {
        campos.extend(entradas[lista].as_array().unwrap().iter().map(texto));
    }
    let payload = campos.iter().map(|c| format!("{}:{c}", c.len())).collect::<Vec<_>>().join("|");
    json!(synthetic_capital::ledger::hash::sha256_hex(payload.as_bytes()))
}
