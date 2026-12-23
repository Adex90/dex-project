//! La actividad financiera del cliente (roadmap 23, migración 0029): cada
//! movimiento de dinero de su bóveda, en un solo libro cronológico.
//!
//! `GET /api/v1/wealth/activity` lee una página de `ifpe.v_actividad` con el
//! rol del cliente y RLS, del movimiento más reciente al más antiguo, en el
//! orden del ledger (`sequence`, que también es el cursor). Cada movimiento
//! trae lo que le da sentido: el SPEI (quién envió o recibió, su banco y los
//! cuatro últimos dígitos de su cuenta), la orden (el activo, la cantidad, el
//! precio y si fue de mercado, límite, stop o de un plan de ahorro) o el
//! contrato a plazo fijo (folio, plazo, tasa, vencimiento, principal,
//! interés e ISR retenido al vencimiento, LISR art. 54; migración 0033: el
//! monto que entra es principal + interés − ISR) o la conversión (dólares,
//! 0030; oro asignado en miligramos y su precio por gramo, 0036). `?category=` la limita a
//! `DEPOSITS`, `WITHDRAWALS`, `TRADES` o
//! `YIELD`. La página y los totales por categoría salen de la misma foto
//! (REPEATABLE READ): lo que suman los totales es lo que la lista recorre.
//!
//! Nada se copia: es el ledger de la bóveda. Ni las retenciones ni los
//! compromisos de órdenes (movimientos dentro de la misma cuenta), ni el
//! concepto libre, ni la causa de una devolución salen por aquí: la vista no
//! los lee (aviso indebido, art. 115 de la Ley de Instituciones de Crédito),
//! así que un cliente con la cuenta congelada ve su actividad como cualquiera.

use std::{collections::HashMap, sync::Mutex};

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::vinculadas::nombre_banco;
use crate::{
    db::{self, Tx},
    dinero,
    error::{AppError, AppResult},
};

/// Movimientos por página, si no se pide otra cosa.
pub const PAGINA: i64 = 50;
/// Movimientos por página, a lo más.
pub const MAXIMO_PAGINA: i64 = 200;

// -----------------------------------------------------------------------------
// Qué se pide
// -----------------------------------------------------------------------------

/// El filtro de la lista (`?category=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Filtro {
    /// Todo: el valor por omisión.
    #[default]
    #[serde(rename = "ALL")]
    Todo,
    #[serde(rename = "DEPOSITS")]
    Depositos,
    #[serde(rename = "WITHDRAWALS")]
    Retiros,
    #[serde(rename = "TRADES")]
    Operaciones,
    #[serde(rename = "YIELD")]
    Rendimiento,
}

impl Filtro {
    /// El valor de `ifpe.v_actividad.categoria`; `None` para todo.
    const fn bd(self) -> Option<&'static str> {
        match self {
            Filtro::Todo => None,
            Filtro::Depositos => Some("DEPOSITOS"),
            Filtro::Retiros => Some("RETIROS"),
            Filtro::Operaciones => Some("OPERACIONES"),
            Filtro::Rendimiento => Some("RENDIMIENTO"),
        }
    }
}

// -----------------------------------------------------------------------------
// Qué se devuelve
// -----------------------------------------------------------------------------

/// La categoría de un movimiento.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Categoria {
    /// Depósitos SPEI y transferencias recibidas.
    #[serde(rename = "DEPOSITS")]
    Depositos,
    /// Retiros, pagos, sus devoluciones y transferencias enviadas.
    #[serde(rename = "WITHDRAWALS")]
    Retiros,
    /// Compras y ventas ejecutadas.
    #[serde(rename = "TRADES")]
    Operaciones,
    /// Inversiones a plazo fijo y sus vencimientos.
    #[serde(rename = "YIELD")]
    Rendimiento,
}

/// Qué fue el movimiento.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Clase {
    #[serde(rename = "DEPOSIT")]
    Deposito,
    #[serde(rename = "TRANSFER_IN")]
    TransferenciaRecibida,
    /// A una cuenta vinculada del propio cliente.
    #[serde(rename = "WITHDRAWAL")]
    Retiro,
    /// A un tercero.
    #[serde(rename = "PAYMENT")]
    Pago,
    /// El reembolso de un envío que regresó o no salió.
    #[serde(rename = "WITHDRAWAL_RETURNED")]
    RetiroDevuelto,
    #[serde(rename = "TRANSFER_OUT")]
    TransferenciaEnviada,
    #[serde(rename = "BUY")]
    Compra,
    #[serde(rename = "SELL")]
    Venta,
    #[serde(rename = "FIXED_TERM_INVESTMENT")]
    InversionPlazo,
    #[serde(rename = "FIXED_TERM_MATURITY")]
    VencimientoPlazo,
    /// Pesos convertidos a dólares (migración 0030): sale el monto en pesos.
    #[serde(rename = "FX_TO_USD")]
    CambioAUsd,
    /// Dólares convertidos a pesos: entra el monto en pesos.
    #[serde(rename = "FX_TO_MXN")]
    CambioAMxn,
    /// Pesos convertidos a oro asignado (migración 0036): sale el monto en pesos.
    #[serde(rename = "GOLD_BUY")]
    CambioAOro,
    /// Oro asignado convertido a pesos (también para pagar un SPEI): entra el monto en pesos.
    #[serde(rename = "GOLD_SELL")]
    CambioDeOro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Sentido {
    #[serde(rename = "in")]
    Entrada,
    #[serde(rename = "out")]
    Salida,
}

/// Cómo se colocó la orden, con los nombres del historial de órdenes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum TipoOrden {
    #[serde(rename = "market")]
    Mercado,
    #[serde(rename = "limit")]
    Limite,
    #[serde(rename = "stop")]
    Stop,
    #[serde(rename = "savings_plan")]
    Plan,
}

/// Un movimiento (`ActivityEntry`). Los campos de cada clase van solo cuando
/// aplican.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Movimiento {
    /// El movimiento del ledger de la bóveda.
    pub id: Uuid,
    pub sequence: i64,
    pub occurred_at: DateTime<Utc>,
    pub category: Categoria,
    pub kind: Clase,
    pub direction: Sentido,
    /// MXN, exacto.
    pub amount: Decimal,
    // Operaciones
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantity: Option<Decimal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price: Option<Decimal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_type: Option<TipoOrden>,
    /// Su confirmación es el documento `co_<order_id>`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_id: Option<Uuid>,
    // SPEI
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counterparty: Option<String>,
    /// Clave de 3 dígitos del catálogo de bancos.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bank: Option<String>,
    /// Su nombre, si está en el catálogo corto ([`nombre_banco`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bank_name: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_last4: Option<String>,
    /// El SPEI en el rastreador de transferencias.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer_id: Option<Uuid>,
    // Plazo fijo
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contract_folio: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub term_days: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annual_rate: Option<Decimal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub maturity_date: Option<NaiveDate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub principal: Option<Decimal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interest: Option<Decimal>,
    /// El ISR de ese interés, retenido al vencimiento (LISR art. 54): el monto
    /// del movimiento es `principal + interest - isr_withheld`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isr_withheld: Option<Decimal>,
    // Conversión de divisas (0030)
    /// La otra moneda: "USD".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fx_currency: Option<String>,
    /// Los dólares comprados o vendidos, exactos.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fx_amount: Option<Decimal>,
    /// La tasa aplicada, MXN por dólar (4 decimales).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fx_rate: Option<Decimal>,
    // Conversión de oro asignado (0036)
    /// Los miligramos de oro fino comprados o vendidos, al µg.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gold_mg: Option<Decimal>,
    /// El precio aplicado, MXN por gramo de oro fino (4 decimales).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gold_price_per_gram: Option<Decimal>,
    /// La conversión de dólares o de oro.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversion_id: Option<Uuid>,
}

/// Cuántos movimientos y cuánto entró y salió, en MXN.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Total {
    pub count: i64,
    pub inflow: Decimal,
    pub outflow: Decimal,
}

/// Los totales de toda la actividad, por categoría, de la misma foto que la página.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Totales {
    pub all: Total,
    pub deposits: Total,
    pub withdrawals: Total,
    pub trades: Total,
    #[serde(rename = "yield")]
    pub rendimiento: Total,
}

/// `GET /api/v1/wealth/activity` (`Activity`).
#[derive(Debug, Clone, Serialize)]
pub struct Actividad {
    pub entries: Vec<Movimiento>,
    /// Para la página siguiente; `None` si no hay más.
    pub next_cursor: Option<String>,
    pub totals: Totales,
    /// El momento de la foto.
    pub as_of: DateTime<Utc>,
}

// -----------------------------------------------------------------------------
// Lectura
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow)]
struct Fila {
    id: Uuid,
    secuencia: i64,
    ocurrida_en: DateTime<Utc>,
    categoria: String,
    tipo: String,
    sentido: String,
    monto: Decimal,
    ticker: Option<String>,
    nombre_activo: Option<String>,
    cantidad: Option<Decimal>,
    precio: Option<Decimal>,
    tipo_orden: Option<String>,
    orden_id: Option<Uuid>,
    contraparte: Option<String>,
    banco: Option<String>,
    cuenta: Option<String>,
    spei_id: Option<Uuid>,
    folio_plazo: Option<i64>,
    plazo_dias: Option<i32>,
    tasa_anual: Option<Decimal>,
    vence_el: Option<NaiveDate>,
    principal: Option<Decimal>,
    interes: Option<Decimal>,
    divisa: Option<String>,
    monto_divisa: Option<Decimal>,
    tasa_cambio: Option<Decimal>,
    conversion_id: Option<Uuid>,
    /// El ISR retenido al vencimiento (0033): la columna de la vista se llama
    /// `isr` para no confundirse con otras retenciones.
    isr: Option<Decimal>,
}

/// Un valor de la vista que la API no conoce no se inventa.
fn desconocido(que: &str, valor: &str) -> AppError {
    tracing::error!(que, valor, "actividad con un valor que la API no conoce");
    AppError::Interno(anyhow::anyhow!("{que} desconocido en la actividad: {valor}"))
}

impl Fila {
    fn movimiento(self) -> AppResult<Movimiento> {
        let category = match self.categoria.as_str() {
            "DEPOSITOS" => Categoria::Depositos,
            "RETIROS" => Categoria::Retiros,
            "OPERACIONES" => Categoria::Operaciones,
            "RENDIMIENTO" => Categoria::Rendimiento,
            otra => return Err(desconocido("categoría", otra)),
        };
        let kind = match self.tipo.as_str() {
            "DEPOSITO" => Clase::Deposito,
            "TRANSFERENCIA_RECIBIDA" => Clase::TransferenciaRecibida,
            "RETIRO" => Clase::Retiro,
            "PAGO" => Clase::Pago,
            "RETIRO_DEVUELTO" => Clase::RetiroDevuelto,
            "TRANSFERENCIA_ENVIADA" => Clase::TransferenciaEnviada,
            "COMPRA" => Clase::Compra,
            "VENTA" => Clase::Venta,
            "INVERSION_PLAZO" => Clase::InversionPlazo,
            "VENCIMIENTO_PLAZO" => Clase::VencimientoPlazo,
            "CAMBIO_A_USD" => Clase::CambioAUsd,
            "CAMBIO_A_MXN" => Clase::CambioAMxn,
            "CAMBIO_A_ORO" => Clase::CambioAOro,
            "CAMBIO_DE_ORO" => Clase::CambioDeOro,
            otro => return Err(desconocido("tipo", otro)),
        };
        let direction = match self.sentido.as_str() {
            "ENTRADA" => Sentido::Entrada,
            "SALIDA" => Sentido::Salida,
            otro => return Err(desconocido("sentido", otro)),
        };
        let order_type = match self.tipo_orden.as_deref() {
            None => None,
            Some("MERCADO") => Some(TipoOrden::Mercado),
            Some("LIMITE") => Some(TipoOrden::Limite),
            Some("STOP") => Some(TipoOrden::Stop),
            Some("PLAN") => Some(TipoOrden::Plan),
            Some(otro) => return Err(desconocido("tipo de orden", otro)),
        };
        // La vista nombra el oro con la divisa XAU, en miligramos y MXN por
        // gramo; la API no lo mezcla con los dólares (una onza troy no es un
        // miligramo).
        let cuatro = |t: Decimal| {
            let mut t = t.round_dp(4);
            t.rescale(4);
            t
        };
        let es_oro = self.divisa.as_deref() == Some("XAU");
        if es_oro != matches!(kind, Clase::CambioAOro | Clase::CambioDeOro) {
            return Err(desconocido("divisa", self.divisa.as_deref().unwrap_or("ninguna")));
        }
        let (fx_currency, fx_amount, fx_rate, gold_mg, gold_price_per_gram) = if es_oro {
            (None, None, None, self.monto_divisa.map(dinero::con_escala), self.tasa_cambio.map(cuatro))
        } else {
            (self.divisa, self.monto_divisa.map(dinero::con_escala), self.tasa_cambio.map(cuatro), None, None)
        };
        Ok(Movimiento {
            id: self.id,
            sequence: self.secuencia,
            occurred_at: self.ocurrida_en,
            category,
            kind,
            direction,
            amount: dinero::con_escala(self.monto),
            ticker: self.ticker,
            asset_name: self.nombre_activo,
            quantity: self.cantidad.map(dinero::con_escala),
            price: self.precio.map(dinero::con_escala),
            order_type,
            order_id: self.orden_id,
            counterparty: self.contraparte,
            bank_name: self.banco.as_deref().and_then(nombre_banco),
            bank: self.banco,
            account_last4: self.cuenta,
            transfer_id: self.spei_id,
            contract_folio: self.folio_plazo,
            term_days: self.plazo_dias,
            annual_rate: self.tasa_anual,
            maturity_date: self.vence_el,
            principal: self.principal.map(dinero::con_escala),
            interest: self.interes.map(dinero::con_escala),
            isr_withheld: self.isr.map(dinero::con_escala),
            fx_currency,
            fx_amount,
            fx_rate,
            gold_mg,
            gold_price_per_gram,
            conversion_id: self.conversion_id,
        })
    }
}

/// El cursor es la secuencia del ledger del último movimiento de la página.
fn leer_cursor(cursor: &str) -> AppResult<i64> {
    match cursor.parse::<i64>() {
        Ok(s) if s > 0 && cursor == s.to_string() => Ok(s),
        _ => Err(AppError::validacion("el cursor no es válido; pide la primera página sin cursor")),
    }
}

#[derive(Debug, Clone, FromRow)]
struct FilaTotal {
    categoria: String,
    cuantos: i64,
    entradas: Decimal,
    salidas: Decimal,
}

fn totales(filas: &[FilaTotal]) -> AppResult<Totales> {
    let mut t = Totales::default();
    for f in filas {
        let total =
            Total { count: f.cuantos, inflow: dinero::con_escala(f.entradas), outflow: dinero::con_escala(f.salidas) };
        match f.categoria.as_str() {
            "DEPOSITOS" => t.deposits = total,
            "RETIROS" => t.withdrawals = total,
            "OPERACIONES" => t.trades = total,
            "RENDIMIENTO" => t.rendimiento = total,
            otra => return Err(desconocido("categoría", otra)),
        }
        t.all.count += total.count;
        t.all.inflow += total.inflow;
        t.all.outflow += total.outflow;
    }
    Ok(t)
}

/// Clientes que recuerda la caché de totales, a lo más.
const CLIENTES_EN_CACHE: usize = 10_000;

/// Los totales de la actividad de cada cliente hasta un movimiento del ledger.
///
/// El ledger no cambia ni inserta hacia atrás (la secuencia se asigna bajo el
/// candado de su cabeza, hasta el COMMIT): lo sumado hasta una secuencia vale para
/// siempre, y cada lectura suma solo lo que llegó después. La primera de cada
/// proceso sí recorre todo el historial; guardarlos con el ledger necesita una
/// migración. En memoria y por proceso: si se pierde, se vuelve a sumar.
#[derive(Debug, Default)]
pub struct CacheTotales {
    clientes: Mutex<HashMap<Uuid, Acumulado>>,
}

#[derive(Debug, Clone, Default)]
struct Acumulado {
    /// El último movimiento sumado.
    hasta: i64,
    por_categoria: Vec<FilaTotal>,
}

impl CacheTotales {
    fn clientes(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, Acumulado>> {
        self.clientes.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn leer(&self, cliente_id: Uuid) -> Acumulado {
        self.clientes().get(&cliente_id).cloned().unwrap_or_default()
    }

    fn guardar(&self, cliente_id: Uuid, nuevo: Acumulado) {
        let mut clientes = self.clientes();
        if clientes.len() >= CLIENTES_EN_CACHE && !clientes.contains_key(&cliente_id) {
            clientes.clear();
        }
        // Otra petición pudo ver un ledger más nuevo: no se retrocede.
        if clientes.get(&cliente_id).map_or(true, |c| c.hasta < nuevo.hasta) {
            clientes.insert(cliente_id, nuevo);
        }
    }
}

/// Los totales a la fecha de la foto: lo recordado más los movimientos nuevos.
async fn totales_al_dia(tx: &mut Tx, cache: &CacheTotales, cliente_id: Uuid) -> AppResult<Vec<FilaTotal>> {
    let ultima: i64 = sqlx::query_scalar(
        // Un extremo de cada índice (cuenta, secuencia): no recorre el historial.
        "SELECT coalesce(max(greatest( \
                    (SELECT max(t.secuencia) FROM ifpe.transacciones t WHERE t.cuenta_origen_id = c.id), \
                    (SELECT max(t.secuencia) FROM ifpe.transacciones t WHERE t.cuenta_destino_id = c.id))), 0) \
           FROM ifpe.cuentas c WHERE c.cliente_id = $1",
    )
    .bind(cliente_id)
    .fetch_one(&mut **tx)
    .await?;
    let mut acumulado = cache.leer(cliente_id);
    if acumulado.hasta > ultima {
        // La foto es anterior a lo recordado: se suma aparte, sin tocar la caché.
        acumulado = Acumulado::default();
    }
    if acumulado.hasta < ultima {
        let nuevos: Vec<FilaTotal> = sqlx::query_as(
            "SELECT categoria, count(*) AS cuantos, \
                    coalesce(sum(monto) FILTER (WHERE sentido = 'ENTRADA'), 0) AS entradas, \
                    coalesce(sum(monto) FILTER (WHERE sentido = 'SALIDA'), 0) AS salidas \
               FROM ifpe.v_actividad WHERE cliente_id = $1 AND secuencia > $2 GROUP BY categoria",
        )
        .bind(cliente_id)
        .bind(acumulado.hasta)
        .fetch_all(&mut **tx)
        .await?;
        for n in nuevos {
            match acumulado.por_categoria.iter_mut().find(|t| t.categoria == n.categoria) {
                Some(t) => {
                    t.cuantos += n.cuantos;
                    t.entradas += n.entradas;
                    t.salidas += n.salidas;
                }
                None => acumulado.por_categoria.push(n),
            }
        }
        acumulado.hasta = ultima;
        cache.guardar(cliente_id, acumulado.clone());
    }
    Ok(acumulado.por_categoria)
}

/// Una página de la actividad del cliente, de lo más reciente a lo más
/// antiguo, y los totales de toda su actividad, de una sola foto.
pub async fn listar(
    pool: &PgPool,
    cache: &CacheTotales,
    cliente_id: Uuid,
    filtro: Filtro,
    limite: Option<i64>,
    cursor: Option<&str>,
) -> AppResult<Actividad> {
    let limite = limite.unwrap_or(PAGINA);
    if !(1..=MAXIMO_PAGINA).contains(&limite) {
        return Err(AppError::validacion(format!("limit va de 1 a {MAXIMO_PAGINA}")));
    }
    let antes_de = cursor.map(leer_cursor).transpose()?;
    // Una foto: la página y los totales ven el mismo ledger.
    let mut tx = db::begin_lectura_instantanea_cliente(pool, cliente_id).await?;
    let as_of: DateTime<Utc> = sqlx::query_scalar("SELECT now()").fetch_one(&mut *tx).await?;
    let mut filas: Vec<Fila> = sqlx::query_as(
        "SELECT id, secuencia, ocurrida_en, categoria, tipo, sentido, monto, ticker, nombre_activo, cantidad, \
                precio, tipo_orden, orden_id, contraparte, banco, cuenta, spei_id, folio_plazo, plazo_dias, \
                tasa_anual, vence_el, principal, interes, divisa, monto_divisa, tasa_cambio, conversion_id, isr \
           FROM ifpe.v_actividad \
          WHERE cliente_id = $1 AND ($2::text IS NULL OR categoria = $2) \
            AND ($3::bigint IS NULL OR secuencia < $3) \
          ORDER BY secuencia DESC LIMIT $4",
    )
    .bind(cliente_id)
    .bind(filtro.bd())
    .bind(antes_de)
    .bind(limite + 1)
    .fetch_all(&mut *tx)
    .await?;
    let por_categoria = totales_al_dia(&mut tx, cache, cliente_id).await?;
    tx.commit().await?;

    // Uno de más dice si hay otra página.
    let hay_mas = filas.len() as i64 > limite;
    filas.truncate(limite as usize);
    let next_cursor = if hay_mas { filas.last().map(|f| f.secuencia.to_string()) } else { None };
    let entries = filas.into_iter().map(Fila::movimiento).collect::<AppResult<Vec<_>>>()?;
    Ok(Actividad { entries, next_cursor, totals: totales(&por_categoria)?, as_of })
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn d(s: &str) -> Decimal {
        s.parse().unwrap()
    }

    fn fila(categoria: &str, tipo: &str, sentido: &str) -> Fila {
        Fila {
            id: Uuid::nil(),
            secuencia: 7,
            ocurrida_en: DateTime::from_timestamp(1_795_000_000, 0).unwrap(),
            categoria: categoria.into(),
            tipo: tipo.into(),
            sentido: sentido.into(),
            monto: d("1600"),
            ticker: None,
            nombre_activo: None,
            cantidad: None,
            precio: None,
            tipo_orden: None,
            orden_id: None,
            contraparte: None,
            banco: None,
            cuenta: None,
            spei_id: None,
            folio_plazo: None,
            plazo_dias: None,
            tasa_anual: None,
            vence_el: None,
            principal: None,
            interes: None,
            divisa: None,
            monto_divisa: None,
            tasa_cambio: None,
            conversion_id: None,
            isr: None,
        }
    }

    #[test]
    fn el_cursor_es_la_secuencia_y_nada_mas() {
        assert_eq!(leer_cursor("42").unwrap(), 42);
        for malo in ["", "0", "-3", "+4", "04", "4.0", "abc", "9999999999999999999999", " 4"] {
            assert_eq!(leer_cursor(malo).unwrap_err().codigo(), "VALIDACION", "{malo:?}");
        }
    }

    #[test]
    fn los_filtros_y_sus_nombres() {
        let q = |s: &str| serde_json::from_value::<Filtro>(serde_json::json!(s));
        assert_eq!(q("ALL").unwrap(), Filtro::Todo);
        assert_eq!(q("DEPOSITS").unwrap().bd(), Some("DEPOSITOS"));
        assert_eq!(q("WITHDRAWALS").unwrap().bd(), Some("RETIROS"));
        assert_eq!(q("TRADES").unwrap().bd(), Some("OPERACIONES"));
        assert_eq!(q("YIELD").unwrap().bd(), Some("RENDIMIENTO"));
        assert!(q("RETIROS").is_err(), "el nombre interno no entra");
        assert!(q("deposits").is_err());
        assert_eq!(Filtro::default(), Filtro::Todo);
    }

    #[test]
    fn una_compra_limite_con_su_orden_y_sin_campos_de_mas() {
        let mut f = fila("OPERACIONES", "COMPRA", "SALIDA");
        f.ticker = Some("AUG1".into());
        f.nombre_activo = Some("Tokenized gold, 1 g".into());
        f.cantidad = Some(d("0.625"));
        f.precio = Some(d("1600"));
        f.tipo_orden = Some("LIMITE".into());
        f.orden_id = Some(Uuid::nil());
        let v = serde_json::to_value(f.movimiento().unwrap()).unwrap();
        assert_eq!(v["category"], "TRADES");
        assert_eq!(v["kind"], "BUY");
        assert_eq!(v["direction"], "out");
        assert_eq!(v["amount"], "1600.00000000");
        assert_eq!(v["quantity"], "0.62500000");
        assert_eq!(v["order_type"], "limit");
        assert!(v.get("counterparty").is_none() && v.get("contract_folio").is_none(), "{v}");
    }

    #[test]
    fn una_conversion_con_sus_dolares_y_su_tasa() {
        let mut f = fila("OPERACIONES", "CAMBIO_A_USD", "SALIDA");
        f.monto = d("1000");
        f.divisa = Some("USD".into());
        f.monto_divisa = Some(d("54.03"));
        f.tasa_cambio = Some(d("18.50540000"));
        f.conversion_id = Some(Uuid::nil());
        let v = serde_json::to_value(f.movimiento().unwrap()).unwrap();
        assert_eq!(v["category"], "TRADES");
        assert_eq!(v["kind"], "FX_TO_USD");
        assert_eq!(v["direction"], "out");
        assert_eq!(v["amount"], "1000.00000000");
        assert_eq!(v["fx_currency"], "USD");
        assert_eq!(v["fx_amount"], "54.03000000");
        assert_eq!(v["fx_rate"], "18.5054");
        assert!(v.get("ticker").is_none() && v.get("order_id").is_none(), "{v}");
    }

    #[test]
    fn una_compra_de_oro_en_miligramos_y_precio_por_gramo_no_en_divisas() {
        let mut f = fila("OPERACIONES", "CAMBIO_A_ORO", "SALIDA");
        f.monto = d("2361.75");
        f.divisa = Some("XAU".into());
        f.monto_divisa = Some(d("1000"));
        f.tasa_cambio = Some(d("2361.75000000"));
        f.conversion_id = Some(Uuid::nil());
        let v = serde_json::to_value(f.movimiento().unwrap()).unwrap();
        assert_eq!((v["category"].as_str(), v["kind"].as_str()), (Some("TRADES"), Some("GOLD_BUY")));
        assert_eq!(v["amount"], "2361.75000000");
        assert_eq!(v["gold_mg"], "1000.00000000");
        assert_eq!(v["gold_price_per_gram"], "2361.7500");
        assert!(v.get("fx_currency").is_none() && v.get("fx_amount").is_none() && v.get("fx_rate").is_none(), "{v}");
        // Una compra de oro sin su oro, o un oro en una conversión de dólares, no se inventa.
        assert!(fila("OPERACIONES", "CAMBIO_A_ORO", "SALIDA").movimiento().is_err());
        let mut mal = fila("OPERACIONES", "CAMBIO_A_USD", "SALIDA");
        mal.divisa = Some("XAU".into());
        assert!(mal.movimiento().is_err());
    }

    #[test]
    fn cada_tipo_de_la_vista_y_ninguno_inventado() {
        for (c, t, s, cat, clase) in [
            ("DEPOSITOS", "DEPOSITO", "ENTRADA", "DEPOSITS", "DEPOSIT"),
            ("DEPOSITOS", "TRANSFERENCIA_RECIBIDA", "ENTRADA", "DEPOSITS", "TRANSFER_IN"),
            ("RETIROS", "RETIRO", "SALIDA", "WITHDRAWALS", "WITHDRAWAL"),
            ("RETIROS", "PAGO", "SALIDA", "WITHDRAWALS", "PAYMENT"),
            ("RETIROS", "RETIRO_DEVUELTO", "ENTRADA", "WITHDRAWALS", "WITHDRAWAL_RETURNED"),
            ("RETIROS", "TRANSFERENCIA_ENVIADA", "SALIDA", "WITHDRAWALS", "TRANSFER_OUT"),
            ("OPERACIONES", "VENTA", "ENTRADA", "TRADES", "SELL"),
            ("RENDIMIENTO", "INVERSION_PLAZO", "SALIDA", "YIELD", "FIXED_TERM_INVESTMENT"),
            ("RENDIMIENTO", "VENCIMIENTO_PLAZO", "ENTRADA", "YIELD", "FIXED_TERM_MATURITY"),
            ("OPERACIONES", "CAMBIO_A_USD", "SALIDA", "TRADES", "FX_TO_USD"),
            ("OPERACIONES", "CAMBIO_A_MXN", "ENTRADA", "TRADES", "FX_TO_MXN"),
            ("OPERACIONES", "CAMBIO_A_ORO", "SALIDA", "TRADES", "GOLD_BUY"),
            ("OPERACIONES", "CAMBIO_DE_ORO", "ENTRADA", "TRADES", "GOLD_SELL"),
        ] {
            let mut f = fila(c, t, s);
            if t.ends_with("_ORO") {
                f.divisa = Some("XAU".into());
            }
            let v = serde_json::to_value(f.movimiento().unwrap()).unwrap();
            assert_eq!((v["category"].as_str(), v["kind"].as_str()), (Some(cat), Some(clase)), "{t}");
        }
        assert!(fila("RETENCIONES", "RETENCION", "SALIDA").movimiento().is_err());
        assert!(fila("DEPOSITOS", "RETENCION", "ENTRADA").movimiento().is_err());
        assert!(fila("DEPOSITOS", "DEPOSITO", "INTERNO").movimiento().is_err());
        let mut plan = fila("OPERACIONES", "COMPRA", "SALIDA");
        plan.tipo_orden = Some("PLAN".into());
        assert_eq!(serde_json::to_value(plan.movimiento().unwrap()).unwrap()["order_type"], "savings_plan");
        let mut rara = fila("OPERACIONES", "COMPRA", "SALIDA");
        rara.tipo_orden = Some("ICEBERG".into());
        assert!(rara.movimiento().is_err());
    }

    #[test]
    fn los_totales_suman_por_categoria_y_en_total() {
        let t = totales(&[
            FilaTotal { categoria: "DEPOSITOS".into(), cuantos: 2, entradas: d("21500"), salidas: d("0") },
            FilaTotal { categoria: "OPERACIONES".into(), cuantos: 4, entradas: d("800"), salidas: d("3100") },
            FilaTotal { categoria: "RENDIMIENTO".into(), cuantos: 2, entradas: d("5033.33"), salidas: d("5000") },
        ])
        .unwrap();
        assert_eq!(t.all.count, 8);
        assert_eq!(t.all.inflow, d("27333.33"));
        assert_eq!(t.all.outflow, d("8100"));
        assert_eq!(t.withdrawals, Total::default());
        let v = serde_json::to_value(t).unwrap();
        assert_eq!(v["yield"]["inflow"], "5033.33000000");
        assert_eq!(v["deposits"]["count"], 2);
        assert!(
            totales(&[FilaTotal { categoria: "OTRA".into(), cuantos: 1, entradas: d("1"), salidas: d("0") }]).is_err()
        );
    }

    #[test]
    fn ninguna_palabra_que_delate_la_prevencion_de_lavado() {
        const PROHIBIDAS: [&str; 16] = [
            "aml",
            "pld",
            "alert",
            "uif",
            "suspicious",
            "sospech",
            "congel",
            "frozen",
            "freez",
            "preventiv",
            "investig",
            "riesgo",
            "risk",
            "retenid",
            "hold",
            "restrict",
        ];
        let mut textos = Vec::new();
        for c in [Categoria::Depositos, Categoria::Retiros, Categoria::Operaciones, Categoria::Rendimiento] {
            textos.push(serde_json::to_string(&c).unwrap());
        }
        for k in [
            Clase::Deposito,
            Clase::TransferenciaRecibida,
            Clase::Retiro,
            Clase::Pago,
            Clase::RetiroDevuelto,
            Clase::TransferenciaEnviada,
            Clase::Compra,
            Clase::Venta,
            Clase::InversionPlazo,
            Clase::VencimientoPlazo,
            Clase::CambioAUsd,
            Clase::CambioAMxn,
        ] {
            textos.push(serde_json::to_string(&k).unwrap());
        }
        for o in [TipoOrden::Mercado, TipoOrden::Limite, TipoOrden::Stop, TipoOrden::Plan] {
            textos.push(serde_json::to_string(&o).unwrap());
        }
        textos.push(serde_json::to_string(&Totales::default()).unwrap());
        textos.push(serde_json::to_string(&fila("DEPOSITOS", "DEPOSITO", "ENTRADA").movimiento().unwrap()).unwrap());
        for texto in textos {
            let minusculas = texto.to_ascii_lowercase();
            for palabra in PROHIBIDAS {
                assert!(!minusculas.contains(palabra), "{texto} dice «{palabra}»");
            }
        }
    }
}
