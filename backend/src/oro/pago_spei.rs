//! Pago SPEI con oro (`POST /api/v1/wealth/gold/pay-spei`): el cliente paga M
//! pesos por SPEI con su oro asignado, en una sola transacción:
//!
//! 1. la bóveda MXN del cliente `FOR NO KEY UPDATE` (primer candado del orden
//!    global): el oro y los pesos del cliente no cambian hasta el COMMIT;
//! 2. idempotencia, ya con el candado: la misma clave devuelve el recibo de su
//!    pago; una clave usada para otra cosa es 409. La venta lleva la clave del
//!    cliente con `:oro` (ninguna clave del cliente la repite); el RETIRO y la
//!    orden SPEI, la del cliente;
//! 3. reglas: KYC operable; la cotización del oro es del cliente, vigente y
//!    sin usar; se vende el mínimo oro cuya venta a la compra (bid) alcanza
//!    para el pago, ⌈M·10^6 / compra⌉ µg ([`calculo::para_pagar`]), y es
//!    exactamente el que el cliente vio; tiene ese oro; el destino es una
//!    CLABE de otro banco;
//! 4. PLD del envío (canal SPEI_ENVIADO, rol `sc_ifpe`) antes de cualquier
//!    escritura: un BLOQUEAR confirma solo la evaluación, y un cliente
//!    congelado recibe el error constante, sin aviso. La venta de oro por
//!    pesos no se evalúa (como en [`super::conversion`]). La lista blanca de
//!    un retiro a cuenta propia, después de PLD;
//! 5. la venta exacta con motivo PAGO_SPEI (`sc_oro`, [`conversion::escribir`]):
//!    abona los pesos a la bóveda y baja el oro del cliente y la reserva del
//!    fideicomiso. La base de datos escribe su lote fiscal: una enajenación a
//!    precio pactado que libera el costo promedio ponderado, con su ganancia o
//!    pérdida nominal;
//! 6. el RETIRO y la orden SPEI (`sc_ifpe`, como cualquier envío) y el pago
//!    que une la venta y la orden (`ifpe.pagos_oro_spei`; la base de datos
//!    exige que sean de la misma transacción y que la venta alcance). Lo que la
//!    venta da de más por redondear el oro al µg se queda en la bóveda (con el
//!    gramo bajo 10 000 MXN, nada).
//!
//! La orden sale como cualquier otra: la envía el despachador, y un rechazo o
//! una devolución regresa los **pesos** a la bóveda (la venta ya se hizo). Un
//! pago a un tercero necesita `SPEI_TRANSFERENCIAS_TERCEROS`; si no, el pago
//! va solo a una cuenta vinculada a nombre del cliente.
//!
//! La vista previa ([`vista_previa`]) hace las mismas cuentas con la
//! cotización y con el costo promedio de los lotes del cliente, sin escribir
//! nada: el oro que se vendería, su diferencial y la enajenación que quedaría
//! (importe, costo liberado y ganancia o pérdida nominal, con la misma
//! aritmética que la base de datos). Sin actualización por inflación ni
//! impuesto: el cálculo del impuesto es del cliente y de su asesor fiscal.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{
    calculo::{self, Importes},
    clave_reutilizada,
    conversion::{self, ConversionOro, TramoOro},
    mg_api, oro_insuficiente, precio_api, rechazo, Motivo, Sentido,
};
use crate::{
    aml::{self, Decision},
    config::Config,
    db::{self, Rol, Tx},
    dinero,
    divisas::Eslabon,
    error::{AppError, AppResult},
    ledger,
    models::ifpe::{TransaccionIfpe, TransaccionOro},
    patrimonio::{self, modelos::EstadoRetiro, vinculadas, CONCEPTO_RETIRO},
    pld,
    spei::outbound::{self, SolicitudSpei, SolicitudValida, SpeiOutbound},
};

/// A dónde va el pago.
#[derive(Debug, Clone)]
pub enum DestinoPago {
    /// Una cuenta vinculada del cliente, a su nombre (como un retiro).
    Vinculada(Uuid),
    /// Un tercero: solo con `SPEI_TRANSFERENCIAS_TERCEROS`.
    Tercero { clabe: String, nombre: String, rfc_curp: Option<String> },
}

/// El pago que pide el cliente.
#[derive(Debug, Clone)]
pub struct SolicitudPagoOro {
    pub cliente_id: Uuid,
    pub cotizacion_id: Uuid,
    /// Los pesos que se pagan (al centavo).
    pub monto: Decimal,
    /// El oro que el cliente vio que se vende (mg al µg).
    pub esperado_mg: Decimal,
    pub destino: DestinoPago,
    pub concepto: Option<String>,
    pub referencia_numerica: Option<i32>,
    /// Clave ya acotada al cliente (`Usuario::clave`).
    pub clave_idempotencia: String,
}

impl SolicitudPagoOro {
    /// La orden SPEI que paga, la forma de cualquier envío: a la cuenta
    /// vinculada (con la CLABE que se leyó de ella; por omisión, con el
    /// concepto de un retiro) o al tercero.
    pub(crate) fn spei(&self, clabe_vinculada: &str) -> SolicitudSpei {
        let (clabe, nombre, rfc, vinculada, concepto) = match &self.destino {
            DestinoPago::Vinculada(id) => (
                clabe_vinculada.trim().to_owned(),
                None,
                None,
                Some(*id),
                self.concepto.clone().or_else(|| Some(CONCEPTO_RETIRO.to_owned())),
            ),
            DestinoPago::Tercero { clabe, nombre, rfc_curp } => {
                (clabe.clone(), Some(nombre.clone()), rfc_curp.clone(), None, self.concepto.clone())
            }
        };
        SolicitudSpei {
            cliente_id: self.cliente_id,
            clabe_destino: clabe,
            beneficiario_nombre: nombre,
            beneficiario_rfc_curp: rfc,
            monto: self.monto,
            concepto,
            referencia_numerica: self.referencia_numerica,
            clave_idempotencia: self.clave_idempotencia.clone(),
            cuenta_vinculada_id: vinculada,
        }
    }
}

/// La clave de la venta: la del cliente con `:oro` (las del cliente no llevan
/// `:` después de su prefijo, así que ninguna la repite).
fn clave_de_la_venta(clave: &str) -> String {
    format!("{clave}:oro")
}

#[derive(Debug, Clone, FromRow)]
struct PagoOroSpei {
    id: Uuid,
    monto_pago: Decimal,
    excedente_mxn: Decimal,
    spei_outbound_id: Uuid,
    creado_en: DateTime<Utc>,
}

// -----------------------------------------------------------------------------
// Contrato JSON (frontend/src/types/gold.ts)
// -----------------------------------------------------------------------------

/// `GoldDisposition`: la enajenación de oro que registra (o registraría) el
/// pago en los lotes fiscales del cliente.
#[derive(Debug, Clone, Serialize)]
pub struct VistaEnajenacion {
    /// El oro que sale.
    pub gold_mg: Decimal,
    /// La contraprestación: lo que da la venta a la compra (bid), en pesos.
    pub proceeds_mxn: Decimal,
    /// El costo promedio ponderado que libera (exacto a 10^-8).
    pub cost_basis_mxn: Decimal,
    /// Ganancia (o pérdida, negativa) nominal: `proceeds - cost_basis`, sin
    /// actualización por inflación.
    pub gain_mxn: Decimal,
    /// El costo promedio del oro antes del pago, en pesos por gramo (2 decimales).
    pub average_cost_per_gram: Decimal,
    /// "weighted_average".
    pub method: &'static str,
}

/// `GoldSpeiPaymentPreview`: lo que haría el pago con esta cotización.
#[derive(Debug, Clone, Serialize)]
pub struct VistaPreviaPagoOro {
    pub quote_id: Uuid,
    pub expires_at: DateTime<Utc>,
    /// Los pesos que se pagan por SPEI.
    pub amount: Decimal,
    /// La venta: el oro que se vende, a qué precio y su diferencial.
    pub gold: TramoOro,
    /// Lo que la venta da de más (se queda en la bóveda MXN).
    pub excess_mxn: Decimal,
    pub balance_mg: Decimal,
    pub balance_after_mg: Decimal,
    pub disposition: VistaEnajenacion,
}

/// El envío SPEI del pago, como lo ve el cliente.
#[derive(Debug, Clone, Serialize)]
pub struct VistaEnvioPago {
    pub id: Uuid,
    pub status: EstadoRetiro,
    pub tracking_key: String,
    pub amount: Decimal,
    pub beneficiary_name: String,
    pub beneficiary_clabe: String,
    pub bank: String,
    pub concept: String,
    pub numeric_reference: i32,
    /// El pago va a una cuenta vinculada del cliente.
    pub linked_account_id: Option<Uuid>,
    pub requested_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EslabonesPago {
    /// La venta (VENTA_ORO) y el RETIRO, en orden.
    pub mxn: Vec<Eslabon>,
    pub gold: Eslabon,
}

#[derive(Debug, Clone, Serialize)]
pub struct SaldosTrasPago {
    pub mxn_available: Decimal,
    pub gold_mg: Decimal,
}

/// `GoldSpeiPaymentReceipt`: la venta, la enajenación que registró, el envío
/// SPEI, sus movimientos y los saldos que quedaron.
#[derive(Debug, Clone, Serialize)]
pub struct ReciboPagoOro {
    pub payment_id: Uuid,
    pub amount: Decimal,
    pub excess_mxn: Decimal,
    pub gold: TramoOro,
    pub disposition: VistaEnajenacion,
    pub transfer: VistaEnvioPago,
    pub executed_at: DateTime<Utc>,
    pub ledger: EslabonesPago,
    pub balances: SaldosTrasPago,
}

#[derive(Debug, Clone)]
pub struct ResultadoPagoOro {
    pub recibo: ReciboPagoOro,
    /// `true` si la clave ya existía y se devolvió el pago original.
    pub idempotente: bool,
}

fn tramo(cotizacion_id: Uuid, media: Decimal, diferencial_pb: i32, i: &Importes) -> TramoOro {
    TramoOro {
        quote_id: cotizacion_id,
        side: "sell",
        price_per_gram: precio_api(i.precio),
        mid_per_gram: precio_api(media),
        spread_bps: diferencial_pb,
        spread_cost_mxn: dinero::con_escala(i.costo_diferencial),
        mxn: dinero::con_escala(i.mxn),
        mg: mg_api(i.mg),
    }
}

/// El costo promedio por gramo, al centavo (solo para mostrar).
fn costo_por_gramo(costo_total: Decimal, saldo_mg: Decimal) -> Decimal {
    if saldo_mg.is_zero() {
        return dinero::con_escala(Decimal::ZERO);
    }
    dinero::con_escala((costo_total * Decimal::from(1000) / saldo_mg).round_dp(2))
}

pub(crate) fn exigir_oro_visto(real: Decimal, esperado: Decimal) -> AppResult<()> {
    if real == esperado {
        return Ok(());
    }
    Err(AppError::conflicto(
        "ORO_IMPORTE_DISTINTO",
        format!("a esta cotización el pago vende {} mg de oro, no {esperado}", mg_api(real)),
    ))
}

/// Los importes de la solicitud: pesos al centavo y oro al µg.
fn validar_importes(s: &SolicitudPagoOro) -> AppResult<()> {
    calculo::centavos(s.monto).map_err(rechazo)?;
    calculo::microgramos(s.esperado_mg).map_err(rechazo)?;
    Ok(())
}

/// El destino y la forma del envío, antes de abrir la transacción: un pago a
/// un tercero solo con `SPEI_TRANSFERENCIAS_TERCEROS` (antes de leer nada,
/// la misma respuesta para todos); una cuenta vinculada es del cliente (una
/// ajena o inexistente: 404) y, fuera de MODO_DEMO, no de demostración. El
/// motor SPEI vuelve a exigir, ya con el candado, que siga activa y a su
/// nombre.
pub(crate) async fn validar(
    pool: &PgPool,
    config: &Config,
    s: &SolicitudPagoOro,
) -> AppResult<(SolicitudSpei, SolicitudValida)> {
    if matches!(s.destino, DestinoPago::Tercero { .. }) && !config.spei.transferencias_terceros {
        return Err(outbound::terceros_no_disponibles());
    }
    validar_importes(s)?;
    let clabe_vinculada = match &s.destino {
        DestinoPago::Tercero { .. } => String::new(),
        DestinoPago::Vinculada(id) => {
            let cuenta = vinculadas::del_cliente(pool, s.cliente_id, *id).await?;
            if !config.modo_demo && cuenta.es_demo() {
                // La base de datos también la rechaza (0034).
                return Err(outbound::cuenta_no_vinculada());
            }
            cuenta.clabe
        }
    };
    let spei = s.spei(&clabe_vinculada);
    let v = outbound::validar(&spei)?;
    Ok((spei, v))
}

// -----------------------------------------------------------------------------
// La vista previa
// -----------------------------------------------------------------------------

/// El costo promedio del oro del cliente (su último lote fiscal): `(saldo, costo total)`.
async fn costo_promedio(tx: &mut Tx, cliente_id: Uuid) -> AppResult<(Decimal, Decimal)> {
    let ultimo: Option<(Decimal, Decimal)> = sqlx::query_as(
        "SELECT saldo_mg_despues, costo_total_despues FROM kyc.lotes_fiscales_oro \
          WHERE cliente_id = $1 ORDER BY secuencia DESC LIMIT 1",
    )
    .bind(cliente_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(ultimo.unwrap_or_default())
}

/// El costo que liberaría la salida de `mg`, con la aritmética de
/// `kyc.registrar_lote_oro` (todo el costo si sale todo el saldo).
async fn costo_liberado(tx: &mut Tx, cliente_id: Uuid, mg: Decimal) -> AppResult<Decimal> {
    let costo: Option<Decimal> = sqlx::query_scalar(
        "SELECT CASE WHEN $2::numeric(18,8) = l.saldo_mg_despues THEN l.costo_total_despues \
                     ELSE round(l.costo_total_despues * $2::numeric(18,8) / l.saldo_mg_despues, 8) END \
           FROM kyc.lotes_fiscales_oro l WHERE l.cliente_id = $1 ORDER BY l.secuencia DESC LIMIT 1",
    )
    .bind(cliente_id)
    .bind(mg)
    .fetch_optional(&mut **tx)
    .await?;
    costo.ok_or_else(|| oro_insuficiente(Decimal::ZERO))
}

/// `GET /api/v1/wealth/gold/pay-spei/preview?quote_id=&amount=`: el oro que se
/// vendería para pagar `monto` pesos con la cotización, su diferencial y la
/// enajenación que quedaría en los lotes fiscales. No escribe nada.
pub async fn vista_previa(
    pool: &PgPool,
    config: &Config,
    cliente_id: Uuid,
    cotizacion_id: Uuid,
    monto: Decimal,
) -> AppResult<VistaPreviaPagoOro> {
    calculo::centavos(monto).map_err(rechazo)?;
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let cotizacion = super::cotizacion_vigente(&mut tx, config, cliente_id, cotizacion_id).await?;
    let precios = cotizacion.precios()?;
    let oro = calculo::para_pagar(monto, &precios).map_err(rechazo)?;
    let saldo = super::saldo_oro(&mut tx, cliente_id).await?;
    if saldo < oro.mg {
        return Err(oro_insuficiente(saldo));
    }
    let (saldo_lotes, costo_total) = costo_promedio(&mut tx, cliente_id).await?;
    let costo = costo_liberado(&mut tx, cliente_id, oro.mg).await?;
    tx.commit().await?;
    Ok(VistaPreviaPagoOro {
        quote_id: cotizacion.id,
        expires_at: cotizacion.vence_en,
        amount: dinero::con_escala(monto),
        gold: tramo(cotizacion.id, cotizacion.precio_medio, cotizacion.diferencial_pb, &oro),
        excess_mxn: dinero::con_escala(oro.mxn - monto),
        balance_mg: mg_api(saldo),
        balance_after_mg: mg_api(saldo - oro.mg),
        disposition: VistaEnajenacion {
            gold_mg: mg_api(oro.mg),
            proceeds_mxn: dinero::con_escala(oro.mxn),
            cost_basis_mxn: dinero::con_escala(costo),
            gain_mxn: dinero::con_escala(oro.mxn - costo),
            average_cost_per_gram: costo_por_gramo(costo_total, saldo_lotes),
            method: "weighted_average",
        },
    })
}

// -----------------------------------------------------------------------------
// Pagar
// -----------------------------------------------------------------------------

/// Paga `monto` pesos por SPEI con el oro del cliente (ver el módulo). 201 si
/// es nuevo, 200 si repite la clave del mismo pago (con el estado de hoy de
/// su envío).
pub async fn pagar(pool: &PgPool, config: &Config, s: &SolicitudPagoOro) -> AppResult<ResultadoPagoOro> {
    db::exigir_sesion_de_salida()?;
    let (spei, v) = validar(pool, config, s).await?;
    db::con_reintentos(|| pagar_tx(pool, config, s, &spei, &v)).await
}

async fn pagar_tx(
    pool: &PgPool,
    config: &Config,
    s: &SolicitudPagoOro,
    spei: &SolicitudSpei,
    v: &SolicitudValida,
) -> AppResult<ResultadoPagoOro> {
    let mut tx = db::begin(pool, Rol::Oro).await?;
    let clave = s.clave_idempotencia.as_str();
    let clave_venta = clave_de_la_venta(clave);

    // 1. Bóveda MXN del cliente (primer candado).
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, s.cliente_id).await?;
    let cuenta = ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_id).await?;

    // 2. Idempotencia: la venta de la clave y su pago.
    if let Some(venta) = conversion::conversion_por_clave(&mut tx, &clave_venta).await? {
        let pago: PagoOroSpei = sqlx::query_as(
            "SELECT id, monto_pago, excedente_mxn, spei_outbound_id, creado_en FROM ifpe.pagos_oro_spei \
              WHERE conversion_oro_id = $1",
        )
        .bind(venta.id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::Integridad(format!("la venta de oro {} para pagar no tiene su pago", venta.id)))?;
        db::cambiar_rol(&mut tx, Rol::Ifpe).await?;
        let envio = outbound::preparar_envio(&mut tx, s.cliente_id, v).await?;
        let orden: SpeiOutbound = sqlx::query_as("SELECT * FROM ifpe.spei_outbound WHERE id = $1")
            .bind(pago.spei_outbound_id)
            .fetch_one(&mut *tx)
            .await?;
        if venta.cliente_id != s.cliente_id
            || venta.motivo != Motivo::PagoSpei
            || venta.cotizacion_id != s.cotizacion_id
            || venta.monto_mg != s.esperado_mg
            || pago.monto_pago != v.monto
            || !outbound::es_la_misma(&orden, &cuenta, v, &envio, spei.cuenta_vinculada_id)
        {
            return Err(clave_reutilizada());
        }
        let retiro = outbound::transaccion(&mut tx, orden.tx_retiro_id).await?;
        db::cambiar_rol(&mut tx, Rol::Oro).await?;
        let recibo = recibo(&mut tx, &venta, &pago, &orden, &retiro).await?;
        tx.commit().await?;
        return Ok(ResultadoPagoOro { recibo, idempotente: true });
    }
    for k in [clave, clave_venta.as_str()] {
        if ledger::buscar_por_clave(&mut tx, k).await?.is_some() || super::tx_oro_por_clave(&mut tx, k).await?.is_some()
        {
            return Err(clave_reutilizada());
        }
    }

    // 3. Reglas: KYC, la cotización, el oro que el cliente vio y que tiene.
    pld::cargar_perfil(&mut tx, s.cliente_id).await?.exigir_operable()?;
    let cotizacion = super::cotizacion_vigente(&mut tx, config, s.cliente_id, s.cotizacion_id).await?;
    let precios = cotizacion.precios()?;
    let oro = calculo::para_pagar(v.monto, &precios).map_err(rechazo)?;
    exigir_oro_visto(oro.mg, s.esperado_mg)?;
    // Deja pasar el congelamiento preventivo: PLD registra el intento y bloquea.
    ledger::exigir_debitable_salvo_aml(&cuenta)?;
    conversion::exigir_oro(&mut tx, s.cliente_id, oro.mg).await?;

    // 4. PLD del envío, antes de cualquier escritura (sc_ifpe); la lista blanca, después.
    db::cambiar_rol(&mut tx, Rol::Ifpe).await?;
    let envio = outbound::preparar_envio(&mut tx, s.cliente_id, v).await?;
    outbound::exigir_clabe_externa(&mut tx, &v.clabe).await?;
    let retiro_id = Uuid::new_v4();
    let d = outbound::evaluar_envio(&mut tx, s.cliente_id, v, &envio, retiro_id, clave).await?;
    if d.decision == Decision::Bloquear {
        return aml::confirmar_bloqueo(tx, &d).await;
    }
    let vinculada = outbound::lista_blanca(&mut tx, s.cliente_id, v, spei.cuenta_vinculada_id).await?;

    // 5. La venta exacta (sc_oro): la base de datos escribe su lote fiscal.
    db::cambiar_rol(&mut tx, Rol::Oro).await?;
    let venta = conversion::escribir(
        &mut tx,
        config,
        conversion::Escritura {
            id: Uuid::new_v4(),
            tx_ifpe_id: Uuid::new_v4(),
            tx_oro_id: Uuid::new_v4(),
            cliente_id: s.cliente_id,
            cuenta_ifpe_id: cuenta.id,
            cotizacion: &cotizacion,
            sentido: Sentido::OroAMxn,
            motivo: Motivo::PagoSpei,
            importes: oro,
            clave: &clave_venta,
        },
    )
    .await?;

    // 6. El RETIRO, la orden SPEI y el pago que las une (sc_ifpe).
    db::cambiar_rol(&mut tx, Rol::Ifpe).await?;
    let (orden, retiro) =
        outbound::registrar_orden(&mut tx, &config.spei, &cuenta, v, &envio, vinculada, retiro_id, clave).await?;
    let pago: PagoOroSpei = sqlx::query_as(
        "INSERT INTO ifpe.pagos_oro_spei (id, cliente_id, conversion_oro_id, spei_outbound_id, monto_pago, excedente_mxn) \
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, monto_pago, excedente_mxn, spei_outbound_id, creado_en",
    )
    .bind(Uuid::new_v4())
    .bind(s.cliente_id)
    .bind(venta.id)
    .bind(orden.id)
    .bind(v.monto)
    .bind(venta.monto_mxn - v.monto)
    .fetch_one(&mut *tx)
    .await?;
    db::cambiar_rol(&mut tx, Rol::Oro).await?;
    let recibo = recibo(&mut tx, &venta, &pago, &orden, &retiro).await?;
    tx.commit().await?;
    tracing::info!(pago = %pago.id, rastreo = %orden.clave_rastreo, monto = %orden.monto, "pago SPEI con oro registrado");
    Ok(ResultadoPagoOro { recibo, idempotente: false })
}

/// El recibo de un pago: la venta, su lote fiscal, la orden, sus movimientos y
/// los saldos de ahora (rol `sc_oro`).
async fn recibo(
    tx: &mut Tx,
    venta: &ConversionOro,
    pago: &PagoOroSpei,
    orden: &SpeiOutbound,
    retiro: &TransaccionIfpe,
) -> AppResult<ReciboPagoOro> {
    let mxn: TransaccionIfpe = sqlx::query_as("SELECT * FROM ifpe.transacciones WHERE id = $1")
        .bind(venta.tx_ifpe_id)
        .fetch_one(&mut **tx)
        .await?;
    let oro: TransaccionOro = sqlx::query_as("SELECT * FROM ifpe.transacciones_oro WHERE id = $1")
        .bind(venta.tx_oro_id)
        .fetch_one(&mut **tx)
        .await?;
    let (cantidad, importe, costo, ganancia, saldo_antes, costo_antes): (
        Decimal,
        Option<Decimal>,
        Option<Decimal>,
        Option<Decimal>,
        Decimal,
        Decimal,
    ) = sqlx::query_as(
        "SELECT cantidad_mg, importe_mxn, costo_liberado, ganancia, saldo_mg_antes, costo_total_antes \
           FROM kyc.lotes_fiscales_oro WHERE tx_oro_id = $1 AND cliente_id = $2 AND evento = 'ENAJENACION'",
    )
    .bind(venta.tx_oro_id)
    .bind(venta.cliente_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| AppError::Integridad(format!("la venta de oro {} no tiene su lote fiscal", venta.id)))?;
    let (saldo_mxn, saldo_oro): (Decimal, Decimal) = sqlx::query_as(
        "SELECT c.saldo_disponible, o.saldo_mg FROM ifpe.cuentas c \
           JOIN ifpe.cuentas_oro o ON o.cuenta_ifpe_id = c.id WHERE c.id = $1 AND o.id = $2",
    )
    .bind(venta.cuenta_ifpe_id)
    .bind(venta.cuenta_oro_id)
    .fetch_one(&mut **tx)
    .await?;
    let importes = Importes {
        mxn: venta.monto_mxn,
        mg: venta.monto_mg,
        precio: venta.precio,
        costo_diferencial: venta.costo_diferencial,
    };
    let mut eslabones = [(mxn.secuencia, mxn.tx_hash), (retiro.secuencia, retiro.tx_hash.clone())];
    eslabones.sort_by_key(|(secuencia, _)| *secuencia);
    Ok(ReciboPagoOro {
        payment_id: pago.id,
        amount: dinero::con_escala(pago.monto_pago),
        excess_mxn: dinero::con_escala(pago.excedente_mxn),
        gold: tramo(venta.cotizacion_id, venta.precio_medio, venta.diferencial_pb, &importes),
        disposition: VistaEnajenacion {
            gold_mg: mg_api(cantidad),
            proceeds_mxn: dinero::con_escala(importe.unwrap_or_default()),
            cost_basis_mxn: dinero::con_escala(costo.unwrap_or_default()),
            gain_mxn: dinero::con_escala(ganancia.unwrap_or_default()),
            average_cost_per_gram: costo_por_gramo(costo_antes, saldo_antes),
            method: "weighted_average",
        },
        transfer: VistaEnvioPago {
            id: orden.id,
            status: patrimonio::estado_retiro(orden),
            tracking_key: orden.clave_rastreo.clone(),
            amount: dinero::con_escala(orden.monto),
            beneficiary_name: orden.beneficiario_nombre.clone(),
            beneficiary_clabe: orden.beneficiario_clabe.clone(),
            bank: orden.banco_receptor.clone(),
            concept: orden.concepto.clone(),
            numeric_reference: orden.referencia_numerica,
            linked_account_id: orden.cuenta_vinculada_id,
            requested_at: orden.creado_en,
        },
        executed_at: pago.creado_en,
        ledger: EslabonesPago {
            mxn: eslabones.into_iter().map(|(sequence, hash)| Eslabon { sequence, hash }).collect(),
            gold: Eslabon { sequence: oro.secuencia, hash: oro.tx_hash },
        },
        balances: SaldosTrasPago { mxn_available: dinero::con_escala(saldo_mxn), gold_mg: mg_api(saldo_oro) },
    })
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn d(s: &str) -> Decimal {
        s.parse().unwrap()
    }

    #[test]
    fn el_costo_promedio_por_gramo_se_muestra_al_centavo() {
        // 10 000 mg que costaron 23 617.50: 2 361.75 por gramo.
        assert_eq!(costo_por_gramo(d("23617.50"), d("10000")), d("2361.75"));
        assert_eq!(costo_por_gramo(d("14341.32301575"), d("6072.329")).to_string(), "2361.75000000");
        assert_eq!(costo_por_gramo(Decimal::ZERO, Decimal::ZERO), Decimal::ZERO);
    }

    #[test]
    fn la_clave_de_la_venta_no_la_repite_ninguna_del_cliente() {
        assert_eq!(clave_de_la_venta("cli:7:pago-1"), "cli:7:pago-1:oro");
    }

    #[test]
    fn el_destino_da_la_forma_del_envio() {
        let mut s = SolicitudPagoOro {
            cliente_id: Uuid::nil(),
            cotizacion_id: Uuid::nil(),
            monto: d("1000.00"),
            esperado_mg: d("427.671"),
            destino: DestinoPago::Vinculada(Uuid::nil()),
            concepto: None,
            referencia_numerica: None,
            clave_idempotencia: "cli:0:k".into(),
        };
        let spei = s.spei(" 014180001111222239 ");
        assert_eq!(
            (spei.clabe_destino.as_str(), spei.beneficiario_nombre.is_none(), spei.cuenta_vinculada_id),
            ("014180001111222239", true, Some(Uuid::nil()))
        );
        assert_eq!(spei.concepto.as_deref(), Some(CONCEPTO_RETIRO));
        s.destino =
            DestinoPago::Tercero { clabe: "014180001111222239".into(), nombre: "Proveedor".into(), rfc_curp: None };
        let spei = s.spei("");
        assert_eq!(
            (spei.beneficiario_nombre.as_deref(), spei.cuenta_vinculada_id, spei.concepto.as_deref()),
            (Some("Proveedor"), None, None)
        );
        assert!(outbound::validar(&spei).is_ok());
        // Un monto con fracciones de centavo o un oro con fracciones de µg no llegan a la transacción.
        s.monto = d("1000.001");
        assert_eq!(validar_importes(&s).err().as_ref().map(AppError::codigo), Some("VALIDACION"));
        s.monto = d("1000.00");
        s.esperado_mg = d("427.6711");
        assert_eq!(validar_importes(&s).err().as_ref().map(AppError::codigo), Some("VALIDACION"));
        s.esperado_mg = d("427.671");
        assert!(validar_importes(&s).is_ok());
    }
}
