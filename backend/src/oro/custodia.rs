//! Comisión de custodia del oro asignado: almacenaje y seguro (migración 0036).
//!
//! Al cerrar cada mes de la Ciudad de México, cada cuenta en oro paga la tarifa
//! vigente al inicio del mes (`ifpe.tarifas_custodia`: puntos base anuales,
//! Actual/365) sobre el saldo de cierre de cada día del mes. La base de datos
//! calcula la comisión del ledger (`ifpe.comision_custodia_oro`) y no acepta
//! otro monto; aquí solo se cobra. Se cobra en oro, con un movimiento
//! `COMISION_CUSTODIA_AUC` que baja la cuenta y la reserva del fideicomiso,
//! valuado al precio medio vigente: para el SAT es una enajenación, y su lote
//! fiscal lo escribe la base de datos. Si el saldo ya no alcanza, se cobra lo
//! que hay y el resto se condona. El cobro de cada mes queda registrado,
//! aunque sea cero.
//!
//! Qué meses se cobran: los cerrados desde el primer movimiento de la cuenta en
//! los que tuvo saldo al empezar o algún movimiento (en los demás no hay nada
//! que cobrar). Una bóveda congelada o cerrada no se carga mientras lo esté (la
//! guardia del ledger del oro tampoco lo deja): su mes queda pendiente y se
//! cobra en la primera pasada después. Sin un precio que se ofrezca (fuera de
//! operación o atrasado) no se cobra: el mes espera a la siguiente pasada.
//!
//! Candados: la bóveda MXN del cliente primero (1 del orden global; es la fila
//! que actualiza un congelamiento, así que el cobro y el congelamiento no se
//! cruzan), después su cuenta en oro y al final el fideicomiso.

use chrono::NaiveDate;
use rust_decimal::{Decimal, RoundingStrategy};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{
    config::Config,
    db::{self, Rol},
    error::{AppError, AppResult},
    ledger,
};

use super::{NuevaTxOro, Uso};

/// La comisión de un mes de una cuenta, como la calcula la base de datos.
#[derive(Debug, Clone, FromRow)]
struct Comision {
    dias: i32,
    tarifa_id: Option<Uuid>,
    tasa_anual_pb: i32,
    saldo_promedio_mg: Decimal,
    comision_mg: Decimal,
}

/// Un mes por cobrar de una cuenta en oro.
#[derive(Debug, Clone, Copy, PartialEq, Eq, FromRow)]
pub struct MesPendiente {
    pub cuenta_oro_id: Uuid,
    pub periodo: NaiveDate,
}

/// Lo que pasó con un mes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cobro {
    /// Se cobró `cobrado_mg` (y se condonó `condonado_mg`, si el saldo no alcanzó).
    Cobrado { cobrado_mg: Decimal, condonado_mg: Decimal },
    /// No había nada que cargar: comisión cero, o ya sin saldo (se condonó toda).
    SinCargo { condonado_mg: Decimal },
    /// Otra pasada ya lo cobró.
    YaCobrado,
}

/// El resumen de una pasada.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ResumenCustodia {
    /// Meses por cobrar que encontró la pasada.
    pub pendientes: u64,
    pub cobrados: u64,
    pub sin_cargo: u64,
    /// Bóveda congelada o cerrada, o sin precio ofrecido: el mes espera.
    pub en_espera: u64,
    pub errores: u64,
}

/// Los meses cerrados por cobrar, del más antiguo al más reciente (hasta `limite`).
pub async fn pendientes(pool: &PgPool, limite: i64) -> AppResult<Vec<MesPendiente>> {
    let mut tx = db::begin(pool, Rol::Oro).await?;
    let meses = sqlx::query_as(
        "WITH cuentas AS ( \
             SELECT o.id, date_trunc('month', min(ifpe.dia_cdmx(t.creado_en)))::date AS desde \
               FROM ifpe.cuentas_oro o \
               JOIN ifpe.transacciones_oro t ON o.id IN (t.cuenta_origen_id, t.cuenta_destino_id) \
              GROUP BY o.id \
         ), meses AS ( \
             SELECT c.id AS cuenta_oro_id, p.periodo::date AS periodo \
               FROM cuentas c \
              CROSS JOIN LATERAL generate_series(c.desde, \
                                                 (date_trunc('month', ifpe.dia_cdmx(now())) - interval '1 month')::date, \
                                                 interval '1 month') AS p(periodo) \
         ) \
         SELECT m.cuenta_oro_id, m.periodo FROM meses m \
          WHERE NOT EXISTS (SELECT 1 FROM ifpe.cobros_custodia_oro x \
                             WHERE x.cuenta_oro_id = m.cuenta_oro_id AND x.periodo = m.periodo) \
            AND ((SELECT coalesce(sum(CASE WHEN t.cuenta_destino_id = m.cuenta_oro_id THEN t.monto_mg \
                                           ELSE -t.monto_mg END), 0) \
                    FROM ifpe.transacciones_oro t \
                   WHERE m.cuenta_oro_id IN (t.cuenta_origen_id, t.cuenta_destino_id) \
                     AND t.creado_en < ifpe.fin_dia_cdmx(m.periodo - 1)) > 0 \
                 OR EXISTS (SELECT 1 FROM ifpe.transacciones_oro t \
                             WHERE m.cuenta_oro_id IN (t.cuenta_origen_id, t.cuenta_destino_id) \
                               AND t.creado_en >= ifpe.fin_dia_cdmx(m.periodo - 1) \
                               AND t.creado_en < ifpe.fin_dia_cdmx((m.periodo + interval '1 month')::date - 1))) \
          ORDER BY m.periodo, m.cuenta_oro_id \
          LIMIT $1",
    )
    .bind(limite.clamp(1, 10_000))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(meses)
}

/// La clave del movimiento del cobro de un mes: una por cuenta y mes.
fn clave(m: &MesPendiente) -> String {
    format!("custodia:{}:{}", m.cuenta_oro_id, m.periodo)
}

/// Cobra la comisión de custodia de un mes cerrado de una cuenta.
pub async fn cobrar(pool: &PgPool, config: &Config, m: MesPendiente) -> AppResult<Cobro> {
    db::con_reintentos(|| cobrar_tx(pool, config, m)).await
}

async fn cobrar_tx(pool: &PgPool, config: &Config, m: MesPendiente) -> AppResult<Cobro> {
    let mut tx = db::begin(pool, Rol::Oro).await?;
    // 1. La bóveda MXN del cliente (primer candado).
    let (cliente_id, cuenta_ifpe_id): (Uuid, Uuid) =
        sqlx::query_as("SELECT cliente_id, cuenta_ifpe_id FROM ifpe.cuentas_oro WHERE id = $1")
            .bind(m.cuenta_oro_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::no_encontrado("cuenta en oro no encontrada"))?;
    let cuenta = ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_ifpe_id).await?;

    // 2. Una pasada anterior (o concurrente, ya confirmada) lo cobró.
    let ya: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM ifpe.cobros_custodia_oro WHERE cuenta_oro_id = $1 AND periodo = $2)",
    )
    .bind(m.cuenta_oro_id)
    .bind(m.periodo)
    .fetch_one(&mut *tx)
    .await?;
    if ya {
        return Ok(Cobro::YaCobrado);
    }

    // 3. La comisión que el ledger justifica y lo que la cuenta tiene.
    let c: Comision = sqlx::query_as(
        "SELECT dias, tarifa_id, tasa_anual_pb, saldo_promedio_mg, comision_mg FROM ifpe.comision_custodia_oro($1, $2)",
    )
    .bind(m.cuenta_oro_id)
    .bind(m.periodo)
    .fetch_one(&mut *tx)
    .await?;
    let saldo = super::bloquear_cuenta(&mut tx, m.cuenta_oro_id).await?.saldo_mg;
    let cobrado = c.comision_mg.min(saldo).max(Decimal::ZERO);
    let condonado = c.comision_mg - cobrado;
    let id = Uuid::new_v4();

    // 4. El cargo en oro, si lo hay: valuado a la media que se ofrece.
    let (precio, valor, tx_oro_id) = if cobrado > Decimal::ZERO {
        ledger::exigir_debitable(&cuenta)?;
        let precio = super::media_ofrecida(&mut tx, config).await?;
        let valor = (cobrado * precio / Decimal::from(1000)).round_dp_with_strategy(2, RoundingStrategy::ToZero);
        let reserva = super::fideicomiso(&mut tx, config, Uso::Cargar, cobrado).await?;
        super::mover_saldo(&mut tx, m.cuenta_oro_id, -cobrado).await?;
        super::mover_reserva(&mut tx, reserva, -cobrado).await?;
        let t = super::insertar_tx_oro(
            &mut tx,
            NuevaTxOro {
                id: Uuid::new_v4(),
                tipo: "COMISION_CUSTODIA_AUC",
                origen: Some(m.cuenta_oro_id),
                destino: None,
                reserva: Some(reserva),
                monto_mg: cobrado,
                referencia: id,
                clave: &clave(&m),
            },
        )
        .await?;
        (Some(precio), Some(valor), Some(t.id))
    } else {
        (None, None, None)
    };

    // 5. El cobro: la base de datos lo revisa contra el ledger y escribe su lote fiscal.
    sqlx::query(
        "INSERT INTO ifpe.cobros_custodia_oro \
         (id, cliente_id, cuenta_oro_id, periodo, dias, tarifa_id, tasa_anual_pb, saldo_promedio_mg, comision_mg, \
          cobrado_mg, condonado_mg, precio_referencia, valor_mxn, tx_oro_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
    )
    .bind(id)
    .bind(cliente_id)
    .bind(m.cuenta_oro_id)
    .bind(m.periodo)
    .bind(c.dias)
    .bind(c.tarifa_id)
    .bind(c.tasa_anual_pb)
    .bind(c.saldo_promedio_mg)
    .bind(c.comision_mg)
    .bind(cobrado)
    .bind(condonado)
    .bind(precio)
    .bind(valor)
    .bind(tx_oro_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(if cobrado > Decimal::ZERO {
        Cobro::Cobrado { cobrado_mg: cobrado, condonado_mg: condonado }
    } else {
        Cobro::SinCargo { condonado_mg: condonado }
    })
}

/// Un mes que espera: la bóveda no se puede cargar hoy o no hay precio que se ofrezca.
fn espera(e: &AppError) -> bool {
    matches!(e.codigo(), "OPERACION_NO_DISPONIBLE" | "CUENTA_CONGELADA" | "CUENTA_CERRADA" | "ORO_NO_DISPONIBLE")
}

/// Una pasada del cobro: hasta `limite` meses pendientes, cada uno en su
/// transacción. Un mes que falla no detiene a los demás.
pub async fn cobrar_pendientes(pool: &PgPool, config: &Config, limite: i64) -> AppResult<ResumenCustodia> {
    let meses = pendientes(pool, limite).await?;
    let mut r = ResumenCustodia { pendientes: meses.len() as u64, ..Default::default() };
    for m in meses {
        match cobrar(pool, config, m).await {
            Ok(Cobro::Cobrado { .. }) => r.cobrados += 1,
            Ok(Cobro::SinCargo { .. }) => r.sin_cargo += 1,
            Ok(Cobro::YaCobrado) => {}
            Err(e) if espera(&e) => r.en_espera += 1,
            Err(e) => {
                r.errores += 1;
                tracing::error!(
                    cuenta_oro = %m.cuenta_oro_id,
                    periodo = %m.periodo,
                    codigo = e.codigo(),
                    error = %e.detalle(),
                    "no se pudo cobrar la comisión de custodia del oro"
                );
            }
        }
    }
    Ok(r)
}
