//! Conversión entre pesos o dólares y oro (`POST /api/v1/ifpe/oro/convertir`),
//! en una sola transacción:
//!
//! 1. la bóveda MXN del cliente `FOR NO KEY UPDATE`: el primer candado del
//!    orden global ([`crate::ledger`]). Todo camino del oro lo toma, así que
//!    el oro del cliente no cambia hasta el COMMIT;
//! 2. idempotencia, ya con el candado: la misma clave devuelve el recibo de su
//!    conversión; una clave usada para otra cosa es 409;
//! 3. reglas: KYC operable; la cotización del oro (y, con dólares, la del
//!    tipo de cambio) es del cliente, vigente y sin usar; el importe que el
//!    cliente vio (`expected_credit`) es exactamente el que resulta
//!    ([`calculo`]); saldo en lo que vende;
//! 4. PLD antes de cualquier escritura: comprar oro saca pesos de la bóveda
//!    (canal COMPRA_ORO, también con los pesos de una venta de dólares);
//!    vender oro por dólares compra dólares con esos pesos (COMPRA_DIVISAS).
//!    Un BLOQUEAR confirma solo la evaluación. Vender oro por pesos no se
//!    evalúa (oro del cliente que regresa a pesos), pero un cliente congelado
//!    no vende: el error constante, sin aviso;
//! 5. la reserva en pesos, la bóveda y su movimiento (COMPRA_ORO o
//!    VENTA_ORO); la cuenta en oro (abierta la primera vez), el fideicomiso y
//!    su movimiento; la conversión. La base de datos la revisa contra la
//!    cotización, encadena el ledger del oro, escribe el lote fiscal y exige
//!    al COMMIT las reservas al 100 % y el respaldo en lingotes; aquí se
//!    recalculan los hashes.
//!
//! Con dólares, los dos tramos van en la misma transacción y cada uno con su
//! rol ([`db::cambiar_rol`]): el de los dólares como `sc_divisas` (una
//! conversión de divisas como las de `POST /wealth/fx/convert`, con la clave
//! `<clave>:fx`, que ninguna clave del cliente puede repetir) y el del oro
//! como `sc_oro`. De dólares a oro, el cambio abona los pesos que la compra
//! de oro saca en seguida; de oro a dólares, la venta de oro abona los pesos
//! que la compra de dólares saca. Los dos diferenciales se muestran.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{
    calculo::{self, Importes},
    clave_reutilizada, mg_api, oro_insuficiente, precio_api, rechazo, CotizacionOro, Motivo, NuevaTxOro, Sentido, Uso,
    MONEDA_ORO,
};
use crate::{
    aml::{self, Canal, Contraparte, Decision, Dictamen, Operacion},
    config::Config,
    db::{self, Rol, Tx},
    dinero,
    divisas::{self, Eslabon, Importe},
    error::{AppError, AppResult},
    ledger::{self, NuevaTxIfpe},
    models::ifpe::{TipoTxIfpe, TransaccionDivisas, TransaccionIfpe, TransaccionOro},
    pld,
};

/// Hacia dónde va el valor. En la API, `MXN_TO_GOLD`, `GOLD_TO_MXN`,
/// `USD_TO_GOLD` y `GOLD_TO_USD`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Direccion {
    #[serde(rename = "MXN_TO_GOLD")]
    MxnAOro,
    #[serde(rename = "GOLD_TO_MXN")]
    OroAMxn,
    #[serde(rename = "USD_TO_GOLD")]
    UsdAOro,
    #[serde(rename = "GOLD_TO_USD")]
    OroAUsd,
}

impl Direccion {
    /// Lo que hace con el oro.
    pub const fn sentido(self) -> Sentido {
        match self {
            Direccion::MxnAOro | Direccion::UsdAOro => Sentido::MxnAOro,
            Direccion::OroAMxn | Direccion::OroAUsd => Sentido::OroAMxn,
        }
    }

    /// Si lleva un tramo en dólares.
    pub const fn con_dolares(self) -> bool {
        matches!(self, Direccion::UsdAOro | Direccion::OroAUsd)
    }
}

#[derive(Debug, Clone, FromRow)]
pub struct ConversionOro {
    pub id: Uuid,
    pub cliente_id: Uuid,
    pub cuenta_ifpe_id: Uuid,
    pub cuenta_oro_id: Uuid,
    pub cotizacion_id: Uuid,
    pub sentido: Sentido,
    pub motivo: Motivo,
    pub precio: Decimal,
    pub precio_medio: Decimal,
    pub diferencial_pb: i32,
    pub monto_mxn: Decimal,
    pub monto_mg: Decimal,
    pub costo_diferencial: Decimal,
    pub tx_ifpe_id: Uuid,
    pub tx_oro_id: Uuid,
    pub clave_idempotencia: String,
    pub creado_en: DateTime<Utc>,
}

// -----------------------------------------------------------------------------
// Contrato JSON (frontend/src/types/gold.ts)
// -----------------------------------------------------------------------------

/// El tramo del oro: a qué precio por gramo, frente a qué media y lo que costó
/// el diferencial.
#[derive(Debug, Clone, Serialize)]
pub struct TramoOro {
    pub quote_id: Uuid,
    /// "buy": el cliente compra oro a la venta; "sell": lo vende a la compra.
    pub side: &'static str,
    pub price_per_gram: Decimal,
    pub mid_per_gram: Decimal,
    pub spread_bps: i32,
    /// Lo pagado frente a la media, en pesos (exacto, el redondeo incluido).
    pub spread_cost_mxn: Decimal,
    pub mxn: Decimal,
    pub mg: Decimal,
}

/// El tramo en dólares de una conversión entre dólares y oro.
#[derive(Debug, Clone, Serialize)]
pub struct TramoDivisas {
    pub conversion_id: Uuid,
    pub quote_id: Uuid,
    pub direction: divisas::Sentido,
    pub rate: Decimal,
    pub mid: Decimal,
    pub spread_bps: i32,
    pub spread_cost_mxn: Decimal,
    pub usd: Decimal,
    pub mxn: Decimal,
}

#[derive(Debug, Clone, Serialize)]
pub struct EslabonesOro {
    /// Los movimientos en pesos, en orden (con dólares, el del cambio y el del oro).
    pub mxn: Vec<Eslabon>,
    pub gold: Eslabon,
    pub usd: Option<Eslabon>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SaldosTrasConversionOro {
    pub mxn_available: Decimal,
    pub gold_mg: Decimal,
    /// Con dólares, los que quedaron.
    pub usd_available: Option<Decimal>,
}

/// `GoldReceipt`: lo que se cargó, lo que se abonó, cada tramo con su precio y
/// su diferencial, sus movimientos y los saldos que quedaron.
#[derive(Debug, Clone, Serialize)]
pub struct ReciboConversionOro {
    #[serde(rename = "conversion_id")]
    pub id: Uuid,
    #[serde(rename = "direction")]
    pub direccion: Direccion,
    #[serde(rename = "debit")]
    pub cargo: Importe,
    #[serde(rename = "credit")]
    pub abono: Importe,
    pub gold: TramoOro,
    pub fx: Option<TramoDivisas>,
    #[serde(rename = "executed_at")]
    pub ejecutada_en: DateTime<Utc>,
    pub ledger: EslabonesOro,
    pub balances: SaldosTrasConversionOro,
}

#[derive(Debug, Clone)]
pub struct ResultadoConversionOro {
    pub recibo: ReciboConversionOro,
    /// `true` si la clave ya existía y se devolvió la conversión original.
    pub idempotente: bool,
}

/// La conversión que pide el cliente.
#[derive(Debug, Clone)]
pub struct SolicitudConversionOro {
    pub cliente_id: Uuid,
    pub cotizacion_id: Uuid,
    /// La cotización del USD/MXN: solo con dólares.
    pub cotizacion_divisas_id: Option<Uuid>,
    pub direccion: Direccion,
    /// Lo que vende: pesos o dólares con centavos, u oro en miligramos al µg.
    pub monto: Decimal,
    /// Lo que vio que iba a recibir.
    pub esperado: Decimal,
    /// Clave ya acotada al cliente (`Usuario::clave`).
    pub clave_idempotencia: String,
}

/// La clave del tramo en dólares: la del cliente con `:fx` (las del cliente no
/// llevan `:` después de su prefijo, así que ninguna la repite).
fn clave_de_divisas(clave: &str) -> String {
    format!("{clave}:fx")
}

fn exigir_esperado(direccion: Direccion, real: Decimal, esperado: Decimal) -> AppResult<()> {
    if real == esperado {
        return Ok(());
    }
    let recibes = match direccion {
        Direccion::MxnAOro | Direccion::UsdAOro => format!("{} mg", mg_api(real)),
        Direccion::OroAMxn => format!("{} MXN", dinero::con_escala(real).round_dp(2)),
        Direccion::OroAUsd => format!("{} USD", dinero::con_escala(real).round_dp(2)),
    };
    Err(AppError::conflicto("ORO_IMPORTE_DISTINTO", format!("a esta cotización recibes {recibes}, no {esperado}")))
}

fn validar(s: &SolicitudConversionOro) -> AppResult<()> {
    match s.direccion.sentido() {
        Sentido::MxnAOro => {
            calculo::centavos(s.monto).map_err(rechazo)?;
            calculo::microgramos(s.esperado).map_err(rechazo)?;
        }
        Sentido::OroAMxn => {
            calculo::microgramos(s.monto).map_err(rechazo)?;
            calculo::centavos(s.esperado).map_err(rechazo)?;
        }
    }
    if s.direccion.con_dolares() != s.cotizacion_divisas_id.is_some() {
        return Err(AppError::validacion(
            "fx_quote_id va con USD_TO_GOLD y GOLD_TO_USD (y solo con ellas): es la cotización del USD/MXN",
        ));
    }
    Ok(())
}

/// Una clave reutilizada debe describir exactamente la misma conversión.
fn exigir_misma(previa: &ConversionOro, fx: Option<&divisas::Conversion>, s: &SolicitudConversionOro) -> AppResult<()> {
    let cargo = match s.direccion {
        Direccion::MxnAOro => Some(previa.monto_mxn),
        Direccion::OroAMxn | Direccion::OroAUsd => Some(previa.monto_mg),
        Direccion::UsdAOro => fx.map(|f| f.monto_usd),
    };
    let sentido_fx = match s.direccion {
        Direccion::UsdAOro => Some(divisas::Sentido::UsdAMxn),
        Direccion::OroAUsd => Some(divisas::Sentido::MxnAUsd),
        Direccion::MxnAOro | Direccion::OroAMxn => None,
    };
    let fx_igual = match (fx, s.cotizacion_divisas_id, sentido_fx) {
        (None, None, None) => true,
        (Some(f), Some(q), Some(sentido)) => f.cotizacion_id == q && f.sentido == sentido,
        _ => false,
    };
    if previa.cliente_id != s.cliente_id
        || previa.cotizacion_id != s.cotizacion_id
        || previa.sentido != s.direccion.sentido()
        || previa.motivo != Motivo::Conversion
        || !fx_igual
        || cargo != Some(s.monto)
    {
        return Err(clave_reutilizada());
    }
    Ok(())
}

// -----------------------------------------------------------------------------
// Convertir
// -----------------------------------------------------------------------------

pub async fn convertir(
    pool: &PgPool,
    config: &Config,
    s: &SolicitudConversionOro,
) -> AppResult<ResultadoConversionOro> {
    // Los dólares son de un módulo prototipo: sin él, ningún tramo en dólares.
    if !config.modulos_prototipo && s.direccion.con_dolares() {
        return Err(AppError::negocio(
            "CONVERSION_CON_DOLARES_NO_DISPONIBLE",
            "la conversión entre oro y dólares no está disponible",
        ));
    }
    validar(s)?;
    db::con_reintentos(|| convertir_tx(pool, config, s)).await
}

async fn convertir_tx(pool: &PgPool, config: &Config, s: &SolicitudConversionOro) -> AppResult<ResultadoConversionOro> {
    let mut tx = db::begin(pool, Rol::Oro).await?;
    let clave = s.clave_idempotencia.as_str();
    let clave_fx = clave_de_divisas(clave);

    // 1. Bóveda MXN del cliente (primer candado).
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, s.cliente_id).await?;
    let cuenta = ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_id).await?;

    // 2. Idempotencia.
    if let Some(previa) = conversion_por_clave(&mut tx, clave).await? {
        db::cambiar_rol(&mut tx, Rol::Divisas).await?;
        let fx = divisas::conversion_por_clave(&mut tx, &clave_fx).await?;
        db::cambiar_rol(&mut tx, Rol::Oro).await?;
        exigir_misma(&previa, fx.as_ref(), s)?;
        let recibo = recibo(&mut tx, s.direccion, &previa, fx.as_ref()).await?;
        tx.commit().await?;
        return Ok(ResultadoConversionOro { recibo, idempotente: true });
    }
    for k in [clave, clave_fx.as_str()] {
        if ledger::buscar_por_clave(&mut tx, k).await?.is_some() || super::tx_oro_por_clave(&mut tx, k).await?.is_some()
        {
            return Err(clave_reutilizada());
        }
    }

    // 3. Reglas: KYC, las cotizaciones y el importe que el cliente vio.
    pld::cargar_perfil(&mut tx, s.cliente_id).await?.exigir_operable()?;
    let cotizacion = super::cotizacion_vigente(&mut tx, config, s.cliente_id, s.cotizacion_id).await?;
    let precios = cotizacion.precios()?;
    let ids = Ids { conversion: Uuid::new_v4(), tx_ifpe: Uuid::new_v4(), tx_oro: Uuid::new_v4() };
    let oro_de = |sentido: Sentido, importes: Importes| Escritura {
        id: ids.conversion,
        tx_ifpe_id: ids.tx_ifpe,
        tx_oro_id: ids.tx_oro,
        cliente_id: s.cliente_id,
        cuenta_ifpe_id: cuenta.id,
        cotizacion: &cotizacion,
        sentido,
        motivo: Motivo::Conversion,
        importes,
        clave,
    };

    let (conversion, conversion_fx) = match s.direccion {
        Direccion::MxnAOro => {
            let oro = calculo::compra(s.monto, &precios).map_err(rechazo)?;
            exigir_esperado(s.direccion, oro.mg, s.esperado)?;
            // Deja pasar el congelamiento preventivo: PLD registra el intento y bloquea.
            ledger::exigir_debitable_salvo_aml(&cuenta)?;
            ledger::exigir_saldo(&cuenta, oro.mxn)?;
            // 4. PLD antes de cualquier escritura.
            let d = evaluar_compra_de_oro(&mut tx, s.cliente_id, oro.mxn, ids.tx_ifpe, clave).await?;
            if d.decision == Decision::Bloquear {
                return aml::confirmar_bloqueo(tx, &d).await;
            }
            // 5. Escritura.
            (escribir(&mut tx, config, oro_de(Sentido::MxnAOro, oro)).await?, None)
        }
        Direccion::OroAMxn => {
            let oro = calculo::venta(s.monto, &precios).map_err(rechazo)?;
            exigir_esperado(s.direccion, oro.mxn, s.esperado)?;
            // Congelado (preventivo u operador) o cerrada: no vende. El
            // preventivo responde el error constante, sin aviso.
            ledger::exigir_debitable(&cuenta)?;
            exigir_oro(&mut tx, s.cliente_id, oro.mg).await?;
            (escribir(&mut tx, config, oro_de(Sentido::OroAMxn, oro)).await?, None)
        }
        Direccion::UsdAOro => {
            let cotizacion_fx_id = s.cotizacion_divisas_id.ok_or_else(|| AppError::validacion("falta fx_quote_id"))?;
            // El tramo en dólares se lee y se escribe con su rol.
            db::cambiar_rol(&mut tx, Rol::Divisas).await?;
            let q_fx = divisas::cotizacion_vigente(&mut tx, config, s.cliente_id, cotizacion_fx_id).await?;
            let fx = divisas::calculo::importes(divisas::Sentido::UsdAMxn, s.monto, &q_fx.tasas())
                .map_err(divisas::rechazo)?;
            ledger::exigir_debitable_salvo_aml(&cuenta)?;
            exigir_dolares(&mut tx, s.cliente_id, fx.usd).await?;
            db::cambiar_rol(&mut tx, Rol::Oro).await?;
            // Con los pesos exactos del cambio se compra el oro.
            let oro = calculo::compra(fx.mxn, &precios).map_err(rechazo)?;
            exigir_esperado(s.direccion, oro.mg, s.esperado)?;
            // 4. PLD: la compra de oro, antes de cualquier escritura.
            let d = evaluar_compra_de_oro(&mut tx, s.cliente_id, oro.mxn, ids.tx_ifpe, clave).await?;
            if d.decision == Decision::Bloquear {
                return aml::confirmar_bloqueo(tx, &d).await;
            }
            // 5. Dólares a pesos (sc_divisas) y pesos a oro (sc_oro).
            db::cambiar_rol(&mut tx, Rol::Divisas).await?;
            let conversion_fx = divisas::escribir(
                &mut tx,
                divisas::Escritura {
                    id: Uuid::new_v4(),
                    tx_ifpe_id: Uuid::new_v4(),
                    cliente_id: s.cliente_id,
                    cuenta_ifpe_id: cuenta.id,
                    cotizacion: &q_fx,
                    sentido: divisas::Sentido::UsdAMxn,
                    importes: fx,
                    clave: &clave_fx,
                },
            )
            .await?;
            db::cambiar_rol(&mut tx, Rol::Oro).await?;
            (escribir(&mut tx, config, oro_de(Sentido::MxnAOro, oro)).await?, Some(conversion_fx))
        }
        Direccion::OroAUsd => {
            let cotizacion_fx_id = s.cotizacion_divisas_id.ok_or_else(|| AppError::validacion("falta fx_quote_id"))?;
            let oro = calculo::venta(s.monto, &precios).map_err(rechazo)?;
            // Comprar dólares es una salida que PLD evalúa: deja pasar el
            // congelamiento preventivo para que registre el intento y bloquee.
            ledger::exigir_debitable_salvo_aml(&cuenta)?;
            exigir_oro(&mut tx, s.cliente_id, oro.mg).await?;
            db::cambiar_rol(&mut tx, Rol::Divisas).await?;
            let q_fx = divisas::cotizacion_vigente(&mut tx, config, s.cliente_id, cotizacion_fx_id).await?;
            // Los pesos exactos de la venta de oro compran los dólares.
            let fx = divisas::calculo::importes(divisas::Sentido::MxnAUsd, oro.mxn, &q_fx.tasas())
                .map_err(divisas::rechazo)?;
            exigir_esperado(s.direccion, fx.usd, s.esperado)?;
            let (conversion_fx_id, tx_ifpe_fx) = (Uuid::new_v4(), Uuid::new_v4());
            // 4. PLD: la compra de dólares (como sc_divisas), antes de cualquier escritura.
            let d = evaluar_compra_de_dolares(&mut tx, s.cliente_id, fx.mxn, tx_ifpe_fx, &clave_fx).await?;
            if d.decision == Decision::Bloquear {
                return aml::confirmar_bloqueo(tx, &d).await;
            }
            // 5. Candados en el orden global: la reserva en pesos y los dólares
            // antes que el oro. Luego oro a pesos (sc_oro) y pesos a dólares (sc_divisas).
            ledger::bloquear_reserva(&mut tx).await?;
            divisas::bloquear_dolares(&mut tx, s.cliente_id, cuenta.id).await?;
            db::cambiar_rol(&mut tx, Rol::Oro).await?;
            let conversion = escribir(&mut tx, config, oro_de(Sentido::OroAMxn, oro)).await?;
            db::cambiar_rol(&mut tx, Rol::Divisas).await?;
            let conversion_fx = divisas::escribir(
                &mut tx,
                divisas::Escritura {
                    id: conversion_fx_id,
                    tx_ifpe_id: tx_ifpe_fx,
                    cliente_id: s.cliente_id,
                    cuenta_ifpe_id: cuenta.id,
                    cotizacion: &q_fx,
                    sentido: divisas::Sentido::MxnAUsd,
                    importes: fx,
                    clave: &clave_fx,
                },
            )
            .await?;
            db::cambiar_rol(&mut tx, Rol::Oro).await?;
            (conversion, Some(conversion_fx))
        }
    };

    let recibo = recibo(&mut tx, s.direccion, &conversion, conversion_fx.as_ref()).await?;
    tx.commit().await?;
    tracing::info!(conversion = %conversion.id, direccion = ?s.direccion, "conversión de oro ejecutada");
    Ok(ResultadoConversionOro { recibo, idempotente: false })
}

#[derive(Clone, Copy)]
struct Ids {
    conversion: Uuid,
    tx_ifpe: Uuid,
    tx_oro: Uuid,
}

/// Que el cliente tenga el oro que vende (su bóveda MXN ya está bloqueada).
pub(crate) async fn exigir_oro(tx: &mut Tx, cliente_id: Uuid, mg: Decimal) -> AppResult<()> {
    let saldo = super::saldo_oro(tx, cliente_id).await?;
    if saldo < mg {
        return Err(oro_insuficiente(saldo));
    }
    Ok(())
}

/// Que el cliente tenga los dólares que vende (rol `sc_divisas`).
async fn exigir_dolares(tx: &mut Tx, cliente_id: Uuid, usd: Decimal) -> AppResult<()> {
    let dolares: Option<Decimal> = sqlx::query_scalar(
        "SELECT saldo_disponible FROM ifpe.cuentas_divisas WHERE cliente_id = $1 AND moneda = 'USD'",
    )
    .bind(cliente_id)
    .fetch_optional(&mut **tx)
    .await?;
    let dolares = dolares.unwrap_or_default();
    if dolares < usd {
        return Err(AppError::negocio(
            "SALDO_INSUFICIENTE",
            format!("saldo en dólares insuficiente: tienes {}", dinero::con_escala(dolares)),
        ));
    }
    Ok(())
}

/// PLD de una compra de oro: los pesos salen de la bóveda (rol `sc_oro`).
async fn evaluar_compra_de_oro(
    tx: &mut Tx,
    cliente_id: Uuid,
    mxn: Decimal,
    tx_ifpe_id: Uuid,
    clave: &str,
) -> AppResult<Dictamen> {
    aml::evaluar(
        tx,
        &Operacion {
            cliente_id,
            canal: Canal::CompraOro,
            monto: mxn,
            transaccion_id: tx_ifpe_id,
            clave,
            contraparte: Contraparte::default(),
        },
    )
    .await
}

/// PLD de la compra de dólares con los pesos de una venta de oro (rol `sc_divisas`).
async fn evaluar_compra_de_dolares(
    tx: &mut Tx,
    cliente_id: Uuid,
    mxn: Decimal,
    tx_ifpe_id: Uuid,
    clave: &str,
) -> AppResult<Dictamen> {
    aml::evaluar(
        tx,
        &Operacion {
            cliente_id,
            canal: Canal::CompraDivisas,
            monto: mxn,
            transaccion_id: tx_ifpe_id,
            clave,
            contraparte: Contraparte::default(),
        },
    )
    .await
}

/// Lo que escribe una conversión de oro ya decidida (PLD incluido). La
/// escriben [`convertir`] y el pago SPEI con oro.
pub(crate) struct Escritura<'a> {
    pub id: Uuid,
    pub tx_ifpe_id: Uuid,
    pub tx_oro_id: Uuid,
    pub cliente_id: Uuid,
    pub cuenta_ifpe_id: Uuid,
    pub cotizacion: &'a CotizacionOro,
    pub sentido: Sentido,
    pub motivo: Motivo,
    pub importes: Importes,
    pub clave: &'a str,
}

pub(crate) async fn escribir(tx: &mut Tx, config: &Config, e: Escritura<'_>) -> AppResult<ConversionOro> {
    let compra = e.sentido == Sentido::MxnAOro;
    let (mxn, mg) = (e.importes.mxn, e.importes.mg);

    // Pesos: la reserva en custodia (3 del orden global), la bóveda y su movimiento.
    let reserva = ledger::bloquear_reserva(tx).await?;
    let signo_mxn = if compra { -mxn } else { mxn };
    sqlx::query("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + $1 WHERE id = $2")
        .bind(signo_mxn)
        .bind(e.cuenta_ifpe_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE ifpe.reserva_custodia SET saldo = saldo + $1 WHERE id = $2")
        .bind(signo_mxn)
        .bind(reserva.id)
        .execute(&mut **tx)
        .await?;
    let concepto = match (compra, e.motivo) {
        (true, _) => "Compra de oro",
        (false, Motivo::Conversion) => "Venta de oro",
        (false, Motivo::PagoSpei) => "Venta de oro para pago SPEI",
    };
    ledger::insertar_tx_ifpe(
        tx,
        NuevaTxIfpe {
            id: e.tx_ifpe_id,
            tipo: if compra { TipoTxIfpe::CompraOro } else { TipoTxIfpe::VentaOro },
            origen: compra.then_some(e.cuenta_ifpe_id),
            destino: (!compra).then_some(e.cuenta_ifpe_id),
            reserva: Some(reserva.id),
            monto: mxn,
            concepto: Some(concepto),
            referencia_externa: None,
            clave: e.clave,
            espejo: Some(e.id),
        },
    )
    .await?;

    // Oro: la cuenta del cliente (abierta la primera vez), el fideicomiso y su movimiento.
    let cuenta_oro = super::abrir_cuenta(tx, e.cliente_id, e.cuenta_ifpe_id).await?;
    super::bloquear_cuenta(tx, cuenta_oro).await?;
    let reserva_oro = super::fideicomiso(tx, config, if compra { Uso::Abonar } else { Uso::Cargar }, mg).await?;
    let signo_mg = if compra { mg } else { -mg };
    super::mover_saldo(tx, cuenta_oro, signo_mg).await?;
    super::mover_reserva(tx, reserva_oro, signo_mg).await?;
    super::insertar_tx_oro(
        tx,
        NuevaTxOro {
            id: e.tx_oro_id,
            tipo: if compra { "COMPRA_ORO" } else { "VENTA_ORO" },
            origen: (!compra).then_some(cuenta_oro),
            destino: compra.then_some(cuenta_oro),
            reserva: Some(reserva_oro),
            monto_mg: mg,
            referencia: e.id,
            clave: e.clave,
        },
    )
    .await?;

    // La conversión: la base de datos la revisa contra la cotización y sus dos
    // movimientos, y escribe su lote fiscal (costo promedio).
    let q = e.cotizacion;
    Ok(sqlx::query_as(
        "INSERT INTO ifpe.conversiones_oro \
         (id, cliente_id, cuenta_ifpe_id, cuenta_oro_id, cotizacion_id, sentido, motivo, precio, precio_medio, \
          diferencial_pb, monto_mxn, monto_mg, costo_diferencial, tx_ifpe_id, tx_oro_id, clave_idempotencia) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *",
    )
    .bind(e.id)
    .bind(e.cliente_id)
    .bind(e.cuenta_ifpe_id)
    .bind(cuenta_oro)
    .bind(q.id)
    .bind(e.sentido)
    .bind(e.motivo)
    .bind(e.importes.precio)
    .bind(q.precio_medio)
    .bind(q.diferencial_pb)
    .bind(mxn)
    .bind(mg)
    .bind(e.importes.costo_diferencial)
    .bind(e.tx_ifpe_id)
    .bind(e.tx_oro_id)
    .bind(e.clave)
    .fetch_one(&mut **tx)
    .await?)
}

pub(crate) async fn conversion_por_clave(tx: &mut Tx, clave: &str) -> AppResult<Option<ConversionOro>> {
    Ok(sqlx::query_as("SELECT * FROM ifpe.conversiones_oro WHERE clave_idempotencia = $1")
        .bind(clave)
        .fetch_optional(&mut **tx)
        .await?)
}

/// El recibo de una conversión: la suya (y su tramo en dólares), sus
/// movimientos y los saldos de ahora. Se lee como `sc_oro`; lo de los dólares,
/// como `sc_divisas`.
async fn recibo(
    tx: &mut Tx,
    direccion: Direccion,
    c: &ConversionOro,
    fx: Option<&divisas::Conversion>,
) -> AppResult<ReciboConversionOro> {
    let mxn: TransaccionIfpe = sqlx::query_as("SELECT * FROM ifpe.transacciones WHERE id = $1")
        .bind(c.tx_ifpe_id)
        .fetch_one(&mut **tx)
        .await?;
    let oro: TransaccionOro = sqlx::query_as("SELECT * FROM ifpe.transacciones_oro WHERE id = $1")
        .bind(c.tx_oro_id)
        .fetch_one(&mut **tx)
        .await?;
    let (saldo_mxn, saldo_oro): (Decimal, Decimal) = sqlx::query_as(
        "SELECT c.saldo_disponible, o.saldo_mg FROM ifpe.cuentas c \
           JOIN ifpe.cuentas_oro o ON o.cuenta_ifpe_id = c.id WHERE c.id = $1 AND o.id = $2",
    )
    .bind(c.cuenta_ifpe_id)
    .bind(c.cuenta_oro_id)
    .fetch_one(&mut **tx)
    .await?;
    let mut eslabones_mxn = vec![(mxn.secuencia, mxn.tx_hash)];
    let mut tramo_usd = None;
    if let Some(f) = fx {
        db::cambiar_rol(tx, Rol::Divisas).await?;
        let mxn_fx: TransaccionIfpe = sqlx::query_as("SELECT * FROM ifpe.transacciones WHERE id = $1")
            .bind(f.tx_ifpe_id)
            .fetch_one(&mut **tx)
            .await?;
        let usd: TransaccionDivisas = sqlx::query_as("SELECT * FROM ifpe.transacciones_divisas WHERE id = $1")
            .bind(f.tx_divisas_id)
            .fetch_one(&mut **tx)
            .await?;
        let saldo_usd: Decimal = sqlx::query_scalar("SELECT saldo_disponible FROM ifpe.cuentas_divisas WHERE id = $1")
            .bind(f.cuenta_divisas_id)
            .fetch_one(&mut **tx)
            .await?;
        db::cambiar_rol(tx, Rol::Oro).await?;
        eslabones_mxn.push((mxn_fx.secuencia, mxn_fx.tx_hash));
        eslabones_mxn.sort_by_key(|(secuencia, _)| *secuencia);
        tramo_usd = Some((
            TramoDivisas {
                conversion_id: f.id,
                quote_id: f.cotizacion_id,
                direction: f.sentido,
                rate: divisas::tasa_api(f.tasa),
                mid: divisas::tasa_api(f.tasa_media),
                spread_bps: f.diferencial_pb,
                spread_cost_mxn: dinero::con_escala(f.costo_diferencial),
                usd: dinero::con_escala(f.monto_usd),
                mxn: dinero::con_escala(f.monto_mxn),
            },
            Eslabon { sequence: usd.secuencia, hash: usd.tx_hash },
            saldo_usd,
        ));
    }

    let pesos = |monto: Decimal| Importe { currency: "MXN", amount: dinero::con_escala(monto) };
    let gramos = Importe { currency: MONEDA_ORO, amount: mg_api(c.monto_mg) };
    let dolares = fx.map(|f| Importe { currency: "USD", amount: dinero::con_escala(f.monto_usd) });
    let (cargo, abono) = match (direccion, dolares) {
        (Direccion::MxnAOro, _) => (pesos(c.monto_mxn), gramos),
        (Direccion::OroAMxn, _) => (gramos, pesos(c.monto_mxn)),
        (Direccion::UsdAOro, Some(usd)) => (usd, gramos),
        (Direccion::OroAUsd, Some(usd)) => (gramos, usd),
        _ => return Err(AppError::Integridad(format!("la conversión de oro {} no tiene su tramo en dólares", c.id))),
    };
    let compra = c.sentido == Sentido::MxnAOro;
    Ok(ReciboConversionOro {
        id: c.id,
        direccion,
        cargo,
        abono,
        gold: TramoOro {
            quote_id: c.cotizacion_id,
            side: if compra { "buy" } else { "sell" },
            price_per_gram: precio_api(c.precio),
            mid_per_gram: precio_api(c.precio_medio),
            spread_bps: c.diferencial_pb,
            spread_cost_mxn: dinero::con_escala(c.costo_diferencial),
            mxn: dinero::con_escala(c.monto_mxn),
            mg: mg_api(c.monto_mg),
        },
        fx: tramo_usd.as_ref().map(|(t, _, _)| t.clone()),
        ejecutada_en: c.creado_en,
        ledger: EslabonesOro {
            mxn: eslabones_mxn.into_iter().map(|(sequence, hash)| Eslabon { sequence, hash }).collect(),
            gold: Eslabon { sequence: oro.secuencia, hash: oro.tx_hash },
            usd: tramo_usd.as_ref().map(|(_, e, _)| e.clone()),
        },
        balances: SaldosTrasConversionOro {
            mxn_available: dinero::con_escala(saldo_mxn),
            gold_mg: mg_api(saldo_oro),
            usd_available: tramo_usd.map(|(_, _, s)| dinero::con_escala(s)),
        },
    })
}
