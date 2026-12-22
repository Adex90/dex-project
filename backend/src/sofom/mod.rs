//! División de crédito (SOFOM).
//!
//! - [`puente`]: el único camino IFPE -> SOFOM. Convierte saldo disponible de
//!   la bóveda en un contrato de mutuo a plazo fijo (rol `sc_puente`), y lo
//!   regresa a la bóveda al vencimiento con sus intereses.
//! - [`credito`]: originación de crédito fondeado al 100% por mutuos cuyo
//!   vencimiento es igual o posterior al del crédito (rol `sc_sofom`).
//! - [`tasas`]: plazos admitidos y tasa anual de cada uno.
//! - [`isr`]: la retención de ISR sobre el interés de cada mutuo (LISR art. 54).

pub mod credito;
pub mod isr;
pub mod puente;
pub mod tasas;

use std::collections::HashMap;

use rust_decimal::Decimal;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    db::{self, Tx},
    dinero,
    error::{AppError, AppResult},
    ledger::hash,
    models::sofom::{Caja, ContratoMutuo, CuentaSofom, EstadoMutuo, TipoTxSofom, TransaccionSofom},
};

pub(crate) struct NuevaTxSofom<'a> {
    pub id: Uuid,
    pub tipo: TipoTxSofom,
    pub cuenta: Option<Uuid>,
    pub contrato: Option<Uuid>,
    pub credito: Option<Uuid>,
    pub caja: Option<Uuid>,
    pub monto: Decimal,
    pub concepto: Option<&'a str>,
    pub clave: &'a str,
    pub espejo: Option<Uuid>,
}

/// Inserta un movimiento del ledger SOFOM y verifica el hash calculado por la base de datos.
pub(crate) async fn insertar_tx_sofom(tx: &mut Tx, n: NuevaTxSofom<'_>) -> AppResult<TransaccionSofom> {
    let t: TransaccionSofom = sqlx::query_as(
        "INSERT INTO sofom.transacciones \
         (id, tipo, cuenta_id, contrato_id, credito_id, caja_id, monto, concepto, clave_idempotencia, ref_movimiento_espejo) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *",
    )
    .bind(n.id)
    .bind(n.tipo)
    .bind(n.cuenta)
    .bind(n.contrato)
    .bind(n.credito)
    .bind(n.caja)
    .bind(n.monto)
    .bind(n.concepto)
    .bind(n.clave)
    .bind(n.espejo)
    .fetch_one(&mut **tx)
    .await?;
    let recalculado = hash::hash_sofom(&t);
    if recalculado != t.tx_hash {
        return Err(AppError::Integridad(format!(
            "SOFOM secuencia {}: tx_hash de la base de datos {} != recalculado {}",
            t.secuencia, t.tx_hash, recalculado
        )));
    }
    Ok(t)
}

/// Caja por defecto de la SOFOM (la activa más antigua), bloqueada.
pub(crate) async fn bloquear_caja(tx: &mut Tx) -> AppResult<Caja> {
    sqlx::query_as("SELECT * FROM sofom.caja WHERE activa ORDER BY creado_en, id LIMIT 1 FOR NO KEY UPDATE")
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| AppError::Interno(anyhow::anyhow!("no hay caja SOFOM activa")))
}

pub(crate) async fn buscar_tx_por_clave(tx: &mut Tx, clave: &str) -> AppResult<Option<TransaccionSofom>> {
    Ok(sqlx::query_as("SELECT * FROM sofom.transacciones WHERE clave_idempotencia = $1")
        .bind(clave)
        .fetch_optional(&mut **tx)
        .await?)
}

/// Posición de inversión de un cliente.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Posicion {
    pub cuenta: Option<CuentaSofom>,
    pub contratos: Vec<ContratoMutuo>,
    /// Principal en mutuos vigentes.
    pub total_invertido: Decimal,
    /// Interés (bruto) que pagarán los mutuos vigentes a su vencimiento.
    pub intereses_por_recibir: Decimal,
    /// El ISR de ese interés que se retendrá al liquidar (LISR art. 54; proyección).
    pub isr_al_vencimiento: Decimal,
    /// `intereses_por_recibir - isr_al_vencimiento`.
    pub intereses_netos_por_recibir: Decimal,
    /// El ISR de cada contrato con interés: el ya retenido de los liquidados y
    /// el proyectado de los vigentes.
    pub isr_contratos: Vec<IsrContrato>,
}

/// El ISR del interés de un contrato.
#[derive(Debug, Clone, serde::Serialize)]
pub struct IsrContrato {
    pub contrato_id: Uuid,
    pub interes: Decimal,
    pub isr: Decimal,
    pub interes_neto: Decimal,
    /// `true`: vigente, el monto es una proyección que se fija al liquidar.
    pub proyectado: bool,
    /// `false`: algún ejercicio del plazo aún no tiene tasa publicada (se usó la última).
    pub tasa_publicada: bool,
}

pub async fn posicion_de_cliente(pool: &PgPool, cliente_id: Uuid) -> AppResult<Posicion> {
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let cuenta: Option<CuentaSofom> =
        sqlx::query_as("SELECT * FROM sofom.cuentas WHERE cliente_id = $1 AND moneda = 'MXN'")
            .bind(cliente_id)
            .fetch_optional(&mut *tx)
            .await?;
    let contratos: Vec<ContratoMutuo> =
        sqlx::query_as("SELECT * FROM sofom.contratos_mutuo WHERE cliente_id = $1 ORDER BY folio DESC")
            .bind(cliente_id)
            .fetch_all(&mut *tx)
            .await?;
    let vigentes: Vec<&ContratoMutuo> = contratos
        .iter()
        .filter(|c| {
            c.estado == EstadoMutuo::Vigente && tasas::interes(c.principal, c.tasa_anual, c.plazo_dias) > Decimal::ZERO
        })
        .collect();
    let ids: Vec<Uuid> = vigentes.iter().map(|c| c.id).collect();
    let tramos: HashMap<Uuid, Vec<isr::Tramo>> = isr::tramos_de_contratos(&mut tx, &ids).await?.into_iter().collect();
    let retenidos: HashMap<Uuid, Decimal> = sqlx::query_as(
        "SELECT contrato_id, monto FROM sofom.isr_retenido WHERE cliente_id = $1 AND tipo = 'RETENCION'",
    )
    .bind(cliente_id)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    tx.commit().await?;

    let mut isr_contratos = Vec::new();
    for c in &contratos {
        if c.estado == EstadoMutuo::Vigente {
            let interes = tasas::interes(c.principal, c.tasa_anual, c.plazo_dias);
            let Some(t) = tramos.get(&c.id) else { continue };
            let p = isr::Proyeccion::de(c.principal, t, interes);
            isr_contratos.push(IsrContrato {
                contrato_id: c.id,
                interes,
                isr: p.isr,
                interes_neto: interes - p.isr,
                proyectado: true,
                tasa_publicada: p.tasa_publicada,
            });
        } else if c.interes_pagado > Decimal::ZERO {
            // Sin renglón: liquidado antes de la retención (0033), sin ISR retenido.
            let isr = dinero::con_escala(retenidos.get(&c.id).copied().unwrap_or(Decimal::ZERO));
            isr_contratos.push(IsrContrato {
                contrato_id: c.id,
                interes: c.interes_pagado,
                isr,
                interes_neto: c.interes_pagado - isr,
                proyectado: false,
                tasa_publicada: true,
            });
        }
    }
    let (total_invertido, intereses_por_recibir) = contratos
        .iter()
        .filter(|c| c.estado == EstadoMutuo::Vigente)
        .fold((Decimal::ZERO, Decimal::ZERO), |(p, i), c| {
            (p + c.principal, i + tasas::interes(c.principal, c.tasa_anual, c.plazo_dias))
        });
    let isr_al_vencimiento =
        dinero::con_escala(isr_contratos.iter().filter(|i| i.proyectado).fold(Decimal::ZERO, |a, i| a + i.isr));
    Ok(Posicion {
        cuenta,
        contratos,
        total_invertido,
        intereses_por_recibir,
        isr_al_vencimiento,
        intereses_netos_por_recibir: intereses_por_recibir - isr_al_vencimiento,
        isr_contratos,
    })
}
