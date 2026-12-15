//! Esquema `ifpe`: bóveda a la vista con reserva del 100%.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use super::EstadoCuenta;

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct CuentaIfpe {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub tipo_entidad: String,
    pub clabe: String,
    pub moneda: String,
    pub saldo_disponible: Decimal,
    pub saldo_bloqueado: Decimal,
    /// Efectivo comprometido en compras límite y stop pendientes (migración
    /// 0015): del cliente y en custodia, pero no disponible.
    pub saldo_comprometido: Decimal,
    pub estado: EstadoCuenta,
    pub creado_en: DateTime<Utc>,
    pub actualizado_en: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ReservaCustodia {
    pub id: Uuid,
    pub institucion: String,
    pub tipo: String,
    pub numero_cuenta: String,
    pub moneda: String,
    pub saldo: Decimal,
    pub activa: bool,
    pub creado_en: DateTime<Utc>,
    pub actualizado_en: DateTime<Utc>,
}

/// Fila única `ifpe.estado_reserva`, mantenida por triggers.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct EstadoReserva {
    pub pasivo_clientes: Decimal,
    pub activo_reserva: Decimal,
    pub coeficiente_reserva: Decimal,
    pub actualizado_en: DateTime<Utc>,
}

/// Fila única `ifpe.ledger_cabeza` / `sofom.ledger_cabeza`.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct LedgerCabeza {
    pub ultima_secuencia: i64,
    pub ultimo_hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text")]
pub enum TipoTxIfpe {
    #[sqlx(rename = "DEPOSITO")]
    #[serde(rename = "DEPOSITO")]
    Deposito,
    #[sqlx(rename = "RETIRO")]
    #[serde(rename = "RETIRO")]
    Retiro,
    #[sqlx(rename = "TRANSFERENCIA")]
    #[serde(rename = "TRANSFERENCIA")]
    Transferencia,
    #[sqlx(rename = "TRASPASO_A_SOFOM")]
    #[serde(rename = "TRASPASO_A_SOFOM")]
    TraspasoASofom,
    #[sqlx(rename = "RETORNO_DE_SOFOM")]
    #[serde(rename = "RETORNO_DE_SOFOM")]
    RetornoDeSofom,
    #[sqlx(rename = "RETENCION")]
    #[serde(rename = "RETENCION")]
    Retencion,
    #[sqlx(rename = "LIBERACION_RETENCION")]
    #[serde(rename = "LIBERACION_RETENCION")]
    LiberacionRetencion,
    /// Compra de valores: el efectivo sale de la bóveda y de la custodia a
    /// liquidar la compra (migración 0013). Su orden está en `mercado.ordenes`.
    #[sqlx(rename = "COMPRA_MERCADO")]
    #[serde(rename = "COMPRA_MERCADO")]
    CompraMercado,
    /// Venta de valores: el importe regresa a la bóveda y a la custodia.
    #[sqlx(rename = "VENTA_MERCADO")]
    #[serde(rename = "VENTA_MERCADO")]
    VentaMercado,
    /// Una compra límite o stop compromete su efectivo: de disponible a
    /// comprometido, dentro de la cuenta y sin tocar la reserva (migración
    /// 0015). Su orden está en `mercado.ordenes_pendientes`.
    #[sqlx(rename = "COMPROMISO_ORDEN")]
    #[serde(rename = "COMPROMISO_ORDEN")]
    CompromisoOrden,
    /// La orden se cerró (ejecutada, cancelada o rechazada): el efectivo
    /// comprometido regresa al disponible.
    #[sqlx(rename = "LIBERACION_ORDEN")]
    #[serde(rename = "LIBERACION_ORDEN")]
    LiberacionOrden,
    /// El cliente compra dólares: el efectivo sale de la bóveda y de la
    /// reserva en pesos (migración 0030). Su conversión está en
    /// `ifpe.conversiones_divisas` y los dólares en `ifpe.transacciones_divisas`.
    #[sqlx(rename = "COMPRA_DIVISAS")]
    #[serde(rename = "COMPRA_DIVISAS")]
    CompraDivisas,
    /// El cliente vende dólares: los pesos entran a la bóveda y a la reserva.
    #[sqlx(rename = "VENTA_DIVISAS")]
    #[serde(rename = "VENTA_DIVISAS")]
    VentaDivisas,
    /// El cliente compra oro: el efectivo sale de la bóveda y de la reserva
    /// en pesos (migración 0036). Su conversión está en `ifpe.conversiones_oro`
    /// y el oro en `ifpe.transacciones_oro`.
    #[sqlx(rename = "COMPRA_ORO")]
    #[serde(rename = "COMPRA_ORO")]
    CompraOro,
    /// El cliente vende oro (o lo vende para pagar por SPEI): los pesos entran
    /// a la bóveda y a la reserva.
    #[sqlx(rename = "VENTA_ORO")]
    #[serde(rename = "VENTA_ORO")]
    VentaOro,
}

impl TipoTxIfpe {
    pub const fn as_str(self) -> &'static str {
        match self {
            TipoTxIfpe::Deposito => "DEPOSITO",
            TipoTxIfpe::Retiro => "RETIRO",
            TipoTxIfpe::Transferencia => "TRANSFERENCIA",
            TipoTxIfpe::TraspasoASofom => "TRASPASO_A_SOFOM",
            TipoTxIfpe::RetornoDeSofom => "RETORNO_DE_SOFOM",
            TipoTxIfpe::Retencion => "RETENCION",
            TipoTxIfpe::LiberacionRetencion => "LIBERACION_RETENCION",
            TipoTxIfpe::CompraMercado => "COMPRA_MERCADO",
            TipoTxIfpe::VentaMercado => "VENTA_MERCADO",
            TipoTxIfpe::CompromisoOrden => "COMPROMISO_ORDEN",
            TipoTxIfpe::LiberacionOrden => "LIBERACION_ORDEN",
            TipoTxIfpe::CompraDivisas => "COMPRA_DIVISAS",
            TipoTxIfpe::VentaDivisas => "VENTA_DIVISAS",
            TipoTxIfpe::CompraOro => "COMPRA_ORO",
            TipoTxIfpe::VentaOro => "VENTA_ORO",
        }
    }
}

/// Movimiento del ledger IFPE (inmutable, encadenado por `tx_hash`).
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct TransaccionIfpe {
    pub id: Uuid,
    pub secuencia: i64,
    pub tipo: TipoTxIfpe,
    pub cuenta_origen_id: Option<Uuid>,
    pub cuenta_destino_id: Option<Uuid>,
    pub reserva_id: Option<Uuid>,
    pub monto: Decimal,
    pub moneda: String,
    pub concepto: Option<String>,
    pub referencia_externa: Option<String>,
    pub clave_idempotencia: String,
    pub ref_movimiento_espejo: Option<Uuid>,
    pub hash_anterior: String,
    pub tx_hash: String,
    pub creado_en: DateTime<Utc>,
}

/// Movimiento del ledger en dólares (migración 0030): inmutable, encadenado
/// por `tx_hash` (`SC-FX-v1`), siempre con su conversión.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct TransaccionDivisas {
    pub id: Uuid,
    pub secuencia: i64,
    /// COMPRA_DIVISAS (abono a la cuenta y a la custodia) o VENTA_DIVISAS (cargo).
    pub tipo: String,
    pub cuenta_divisas_id: Uuid,
    pub reserva_id: Uuid,
    pub moneda: String,
    pub monto: Decimal,
    pub conversion_id: Uuid,
    pub clave_idempotencia: String,
    pub hash_anterior: String,
    pub tx_hash: String,
    pub creado_en: DateTime<Utc>,
}

/// Movimiento del ledger del oro (migración 0036): inmutable, encadenado por
/// `tx_hash` (`SC-ORO-v1`), en miligramos de oro fino al µg.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct TransaccionOro {
    pub id: Uuid,
    pub secuencia: i64,
    /// DEPOSITO_ORO, RETIRO_ORO, TRANSFERENCIA_ORO, COMPRA_ORO, VENTA_ORO o
    /// COMISION_CUSTODIA_AUC.
    pub tipo: String,
    pub cuenta_origen_id: Option<Uuid>,
    pub cuenta_destino_id: Option<Uuid>,
    pub reserva_oro_id: Option<Uuid>,
    pub monto_mg: Decimal,
    /// La conversión, la transferencia o el cobro que lo explica (los
    /// movimientos físicos no tienen).
    pub referencia_id: Option<Uuid>,
    pub clave_idempotencia: String,
    pub hash_anterior: String,
    pub tx_hash: String,
    pub creado_en: DateTime<Utc>,
}

/// Corte publicado de Proof of Reserve.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct CorteReserva {
    pub id: Uuid,
    pub merkle_root: String,
    pub num_hojas: i32,
    pub total_pasivo: Decimal,
    pub total_reserva: Decimal,
    pub secuencia_ledger: i64,
    pub hash_ledger: String,
    pub algoritmo: String,
    pub creado_en: DateTime<Utc>,
    /// Ancla del ledger del mercado (0018): su cabeza en la foto del corte.
    /// `None` en los cortes anteriores.
    pub secuencia_mercado: Option<i64>,
    pub hash_mercado: Option<String>,
    /// Árbol de posiciones de cada activo con posiciones abiertas (0018), por
    /// ticker. No es una columna: lo llena `reserva` al leer el corte. Vacío
    /// en los cortes anteriores.
    #[sqlx(skip)]
    pub activos: Vec<ActivoCorte>,
    /// Árbol de cada divisa (0030): hoy, el de los dólares, con su custodia y
    /// el ancla de su ledger. Lo llena `reserva` al leer el corte. Vacío en los
    /// cortes anteriores (y en los de antes del primer movimiento en dólares).
    #[sqlx(skip)]
    pub divisas: Vec<DivisaCorte>,
    /// Árbol del oro asignado (0036), con la reserva en fideicomiso, el
    /// inventario de lingotes en custodia y el ancla del ledger del oro. Lo
    /// llena `reserva` al leer el corte. `None` en los cortes anteriores.
    #[sqlx(skip)]
    pub oro: Option<OroCorte>,
}

/// El árbol del oro de un corte (0036): los miligramos que la IFPE debe a sus
/// clientes, la reserva en fideicomiso que los respalda (la base de datos
/// exige que sean iguales), los lingotes en custodia que respaldan esa reserva
/// (su número, su peso fino y el hash de su inventario) y el ancla del ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, FromRow)]
pub struct OroCorte {
    /// "XAU".
    pub metal: String,
    pub merkle_root: String,
    pub num_hojas: i32,
    pub total_pasivo_mg: Decimal,
    pub total_reserva_mg: Decimal,
    pub num_lingotes: i32,
    pub total_lingotes_mg: Decimal,
    /// SHA-256 de la lista publicada de lingotes (`SC-POR-v1:lingotes`).
    pub hash_inventario: String,
    pub secuencia_ledger: i64,
    pub hash_ledger: String,
}

/// Hoja del árbol del oro (0036): la bóveda MXN del cliente, su saldo en mg y su sal.
#[derive(Debug, Clone, FromRow)]
pub struct HojaOroCorte {
    pub corte_id: Uuid,
    pub indice: i32,
    pub cuenta_id: Uuid,
    pub saldo_mg: Decimal,
    pub sal: String,
    pub hoja_hash: String,
}

/// Un lingote en custodia en la foto de un corte (0036), en el orden canónico
/// del inventario. Sin su ubicación dentro de la bóveda.
#[derive(Debug, Clone, FromRow)]
pub struct LingoteCorte {
    pub indice: i32,
    pub lingote_id: Uuid,
    pub reserva_oro_id: Uuid,
    pub institucion_fiduciaria: String,
    pub folio_fideicomiso: String,
    pub refinador: String,
    pub numero_serie: String,
    pub ley: Decimal,
    pub peso_fino_mg: Decimal,
    pub es_demostracion: bool,
}

/// Raíz del árbol de posiciones de un activo en un corte (0018).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, FromRow)]
pub struct ActivoCorte {
    pub ticker: String,
    pub merkle_root: String,
    pub num_hojas: i32,
    /// Unidades del activo que el mercado debe a sus clientes.
    pub total_cantidad: Decimal,
}

/// Raíz del árbol de una divisa en un corte (0030), con su custodia y el
/// ancla de su ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, FromRow)]
pub struct DivisaCorte {
    pub moneda: String,
    pub merkle_root: String,
    pub num_hojas: i32,
    /// Lo que la IFPE debe en esa moneda a sus clientes.
    pub total_pasivo: Decimal,
    /// La custodia en esa moneda (la base de datos exige que sea igual).
    pub total_reserva: Decimal,
    pub secuencia_ledger: i64,
    pub hash_ledger: String,
}

/// Hoja del árbol de una divisa (0030): la bóveda MXN del cliente, su saldo en
/// esa moneda y su sal.
#[derive(Debug, Clone, FromRow)]
pub struct HojaDivisaCorte {
    pub corte_id: Uuid,
    pub moneda: String,
    pub indice: i32,
    pub cuenta_id: Uuid,
    pub saldo: Decimal,
    pub sal: String,
    pub hoja_hash: String,
}

/// Hoja de un corte (cuenta + saldo + sal).
#[derive(Debug, Clone, FromRow)]
pub struct HojaCorte {
    pub corte_id: Uuid,
    pub indice: i32,
    pub cuenta_id: Uuid,
    pub saldo_total: Decimal,
    pub sal: String,
    pub hoja_hash: String,
    /// Desglose del saldo en el corte (0018, fuera del hash); `None` antes.
    pub saldo_disponible: Option<Decimal>,
    pub saldo_bloqueado: Option<Decimal>,
    pub saldo_comprometido: Option<Decimal>,
}

/// Hoja de un árbol de posiciones (0018): cuenta, cantidad del activo y sal.
#[derive(Debug, Clone, FromRow)]
pub struct HojaPosicionCorte {
    pub corte_id: Uuid,
    pub ticker: String,
    pub indice: i32,
    pub cuenta_id: Uuid,
    pub cantidad: Decimal,
    pub sal: String,
    pub hoja_hash: String,
}
