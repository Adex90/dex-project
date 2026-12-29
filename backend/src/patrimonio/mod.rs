//! Patrimonio: las cuentas vinculadas del cliente (la lista blanca de
//! retiros, migración 0016) y el retiro de su efectivo a una de ellas.
//!
//! - **Retiro**: un SPEI a cuenta propia del motor de [`crate::spei::outbound`].
//!   El disponible y la reserva bajan al instante con un RETIRO del ledger y la
//!   orden queda PENDIENTE: para el cliente, «en proceso» hasta que la red SPEI
//!   (STP/Banxico) la liquida, o se le reembolsa si el banco la rechaza o la
//!   devuelve. Solo cuenta `saldo_disponible`: el efectivo comprometido en
//!   órdenes límite y stop (0015) no se retira. El cambio de saldo sube la
//!   versión de la bóveda (`seq`, 0012) y el WebSocket lo avisa.
//! - **Lista blanca**: el destino es una cuenta vinculada activa a nombre del
//!   cliente. El motor lo exige en todo retiro a cuenta propia (también en
//!   `/ifpe/retiros`), después de PLD; la base de datos, en toda orden ligada
//!   a una cuenta vinculada.
//! - **Vinculación** ([`verificacion`], migración 0034): el cliente vincula
//!   una CLABE a su nombre con un centavo SPEI desde la cuenta operativa y el
//!   titular que informa su banco en el CEP de Banxico; la da de baja con
//!   Step-Up. Fuera de `MODO_DEMO`, es la única forma de vincular una cuenta.
//! - **Demostración**: con `MODO_DEMO`, un cliente que puede operar y nunca
//!   tuvo cuentas vinculadas recibe una al consultarlas: BBVA México, a su
//!   nombre, con una CLABE válida que termina en 1234.
//! - **Rastreador SPEI y aclaraciones** (roadmap 17, migración 0025): cada
//!   SPEI del cliente con su liquidación y los datos de su CEP
//!   ([`transferencias`]), y las aclaraciones que abre sobre ellos
//!   ([`aclaraciones`]).

pub mod aclaraciones;
pub mod actividad;
pub mod deposito_faltante;
pub mod documentos;
pub mod impuestos;
pub mod modelos;
pub mod notas;
pub mod pdf;
pub mod reclamos;
pub mod transferencias;
pub mod verificacion;
pub mod vinculadas;

use rust_decimal::Decimal;
use sqlx::PgPool;
use uuid::Uuid;

use self::modelos::{CuentasVinculadas, EstadoRetiro, ReciboRetiro, VistaRetiro};
use crate::{
    config::Config,
    error::AppResult,
    spei::{
        outbound::{self, SolicitudSpei, SpeiOutbound},
        pasarela::Pasarela,
    },
};

/// Concepto SPEI de un retiro (el juego de caracteres de SPEI).
pub const CONCEPTO_RETIRO: &str = "RETIRO A CUENTA PROPIA";

/// Las cuentas vinculadas activas del cliente, sus verificaciones en curso o
/// recientes y sus máximos (`LinkedAccounts`). Con `MODO_DEMO`, antes vincula
/// la de demostración si nunca tuvo ninguna.
pub async fn cuentas_vinculadas(
    pool: &PgPool,
    config: &Config,
    pasarela: &dyn Pasarela,
    cliente_id: Uuid,
) -> AppResult<CuentasVinculadas> {
    // La de demostración la crea la propia empresa (o el cliente) al consultar
    // sus cuentas; quien actúa por una empresa solo lee (0037).
    if config.modo_demo && crate::db::actuacion().is_none() {
        vinculadas::asegurar_demo(pool, cliente_id).await?;
    }
    let cuentas = vinculadas::activas(pool, cliente_id).await?;
    let (verificaciones, limites) = verificacion::del_cliente(pool, cliente_id).await?;
    Ok(CuentasVinculadas {
        // Fuera de MODO_DEMO, una cuenta de demostración que quedó activa no
        // recibe retiros (0034): no se ofrece.
        cuentas: cuentas.iter().filter(|c| config.modo_demo || !c.es_demo()).map(vinculadas::vista).collect(),
        verificaciones,
        limites,
        vinculacion_disponible: verificacion::disponible(config, pasarela),
    })
}

/// Un retiro: `monto` del disponible a la cuenta vinculada elegida.
#[derive(Debug, Clone)]
pub struct SolicitudRetiro {
    pub cliente_id: Uuid,
    pub cuenta_vinculada_id: Uuid,
    pub monto: Decimal,
    /// Clave ya acotada al cliente (`cli:<id>:<clave>`).
    pub clave_idempotencia: String,
}

pub struct ResultadoRetiro {
    pub recibo: ReciboRetiro,
    pub idempotente: bool,
}

/// La cuenta vinculada de un retiro y la orden SPEI que lo hace.
pub(crate) async fn orden_de_retiro(
    pool: &PgPool,
    config: &Config,
    s: &SolicitudRetiro,
) -> AppResult<(modelos::CuentaVinculada, SolicitudSpei)> {
    let cuenta = vinculadas::del_cliente(pool, s.cliente_id, s.cuenta_vinculada_id).await?;
    if !config.modo_demo && cuenta.es_demo() {
        // La base de datos también la rechaza (0034).
        return Err(outbound::cuenta_no_vinculada());
    }
    let orden = SolicitudSpei {
        cliente_id: s.cliente_id,
        clabe_destino: cuenta.clabe.trim().to_owned(),
        beneficiario_nombre: None,
        beneficiario_rfc_curp: None,
        monto: s.monto,
        concepto: Some(CONCEPTO_RETIRO.into()),
        referencia_numerica: None,
        clave_idempotencia: s.clave_idempotencia.clone(),
        cuenta_vinculada_id: Some(cuenta.id),
    };
    Ok((cuenta, orden))
}

/// Retira efectivo disponible a una cuenta vinculada. La cuenta se busca
/// entre las del cliente (una ajena o inexistente: 404); el motor SPEI exige
/// que siga activa y a su nombre (`CUENTA_NO_VINCULADA`), el saldo
/// disponible (`SALDO_INSUFICIENTE`) y PLD (`OPERACION_NO_DISPONIBLE`). Una
/// repetición con la misma clave devuelve el mismo retiro en su estado
/// actual.
pub async fn retirar(pool: &PgPool, config: &Config, s: &SolicitudRetiro) -> AppResult<ResultadoRetiro> {
    let (cuenta, orden) = orden_de_retiro(pool, config, s).await?;
    let r = outbound::solicitar(pool, &config.pld, &config.spei, &orden).await?;
    Ok(ResultadoRetiro {
        recibo: ReciboRetiro {
            retiro: VistaRetiro {
                id: r.orden.id,
                estado: estado_retiro(&r.orden),
                monto: r.orden.monto,
                cuenta: vinculadas::vista(&cuenta),
                clave_rastreo: r.orden.clave_rastreo.clone(),
                solicitado_en: r.orden.creado_en,
            },
        },
        idempotente: r.idempotente,
    })
}

/// El estado de la orden como lo ve el cliente.
pub fn estado_retiro(orden: &SpeiOutbound) -> EstadoRetiro {
    match orden.estado.as_str() {
        "LIQUIDADA" => EstadoRetiro::Liquidado,
        "RECHAZADA" | "DEVUELTA" => EstadoRetiro::Devuelto,
        // PENDIENTE y ENVIADA: el dinero viaja por la red SPEI.
        _ => EstadoRetiro::EnProceso,
    }
}
