//! Los PDF del cliente, escritos en el servidor ([`crate::pdf`]): el
//! comprobante de operación y el estado de cuenta del buzón
//! (`GET /api/v1/wealth/documentos/{id}/pdf`) y la constancia de retenciones
//! del ejercicio (`GET /api/v1/wealth/impuestos/constancia.pdf?year=`).
//!
//! Cada PDF se dibuja del mismo documento que sirve la API en JSON
//! (`GET /api/v1/wealth/documentos/{id}`,
//! `GET /api/v1/wealth/impuestos/constancia?year=`) y lleva:
//!
//! - las cifras exactas del ledger: pesos al centavo y, donde el ledger tiene
//!   más precisión (cantidades, el ISR retenido, saldos después de una
//!   operación), a 10^-8, sin redondear;
//! - el **resumen SHA-256** del documento: el de los bytes del JSON que sirve
//!   la API para ese documento en ese momento (`serde_json`, compacto). Quien
//!   recibe el PDF pide el JSON y compara; también va en la cabecera
//!   `X-Document-Digest` de la respuesta;
//! - el **sello de Proof of Reserve**: la raíz Merkle del primer corte
//!   publicado que cubre los movimientos del documento (pendiente si todavía
//!   no hay uno).
//!
//! Sin aviso al cliente: los PDF dicen lo mismo que las pantallas, con la
//! misma redacción neutral (el saldo retenido es «Funds on hold (still fully
//! backed)»), y nada más.

use chrono::{DateTime, Duration, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    documentos::{self, Comprobante, Documento, EstadoCuenta, SelloReserva, TipoAsiento},
    impuestos::{self, Constancia},
};
use crate::{
    error::{AppError, AppResult},
    ledger::hash::sha256_hex,
    pdf::{self, Columna, Fuente},
};

/// Un PDF listo para descargar.
#[derive(Debug, Clone)]
pub struct ArchivoPdf {
    pub nombre: String,
    pub bytes: Vec<u8>,
    /// SHA-256 (hex) del JSON del documento que dibuja.
    pub resumen: String,
}

/// La cabecera de la respuesta con el resumen SHA-256 del documento.
pub const CABECERA_RESUMEN: &str = "x-document-digest";

const NOTA_PIE: &str =
    "Synthetic Capital, Bóveda de Custodia Patrimonial y Tesorería - derived from hash-chained ledgers; cash held \
     1:1 in reserve (Proof of Reserve).";

/// El resumen SHA-256 de un documento: el de su JSON tal como lo sirve la API.
pub fn resumen_de<T: Serialize>(documento: &T) -> AppResult<String> {
    let json = serde_json::to_vec(documento).map_err(|e| AppError::Interno(anyhow::anyhow!(e)))?;
    Ok(sha256_hex(&json))
}

/// 16 bytes del resumen: el identificador del archivo PDF.
fn id_de(resumen: &str) -> Vec<u8> {
    hex::decode(&resumen[..32]).unwrap_or_else(|_| resumen.as_bytes()[..16].to_vec())
}

// -----------------------------------------------------------------------------
// Cifras y fechas
// -----------------------------------------------------------------------------

fn agrupar(entero: &str) -> String {
    let digitos: Vec<char> = entero.chars().collect();
    let mut s = String::new();
    for (i, c) in digitos.iter().enumerate() {
        if i > 0 && (digitos.len() - i) % 3 == 0 {
            s.push(',');
        }
        s.push(*c);
    }
    s
}

/// Un monto exacto: al menos dos decimales y los que tenga el ledger (hasta
/// 10^-8), con separador de miles. Nunca redondea.
pub fn pesos(d: Decimal) -> String {
    let mut n = d.normalize();
    if n.scale() < 2 {
        n.rescale(2);
    }
    let texto = n.abs().to_string();
    let (entero, fraccion) = texto.split_once('.').unwrap_or((&texto, ""));
    let signo = if n.is_sign_negative() && !n.is_zero() { "-" } else { "" };
    format!("{signo}{}.{fraccion}", agrupar(entero))
}

/// Un monto con signo explícito (abonos y cargos).
fn con_signo(d: Decimal) -> String {
    if d > Decimal::ZERO {
        format!("+{}", pesos(d))
    } else {
        pesos(d)
    }
}

/// Una cantidad exacta (títulos, a 10^-8), con separador de miles.
fn cantidad(d: Decimal) -> String {
    let n = d.normalize();
    let texto = n.abs().to_string();
    let (entero, fraccion) = texto.split_once('.').map_or((texto.as_str(), None), |(e, f)| (e, Some(f)));
    let signo = if n.is_sign_negative() && !n.is_zero() { "-" } else { "" };
    match fraccion {
        Some(f) => format!("{signo}{}.{f}", agrupar(entero)),
        None => format!("{signo}{}", agrupar(entero)),
    }
}

/// La hora de la Ciudad de México (UTC−6, sin horario de verano).
fn fecha_hora(t: DateTime<Utc>) -> String {
    format!("{} CDMX", (t - Duration::hours(6)).format("%Y-%m-%d %H:%M:%S"))
}

fn fecha(t: DateTime<Utc>) -> String {
    (t - Duration::hours(6)).format("%Y-%m-%d").to_string()
}

fn dia(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn opcional(v: Option<&str>) -> String {
    v.filter(|s| !s.is_empty()).unwrap_or("-").to_owned()
}

fn pais(codigo: &str) -> String {
    match codigo {
        "MX" => "Mexico (MX)".to_owned(),
        "US" => "United States (US)".to_owned(),
        otro => otro.to_owned(),
    }
}

// -----------------------------------------------------------------------------
// Bloques comunes
// -----------------------------------------------------------------------------

fn sello(d: &mut pdf::Documento, s: &SelloReserva) {
    let mut lineas = vec![(
        "Status".to_owned(),
        if s.status == "sealed" {
            "Sealed: a published reserve cut covers this document".to_owned()
        } else {
            "Pending: the next published reserve cut will cover this document".to_owned()
        },
    )];
    if let Some(root) = &s.root {
        lineas.push(("Merkle root".to_owned(), root.clone()));
    }
    if let Some(id) = s.snapshot_id {
        lineas.push(("Reserve cut".to_owned(), id.to_string()));
    }
    if let Some(t) = s.taken_at {
        lineas.push(("Published".to_owned(), fecha_hora(t)));
    }
    if let Some(r) = &s.reserve_ratio {
        lineas.push(("Reserve / liabilities".to_owned(), format!("{r}%")));
    }
    if let Some(a) = s.ledger_anchor {
        let mercado = s.market_anchor.map_or_else(|| "-".to_owned(), |m| format!("#{m}"));
        lineas.push(("Cut anchors".to_owned(), format!("cash ledger #{a}, market ledger {mercado}")));
    }
    lineas.push((
        "Covers up to".to_owned(),
        format!("cash ledger #{}, market ledger #{}", s.covers_ledger_sequence, s.covers_market_sequence),
    ));
    d.recuadro("PROOF OF RESERVE SEAL", &lineas);
}

fn resumen_del_documento(d: &mut pdf::Documento, resumen: &str, fuente_json: &str) {
    d.recuadro(
        "DOCUMENT DIGEST",
        &[("SHA-256".to_owned(), resumen.to_owned()), ("Of the JSON document".to_owned(), fuente_json.to_owned())],
    );
    d.parrafo(
        "To verify: request the JSON document above, compute the SHA-256 of its bytes and compare it with this \
         digest; then check the Merkle root against the published reserve cut, where your own leaf can be proven \
         with GET /api/v1/reserva/prueba. The digest covers the document as served when this PDF was generated: \
         a period still in progress, or a pending seal once a cut is published, changes the JSON and its digest.",
        7.0,
    );
}

// -----------------------------------------------------------------------------
// Comprobante de operación
// -----------------------------------------------------------------------------

fn pdf_comprobante(c: &Comprobante, resumen: &str) -> Vec<u8> {
    let lado = if c.side == "sell" { "Sell" } else { "Buy" };
    let mut d = pdf::Documento::nuevo(
        &format!("Trade confirmation {}", c.folio),
        &format!("Trade confirmation · {}", c.folio),
        &format!("SHA-256 {resumen}"),
        NOTA_PIE,
    );
    d.titulo(
        "Trade confirmation",
        &[&format!("Folio {} · {lado} {}", c.folio, c.ticker), &format!("Executed {}", fecha_hora(c.executed_at))],
    );

    d.seccion("Account holder");
    d.campo("Name", &c.holder.name, Fuente::Normal);
    d.campo("RFC", &opcional(c.holder.rfc.as_deref()), Fuente::Mono);
    d.campo(
        "Account (CLABE)",
        &c.account_clabe_last4.as_deref().map_or_else(|| "-".to_owned(), |u| format!("ending {u}")),
        Fuente::Mono,
    );

    d.seccion("Order");
    d.campo("Side", lado, Fuente::Normal);
    d.campo("Asset", &format!("{} · {}", c.ticker, c.asset_name), Fuente::Normal);
    let tipo = match (c.order_type, c.limit_price, c.stop_price) {
        ("limit", Some(p), _) => format!("Limit at {} MXN", pesos(p)),
        ("stop", _, Some(p)) => format!("Stop at {} MXN", pesos(p)),
        _ => "Market".to_owned(),
    };
    d.campo("Order type", &tipo, Fuente::Normal);
    d.campo("Requested amount (MXN)", &pesos(c.requested_amount), Fuente::Mono);
    d.campo("Quantity", &cantidad(c.quantity), Fuente::Mono);
    d.campo("Price (MXN)", &pesos(c.price), Fuente::Mono);
    d.campo("Gross amount (MXN)", &pesos(c.gross_amount), Fuente::Mono);
    d.campo("Commission (MXN)", &pesos(c.commission), Fuente::Mono);
    d.campo_total(
        if c.side == "sell" { "Net credited to your vault (MXN)" } else { "Net debited from your vault (MXN)" },
        &pesos(c.net_amount),
    );
    if let (Some(costo), Some(resultado)) = (c.cost_basis, c.realized_pnl) {
        d.campo("Average cost of the shares sold (MXN)", &pesos(costo), Fuente::Mono);
        d.campo("Realized result (MXN)", &con_signo(resultado), Fuente::Mono);
    }
    d.campo(
        "Price source",
        if c.price_source == "oracle" { "Market oracle" } else { "Simulated (demonstration)" },
        Fuente::Normal,
    );

    d.seccion("Ledger evidence");
    d.campo("Market ledger sequence", &format!("#{}", c.market_sequence), Fuente::Mono);
    d.campo("Order hash", &c.reference, Fuente::Mono);
    d.campo("Previous hash", &c.previous_hash, Fuente::Mono);
    d.campo(
        "Settlement (cash ledger)",
        &c.settlement_sequence.map_or_else(|| "-".to_owned(), |s| format!("#{s}")),
        Fuente::Mono,
    );
    d.campo("Settlement hash", &opcional(c.settlement_hash.as_deref()), Fuente::Mono);

    sello(&mut d, &c.reserve_seal);
    resumen_del_documento(&mut d, resumen, &format!("GET /api/v1/wealth/documentos/{}", c.id));
    d.terminar(&id_de(resumen))
}

// -----------------------------------------------------------------------------
// Estado de cuenta
// -----------------------------------------------------------------------------

fn descripcion(tipo: TipoAsiento, ticker: Option<&str>) -> String {
    match tipo {
        TipoAsiento::Deposit => "Deposit (SPEI)".to_owned(),
        TipoAsiento::Withdrawal => "Withdrawal (SPEI)".to_owned(),
        TipoAsiento::TransferIn => "Transfer received".to_owned(),
        TipoAsiento::TransferOut => "Transfer sent".to_owned(),
        TipoAsiento::ToFixedTerm => "To fixed term".to_owned(),
        TipoAsiento::FromFixedTerm => "From fixed term (net)".to_owned(),
        TipoAsiento::MarketBuy => format!("Buy {}", ticker.unwrap_or("")),
        TipoAsiento::MarketSell => format!("Sell {}", ticker.unwrap_or("")),
        TipoAsiento::FxToUsd => "Pesos to dollars".to_owned(),
        TipoAsiento::FxToMxn => "Dollars to pesos".to_owned(),
        TipoAsiento::GoldBuy => "Pesos to allocated gold".to_owned(),
        TipoAsiento::GoldSell => "Allocated gold to pesos".to_owned(),
    }
}

fn pdf_estado(e: &EstadoCuenta, resumen: &str) -> Vec<u8> {
    let periodo = nombre_periodo(&e.period);
    let mut d = pdf::Documento::nuevo(
        &format!("Account statement {}", e.folio),
        &format!("Account statement · {}", e.folio),
        &format!("SHA-256 {resumen}"),
        NOTA_PIE,
    );
    let mut subtitulos = vec![
        format!("{periodo} · Folio {}", e.folio),
        format!("From {} to {}", fecha_hora(e.period_start), fecha_hora(e.period_end)),
    ];
    if e.provisional {
        subtitulos.push("Provisional: the month is in progress; the figures change until it closes.".to_owned());
    }
    let subtitulos: Vec<&str> = subtitulos.iter().map(String::as_str).collect();
    d.titulo("Account statement", &subtitulos);

    d.seccion("Account holder");
    d.campo("Name", &e.holder.name, Fuente::Normal);
    d.campo("RFC", &opcional(e.holder.rfc.as_deref()), Fuente::Mono);
    d.campo("Account (CLABE)", &e.account_clabe, Fuente::Mono);

    d.seccion("Summary (MXN)");
    d.campo("Opening balance", &pesos(e.opening_balance), Fuente::Mono);
    d.campo("Credits", &pesos(e.credits), Fuente::Mono);
    d.campo("Debits", &pesos(e.debits), Fuente::Mono);
    d.campo_total("Closing balance", &pesos(e.closing_balance));
    d.espacio(4.0);
    d.campo("Available", &pesos(e.closing_breakdown.available), Fuente::Mono);
    d.campo("Funds on hold (still fully backed)", &pesos(e.closing_breakdown.on_hold), Fuente::Mono);
    d.campo("Held for open orders", &pesos(e.closing_breakdown.held_for_orders), Fuente::Mono);

    d.seccion("Movements");
    let filas: Vec<Vec<String>> = e
        .entries
        .iter()
        .map(|a| {
            vec![
                (a.date - Duration::hours(6)).format("%Y-%m-%d %H:%M").to_string(),
                descripcion(a.kind, a.ticker.as_deref()),
                a.tracking_key.clone().unwrap_or_else(|| a.hash[..16].to_owned()),
                format!("#{}", a.sequence),
                con_signo(a.amount),
                pesos(a.balance),
            ]
        })
        .collect();
    d.tabla(
        &[
            Columna::mono("Date (CDMX)", 0.16),
            Columna::texto("Description", 0.22),
            Columna::mono("Tracking key / hash", 0.17),
            Columna::mono("Ledger", 0.07),
            Columna::cifra("Amount", 0.19),
            Columna::cifra("Balance", 0.19),
        ],
        &filas,
    );

    d.seccion("Trades");
    d.campo(&format!("Buys ({})", e.trades.buys), &pesos(e.trades.bought), Fuente::Mono);
    d.campo(&format!("Sells ({})", e.trades.sells), &pesos(e.trades.sold), Fuente::Mono);
    d.campo("Commissions", &pesos(e.trades.commission), Fuente::Mono);

    d.seccion("Positions at the close of the period");
    let posiciones: Vec<Vec<String>> =
        e.positions.iter().map(|p| vec![p.ticker.clone(), p.asset_name.clone(), cantidad(p.quantity)]).collect();
    d.tabla(
        &[Columna::mono("Ticker", 0.15), Columna::texto("Asset", 0.55), Columna::cifra("Quantity", 0.30)],
        &posiciones,
    );

    d.seccion("Ledger reference");
    d.campo("Statement reference (SHA-256, SC-EDC-v1)", &e.reference, Fuente::Mono);

    if let Some(s) = &e.reserve_seal {
        sello(&mut d, s);
    }
    resumen_del_documento(&mut d, resumen, &format!("GET /api/v1/wealth/documentos/{}", e.id));
    d.terminar(&id_de(resumen))
}

fn nombre_periodo(periodo: &str) -> String {
    const MESES: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    let mes: usize = periodo.get(5..7).and_then(|m| m.parse().ok()).unwrap_or(1);
    format!("{} {}", MESES[mes.clamp(1, 12) - 1], periodo.get(..4).unwrap_or(""))
}

/// `GET /api/v1/wealth/documentos/{id}/pdf`.
pub async fn documento(pool: &PgPool, cliente_id: Uuid, id: &str) -> AppResult<ArchivoPdf> {
    let doc = documentos::obtener(pool, cliente_id, id).await?;
    let resumen = resumen_de(&doc)?;
    let (nombre, bytes) = match &doc {
        Documento::Comprobante(c) => (format!("synthetic-capital-{}.pdf", c.folio), pdf_comprobante(c, &resumen)),
        Documento::EstadoCuenta(e) => (format!("synthetic-capital-{}.pdf", e.folio), pdf_estado(e, &resumen)),
    };
    Ok(ArchivoPdf { nombre, bytes, resumen })
}

// -----------------------------------------------------------------------------
// Constancia de retenciones
// -----------------------------------------------------------------------------

fn tasa(t: Decimal) -> String {
    let mut v = t.round_dp(4);
    v.rescale(4);
    format!("{v}%")
}

fn pdf_constancia(c: &Constancia, resumen: &str) -> Vec<u8> {
    let mut d = pdf::Documento::nuevo(
        &format!("Constancia de Retenciones {} {}", c.year, c.folio),
        &format!("Constancia de Retenciones · {} · {}", c.year, c.folio),
        &format!("SHA-256 {resumen}"),
        NOTA_PIE,
    );
    let estado = if c.in_progress { "Year in progress: the figures change until it closes" } else { "Year closed" };
    d.titulo(
        "Constancia de Retenciones",
        &[
            &format!("Annual tax withholding certificate · Fiscal year {} · Folio {}", c.year, c.folio),
            &format!("From {} to {} · {estado}", fecha(c.period_start), fecha(c.period_end)),
        ],
    );

    d.seccion("Withholding agent (retenedor)");
    d.campo("Name", "Synthetic Capital (SOFOM)", Fuente::Normal);
    d.campo("Capacity", "Member of the financial system that pays the interest", Fuente::Normal);
    d.campo("Basis", "LISR art. 54: withholding on the capital that earns the interest", Fuente::Normal);

    d.seccion("Recipient (receptor)");
    d.campo("Name", &c.recipient.name, Fuente::Normal);
    d.campo("RFC", &opcional(c.recipient.rfc.as_deref()), Fuente::Mono);
    d.campo("CURP", &opcional(c.recipient.curp.as_deref()), Fuente::Mono);
    d.campo("Nationality", &pais(&c.recipient.nationality), Fuente::Normal);
    d.campo("Tax residence", &pais(&c.recipient.tax_residence), Fuente::Normal);

    d.seccion("Interest · Complemento de intereses (MXN)");
    d.campo("Nominal interest paid", &pesos(c.interest_paid), Fuente::Mono);
    d.campo("Real interest", "Determined with the INPC when the CFDI is issued", Fuente::Normal);
    d.campo_total("ISR withheld", &pesos(c.isr_withheld));
    d.campo("Net interest received", &pesos(c.interest_net), Fuente::Mono);

    d.seccion(&format!("Fixed-term contracts paid in {}", c.year));
    let filas: Vec<Vec<String>> = c
        .contracts
        .iter()
        .map(|m| {
            vec![
                format!("#{}", m.folio),
                pesos(m.principal),
                dia(m.start_date),
                m.term_days.to_string(),
                fecha(m.paid_at),
                pesos(m.interest),
                if m.withheld_at_payment { pesos(m.isr_withheld) } else { "not withheld".to_owned() },
                pesos(m.interest_net),
            ]
        })
        .collect();
    d.tabla(
        &[
            Columna::mono("Folio", 0.07),
            Columna::cifra("Principal", 0.15),
            Columna::mono("Start", 0.12),
            Columna::cifra("Days", 0.06),
            Columna::mono("Paid", 0.12),
            Columna::cifra("Interest", 0.15),
            Columna::cifra("ISR withheld", 0.16),
            Columna::cifra("Net", 0.17),
        ],
        &filas,
    );
    let tramos: Vec<Vec<String>> = c
        .contracts
        .iter()
        .flat_map(|m| {
            m.slices.iter().map(move |t| {
                vec![format!("#{}", m.folio), t.year.to_string(), t.days.to_string(), tasa(t.annual_rate)]
            })
        })
        .collect();
    if !tramos.is_empty() {
        d.parrafo(
            "Withholding by fiscal year: the annual rate of each year's LIF on the capital, by days held (365).",
            7.5,
        );
        d.tabla(
            &[
                Columna::mono("Folio", 0.2),
                Columna::mono("Fiscal year", 0.2),
                Columna::cifra("Days", 0.2),
                Columna::cifra("Annual rate on capital", 0.4),
            ],
            &tramos,
        );
    }

    d.seccion("Sale of shares · Complemento de enajenacion de acciones (MXN)");
    d.campo("Gain", &pesos(c.listed_shares_gain), Fuente::Mono);
    d.campo("Loss", &pesos(c.listed_shares_loss), Fuente::Mono);

    d.seccion("Other results for the annual return (MXN)");
    d.campo("Commodities and fixed income (net)", &con_signo(c.other_annual_result), Fuente::Mono);

    oro_constancia(&mut d, c);

    d.seccion("Estimated ISR · not withheld (MXN)");
    match (&c.estimated, &c.rates) {
        (Some(e), Some(r)) => {
            d.campo(
                &format!("Unwithheld fixed-term interest ({} a year)", tasa(r.interest_withholding_annual)),
                &pesos(e.interest_withholding),
                Fuente::Mono,
            );
            d.campo(
                &format!("Listed shares ({} of the net gain)", tasa(r.listed_shares)),
                &pesos(e.listed_shares_tax),
                Fuente::Mono,
            );
            d.campo_total("Estimated total", &pesos(e.total));
            d.parrafo(&format!("{} · {}", r.interest_basis, r.listed_shares_basis), 7.0);
        }
        _ => d.parrafo(&format!("No rates are published for {} yet, so there is no estimate.", c.year), 8.0),
    }

    d.seccion("References");
    d.campo("Tax summary reference (SHA-256, SC-FISCAL-v3)", &c.summary_reference, Fuente::Mono);
    d.parrafo(
        "This document is not a CFDI: the constancia with the SAT's fiscal stamp is issued once the year closes, \
         and it reports real interest with the INPC. The estimate is a preview, not the determination of the tax.",
        7.5,
    );

    sello(&mut d, &c.reserve_seal);
    resumen_del_documento(&mut d, resumen, &format!("GET /api/v1/wealth/impuestos/constancia?year={}", c.year));
    d.terminar(&id_de(resumen))
}

/// La razón de una enajenación de oro, para leerla.
fn razon_oro(razon: &str) -> &'static str {
    match razon {
        "sale" => "Sale",
        "spei_payment" => "SPEI payment",
        "custody_fee" => "Custody fee in kind",
        "transfer_out" => "Transfer sent",
        _ => "Other",
    }
}

/// Las enajenaciones de oro asignado del ejercicio: cada una con su
/// contraprestación, el costo promedio que liberó y su resultado nominal.
fn oro_constancia(d: &mut pdf::Documento, c: &Constancia) {
    let g = &c.gold;
    d.seccion("Allocated gold · enajenacion de oro (MXN)");
    if g.dispositions.is_empty() {
        d.parrafo(&format!("No allocated gold was disposed of in {}.", c.year), 8.0);
    } else {
        let filas: Vec<Vec<String>> = g
            .dispositions
            .iter()
            .map(|e| {
                vec![
                    fecha(e.date),
                    razon_oro(e.reason).to_owned(),
                    cantidad(e.mg),
                    pesos(e.price_per_gram),
                    pesos(e.proceeds),
                    pesos(e.cost_basis),
                    con_signo(e.result),
                ]
            })
            .collect();
        d.tabla(
            &[
                Columna::mono("Date", 0.11),
                Columna::texto("Disposition", 0.17),
                Columna::cifra("Gold (mg)", 0.12),
                Columna::cifra("Price / g", 0.13),
                Columna::cifra("Proceeds", 0.15),
                Columna::cifra("Cost basis", 0.16),
                Columna::cifra("Result", 0.16),
            ],
            &filas,
        );
    }
    d.campo("Proceeds", &pesos(g.proceeds), Fuente::Mono);
    d.campo("Cost basis released (weighted average)", &pesos(g.cost_basis), Fuente::Mono);
    d.campo("Gains", &pesos(g.gains), Fuente::Mono);
    d.campo("Losses", &pesos(g.losses), Fuente::Mono);
    d.campo_total("Net result (nominal)", &con_signo(g.net_result));
    d.campo(
        "Gold held at period end",
        &format!("{} mg · cost {}", cantidad(g.holding_mg), pesos(g.holding_cost)),
        Fuente::Mono,
    );
    d.parrafo(
        "Nominal figures from the gold tax lots: the cost is not adjusted for inflation (INPC). A transfer sent and \
         the custody fee paid in gold are valued at the reference (mid) price.",
        7.5,
    );
}

/// `GET /api/v1/wealth/impuestos/constancia.pdf?year=`.
pub async fn constancia(
    pool: &PgPool,
    cliente_id: Uuid,
    anio: Option<i32>,
    ahora: DateTime<Utc>,
) -> AppResult<ArchivoPdf> {
    let c = impuestos::constancia(pool, cliente_id, anio, ahora).await?;
    let resumen = resumen_de(&c)?;
    Ok(ArchivoPdf {
        nombre: format!("synthetic-capital-constancia-{}.pdf", c.year),
        bytes: pdf_constancia(&c, &resumen),
        resumen,
    })
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn d(s: &str) -> Decimal {
        s.parse().unwrap()
    }

    #[test]
    fn las_cifras_son_exactas() {
        assert_eq!(pesos(d("1234567.5")), "1,234,567.50");
        assert_eq!(pesos(d("69.04109589")), "69.04109589");
        assert_eq!(pesos(d("100280.95890411")), "100,280.95890411");
        assert_eq!(pesos(d("-15000.00000000")), "-15,000.00");
        assert_eq!(pesos(d("0")), "0.00");
        assert_eq!(pesos(d("0.00000001")), "0.00000001");
        assert_eq!(con_signo(d("5029.63")), "+5,029.63");
        assert_eq!(con_signo(d("-10")), "-10.00");
        assert_eq!(cantidad(d("1234.50000000")), "1,234.5");
        assert_eq!(cantidad(d("3")), "3");
        assert_eq!(cantidad(d("0.12345678")), "0.12345678");
    }

    #[test]
    fn las_fechas_son_de_la_ciudad_de_mexico() {
        let t: DateTime<Utc> = "2027-01-01T03:00:00Z".parse().unwrap();
        assert_eq!(fecha_hora(t), "2026-12-31 21:00:00 CDMX");
        assert_eq!(fecha(t), "2026-12-31");
        assert_eq!(nombre_periodo("2026-11"), "November 2026");
        assert_eq!(tasa(d("0.9")), "0.9000%");
    }
}
