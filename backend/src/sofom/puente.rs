//! Puente IFPE -> SOFOM (rol `sc_puente`).
//!
//! **Inversión** ([`invertir`]): el cliente compromete saldo disponible de su
//! bóveda en un contrato de mutuo a plazo fijo. En una sola transacción:
//!
//! - IFPE: `saldo_disponible` y la reserva en custodia bajan por el mismo monto
//!   (el efectivo sale de la custodia de la IFPE hacia la caja de la SOFOM), y
//!   se registra `TRASPASO_A_SOFOM`. La reserva sigue siendo exactamente el 100%
//!   del pasivo restante.
//! - SOFOM: el monto entra a `saldo_bloqueado` de la cuenta de inversión y a la
//!   caja; se crea el contrato de mutuo con `hash_terminos` y se registra
//!   `APORTACION_MUTUO`. Ambos movimientos se referencian mutuamente.
//!
//! **Liquidación** ([`liquidar`]): al vencimiento, el principal y el interés
//! neto regresan a la bóveda. El ISR del interés (LISR art. 54) se retiene de
//! la cuenta del cliente y se queda en la caja como ISR por enterar
//! (`RETENCION_ISR`, `sofom.isr_retenido`; migración 0033). No existe retiro
//! anticipado (lo impide también un trigger) y no se liquida un mutuo que aún
//! fondea cartera viva.
//!
//! El rol `sc_puente` no tiene privilegios sobre `sofom.creditos` ni
//! `sofom.asignaciones_fondeo`: este módulo no puede originar préstamos.
//!
//! Orden de bloqueo (común a todo el sistema): cuenta IFPE → candado PLD del
//! cliente → reserva → cuenta SOFOM → caja → contrato → [estado_reserva →
//! cabeza IFPE → cabeza SOFOM]. Por eso el movimiento IFPE se inserta siempre
//! antes que los de la SOFOM. La inversión se evalúa en PLD (el TRASPASO IFPE
//! es el movimiento evaluado) antes de cualquier escritura.

use chrono::{Days, NaiveDate};
use rust_decimal::Decimal;
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use super::{bloquear_caja, insertar_tx_sofom, isr, tasas, NuevaTxSofom};
use crate::{
    aml::{self, Canal, Contraparte, Decision, Operacion},
    config::ConfigAml,
    db::{self, Rol, Tx},
    dinero,
    error::{AppError, AppResult},
    ledger::{self, hash, NuevaTxIfpe},
    models::{
        ifpe::{TipoTxIfpe, TransaccionIfpe},
        sofom::{ContratoMutuo, CuentaSofom, EstadoMutuo, TipoTxSofom, TransaccionSofom},
        EstadoCuenta,
    },
    pld,
};

pub const VERSION_CONDICIONES: &str = "SC-MUTUO-v1";
pub const CONVENCION: &str = "ACT/360";

/// Términos del contrato que el cliente acepta. `hash` = SHA-256 del payload
/// canónico de estos campos; se guarda en `contratos_mutuo.hash_terminos`.
#[derive(Debug, Clone, Serialize)]
pub struct TerminosMutuo {
    pub version: &'static str,
    pub cliente_id: Uuid,
    pub cuenta_sofom_id: Uuid,
    pub cuenta_ifpe_origen_id: Uuid,
    pub tx_aportacion_ifpe_id: Uuid,
    pub principal: String,
    pub tasa_anual: String,
    pub plazo_dias: i32,
    pub fecha_inicio: NaiveDate,
    pub fecha_vencimiento: NaiveDate,
    pub convencion: &'static str,
    pub retiro_anticipado: bool,
    pub hash: String,
}

fn tasa_canonica(tasa: Decimal) -> String {
    let mut t = tasa;
    t.rescale(6); // NUMERIC(9, 6)
    t.to_string()
}

pub fn fecha_vencimiento(fecha_inicio: NaiveDate, plazo_dias: i32) -> AppResult<NaiveDate> {
    u64::try_from(plazo_dias)
        .ok()
        .and_then(|d| fecha_inicio.checked_add_days(Days::new(d)))
        .ok_or_else(|| AppError::validacion("plazo inválido"))
}

#[allow(clippy::too_many_arguments)]
pub fn terminos(
    cliente_id: Uuid,
    cuenta_sofom_id: Uuid,
    cuenta_ifpe_origen_id: Uuid,
    tx_aportacion_ifpe_id: Uuid,
    principal: Decimal,
    tasa_anual: Decimal,
    plazo_dias: i32,
    fecha_inicio: NaiveDate,
) -> AppResult<TerminosMutuo> {
    let principal = dinero::canonico(principal);
    let tasa_anual = tasa_canonica(tasa_anual);
    let fecha_vencimiento = fecha_vencimiento(fecha_inicio, plazo_dias)?;
    let hash = hash::hash_campos(&[
        VERSION_CONDICIONES,
        &cliente_id.to_string(),
        &cuenta_sofom_id.to_string(),
        &cuenta_ifpe_origen_id.to_string(),
        &tx_aportacion_ifpe_id.to_string(),
        &principal,
        &tasa_anual,
        &plazo_dias.to_string(),
        &fecha_inicio.to_string(),
        &fecha_vencimiento.to_string(),
        CONVENCION,
        "SIN_RETIRO_ANTICIPADO",
    ]);
    Ok(TerminosMutuo {
        version: VERSION_CONDICIONES,
        cliente_id,
        cuenta_sofom_id,
        cuenta_ifpe_origen_id,
        tx_aportacion_ifpe_id,
        principal,
        tasa_anual,
        plazo_dias,
        fecha_inicio,
        fecha_vencimiento,
        convencion: CONVENCION,
        retiro_anticipado: false,
        hash,
    })
}

pub fn terminos_de(c: &ContratoMutuo) -> AppResult<TerminosMutuo> {
    terminos(
        c.cliente_id,
        c.cuenta_sofom_id,
        c.cuenta_ifpe_origen_id,
        c.tx_aportacion_ifpe_id,
        c.principal,
        c.tasa_anual,
        c.plazo_dias,
        c.fecha_inicio,
    )
}

/// Recalcula los términos desde las columnas del contrato y exige que su hash
/// sea el que el cliente aceptó (`hash_terminos`). Si alguien cambió la tasa,
/// el plazo o las fechas en la base de datos, se detiene la operación en vez de
/// pagar o mostrar términos distintos a los contratados.
pub fn verificar_terminos(c: &ContratoMutuo) -> AppResult<TerminosMutuo> {
    let t = terminos_de(c)?;
    if t.hash != c.hash_terminos || t.fecha_vencimiento != c.fecha_vencimiento {
        return Err(AppError::Integridad(format!(
            "los términos del contrato {} no coinciden con el hash aceptado ({} != {})",
            c.id, t.hash, c.hash_terminos
        )));
    }
    Ok(t)
}

// -----------------------------------------------------------------------------
// Inversión: IFPE -> contrato de mutuo
// -----------------------------------------------------------------------------

fn concepto_aportacion(plazo_dias: i32) -> String {
    format!("Aportación a contrato de mutuo a {plazo_dias} días")
}

#[derive(Debug, Clone)]
pub struct SolicitudMutuo {
    pub cliente_id: Uuid,
    pub monto: Decimal,
    pub plazo_dias: i32,
    /// Clave ya acotada al cliente.
    pub clave_idempotencia: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoMutuo {
    pub contrato: ContratoMutuo,
    pub terminos: TerminosMutuo,
    /// Interés bruto al vencimiento (ACT/360).
    pub interes_al_vencimiento: Decimal,
    /// El ISR que se retendrá de ese interés al liquidar (LISR art. 54; proyección).
    pub isr_al_vencimiento: Decimal,
    /// `interes_al_vencimiento - isr_al_vencimiento`.
    pub interes_neto_al_vencimiento: Decimal,
    /// `false`: algún ejercicio del plazo aún no tiene tasa publicada y el ISR
    /// se proyectó con la última; el monto final se fija al liquidar.
    pub isr_tasa_publicada: bool,
    pub tx_ifpe: TransaccionIfpe,
    pub tx_sofom: TransaccionSofom,
    pub idempotente: bool,
}

/// Los umbrales PLD viven en la base de datos (`aml.reglas_riesgo`); el
/// parámetro de configuración se conserva para que los llamadores no cambien.
pub async fn invertir(pool: &PgPool, _aml: &ConfigAml, s: &SolicitudMutuo) -> AppResult<ResultadoMutuo> {
    let monto = dinero::validar_monto(s.monto)?;
    let tasa = tasas::tasa_para(s.plazo_dias).ok_or_else(|| {
        AppError::validacion(format!("plazo de {} días no admitido; consulta GET /api/v1/sofom/tasas", s.plazo_dias))
    })?;
    db::con_reintentos(|| invertir_tx(pool, s, monto, tasa)).await
}

async fn invertir_tx(pool: &PgPool, s: &SolicitudMutuo, monto: Decimal, tasa: Decimal) -> AppResult<ResultadoMutuo> {
    let mut tx = db::begin(pool, Rol::Puente).await?;

    // 1. Cuenta IFPE de origen (primer lock).
    let cuenta_ifpe_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, s.cliente_id).await?;
    let cuenta_ifpe = ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_ifpe_id).await?;

    // 2. Idempotencia (después del lock: una petición repetida espera y ve la primera).
    if let Some(previa) = ledger::buscar_por_clave(&mut tx, &s.clave_idempotencia).await? {
        let concepto = concepto_aportacion(s.plazo_dias);
        ledger::exigir_misma_operacion(
            &previa,
            TipoTxIfpe::TraspasoASofom,
            monto,
            Some(cuenta_ifpe.id),
            None,
            Some(&concepto),
            None,
        )?;
        return reconstruir_inversion(&mut tx, previa, s.plazo_dias).await;
    }

    // 3. Reglas de negocio.
    let perfil = pld::cargar_perfil(&mut tx, s.cliente_id).await?;
    perfil.exigir_operable()?;
    ledger::exigir_debitable_salvo_aml(&cuenta_ifpe)?;
    ledger::exigir_saldo(&cuenta_ifpe, monto)?;

    // 4. PLD antes de cualquier escritura y del resto de los candados: un
    // BLOQUEAR confirma sin TRASPASO, sin cuenta SOFOM nueva y sin contrato.
    let tx_ifpe_id = Uuid::new_v4();
    let d = aml::evaluar(
        &mut tx,
        &Operacion {
            cliente_id: s.cliente_id,
            canal: Canal::InversionMutuo,
            monto,
            transaccion_id: tx_ifpe_id,
            clave: &s.clave_idempotencia,
            contraparte: Contraparte::default(),
        },
    )
    .await?;
    if d.decision == Decision::Bloquear {
        return aml::confirmar_bloqueo(tx, &d).await;
    }

    // 5. Resto de locks en orden global.
    let reserva = ledger::bloquear_reserva(&mut tx).await?;
    sqlx::query("INSERT INTO sofom.cuentas (cliente_id) VALUES ($1) ON CONFLICT (cliente_id, moneda) DO NOTHING")
        .bind(s.cliente_id)
        .execute(&mut *tx)
        .await?;
    let cuenta_sofom: CuentaSofom =
        sqlx::query_as("SELECT * FROM sofom.cuentas WHERE cliente_id = $1 AND moneda = 'MXN' FOR NO KEY UPDATE")
            .bind(s.cliente_id)
            .fetch_one(&mut *tx)
            .await?;
    if cuenta_sofom.estado != EstadoCuenta::Activa {
        return Err(AppError::negocio("CUENTA_SOFOM_NO_ACTIVA", "la cuenta de inversión no está activa"));
    }
    let caja = bloquear_caja(&mut tx).await?;

    // Fecha valor: la de la base de datos (el trigger trg_mutuo_fecha_valor la exige).
    let fecha_inicio: NaiveDate = sqlx::query_scalar("SELECT current_date").fetch_one(&mut *tx).await?;
    let tx_sofom_id = Uuid::new_v4();
    let contrato_id = Uuid::new_v4();
    let concepto = concepto_aportacion(s.plazo_dias);

    // 6. IFPE: el pasivo y la reserva bajan juntos; el efectivo sale a la SOFOM.
    sqlx::query("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - $1 WHERE id = $2")
        .bind(monto)
        .bind(cuenta_ifpe.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE ifpe.reserva_custodia SET saldo = saldo - $1 WHERE id = $2")
        .bind(monto)
        .bind(reserva.id)
        .execute(&mut *tx)
        .await?;
    let tx_ifpe = ledger::insertar_tx_ifpe(
        &mut tx,
        NuevaTxIfpe {
            id: tx_ifpe_id,
            tipo: TipoTxIfpe::TraspasoASofom,
            origen: Some(cuenta_ifpe.id),
            destino: None,
            reserva: Some(reserva.id),
            monto,
            concepto: Some(&concepto),
            referencia_externa: None,
            clave: &s.clave_idempotencia,
            espejo: Some(tx_sofom_id),
        },
    )
    .await?;

    // 7. SOFOM: saldo bloqueado a plazo + efectivo en caja + contrato.
    sqlx::query("UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado + $1 WHERE id = $2")
        .bind(monto)
        .bind(cuenta_sofom.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE sofom.caja SET saldo = saldo + $1 WHERE id = $2")
        .bind(monto)
        .bind(caja.id)
        .execute(&mut *tx)
        .await?;
    let terminos =
        terminos(s.cliente_id, cuenta_sofom.id, cuenta_ifpe.id, tx_ifpe_id, monto, tasa, s.plazo_dias, fecha_inicio)?;
    let contrato: ContratoMutuo = sqlx::query_as(
        "INSERT INTO sofom.contratos_mutuo \
         (id, cliente_id, cuenta_sofom_id, cuenta_ifpe_origen_id, tx_aportacion_ifpe_id, principal, tasa_anual, \
          plazo_dias, fecha_inicio, hash_terminos) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *",
    )
    .bind(contrato_id)
    .bind(s.cliente_id)
    .bind(cuenta_sofom.id)
    .bind(cuenta_ifpe.id)
    .bind(tx_ifpe_id)
    .bind(monto)
    .bind(tasa)
    .bind(s.plazo_dias)
    .bind(fecha_inicio)
    .bind(&terminos.hash)
    .fetch_one(&mut *tx)
    .await?;
    if verificar_terminos(&contrato)?.hash != terminos.hash {
        return Err(AppError::Integridad("los términos almacenados no coinciden con los aceptados".into()));
    }
    let tx_sofom = insertar_tx_sofom(
        &mut tx,
        NuevaTxSofom {
            id: tx_sofom_id,
            tipo: TipoTxSofom::AportacionMutuo,
            cuenta: Some(cuenta_sofom.id),
            contrato: Some(contrato.id),
            credito: None,
            caja: Some(caja.id),
            monto,
            concepto: Some(&concepto),
            clave: &s.clave_idempotencia,
            espejo: Some(tx_ifpe.id),
        },
    )
    .await?;

    let interes = tasas::interes(contrato.principal, contrato.tasa_anual, contrato.plazo_dias);
    let isr = proyeccion_isr(&mut tx, &contrato, interes).await?;
    tx.commit().await?;

    Ok(ResultadoMutuo {
        interes_al_vencimiento: interes,
        isr_al_vencimiento: isr.isr,
        interes_neto_al_vencimiento: interes - isr.isr,
        isr_tasa_publicada: isr.tasa_publicada,
        contrato,
        terminos,
        tx_ifpe,
        tx_sofom,
        idempotente: false,
    })
}

/// El ISR que se retendrá al vencimiento (sin tasa estricta: un ejercicio
/// futuro sin tasa se proyecta con la última publicada y queda marcado).
async fn proyeccion_isr(tx: &mut Tx, c: &ContratoMutuo, interes: Decimal) -> AppResult<isr::Proyeccion> {
    if interes <= Decimal::ZERO {
        return Ok(isr::Proyeccion { isr: dinero::con_escala(Decimal::ZERO), tasa_publicada: true });
    }
    let tramos = isr::tramos(tx, c.fecha_inicio, c.plazo_dias, false).await?;
    Ok(isr::Proyeccion::de(c.principal, &tramos, interes))
}

async fn reconstruir_inversion(tx: &mut Tx, previa: TransaccionIfpe, plazo_dias: i32) -> AppResult<ResultadoMutuo> {
    let contrato: ContratoMutuo =
        sqlx::query_as("SELECT * FROM sofom.contratos_mutuo WHERE tx_aportacion_ifpe_id = $1")
            .bind(previa.id)
            .fetch_one(&mut **tx)
            .await?;
    if contrato.plazo_dias != plazo_dias {
        return Err(AppError::conflicto(
            "CLAVE_IDEMPOTENCIA_REUTILIZADA",
            "la clave de idempotencia ya se usó para un mutuo con otro plazo",
        ));
    }
    let tx_sofom: TransaccionSofom = sqlx::query_as("SELECT * FROM sofom.transacciones WHERE id = $1")
        .bind(previa.ref_movimiento_espejo)
        .fetch_one(&mut **tx)
        .await?;
    let interes = tasas::interes(contrato.principal, contrato.tasa_anual, contrato.plazo_dias);
    let isr = proyeccion_isr(tx, &contrato, interes).await?;
    Ok(ResultadoMutuo {
        terminos: verificar_terminos(&contrato)?,
        interes_al_vencimiento: interes,
        isr_al_vencimiento: isr.isr,
        interes_neto_al_vencimiento: interes - isr.isr,
        isr_tasa_publicada: isr.tasa_publicada,
        contrato,
        tx_ifpe: previa,
        tx_sofom,
        idempotente: true,
    })
}

// -----------------------------------------------------------------------------
// Liquidación al vencimiento: mutuo -> IFPE
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoLiquidacion {
    pub contrato: ContratoMutuo,
    /// Interés bruto (los términos aceptados, ACT/360).
    pub interes: Decimal,
    /// ISR del interés, retenido sobre el capital (LISR art. 54), a 10^-8.
    pub isr: Decimal,
    /// `interes - isr`: lo que el cliente recibe de interés.
    pub interes_neto: Decimal,
    /// `principal + interes_neto`: lo que regresa a la bóveda.
    pub total_retornado: Decimal,
    pub tx_ifpe: TransaccionIfpe,
    pub movimientos_sofom: Vec<TransaccionSofom>,
    pub idempotente: bool,
}

fn clave_liquidacion(contrato_id: Uuid, parte: &str) -> String {
    format!("sistema:liquidacion:{contrato_id}:{parte}")
}

/// Liquida un mutuo vencido. `solicitante = Some(cliente)` exige que el
/// contrato sea suyo; `None` lo ejecuta el sistema u operador.
pub async fn liquidar(pool: &PgPool, contrato_id: Uuid, solicitante: Option<Uuid>) -> AppResult<ResultadoLiquidacion> {
    db::con_reintentos(|| liquidar_tx(pool, contrato_id, solicitante)).await
}

async fn liquidar_tx(pool: &PgPool, contrato_id: Uuid, solicitante: Option<Uuid>) -> AppResult<ResultadoLiquidacion> {
    let mut tx = db::begin(pool, Rol::Puente).await?;
    let hoy: NaiveDate = sqlx::query_scalar("SELECT current_date").fetch_one(&mut *tx).await?;
    let previo: Option<ContratoMutuo> = sqlx::query_as("SELECT * FROM sofom.contratos_mutuo WHERE id = $1")
        .bind(contrato_id)
        .fetch_optional(&mut *tx)
        .await?;
    let previo = previo
        .filter(|c| solicitante.map_or(true, |s| s == c.cliente_id))
        .ok_or_else(|| AppError::no_encontrado("contrato de mutuo no encontrado"))?;

    let clave_ifpe = clave_liquidacion(contrato_id, "ifpe");
    let cuenta_ifpe = ledger::bloquear_cuenta_ifpe(&mut tx, previo.cuenta_ifpe_origen_id).await?;
    if let Some(previa) = ledger::buscar_por_clave(&mut tx, &clave_ifpe).await? {
        return reconstruir_liquidacion(&mut tx, contrato_id, previa).await;
    }
    let reserva = ledger::bloquear_reserva(&mut tx).await?;
    let cuenta_sofom: CuentaSofom = sqlx::query_as("SELECT * FROM sofom.cuentas WHERE id = $1 FOR NO KEY UPDATE")
        .bind(previo.cuenta_sofom_id)
        .fetch_one(&mut *tx)
        .await?;
    let caja = bloquear_caja(&mut tx).await?;
    let contrato: ContratoMutuo = sqlx::query_as("SELECT * FROM sofom.contratos_mutuo WHERE id = $1 FOR NO KEY UPDATE")
        .bind(contrato_id)
        .fetch_one(&mut *tx)
        .await?;

    if contrato.estado != EstadoMutuo::Vigente {
        return Err(AppError::negocio("MUTUO_NO_VIGENTE", format!("el contrato está {:?}", contrato.estado)));
    }
    if hoy < contrato.fecha_vencimiento {
        return Err(AppError::negocio(
            "MUTUO_NO_VENCIDO",
            format!("el contrato vence el {}; el mutuo no admite retiro anticipado", contrato.fecha_vencimiento),
        ));
    }
    if contrato.principal_asignado > Decimal::ZERO {
        return Err(AppError::negocio(
            "MUTUO_CON_CARTERA_VIGENTE",
            format!("{} del principal sigue fondeando créditos no liquidados", contrato.principal_asignado),
        ));
    }
    ledger::exigir_acreditable(&cuenta_ifpe)?;
    // El interés se calcula con los términos aceptados, nunca con columnas alteradas.
    verificar_terminos(&contrato)?;

    let interes = tasas::interes(contrato.principal, contrato.tasa_anual, contrato.plazo_dias);
    // ISR retenido (LISR art. 54): sobre el capital, con la tasa de la LIF de
    // cada ejercicio del plazo. Un ejercicio sin tasa publicada detiene la
    // liquidación (ISR_TASA_NO_PUBLICADA): la tasa nunca se supone. Sin
    // interés no hay retención (la base de datos aplica la misma regla).
    let retenido = if interes > Decimal::ZERO {
        let tramos = isr::tramos(&mut tx, contrato.fecha_inicio, contrato.plazo_dias, true).await?;
        isr::retencion(contrato.principal, &tramos, interes)
    } else {
        Decimal::ZERO
    };
    let interes_neto = interes - retenido;
    let total = contrato.principal + interes_neto;
    // El efectivo que respalda a los DEMÁS inversionistas (su principal que no
    // está prestado, incluido el que los acreditados ya devolvieron) y el ISR
    // retenido por enterar no se tocan: el interés sale del capital propio de
    // la SOFOM. Usar el dinero de otro inversionista sería prestar corto para
    // pagar largo. La base de datos aplica la misma fórmula al COMMIT
    // (sofom.requerido_liquidez). El ISR de este contrato se queda en la caja
    // y pasa a ser parte de lo requerido, así que la caja debe cubrir el
    // principal y el interés bruto.
    let requerido_otros: Decimal =
        sqlx::query_scalar("SELECT sofom.requerido_liquidez($1)").bind(contrato.id).fetch_one(&mut *tx).await?;
    if caja.saldo - (contrato.principal + interes) < requerido_otros {
        return Err(AppError::negocio(
            "LIQUIDEZ_SOFOM_INSUFICIENTE",
            "la SOFOM no tiene capital propio suficiente para pagar el interés de este mutuo; \
             se requiere una aportación de capital",
        ));
    }
    let tx_ifpe_id = Uuid::new_v4();
    let tx_retorno_id = Uuid::new_v4();
    let concepto = format!("Liquidación de mutuo folio {}", contrato.folio);

    // IFPE primero (orden de locks): el efectivo regresa a la custodia, 1:1 con el pasivo.
    sqlx::query("UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + $1 WHERE id = $2")
        .bind(total)
        .bind(cuenta_ifpe.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE ifpe.reserva_custodia SET saldo = saldo + $1 WHERE id = $2")
        .bind(total)
        .bind(reserva.id)
        .execute(&mut *tx)
        .await?;
    let tx_ifpe = ledger::insertar_tx_ifpe(
        &mut tx,
        NuevaTxIfpe {
            id: tx_ifpe_id,
            tipo: TipoTxIfpe::RetornoDeSofom,
            origen: None,
            destino: Some(cuenta_ifpe.id),
            reserva: Some(reserva.id),
            monto: total,
            concepto: Some(&concepto),
            referencia_externa: None,
            clave: &clave_ifpe,
            espejo: Some(tx_retorno_id),
        },
    )
    .await?;

    // SOFOM: vencimiento, interés, retorno del efectivo y cierre del contrato.
    sqlx::query("UPDATE sofom.contratos_mutuo SET estado = 'VENCIDO', interes_pagado = $1 WHERE id = $2")
        .bind(interes)
        .bind(contrato.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado - $1, saldo_disponible = saldo_disponible + $1 WHERE id = $2",
    )
    .bind(contrato.principal)
    .bind(cuenta_sofom.id)
    .execute(&mut *tx)
    .await?;
    let mut movimientos = vec![
        insertar_tx_sofom(
            &mut tx,
            NuevaTxSofom {
                id: Uuid::new_v4(),
                tipo: TipoTxSofom::VencimientoMutuo,
                cuenta: Some(cuenta_sofom.id),
                contrato: Some(contrato.id),
                credito: None,
                caja: None,
                monto: contrato.principal,
                concepto: Some(&concepto),
                clave: &clave_liquidacion(contrato_id, "vencimiento"),
                espejo: None,
            },
        )
        .await?,
    ];
    if interes > Decimal::ZERO {
        sqlx::query("UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible + $1 WHERE id = $2")
            .bind(interes)
            .bind(cuenta_sofom.id)
            .execute(&mut *tx)
            .await?;
        movimientos.push(
            insertar_tx_sofom(
                &mut tx,
                NuevaTxSofom {
                    id: Uuid::new_v4(),
                    tipo: TipoTxSofom::PagoInteresMutuo,
                    cuenta: Some(cuenta_sofom.id),
                    contrato: Some(contrato.id),
                    credito: None,
                    caja: Some(caja.id),
                    monto: interes,
                    concepto: Some(&concepto),
                    clave: &clave_liquidacion(contrato_id, "interes"),
                    espejo: None,
                },
            )
            .await?,
        );
    }
    if retenido > Decimal::ZERO {
        // El ISR sale de la cuenta del cliente y se queda en la caja: la base
        // de datos recalcula el monto, abre el renglón inmutable de la cuenta
        // por pagar (sofom.isr_retenido) y al cerrar el contrato verifica que
        // la bóveda reciba exactamente principal + interés − ISR.
        sqlx::query("UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - $1 WHERE id = $2")
            .bind(retenido)
            .bind(cuenta_sofom.id)
            .execute(&mut *tx)
            .await?;
        let concepto_isr = format!("ISR del interés, LISR art. 54 (mutuo folio {})", contrato.folio);
        movimientos.push(
            insertar_tx_sofom(
                &mut tx,
                NuevaTxSofom {
                    id: Uuid::new_v4(),
                    tipo: TipoTxSofom::RetencionIsr,
                    cuenta: Some(cuenta_sofom.id),
                    contrato: Some(contrato.id),
                    credito: None,
                    caja: None,
                    monto: retenido,
                    concepto: Some(&concepto_isr),
                    clave: &clave_liquidacion(contrato_id, "isr"),
                    espejo: None,
                },
            )
            .await?,
        );
    }
    sqlx::query("UPDATE sofom.caja SET saldo = saldo - $1 WHERE id = $2")
        .bind(total)
        .bind(caja.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - $1 WHERE id = $2")
        .bind(total)
        .bind(cuenta_sofom.id)
        .execute(&mut *tx)
        .await?;
    movimientos.push(
        insertar_tx_sofom(
            &mut tx,
            NuevaTxSofom {
                id: tx_retorno_id,
                tipo: TipoTxSofom::RetornoAIfpe,
                cuenta: Some(cuenta_sofom.id),
                contrato: Some(contrato.id),
                credito: None,
                caja: Some(caja.id),
                monto: total,
                concepto: Some(&concepto),
                clave: &clave_liquidacion(contrato_id, "retorno"),
                espejo: Some(tx_ifpe.id),
            },
        )
        .await?,
    );
    let contrato: ContratoMutuo =
        sqlx::query_as("UPDATE sofom.contratos_mutuo SET estado = 'LIQUIDADO' WHERE id = $1 RETURNING *")
            .bind(contrato.id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    tracing::info!(
        contrato = %contrato.id,
        folio = contrato.folio,
        %total,
        isr = %retenido,
        "mutuo liquidado y retornado a la IFPE"
    );
    Ok(ResultadoLiquidacion {
        contrato,
        interes,
        isr: retenido,
        interes_neto,
        total_retornado: total,
        tx_ifpe,
        movimientos_sofom: movimientos,
        idempotente: false,
    })
}

async fn reconstruir_liquidacion(
    tx: &mut Tx,
    contrato_id: Uuid,
    previa: TransaccionIfpe,
) -> AppResult<ResultadoLiquidacion> {
    let contrato: ContratoMutuo = sqlx::query_as("SELECT * FROM sofom.contratos_mutuo WHERE id = $1")
        .bind(contrato_id)
        .fetch_one(&mut **tx)
        .await?;
    let movimientos: Vec<TransaccionSofom> = sqlx::query_as(
        "SELECT * FROM sofom.transacciones WHERE contrato_id = $1 AND clave_idempotencia LIKE $2 ORDER BY secuencia",
    )
    .bind(contrato_id)
    .bind(format!("sistema:liquidacion:{contrato_id}:%"))
    .fetch_all(&mut **tx)
    .await?;
    let retenido =
        movimientos.iter().filter(|m| m.tipo == TipoTxSofom::RetencionIsr).fold(Decimal::ZERO, |a, m| a + m.monto);
    Ok(ResultadoLiquidacion {
        interes: contrato.interes_pagado,
        isr: dinero::con_escala(retenido),
        interes_neto: dinero::con_escala(contrato.interes_pagado - retenido),
        total_retornado: previa.monto,
        contrato,
        tx_ifpe: previa,
        movimientos_sofom: movimientos,
        idempotente: true,
    })
}

/// Contratos vigentes ya vencidos y sin cartera viva (candidatos a liquidación automática).
pub async fn contratos_por_liquidar(pool: &PgPool, limite: i64) -> AppResult<Vec<Uuid>> {
    let mut tx = db::begin_lectura(pool, Rol::Puente).await?;
    let ids = sqlx::query_scalar(
        "SELECT id FROM sofom.contratos_mutuo \
         WHERE estado = 'VIGENTE' AND fecha_vencimiento <= current_date AND principal_asignado = 0 \
         ORDER BY fecha_vencimiento, folio LIMIT $1",
    )
    .bind(limite)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ids)
}

/// Mutuos vencidos que no pueden liquidarse porque aún fondean créditos
/// vencidos sin castigar (folio, principal comprometido). Requieren gestión de
/// cobranza o castigo; las tareas de fondo los reportan en cada ciclo.
pub async fn contratos_bloqueados_por_cartera(pool: &PgPool) -> AppResult<Vec<(i64, Decimal)>> {
    let mut tx = db::begin_lectura(pool, Rol::Puente).await?;
    let filas = sqlx::query_as(
        "SELECT folio, principal_asignado FROM sofom.contratos_mutuo \
         WHERE estado = 'VIGENTE' AND fecha_vencimiento <= current_date AND principal_asignado > 0 \
         ORDER BY fecha_vencimiento, folio",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}
