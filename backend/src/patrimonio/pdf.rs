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

use crate::plantillas::pdf as t;
use chrono::{DateTime, Utc};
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
/// La cabecera con el número de páginas del PDF.
pub const CABECERA_PAGINAS: &str = "x-page-count";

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

/// La CLABE como se lee: banco, plaza, cuenta y dígito de control.
fn clabe_agrupada(clabe: &str) -> String {
    if clabe.len() != 18 || !clabe.bytes().all(|b| b.is_ascii_digit()) {
        return clabe.to_owned();
    }
    format!("{} {} {} {}", &clabe[..3], &clabe[3..6], &clabe[6..17], &clabe[17..])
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

fn opcional(v: Option<&str>) -> String {
    v.filter(|s| !s.is_empty()).unwrap_or("-").to_owned()
}

fn pais(codigo: &str) -> String {
    match codigo {
        "MX" => t::PAIS_MX.to_owned(),
        "US" => t::PAIS_US.to_owned(),
        otro => otro.to_owned(),
    }
}

// -----------------------------------------------------------------------------
// Bloques comunes
// -----------------------------------------------------------------------------

fn sello(d: &mut pdf::Documento, s: &SelloReserva) {
    let mut lineas = vec![(
        t::ESTADO.to_owned(),
        if s.status == "sealed" { t::SELLADO.to_owned() } else { t::SELLO_PENDIENTE.to_owned() },
    )];
    if let Some(root) = &s.root {
        lineas.push((t::RAIZ_MERKLE.to_owned(), root.clone()));
    }
    if let Some(id) = s.snapshot_id {
        lineas.push((t::CORTE.to_owned(), id.to_string()));
    }
    if let Some(t) = s.taken_at {
        lineas.push((t::PUBLICADO.to_owned(), pdf::fecha_hora_cdmx(t)));
    }
    if let Some(r) = &s.reserve_ratio {
        lineas.push((t::RESERVA_PASIVOS.to_owned(), format!("{r}%")));
    }
    if let Some(a) = s.ledger_anchor {
        let mercado = s.market_anchor.map_or_else(|| "-".to_owned(), |m| format!("#{m}"));
        lineas.push((t::ANCLAS.to_owned(), t::anclas(a, &mercado)));
    }
    // Si el corte llega justo hasta el documento, la segunda fila repetiría las anclas.
    let cubre = t::cubre(s.covers_ledger_sequence, s.covers_market_sequence);
    if !lineas.iter().any(|(e, v)| e == t::ANCLAS && *v == cubre) {
        lineas.push((t::CUBRE_HASTA.to_owned(), cubre));
    }
    d.recuadro(t::SELLO_RESERVA, &lineas);
}

fn resumen_del_documento(d: &mut pdf::Documento, resumen: &str, fuente_json: &str) {
    d.recuadro(
        t::HUELLA_DOCUMENTO,
        &[("SHA-256".to_owned(), resumen.to_owned()), (t::DEL_JSON.to_owned(), fuente_json.to_owned())],
    );
    d.parrafo(t::COMO_VERIFICAR_DOCUMENTO, 7.0);
}

// -----------------------------------------------------------------------------
// Comprobante de operación
// -----------------------------------------------------------------------------

fn pdf_comprobante(c: &Comprobante, resumen: &str) -> Vec<u8> {
    let lado = if c.side == "sell" { t::VENTA } else { t::COMPRA };
    let mut d = pdf::Documento::nuevo(
        &t::confirmacion_folio(&c.folio),
        &t::confirmacion_cabecera(&c.folio),
        &format!("SHA-256 {resumen}"),
        t::NOTA_PIE,
    );
    d.titulo(
        t::CONFIRMACION,
        &[&format!("Folio {} · {lado} {}", c.folio, c.ticker), &t::ejecutada(&pdf::fecha_hora_cdmx(c.executed_at))],
    );

    d.seccion(t::TITULAR);
    d.campo(t::NOMBRE, &c.holder.name, Fuente::Normal);
    d.campo("RFC", &opcional(c.holder.rfc.as_deref()), Fuente::Mono);
    d.campo(
        t::CUENTA_CLABE,
        &c.account_clabe_last4.as_deref().map_or_else(|| "-".to_owned(), t::terminacion),
        Fuente::Mono,
    );

    d.seccion(t::ORDEN);
    d.campo(t::SENTIDO, lado, Fuente::Normal);
    d.campo(t::ACTIVO, &format!("{} · {}", c.ticker, c.asset_name), Fuente::Normal);
    let tipo = match (c.order_type, c.limit_price, c.stop_price) {
        ("limit", Some(p), _) => t::limite(&pesos(p)),
        ("stop", _, Some(p)) => t::stop(&pesos(p)),
        _ => t::A_MERCADO.to_owned(),
    };
    d.campo(t::TIPO_ORDEN, &tipo, Fuente::Normal);
    d.campo(t::MONTO_SOLICITADO, &pesos(c.requested_amount), Fuente::Mono);
    d.campo(t::CANTIDAD, &cantidad(c.quantity), Fuente::Mono);
    d.campo(t::PRECIO, &pesos(c.price), Fuente::Mono);
    d.campo(t::IMPORTE_BRUTO, &pesos(c.gross_amount), Fuente::Mono);
    d.campo(t::COMISION, &pesos(c.commission), Fuente::Mono);
    d.campo_total(if c.side == "sell" { t::NETO_ABONADO } else { t::NETO_CARGADO }, &pesos(c.net_amount));
    if let (Some(costo), Some(resultado)) = (c.cost_basis, c.realized_pnl) {
        d.campo(t::COSTO_PROMEDIO, &pesos(costo), Fuente::Mono);
        d.campo(t::RESULTADO_REALIZADO, &con_signo(resultado), Fuente::Mono);
    }
    d.campo(t::FUENTE_PRECIO, if c.price_source == "oracle" { t::ORACULO } else { t::SIMULADO }, Fuente::Normal);

    d.seccion(t::EVIDENCIA);
    d.campo(t::SECUENCIA_MERCADO, &format!("#{}", c.market_sequence), Fuente::Mono);
    d.campo(t::HASH_ORDEN, &c.reference, Fuente::Mono);
    d.campo(t::HASH_ANTERIOR, &c.previous_hash, Fuente::Mono);
    d.campo(t::LIQUIDACION, &c.settlement_sequence.map_or_else(|| "-".to_owned(), |s| format!("#{s}")), Fuente::Mono);
    d.campo(t::HASH_LIQUIDACION, &opcional(c.settlement_hash.as_deref()), Fuente::Mono);

    sello(&mut d, &c.reserve_seal);
    resumen_del_documento(&mut d, resumen, &format!("GET /api/v1/wealth/documentos/{}", c.id));
    d.terminar(&id_de(resumen))
}

// -----------------------------------------------------------------------------
// Estado de cuenta
// -----------------------------------------------------------------------------

fn descripcion(tipo: TipoAsiento, ticker: Option<&str>) -> String {
    match tipo {
        TipoAsiento::Deposit => t::DEPOSITO_SPEI.to_owned(),
        TipoAsiento::Withdrawal => t::RETIRO_SPEI.to_owned(),
        TipoAsiento::TransferIn => t::TRANSFERENCIA_RECIBIDA.to_owned(),
        TipoAsiento::TransferOut => t::TRANSFERENCIA_ENVIADA.to_owned(),
        TipoAsiento::ToFixedTerm => t::A_PLAZO.to_owned(),
        TipoAsiento::FromFixedTerm => t::DE_PLAZO.to_owned(),
        TipoAsiento::MarketBuy => t::compra_de(ticker.unwrap_or("")),
        TipoAsiento::MarketSell => t::venta_de(ticker.unwrap_or("")),
        TipoAsiento::FxToUsd => t::PESOS_A_DOLARES.to_owned(),
        TipoAsiento::FxToMxn => t::DOLARES_A_PESOS.to_owned(),
        TipoAsiento::GoldBuy => t::PESOS_A_ORO.to_owned(),
        TipoAsiento::GoldSell => t::ORO_A_PESOS.to_owned(),
    }
}

/// La clave de rastreo sola: el ledger la guarda tras el banco y la fecha
/// (`banco:fecha:clave`), que ya están en la fila o no los usa el cliente.
fn clave_visible(referencia: &str) -> String {
    referencia.rsplit(':').next().unwrap_or(referencia).to_owned()
}

fn pdf_estado(e: &EstadoCuenta, resumen: &str) -> Vec<u8> {
    let periodo = nombre_periodo(&e.period);
    let mut d = pdf::Documento::nuevo(
        &t::estado_folio(&e.folio),
        &t::estado_cabecera(&e.folio),
        &format!("SHA-256 {resumen}"),
        t::NOTA_PIE,
    )
    .denso();
    let mut subtitulos = vec![
        format!("{periodo} · Folio {}", e.folio),
        t::del_al(&pdf::fecha_hora_cdmx(e.period_start), &pdf::fecha_hora_cdmx(e.period_end)),
    ];
    if e.provisional {
        subtitulos.push(t::PROVISIONAL.to_owned());
    }
    let subtitulos: Vec<&str> = subtitulos.iter().map(String::as_str).collect();
    d.titulo(t::ESTADO_CUENTA, &subtitulos);

    d.seccion(t::TITULAR);
    d.campo(t::NOMBRE, &e.holder.name, Fuente::Normal);
    d.campo("RFC", &opcional(e.holder.rfc.as_deref()), Fuente::Mono);
    d.campo(t::CUENTA_CLABE, &clabe_agrupada(&e.account_clabe), Fuente::Mono);

    d.seccion(t::RESUMEN);
    d.campo(t::SALDO_INICIAL, &pesos(e.opening_balance), Fuente::Mono);
    // Con signo, como en los movimientos y en la pantalla: un cargo resta.
    d.campo(t::ABONOS, &con_signo(e.credits), Fuente::Mono);
    d.campo(t::CARGOS, &con_signo(-e.debits), Fuente::Mono);
    d.campo_total(t::SALDO_FINAL, &pesos(e.closing_balance));
    d.espacio(4.0);
    d.campo(t::DISPONIBLE, &pesos(e.closing_breakdown.available), Fuente::Mono);
    d.campo(t::EN_ESPERA, &pesos(e.closing_breakdown.on_hold), Fuente::Mono);
    d.campo(t::PARA_ORDENES, &pesos(e.closing_breakdown.held_for_orders), Fuente::Mono);

    d.seccion(t::MOVIMIENTOS);
    let filas: Vec<Vec<String>> = e
        .entries
        .iter()
        .map(|a| {
            vec![
                pdf::minuto_cdmx(a.date),
                descripcion(a.kind, a.ticker.as_deref()),
                a.tracking_key.as_deref().map(clave_visible).unwrap_or_else(|| a.hash[..16].to_owned()),
                format!("#{}", a.sequence),
                con_signo(a.amount),
                pesos(a.balance),
            ]
        })
        .collect();
    d.tabla(
        &[
            Columna::mono(t::FECHA_CDMX, 0.17),
            Columna::texto(t::DESCRIPCION, 0.19),
            Columna::mono(t::RASTREO_HASH, 0.29),
            Columna::mono(t::LIBRO, 0.07),
            Columna::cifra(t::MONTO, 0.14),
            Columna::cifra(t::SALDO, 0.14),
        ],
        &filas,
    );

    // `trades` son solo órdenes de valores; el oro físico comprado con pesos es
    // un movimiento propio. Cada uno en su sección: ninguno parece faltar.
    if e.trades.buys + e.trades.sells > 0 {
        d.seccion(t::ORDENES_DE_VALORES);
        d.campo(&t::compras(e.trades.buys), &pesos(e.trades.bought), Fuente::Mono);
        d.campo(&t::ventas(e.trades.sells), &pesos(e.trades.sold), Fuente::Mono);
        d.campo(t::COMISIONES, &pesos(e.trades.commission), Fuente::Mono);
    }
    let oro = |tipo: TipoAsiento| {
        let movidos: Vec<Decimal> = e.entries.iter().filter(|a| a.kind == tipo).map(|a| a.amount.abs()).collect();
        (movidos.len(), movidos.into_iter().sum::<Decimal>())
    };
    let (compras_oro, ventas_oro) = (oro(TipoAsiento::GoldBuy), oro(TipoAsiento::GoldSell));
    if compras_oro.0 + ventas_oro.0 > 0 {
        d.seccion(t::COMPRAS_Y_VENTAS_DE_ORO);
        d.campo(&t::compras_de_oro(compras_oro.0), &pesos(compras_oro.1), Fuente::Mono);
        d.campo(&t::ventas_de_oro(ventas_oro.0), &pesos(ventas_oro.1), Fuente::Mono);
    }

    d.seccion(t::POSICIONES);
    let mut posiciones: Vec<Vec<String>> =
        e.positions.iter().map(|p| vec![p.ticker.clone(), p.asset_name.clone(), cantidad(p.quantity)]).collect();
    // El oro asignado no es una posición de valores, pero sigue ahí al cierre.
    if let Some(mg) = e.gold_mg_at_close.filter(|mg| !mg.is_zero()) {
        posiciones.push(vec![
            t::ORO.to_owned(),
            t::ORO_ASIGNADO_EN_GRAMOS.to_owned(),
            cantidad(mg / Decimal::from(1000)),
        ]);
    }
    d.tabla(
        &[Columna::mono(t::CLAVE, 0.15), Columna::texto(t::ACTIVO, 0.55), Columna::cifra(t::CANTIDAD, 0.30)],
        &posiciones,
    );

    d.seccion(t::REFERENCIA_LIBRO);
    d.campo(t::REFERENCIA_EDC, &e.reference, Fuente::Mono);

    if let Some(s) = &e.reserve_seal {
        sello(&mut d, s);
    }
    resumen_del_documento(&mut d, resumen, &format!("GET /api/v1/wealth/documentos/{}", e.id));
    d.terminar(&id_de(resumen))
}

fn nombre_periodo(periodo: &str) -> String {
    const MESES: [&str; 12] = [
        t::ENERO,
        t::FEBRERO,
        t::MARZO,
        t::ABRIL,
        t::MAYO,
        t::JUNIO,
        t::JULIO,
        t::AGOSTO,
        t::SEPTIEMBRE,
        t::OCTUBRE,
        t::NOVIEMBRE,
        t::DICIEMBRE,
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
        &t::constancia_folio(c.year, &c.folio),
        &t::constancia_cabecera(c.year, &c.folio),
        &format!("SHA-256 {resumen}"),
        t::NOTA_PIE,
    );
    let estado = if c.in_progress { t::ANIO_EN_CURSO } else { t::ANIO_CERRADO };
    d.titulo(
        t::CONSTANCIA,
        &[
            &t::certificado_anual(c.year, &c.folio),
            &t::periodo_y_estado(&pdf::fecha_cdmx(c.period_start), &pdf::fecha_cdmx(c.period_end), estado),
        ],
    );

    d.seccion(t::RETENEDOR);
    d.campo(t::NOMBRE, t::RETENEDOR_NOMBRE, Fuente::Normal);
    d.campo(t::CARACTER, t::INTEGRANTE, Fuente::Normal);
    d.campo(t::FUNDAMENTO, t::LISR_54, Fuente::Normal);

    d.seccion(t::RECEPTOR);
    d.campo(t::NOMBRE, &c.recipient.name, Fuente::Normal);
    d.campo("RFC", &opcional(c.recipient.rfc.as_deref()), Fuente::Mono);
    d.campo("CURP", &opcional(c.recipient.curp.as_deref()), Fuente::Mono);
    d.campo(t::NACIONALIDAD, &pais(&c.recipient.nationality), Fuente::Normal);
    d.campo(t::RESIDENCIA_FISCAL, &pais(&c.recipient.tax_residence), Fuente::Normal);

    d.seccion(t::INTERESES);
    d.campo(t::INTERES_NOMINAL, &pesos(c.interest_paid), Fuente::Mono);
    d.campo(t::INTERES_REAL, t::INTERES_REAL_INPC, Fuente::Normal);
    d.campo_total(t::ISR_RETENIDO, &pesos(c.isr_withheld));
    d.campo(t::INTERES_NETO, &pesos(c.interest_net), Fuente::Mono);

    d.seccion(&t::contratos_a_plazo(c.year));
    let filas: Vec<Vec<String>> = c
        .contracts
        .iter()
        .map(|m| {
            vec![
                format!("#{}", m.folio),
                pesos(m.principal),
                pdf::dia_corto(m.start_date),
                m.term_days.to_string(),
                pdf::fecha_cdmx(m.paid_at),
                pesos(m.interest),
                if m.withheld_at_payment { pesos(m.isr_withheld) } else { t::NO_RETENIDO.to_owned() },
                pesos(m.interest_net),
            ]
        })
        .collect();
    d.tabla(
        &[
            Columna::mono(t::FOLIO, 0.07),
            Columna::cifra(t::CAPITAL, 0.15),
            Columna::mono(t::INICIO, 0.12),
            Columna::cifra(t::DIAS, 0.06),
            Columna::mono(t::PAGADO, 0.12),
            Columna::cifra(t::INTERES, 0.15),
            Columna::cifra(t::ISR_RETENIDO, 0.16),
            Columna::cifra(t::NETO, 0.17),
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
        d.parrafo(t::RETENCION_POR_ANIO, 7.5);
        d.tabla(
            &[
                Columna::mono(t::FOLIO, 0.2),
                Columna::mono(t::EJERCICIO, 0.2),
                Columna::cifra(t::DIAS, 0.2),
                Columna::cifra(t::TASA_ANUAL, 0.4),
            ],
            &tramos,
        );
    }

    d.seccion(t::ENAJENACION_ACCIONES);
    d.campo(t::GANANCIA, &pesos(c.listed_shares_gain), Fuente::Mono);
    d.campo(t::PERDIDA, &pesos(c.listed_shares_loss), Fuente::Mono);

    d.seccion(t::OTROS_RESULTADOS);
    d.campo(t::MATERIAS_Y_DEUDA, &con_signo(c.other_annual_result), Fuente::Mono);

    oro_constancia(&mut d, c);

    // Los renglones y su total, en la misma página.
    d.reservar(100.0);
    d.seccion(t::ISR_ESTIMADO);
    match (&c.estimated, &c.rates) {
        (Some(e), Some(r)) => {
            d.campo(
                &t::interes_sin_retener(&tasa(r.interest_withholding_annual)),
                &pesos(e.interest_withholding),
                Fuente::Mono,
            );
            d.campo(&t::acciones_listadas(&tasa(r.listed_shares)), &pesos(e.listed_shares_tax), Fuente::Mono);
            d.campo_total(t::TOTAL_ESTIMADO, &pesos(e.total));
            d.parrafo(&format!("{} · {}", r.interest_basis, r.listed_shares_basis), 7.0);
        }
        _ => d.parrafo(&t::sin_tasas(c.year), 8.0),
    }

    d.seccion(t::REFERENCIAS);
    d.campo(t::REFERENCIA_FISCAL, &c.summary_reference, Fuente::Mono);
    d.parrafo(t::NO_ES_CFDI, 7.5);

    sello(&mut d, &c.reserve_seal);
    resumen_del_documento(&mut d, resumen, &format!("GET /api/v1/wealth/impuestos/constancia?year={}", c.year));
    d.terminar(&id_de(resumen))
}

/// La razón de una enajenación de oro, para leerla.
fn razon_oro(razon: &str) -> &'static str {
    match razon {
        "sale" => t::ENAJENACION_VENTA,
        "spei_payment" => t::ENAJENACION_SPEI,
        "custody_fee" => t::ENAJENACION_CUOTA,
        "transfer_out" => t::TRANSFERENCIA_ENVIADA,
        _ => t::OTRO,
    }
}

/// Las enajenaciones de oro asignado del ejercicio: cada una con su
/// contraprestación, el costo promedio que liberó y su resultado nominal.
fn oro_constancia(d: &mut pdf::Documento, c: &Constancia) {
    let g = &c.gold;
    d.seccion(t::ORO_ENAJENACION);
    if g.dispositions.is_empty() {
        d.parrafo(&t::sin_enajenacion_de_oro(c.year), 8.0);
    } else {
        let filas: Vec<Vec<String>> = g
            .dispositions
            .iter()
            .map(|e| {
                vec![
                    pdf::fecha_cdmx(e.date),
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
                Columna::mono(t::FECHA, 0.11),
                Columna::texto(t::DISPOSICION, 0.17),
                Columna::cifra(t::ORO_MG, 0.12),
                Columna::cifra(t::PRECIO_G, 0.13),
                Columna::cifra(t::INGRESOS, 0.15),
                Columna::cifra(t::COSTO, 0.16),
                Columna::cifra(t::RESULTADO, 0.16),
            ],
            &filas,
        );
    }
    d.campo(t::INGRESOS, &pesos(g.proceeds), Fuente::Mono);
    d.campo(t::COSTO_PROMEDIO_PONDERADO, &pesos(g.cost_basis), Fuente::Mono);
    d.campo(t::GANANCIAS, &pesos(g.gains), Fuente::Mono);
    d.campo(t::PERDIDAS, &pesos(g.losses), Fuente::Mono);
    d.campo_total(t::RESULTADO_NETO, &con_signo(g.net_result));
    d.campo(t::ORO_AL_CIERRE, &t::oro_y_costo(&cantidad(g.holding_mg), &pesos(g.holding_cost)), Fuente::Mono);
    d.parrafo(t::NOTA_ORO_FISCAL, 7.5);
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
    fn la_clave_de_rastreo_se_ve_sin_el_banco_ni_la_fecha_y_cabe_entera() {
        let clave = "A".repeat(30);
        assert_eq!(clave_visible(&format!("40012:20261230:{clave}")), clave);
        assert_eq!(clave_visible("SCAP2026121500000001"), "SCAP2026121500000001");
        // La columna: 0.29 del ancho útil de una hoja carta, con su relleno.
        assert!(pdf::ancho(&clave, Fuente::Mono, 7.5) <= 0.29 * 504.0 - 8.0);
        assert!(pdf::ancho(t::RASTREO_HASH, Fuente::Negrita, 7.5) <= 0.29 * 504.0 - 8.0);
    }

    #[test]
    fn la_clabe_se_agrupa() {
        assert_eq!(clabe_agrupada("999180041285533201"), "999 180 04128553320 1");
        assert_eq!(clabe_agrupada("1234"), "1234");
    }

    #[test]
    fn las_fechas_son_de_la_ciudad_de_mexico() {
        let t: DateTime<Utc> = "2027-01-01T03:00:00Z".parse().unwrap();
        assert_eq!(pdf::fecha_hora_cdmx(t), "31 dic 2026, 21:00:00 CDMX");
        assert_eq!(pdf::fecha_cdmx(t), "31 dic 2026");
        assert_eq!(pdf::minuto_cdmx(t), "31 dic 2026 21:00");
        assert_eq!(nombre_periodo("2026-11"), "noviembre 2026");
        assert_eq!(tasa(d("0.9")), "0.9000%");
    }
}
