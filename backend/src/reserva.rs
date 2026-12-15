//! Proof of Reserve: cortes del árbol Merkle de sumas y pruebas de inclusión.
//!
//! Un corte se genera en una foto consistente (REPEATABLE READ) con el rol
//! `sc_auditor`: saldos de todas las cuentas IFPE, estado agregado de la
//! reserva, suma de la reserva en custodia y cabeza del ledger. Antes de
//! publicar se comprueba que
//!
//! `Σ hojas == pasivo_clientes == activo_reserva == Σ reserva_custodia`,
//!
//! y la raíz se ancla al último `tx_hash` del ledger (`hash_ledger`), de modo
//! que el corte prueba el estado exacto tras ese movimiento. Las hojas (con su
//! sal aleatoria) se guardan para emitir pruebas de inclusión después.
//!
//! **Privacidad.** Un árbol de sumas solo es verificable si la prueba incluye
//! la suma de cada hermano; el primer hermano puede ser la hoja de otra cuenta,
//! así que una prueba revela *un* saldo ajeno. Lo que se protege es el
//! vínculo con la identidad: el `cuenta_id` va dentro del hash con una sal
//! aleatoria de 32 bytes, y el orden de las hojas se baraja en cada corte
//! (se ordenan por su hash salado), de modo que el vecino cambia de corte a
//! corte y no puede seguirse en el tiempo. Partir saldos en varias hojas
//! ocultaría también el monto exacto; queda como mejora futura.
//!
//! **Costo acotado.** Un corte recorre todas las cuentas. Solo puede haber uno
//! en curso (advisory lock) y una petición de cliente solo dispara uno si el
//! último tiene más de `CORTE_MIN_INTERVALO_SEG`. El árbol de cada corte se
//! verifica y construye una sola vez, fuera del ejecutor async, y se comparte
//! entre peticiones ([`CacheCortes`]): una prueba cuesta una consulta por
//! índice y O(log N) en memoria.
//!
//! **Anclas.** Cada corte publica `(secuencia_ledger, hash_ledger)`. El
//! historial completo de anclas es público (`GET /reserva/cortes`), de modo que
//! terceros pueden guardar copias: un ledger truncado o reescrito ya no
//! contiene esos hashes y el verificador de la cadena lo detecta.
//!
//! **Posiciones (0018).** El corte también compromete las posiciones abiertas
//! del mercado: un árbol de sumas por activo (hoja = cuenta y cantidad, con su
//! sal y el orden barajado), publicado junto a la raíz del efectivo con su
//! total, y el ancla del ledger del mercado. El árbol del efectivo no cambia.
//! La prueba de un cliente lleva la ruta de su hoja en cada árbol donde tiene
//! posición. No hay registro de la custodia de los subyacentes: la raíz de un
//! activo prueba la inclusión y el pasivo total, no su respaldo.
//!
//! **Divisas (0030).** El corte compromete también las cuentas en dólares: un
//! árbol de sumas (hoja = la bóveda MXN del cliente y su saldo en dólares,
//! con su sal y el orden barajado), con su total, la custodia en dólares que
//! lo respalda (igual al COMMIT, como en pesos) y el ancla del ledger en
//! dólares. A diferencia de las posiciones, aquí sí hay custodia: la raíz
//! prueba la inclusión y el respaldo. La prueba de un cliente lleva la ruta de
//! su hoja en dólares, si tiene saldo.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

use chrono::{DateTime, Utc};
use rand::RngCore;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    crypto::merkle::{self, ArbolSuma, Hoja, HojaDivisa, HojaPosicion, Lado, Nodo, Paso},
    db::{self, Rol},
    dinero,
    error::{AppError, AppResult},
    models::ifpe::{
        ActivoCorte, CorteReserva, DivisaCorte, EstadoReserva, HojaCorte, HojaDivisaCorte, HojaPosicionCorte,
        LedgerCabeza, ReservaCustodia,
    },
};

/// Estado de la reserva en tiempo real (público).
#[derive(Debug, Clone, Serialize)]
pub struct EstadoReservaVista {
    pub pasivo_clientes: Decimal,
    pub activo_reserva: Decimal,
    pub coeficiente_reserva: Decimal,
    pub reserva_100: bool,
    pub custodia: Vec<CustodiaVista>,
    pub ledger: LedgerCabeza,
    pub actualizado_en: DateTime<Utc>,
    /// Cada divisa en custodia (0030): hoy, los dólares.
    pub divisas: Vec<EstadoDivisaVista>,
}

/// El pasivo con clientes en una moneda y la custodia que lo respalda (0030).
#[derive(Debug, Clone, Serialize)]
pub struct EstadoDivisaVista {
    pub moneda: String,
    pub pasivo_clientes: Decimal,
    pub activo_reserva: Decimal,
    pub reserva_100: bool,
    pub custodia: Vec<CustodiaVista>,
    pub ledger: LedgerCabeza,
}

#[derive(Debug, Clone, Serialize)]
pub struct CustodiaVista {
    pub institucion: String,
    pub tipo: String,
    pub saldo: Decimal,
}

pub async fn estado_actual(pool: &PgPool) -> AppResult<EstadoReservaVista> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let estado: EstadoReserva = sqlx::query_as(
        "SELECT pasivo_clientes, activo_reserva, coeficiente_reserva, actualizado_en FROM ifpe.estado_reserva",
    )
    .fetch_one(&mut *tx)
    .await?;
    let custodia: Vec<ReservaCustodia> =
        sqlx::query_as("SELECT * FROM ifpe.reserva_custodia WHERE activa OR saldo > 0 ORDER BY creado_en, id")
            .fetch_all(&mut *tx)
            .await?;
    let ledger: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_cabeza").fetch_one(&mut *tx).await?;
    let (pasivo_usd, activo_usd): (Decimal, Decimal) =
        sqlx::query_as("SELECT pasivo_clientes, activo_reserva FROM ifpe.estado_reserva_divisas WHERE moneda = 'USD'")
            .fetch_one(&mut *tx)
            .await?;
    let custodia_usd: Vec<(String, Decimal)> = sqlx::query_as(
        "SELECT institucion, saldo FROM ifpe.reserva_divisas WHERE moneda = 'USD' AND (activa OR saldo > 0) \
          ORDER BY creado_en, id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let ledger_usd: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_divisas_cabeza")
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    let usd = EstadoDivisaVista {
        moneda: "USD".into(),
        reserva_100: pasivo_usd == activo_usd,
        pasivo_clientes: pasivo_usd,
        activo_reserva: activo_usd,
        custodia: custodia_usd
            .into_iter()
            .map(|(institucion, saldo)| CustodiaVista { institucion, tipo: "BANCO_CUSTODIO".into(), saldo })
            .collect(),
        ledger: ledger_usd,
    };
    Ok(EstadoReservaVista {
        divisas: vec![usd],
        reserva_100: estado.pasivo_clientes == estado.activo_reserva,
        pasivo_clientes: estado.pasivo_clientes,
        activo_reserva: estado.activo_reserva,
        coeficiente_reserva: estado.coeficiente_reserva,
        custodia: custodia
            .into_iter()
            .map(|r| CustodiaVista { institucion: r.institucion, tipo: r.tipo, saldo: r.saldo })
            .collect(),
        ledger,
        actualizado_en: estado.actualizado_en,
    })
}

#[derive(sqlx::FromRow)]
struct FilaHoja {
    cuenta_id: Uuid,
    saldo_total: Decimal,
    saldo_disponible: Decimal,
    saldo_bloqueado: Decimal,
    saldo_comprometido: Decimal,
}

/// Una posición abierta y la cuenta IFPE de su cliente (`None` si no la tiene:
/// el corte no se publica).
#[derive(sqlx::FromRow)]
struct FilaPosicion {
    ticker: String,
    cuenta_id: Option<Uuid>,
    cantidad: Decimal,
}

/// El árbol de una divisa listo para publicar: hojas en su orden barajado (0030).
struct ArbolDivisaNuevo {
    hojas: Vec<HojaDivisa>,
    hashes: Vec<merkle::Hash>,
    raiz: Nodo,
}

/// Árbol de un activo listo para publicar: hojas en su orden barajado.
struct ArbolActivoNuevo {
    ticker: String,
    hojas: Vec<HojaPosicion>,
    hashes: Vec<merkle::Hash>,
    raiz: Nodo,
}

fn aleatorio_32() -> [u8; 32] {
    let mut sal = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut sal);
    sal
}

fn unidades(monto: Decimal) -> AppResult<u128> {
    dinero::a_unidades(monto).ok_or_else(|| AppError::Integridad(format!("saldo inválido en árbol: {monto}")))
}

fn monto(unidades: u128) -> AppResult<Decimal> {
    dinero::desde_unidades(unidades).ok_or_else(|| AppError::Integridad("suma fuera de rango".into()))
}

/// Ejecuta trabajo de CPU (hashes del árbol) en el pool bloqueante de tokio.
async fn bloqueante<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::Integridad(format!("cálculo del árbol Merkle abortado: {e}")))?
}

/// Reproduce el ledger IFPE completo en SQL (agregado por cuenta y por reserva)
/// y cuenta los saldos vivos que no coinciden. Se ejecuta en la misma foto que
/// el corte, así que las hojas publicadas son saldos que el ledger justifica.
///
/// Cada tipo de movimiento se nombra con su efecto, como en
/// `ifpe.fn_aplicar_tx_a_sombras`: abonan al cliente y a la reserva DEPOSITO,
/// RETORNO_DE_SOFOM, VENTA_MERCADO, VENTA_DIVISAS y VENTA_ORO; cargan a ambos
/// RETIRO, TRASPASO_A_SOFOM, COMPRA_MERCADO (0013), COMPRA_DIVISAS (0030) y
/// COMPRA_ORO (0036). TRANSFERENCIA mueve entre cuentas, las retenciones entre
/// el disponible y el bloqueado de una, y COMPROMISO_ORDEN / LIBERACION_ORDEN
/// (0015) entre su disponible y su comprometido. Los dólares se reproducen
/// igual, de su propio ledger: COMPRA_DIVISAS abona a la cuenta en dólares y a
/// su custodia, VENTA_DIVISAS les carga. El oro también, de su ledger en
/// miligramos (`ifpe.fn_aplicar_tx_oro_a_sombras`): el destino de un
/// movimiento recibe, su origen entrega, y el fideicomiso que nombra sube con
/// lo que entra a una cuenta y baja con lo que sale de ella. Un tipo que no
/// esté aquí no mueve nada en la reproducción, y el saldo que sí movió aparece
/// como descuadre.
const SQL_SALDOS_SIN_LEDGER: &str = "\
    WITH mov AS ( \
        SELECT cuenta_destino_id AS id, monto AS d, 0::numeric AS b, 0::numeric AS k FROM ifpe.transacciones \
         WHERE tipo IN ('DEPOSITO', 'RETORNO_DE_SOFOM', 'VENTA_MERCADO', 'VENTA_DIVISAS', 'VENTA_ORO', 'TRANSFERENCIA') \
        UNION ALL SELECT cuenta_origen_id, -monto, 0, 0 FROM ifpe.transacciones \
         WHERE tipo IN ('RETIRO', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS', 'COMPRA_ORO', 'TRANSFERENCIA') \
        UNION ALL SELECT cuenta_origen_id, -monto, monto, 0 FROM ifpe.transacciones WHERE tipo = 'RETENCION' \
        UNION ALL SELECT cuenta_origen_id, monto, -monto, 0 FROM ifpe.transacciones WHERE tipo = 'LIBERACION_RETENCION' \
        UNION ALL SELECT cuenta_origen_id, -monto, 0, monto FROM ifpe.transacciones WHERE tipo = 'COMPROMISO_ORDEN' \
        UNION ALL SELECT cuenta_origen_id, monto, 0, -monto FROM ifpe.transacciones WHERE tipo = 'LIBERACION_ORDEN' \
    ), cuentas AS (SELECT id, sum(d) AS d, sum(b) AS b, sum(k) AS k FROM mov GROUP BY id), \
    reservas AS ( \
        SELECT reserva_id AS id, \
               sum(CASE WHEN tipo IN ('DEPOSITO', 'RETORNO_DE_SOFOM', 'VENTA_MERCADO', 'VENTA_DIVISAS', 'VENTA_ORO') THEN monto \
                        WHEN tipo IN ('RETIRO', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS', 'COMPRA_ORO') \
                        THEN -monto END) AS s \
          FROM ifpe.transacciones WHERE reserva_id IS NOT NULL GROUP BY reserva_id \
    ), \
    usd AS ( \
        SELECT cuenta_divisas_id AS id, reserva_id, \
               CASE tipo WHEN 'COMPRA_DIVISAS' THEN monto ELSE -monto END AS d FROM ifpe.transacciones_divisas \
    ), \
    cuentas_usd AS (SELECT id, sum(d) AS d FROM usd GROUP BY id), \
    reservas_usd AS (SELECT reserva_id AS id, sum(d) AS s FROM usd GROUP BY reserva_id), \
    oro AS ( \
        SELECT cuenta_destino_id AS id, monto_mg AS d FROM ifpe.transacciones_oro WHERE cuenta_destino_id IS NOT NULL \
        UNION ALL SELECT cuenta_origen_id, -monto_mg FROM ifpe.transacciones_oro WHERE cuenta_origen_id IS NOT NULL \
    ), \
    oro_cuentas AS (SELECT id, sum(d) AS d FROM oro GROUP BY id), \
    oro_reservas AS ( \
        SELECT reserva_oro_id AS id, \
               sum(CASE WHEN cuenta_destino_id IS NOT NULL THEN monto_mg ELSE -monto_mg END) AS s \
          FROM ifpe.transacciones_oro WHERE reserva_oro_id IS NOT NULL GROUP BY reserva_oro_id \
    ) \
    SELECT (SELECT count(*) FROM ifpe.cuentas c FULL JOIN cuentas r ON r.id = c.id \
             WHERE coalesce(c.saldo_disponible, 0) <> coalesce(r.d, 0) \
                OR coalesce(c.saldo_bloqueado, 0) <> coalesce(r.b, 0) \
                OR coalesce(c.saldo_comprometido, 0) <> coalesce(r.k, 0)) \
         + (SELECT count(*) FROM ifpe.reserva_custodia c FULL JOIN reservas r ON r.id = c.id \
             WHERE coalesce(c.saldo, 0) <> coalesce(r.s, 0)) \
         + (SELECT count(*) FROM ifpe.cuentas_divisas c FULL JOIN cuentas_usd r ON r.id = c.id \
             WHERE coalesce(c.saldo_disponible, 0) <> coalesce(r.d, 0)) \
         + (SELECT count(*) FROM ifpe.reserva_divisas c FULL JOIN reservas_usd r ON r.id = c.id \
             WHERE coalesce(c.saldo, 0) <> coalesce(r.s, 0)) \
         + (SELECT count(*) FROM ifpe.cuentas_oro c FULL JOIN oro_cuentas r ON r.id = c.id \
             WHERE coalesce(c.saldo_mg, 0) <> coalesce(r.d, 0)) \
         + (SELECT count(*) FROM ifpe.reserva_oro c FULL JOIN oro_reservas r ON r.id = c.id \
             WHERE coalesce(c.saldo_mg, 0) <> coalesce(r.s, 0))";

/// Cuántos saldos vivos (cuentas IFPE, en dólares y en oro, y sus reservas en
/// custodia) no justifica la reproducción de sus ledgers; 0 si todos cuadran.
/// El corte la exige en su misma foto. Las pruebas de integración la exigen
/// después de cada camino del dinero (`verificar_invariantes`): un tipo de
/// movimiento que esta consulta no conozca falla allí, y no en el primer corte
/// que lo encuentre.
pub async fn saldos_sin_ledger(conexion: &mut PgConnection) -> AppResult<i64> {
    Ok(sqlx::query_scalar(SQL_SALDOS_SIN_LEDGER).fetch_one(conexion).await?)
}

/// Clave del advisory lock que serializa la generación de cortes.
const LOCK_CORTE: i64 = 0x5343_504f_5200_0001; // "SCPOR\0\0\1"

/// Genera y publica un corte de Proof of Reserve.
pub async fn generar_corte(pool: &PgPool) -> AppResult<CorteReserva> {
    db::con_reintentos(|| generar_corte_tx(pool)).await
}

async fn generar_corte_tx(pool: &PgPool) -> AppResult<CorteReserva> {
    let mut tx = db::begin_instantanea(pool, Rol::Auditor).await?;
    let libre: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1)").bind(LOCK_CORTE).fetch_one(&mut *tx).await?;
    if !libre {
        return Err(AppError::conflicto("CORTE_EN_CURSO", "ya se está generando un corte de reserva"));
    }
    let filas: Vec<FilaHoja> = sqlx::query_as(
        "SELECT cuenta_id, saldo_total, saldo_disponible, saldo_bloqueado, saldo_comprometido \
         FROM ifpe.v_hojas_reserva ORDER BY cuenta_id",
    )
    .fetch_all(&mut *tx)
    .await?;
    // Posiciones abiertas del mercado con la cuenta de su cliente, en la misma foto (0018).
    let posiciones: Vec<FilaPosicion> = sqlx::query_as(
        "SELECT p.ticker, c.id AS cuenta_id, p.cantidad FROM mercado.posiciones p \
         LEFT JOIN ifpe.cuentas c ON c.cliente_id = p.cliente_id AND c.moneda = 'MXN' \
         WHERE p.cantidad > 0 ORDER BY p.ticker, c.id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let cabeza_mercado: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM mercado.ledger_cabeza").fetch_one(&mut *tx).await?;
    // Las cuentas en dólares con saldo, con la bóveda MXN de su cliente; el
    // pasivo, la custodia y la cabeza del ledger en dólares (0030), en la misma foto.
    let dolares: Vec<(Uuid, Decimal)> = sqlx::query_as(
        "SELECT cuenta_ifpe_id, saldo_disponible FROM ifpe.cuentas_divisas \
          WHERE moneda = 'USD' AND saldo_disponible > 0 ORDER BY cuenta_ifpe_id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let (pasivo_usd, activo_usd): (Decimal, Decimal) =
        sqlx::query_as("SELECT pasivo_clientes, activo_reserva FROM ifpe.estado_reserva_divisas WHERE moneda = 'USD'")
            .fetch_one(&mut *tx)
            .await?;
    let custodia_usd: Decimal =
        sqlx::query_scalar("SELECT coalesce(sum(saldo), 0) FROM ifpe.reserva_divisas WHERE moneda = 'USD'")
            .fetch_one(&mut *tx)
            .await?;
    let cabeza_usd: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_divisas_cabeza")
            .fetch_one(&mut *tx)
            .await?;
    let estado: EstadoReserva = sqlx::query_as(
        "SELECT pasivo_clientes, activo_reserva, coeficiente_reserva, actualizado_en FROM ifpe.estado_reserva",
    )
    .fetch_one(&mut *tx)
    .await?;
    let reserva_custodia: Decimal =
        sqlx::query_scalar("SELECT coalesce(sum(saldo), 0) FROM ifpe.reserva_custodia").fetch_one(&mut *tx).await?;
    let cabeza: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_cabeza").fetch_one(&mut *tx).await?;

    // El ledger nunca retrocede respecto de un ancla ya publicada.
    let ancla_maxima: i64 = sqlx::query_scalar("SELECT coalesce(max(secuencia_ledger), 0) FROM ifpe.cortes_reserva")
        .fetch_one(&mut *tx)
        .await?;
    if cabeza.ultima_secuencia < ancla_maxima {
        return Err(AppError::Integridad(format!(
            "la cabeza del ledger ({}) está detrás de un corte ya publicado ({ancla_maxima}): ledger truncado",
            cabeza.ultima_secuencia
        )));
    }
    // Tampoco el ledger del mercado retrocede respecto de su ancla publicada.
    let ancla_mercado: i64 = sqlx::query_scalar("SELECT coalesce(max(secuencia_mercado), 0) FROM ifpe.cortes_reserva")
        .fetch_one(&mut *tx)
        .await?;
    if cabeza_mercado.ultima_secuencia < ancla_mercado {
        return Err(AppError::Integridad(format!(
            "la cabeza del ledger del mercado ({}) está detrás de un corte ya publicado ({ancla_mercado}): ledger truncado",
            cabeza_mercado.ultima_secuencia
        )));
    }
    // Ni el ledger en dólares (0030).
    let ancla_usd: i64 = sqlx::query_scalar(
        "SELECT coalesce(max(secuencia_ledger), 0) FROM ifpe.cortes_reserva_divisas WHERE moneda = 'USD'",
    )
    .fetch_one(&mut *tx)
    .await?;
    if cabeza_usd.ultima_secuencia < ancla_usd {
        return Err(AppError::Integridad(format!(
            "la cabeza del ledger en dólares ({}) está detrás de un corte ya publicado ({ancla_usd}): ledger truncado",
            cabeza_usd.ultima_secuencia
        )));
    }
    // Cada saldo de la foto debe ser exactamente el que el ledger justifica.
    let sin_ledger = saldos_sin_ledger(&mut tx).await?;
    if sin_ledger > 0 {
        return Err(AppError::Integridad(format!(
            "{sin_ledger} saldos (cuentas o reserva) no coinciden con la reproducción del ledger"
        )));
    }

    let hojas: Vec<Hoja> = filas
        .iter()
        .map(|f| Ok(Hoja { cuenta_id: f.cuenta_id, saldo: unidades(f.saldo_total)?, sal: aleatorio_32() }))
        .collect::<AppResult<_>>()?;
    // El desglose de cada hoja va aparte del hash; la base de datos lo compara con la cuenta.
    let desgloses: HashMap<Uuid, (Decimal, Decimal, Decimal)> =
        filas.iter().map(|f| (f.cuenta_id, (f.saldo_disponible, f.saldo_bloqueado, f.saldo_comprometido))).collect();
    let mut por_activo: BTreeMap<String, Vec<HojaPosicion>> = BTreeMap::new();
    for p in &posiciones {
        let cuenta_id = p.cuenta_id.ok_or_else(|| {
            AppError::Integridad(format!("una posición abierta en {} no tiene la cuenta IFPE de su cliente", p.ticker))
        })?;
        por_activo.entry(p.ticker.clone()).or_default().push(HojaPosicion {
            ticker: p.ticker.clone(),
            cuenta_id,
            cantidad: unidades(p.cantidad)?,
            sal: aleatorio_32(),
        });
    }
    let hojas_usd: Vec<HojaDivisa> = dolares
        .iter()
        .map(|(cuenta_id, saldo)| {
            Ok(HojaDivisa {
                moneda: "USD".into(),
                cuenta_id: *cuenta_id,
                saldo: unidades(*saldo)?,
                sal: aleatorio_32(),
            })
        })
        .collect::<AppResult<_>>()?;
    // Hash de cada hoja y árboles completos: CPU pura, fuera del ejecutor async.
    let (hojas, hashes, arbol, activos, usd) = bloqueante(move || {
        let mut con_hash: Vec<(merkle::Hash, Hoja)> = hojas.into_iter().map(|h| (h.hash(), h)).collect();
        // Orden barajado en cada corte (el hash depende de la sal aleatoria).
        con_hash.sort_unstable_by_key(|(hash, _)| *hash);
        let nodos = con_hash.iter().map(|(hash, h)| Nodo { hash: *hash, suma: h.saldo }).collect();
        let arbol = ArbolSuma::desde_nodos(nodos).map_err(|e| AppError::Integridad(e.to_string()))?;
        let (hashes, hojas) = con_hash.into_iter().unzip::<_, _, Vec<_>, Vec<_>>();
        // Un árbol por activo, barajado igual.
        let mut activos = Vec::with_capacity(por_activo.len());
        for (ticker, hojas_activo) in por_activo {
            let mut con_hash: Vec<(merkle::Hash, HojaPosicion)> =
                hojas_activo.into_iter().map(|h| (h.hash(), h)).collect();
            con_hash.sort_unstable_by_key(|(hash, _)| *hash);
            let nodos = con_hash.iter().map(|(hash, h)| Nodo { hash: *hash, suma: h.cantidad }).collect();
            let raiz = ArbolSuma::desde_nodos(nodos).map_err(|e| AppError::Integridad(e.to_string()))?.raiz();
            let (hashes, hojas) = con_hash.into_iter().unzip::<_, _, Vec<_>, Vec<_>>();
            activos.push(ArbolActivoNuevo { ticker, hojas, hashes, raiz });
        }
        // El de los dólares (0030), barajado igual; vacío, la raíz vacía.
        let mut con_hash: Vec<(merkle::Hash, HojaDivisa)> = hojas_usd.into_iter().map(|h| (h.hash(), h)).collect();
        con_hash.sort_unstable_by_key(|(hash, _)| *hash);
        let nodos = con_hash.iter().map(|(hash, h)| Nodo { hash: *hash, suma: h.saldo }).collect();
        let raiz = ArbolSuma::desde_nodos(nodos).map_err(|e| AppError::Integridad(e.to_string()))?.raiz();
        let (hashes_usd, hojas_usd) = con_hash.into_iter().unzip::<_, _, Vec<_>, Vec<_>>();
        let usd = ArbolDivisaNuevo { hojas: hojas_usd, hashes: hashes_usd, raiz };
        Ok((hojas, hashes, arbol, activos, usd))
    })
    .await?;
    let raiz = arbol.raiz();
    let total_hojas = monto(raiz.suma)?;

    if total_hojas != estado.pasivo_clientes
        || estado.pasivo_clientes != estado.activo_reserva
        || estado.activo_reserva != reserva_custodia
    {
        return Err(AppError::Integridad(format!(
            "el corte no cuadra: Σhojas={total_hojas} pasivo={} activo={} Σcustodia={reserva_custodia}",
            estado.pasivo_clientes, estado.activo_reserva
        )));
    }

    let total_usd = monto(usd.raiz.suma)?;
    if total_usd != pasivo_usd || pasivo_usd != activo_usd || activo_usd != custodia_usd {
        return Err(AppError::Integridad(format!(
            "el árbol en dólares no cuadra: Σhojas={total_usd} pasivo={pasivo_usd} activo={activo_usd} Σcustodia={custodia_usd}"
        )));
    }

    let mut corte: CorteReserva = sqlx::query_as(
        "INSERT INTO ifpe.cortes_reserva \
         (id, merkle_root, num_hojas, total_pasivo, total_reserva, secuencia_ledger, hash_ledger, algoritmo, \
          secuencia_mercado, hash_mercado) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *",
    )
    .bind(Uuid::new_v4())
    .bind(hex::encode(raiz.hash))
    .bind(i32::try_from(hojas.len()).map_err(|_| AppError::Integridad("demasiadas hojas".into()))?)
    .bind(estado.pasivo_clientes)
    .bind(reserva_custodia)
    .bind(cabeza.ultima_secuencia)
    .bind(&cabeza.ultimo_hash)
    .bind(merkle::ALGORITMO)
    .bind(cabeza_mercado.ultima_secuencia)
    .bind(&cabeza_mercado.ultimo_hash)
    .fetch_one(&mut *tx)
    .await?;

    // Inserción masiva de hojas en lotes (UNNEST de arreglos paralelos).
    for (n, lote) in hojas.chunks(5_000).enumerate() {
        let base = n * 5_000;
        let indices: Vec<i32> = (0..lote.len()).map(|i| (base + i) as i32).collect();
        let cuentas: Vec<Uuid> = lote.iter().map(|h| h.cuenta_id).collect();
        let saldos: Vec<Decimal> = lote.iter().map(|h| monto(h.saldo)).collect::<AppResult<_>>()?;
        let sales: Vec<String> = lote.iter().map(|h| hex::encode(h.sal)).collect();
        let hashes: Vec<String> = hashes[base..base + lote.len()].iter().map(hex::encode).collect();
        let desglose: Vec<(Decimal, Decimal, Decimal)> = lote
            .iter()
            .map(|h| {
                desgloses
                    .get(&h.cuenta_id)
                    .copied()
                    .ok_or_else(|| AppError::Integridad(format!("hoja sin desglose: {}", h.cuenta_id)))
            })
            .collect::<AppResult<_>>()?;
        let disponibles: Vec<Decimal> = desglose.iter().map(|d| d.0).collect();
        let bloqueados: Vec<Decimal> = desglose.iter().map(|d| d.1).collect();
        let comprometidos: Vec<Decimal> = desglose.iter().map(|d| d.2).collect();
        sqlx::query(
            "INSERT INTO ifpe.cortes_reserva_hojas (corte_id, indice, cuenta_id, saldo_total, sal, hoja_hash, \
                                                    saldo_disponible, saldo_bloqueado, saldo_comprometido) \
             SELECT $1, * FROM UNNEST($2::int[], $3::uuid[], $4::numeric[], $5::text[], $6::text[], \
                                      $7::numeric[], $8::numeric[], $9::numeric[])",
        )
        .bind(corte.id)
        .bind(&indices)
        .bind(&cuentas)
        .bind(&saldos)
        .bind(&sales)
        .bind(&hashes)
        .bind(&disponibles)
        .bind(&bloqueados)
        .bind(&comprometidos)
        .execute(&mut *tx)
        .await?;
    }
    // Los árboles de posiciones (0018): primero su raíz, después sus hojas.
    for a in &activos {
        let publicado: ActivoCorte = sqlx::query_as(
            "INSERT INTO ifpe.cortes_reserva_activos (corte_id, ticker, merkle_root, num_hojas, total_cantidad) \
             VALUES ($1, $2, $3, $4, $5) RETURNING ticker, merkle_root, num_hojas, total_cantidad",
        )
        .bind(corte.id)
        .bind(&a.ticker)
        .bind(hex::encode(a.raiz.hash))
        .bind(i32::try_from(a.hojas.len()).map_err(|_| AppError::Integridad("demasiadas hojas".into()))?)
        .bind(monto(a.raiz.suma)?)
        .fetch_one(&mut *tx)
        .await?;
        for (n, lote) in a.hojas.chunks(5_000).enumerate() {
            let base = n * 5_000;
            let indices: Vec<i32> = (0..lote.len()).map(|i| (base + i) as i32).collect();
            let cuentas: Vec<Uuid> = lote.iter().map(|h| h.cuenta_id).collect();
            let cantidades: Vec<Decimal> = lote.iter().map(|h| monto(h.cantidad)).collect::<AppResult<_>>()?;
            let sales: Vec<String> = lote.iter().map(|h| hex::encode(h.sal)).collect();
            let hashes: Vec<String> = a.hashes[base..base + lote.len()].iter().map(hex::encode).collect();
            sqlx::query(
                "INSERT INTO ifpe.cortes_reserva_posiciones (corte_id, ticker, indice, cuenta_id, cantidad, sal, hoja_hash) \
                 SELECT $1, $2, * FROM UNNEST($3::int[], $4::uuid[], $5::numeric[], $6::text[], $7::text[])",
            )
            .bind(corte.id)
            .bind(&a.ticker)
            .bind(&indices)
            .bind(&cuentas)
            .bind(&cantidades)
            .bind(&sales)
            .bind(&hashes)
            .execute(&mut *tx)
            .await?;
        }
        corte.activos.push(publicado);
    }
    // El árbol en dólares (0030): primero su raíz, su custodia y su ancla; después sus hojas.
    let publicado: DivisaCorte = sqlx::query_as(
        "INSERT INTO ifpe.cortes_reserva_divisas \
         (corte_id, moneda, merkle_root, num_hojas, total_pasivo, total_reserva, secuencia_ledger, hash_ledger) \
         VALUES ($1, 'USD', $2, $3, $4, $5, $6, $7) \
         RETURNING moneda, merkle_root, num_hojas, total_pasivo, total_reserva, secuencia_ledger, hash_ledger",
    )
    .bind(corte.id)
    .bind(hex::encode(usd.raiz.hash))
    .bind(i32::try_from(usd.hojas.len()).map_err(|_| AppError::Integridad("demasiadas hojas".into()))?)
    .bind(total_usd)
    .bind(custodia_usd)
    .bind(cabeza_usd.ultima_secuencia)
    .bind(&cabeza_usd.ultimo_hash)
    .fetch_one(&mut *tx)
    .await?;
    for (n, lote) in usd.hojas.chunks(5_000).enumerate() {
        let base = n * 5_000;
        let indices: Vec<i32> = (0..lote.len()).map(|i| (base + i) as i32).collect();
        let cuentas: Vec<Uuid> = lote.iter().map(|h| h.cuenta_id).collect();
        let saldos: Vec<Decimal> = lote.iter().map(|h| monto(h.saldo)).collect::<AppResult<_>>()?;
        let sales: Vec<String> = lote.iter().map(|h| hex::encode(h.sal)).collect();
        let hashes: Vec<String> = usd.hashes[base..base + lote.len()].iter().map(hex::encode).collect();
        sqlx::query(
            "INSERT INTO ifpe.cortes_reserva_hojas_divisas (corte_id, moneda, indice, cuenta_id, saldo, sal, hoja_hash) \
             SELECT $1, 'USD', * FROM UNNEST($2::int[], $3::uuid[], $4::numeric[], $5::text[], $6::text[])",
        )
        .bind(corte.id)
        .bind(&indices)
        .bind(&cuentas)
        .bind(&saldos)
        .bind(&sales)
        .bind(&hashes)
        .execute(&mut *tx)
        .await?;
    }
    corte.divisas.push(con_escala_divisa(publicado));
    // Los constraint triggers diferidos comprueban al COMMIT, en la misma foto,
    // que las hojas y las posiciones son exactamente las vivas, sus sumas, sus
    // hashes, el desglose y las dos anclas.
    tx.commit().await?;
    tracing::info!(corte = %corte.id, raiz = %corte.merkle_root, hojas = corte.num_hojas, pasivo = %corte.total_pasivo, activos = corte.activos.len(), "corte de Proof of Reserve publicado");
    Ok(corte)
}

/// Llena los árboles de posiciones (0018) de cada corte, en una consulta.
async fn con_activos(conexion: &mut PgConnection, cortes: &mut [CorteReserva]) -> AppResult<()> {
    if cortes.is_empty() {
        return Ok(());
    }
    let ids: Vec<Uuid> = cortes.iter().map(|c| c.id).collect();
    let filas: Vec<(Uuid, String, String, i32, Decimal)> = sqlx::query_as(
        "SELECT corte_id, ticker, merkle_root, num_hojas, total_cantidad FROM ifpe.cortes_reserva_activos \
         WHERE corte_id = ANY($1) ORDER BY corte_id, ticker",
    )
    .bind(&ids)
    .fetch_all(&mut *conexion)
    .await?;
    let mut por_corte: HashMap<Uuid, Vec<ActivoCorte>> = HashMap::new();
    for (corte_id, ticker, merkle_root, num_hojas, total_cantidad) in filas {
        por_corte.entry(corte_id).or_default().push(ActivoCorte {
            ticker,
            merkle_root,
            num_hojas,
            total_cantidad: dinero::con_escala(total_cantidad),
        });
    }
    for c in cortes.iter_mut() {
        c.activos = por_corte.remove(&c.id).unwrap_or_default();
    }
    // Y el árbol de cada divisa (0030).
    let filas: Vec<FilaDivisaCorte> = sqlx::query_as(
        "SELECT corte_id, moneda, merkle_root, num_hojas, total_pasivo, total_reserva, secuencia_ledger, hash_ledger \
           FROM ifpe.cortes_reserva_divisas WHERE corte_id = ANY($1) ORDER BY corte_id, moneda",
    )
    .bind(&ids)
    .fetch_all(&mut *conexion)
    .await?;
    let mut por_corte: HashMap<Uuid, Vec<DivisaCorte>> = HashMap::new();
    for f in filas {
        por_corte.entry(f.corte_id).or_default().push(con_escala_divisa(f.divisa));
    }
    for c in cortes {
        c.divisas = por_corte.remove(&c.id).unwrap_or_default();
    }
    Ok(())
}

/// El árbol de una divisa con el corte al que pertenece.
#[derive(sqlx::FromRow)]
struct FilaDivisaCorte {
    corte_id: Uuid,
    #[sqlx(flatten)]
    divisa: DivisaCorte,
}

/// Los totales de un árbol en divisas con 8 decimales, como todo importe.
fn con_escala_divisa(mut d: DivisaCorte) -> DivisaCorte {
    d.total_pasivo = dinero::con_escala(d.total_pasivo);
    d.total_reserva = dinero::con_escala(d.total_reserva);
    d
}

pub async fn ultimo_corte(pool: &PgPool) -> AppResult<Option<CorteReserva>> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let mut corte: Option<CorteReserva> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva ORDER BY creado_en DESC, id DESC LIMIT 1")
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(c) = corte.as_mut() {
        con_activos(&mut tx, std::slice::from_mut(c)).await?;
    }
    tx.commit().await?;
    Ok(corte)
}

/// Historial público de anclas, del más reciente al más antiguo. `antes`
/// pagina por fecha de publicación.
pub async fn listar_cortes(pool: &PgPool, antes: Option<DateTime<Utc>>, limite: i64) -> AppResult<Vec<CorteReserva>> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let mut cortes: Vec<CorteReserva> = sqlx::query_as(
        "SELECT * FROM ifpe.cortes_reserva WHERE $1::timestamptz IS NULL OR creado_en < $1 \
         ORDER BY creado_en DESC, id DESC LIMIT $2",
    )
    .bind(antes)
    .bind(limite.clamp(1, 500))
    .fetch_all(&mut *tx)
    .await?;
    con_activos(&mut tx, &mut cortes).await?;
    tx.commit().await?;
    Ok(cortes)
}

pub async fn corte_por_id(pool: &PgPool, id: Uuid) -> AppResult<CorteReserva> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let corte: Option<CorteReserva> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva WHERE id = $1").bind(id).fetch_optional(&mut *tx).await?;
    let mut corte = corte.ok_or_else(|| AppError::no_encontrado("corte no encontrado"))?;
    con_activos(&mut tx, std::slice::from_mut(&mut corte)).await?;
    tx.commit().await?;
    Ok(corte)
}

// -----------------------------------------------------------------------------
// Árbol de cada corte, construido una sola vez
// -----------------------------------------------------------------------------

/// Árbol verificado del corte más reciente que se ha pedido. Los cortes son
/// inmutables, así que el árbol se reconstruye (y se comprueba contra la raíz
/// publicada) una vez por corte en lugar de una vez por petición.
///
/// La construcción corre en una tarea propia que conserva el candado: si el
/// cliente que la inició se desconecta, el trabajo no se pierde ni se repite.
/// Memoria: unos 100 bytes por cuenta (todos los niveles del árbol).
#[derive(Default)]
pub struct CacheCortes {
    ultimo: Arc<Mutex<Option<ArbolCorte>>>,
    construcciones: AtomicU64,
}

#[derive(Clone)]
struct ArbolCorte {
    corte_id: Uuid,
    creado_en: DateTime<Utc>,
    arboles: Arc<ArbolesCorte>,
}

/// Los árboles verificados de un corte: el del efectivo y uno por activo (0018).
pub struct ArbolesCorte {
    efectivo: ArbolSuma,
    activos: BTreeMap<String, ArbolSuma>,
    /// Por moneda (0030).
    divisas: BTreeMap<String, ArbolSuma>,
}

impl CacheCortes {
    /// Veces que se ha reconstruido un árbol (para pruebas y métricas).
    pub fn construcciones(&self) -> u64 {
        self.construcciones.load(Ordering::Relaxed)
    }

    async fn arboles(self: &Arc<Self>, pool: &PgPool, corte: &CorteReserva) -> AppResult<Arc<ArbolesCorte>> {
        let guardia = Arc::clone(&self.ultimo).lock_owned().await;
        if let Some(c) = guardia.as_ref().filter(|c| c.corte_id == corte.id) {
            return Ok(Arc::clone(&c.arboles));
        }
        let (cache, pool, corte) = (Arc::clone(self), pool.clone(), corte.clone());
        tokio::spawn(async move {
            let mut guardia = guardia;
            let arboles = Arc::new(construir_verificado(&pool, &corte).await?);
            cache.construcciones.fetch_add(1, Ordering::Relaxed);
            // Nunca se reemplaza un corte más reciente por uno anterior.
            if guardia.as_ref().map_or(true, |c| c.creado_en <= corte.creado_en) {
                *guardia =
                    Some(ArbolCorte { corte_id: corte.id, creado_en: corte.creado_en, arboles: Arc::clone(&arboles) });
            }
            Ok(arboles)
        })
        .await
        .map_err(|e| AppError::Integridad(format!("construcción del árbol abortada: {e}")))?
    }
}

/// Lee las hojas almacenadas de un corte, recalcula cada hash y cada árbol, y
/// exige que las raíces y las sumas coincidan con las publicadas: una hoja
/// alterada después de publicar se detecta aquí. `corte.activos` debe venir
/// lleno ([`con_activos`]).
async fn construir_verificado(pool: &PgPool, corte: &CorteReserva) -> AppResult<ArbolesCorte> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let hojas: Vec<HojaCorte> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva_hojas WHERE corte_id = $1 ORDER BY indice")
            .bind(corte.id)
            .fetch_all(&mut *tx)
            .await?;
    let posiciones: Vec<HojaPosicionCorte> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva_posiciones WHERE corte_id = $1 ORDER BY ticker, indice")
            .bind(corte.id)
            .fetch_all(&mut *tx)
            .await?;
    let dolares: Vec<HojaDivisaCorte> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva_hojas_divisas WHERE corte_id = $1 ORDER BY moneda, indice")
            .bind(corte.id)
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;
    let corte = corte.clone();
    bloqueante(move || {
        let efectivo = arbol_del_efectivo(&corte, &hojas)?;
        let activos = arboles_de_posiciones(&corte, posiciones)?;
        let divisas = arboles_de_divisas(&corte, dolares)?;
        Ok(ArbolesCorte { efectivo, activos, divisas })
    })
    .await
}

/// Un árbol por cada divisa declarada en el corte (0030), aun vacío, y solo esos.
fn arboles_de_divisas(corte: &CorteReserva, filas: Vec<HojaDivisaCorte>) -> AppResult<BTreeMap<String, ArbolSuma>> {
    let mut por_moneda: BTreeMap<String, Vec<HojaDivisaCorte>> = BTreeMap::new();
    for f in filas {
        por_moneda.entry(f.moneda.clone()).or_default().push(f);
    }
    if por_moneda.keys().any(|m| !corte.divisas.iter().any(|d| &d.moneda == m)) {
        return Err(AppError::Integridad(format!("el corte {} tiene hojas en una divisa que no declara", corte.id)));
    }
    let mut arboles = BTreeMap::new();
    for declarada in &corte.divisas {
        let filas = por_moneda.remove(&declarada.moneda).unwrap_or_default();
        if usize::try_from(declarada.num_hojas).ok() != Some(filas.len()) {
            return Err(AppError::Integridad(format!(
                "el árbol en {} del corte {} declara {} hojas",
                declarada.moneda, corte.id, declarada.num_hojas
            )));
        }
        let mut nodos = Vec::with_capacity(filas.len());
        for (i, f) in filas.iter().enumerate() {
            if usize::try_from(f.indice).ok() != Some(i) {
                return Err(AppError::Integridad(format!(
                    "hojas en {} del corte {} no contiguas",
                    declarada.moneda, corte.id
                )));
            }
            let hoja = divisa_de_fila(f)?;
            let hash = hoja.hash();
            if hex::encode(hash) != f.hoja_hash {
                return Err(AppError::Integridad(format!(
                    "hash de saldo en {} alterado en corte {} (índice {i})",
                    declarada.moneda, corte.id
                )));
            }
            nodos.push(Nodo { hash, suma: hoja.saldo });
        }
        let arbol = ArbolSuma::desde_nodos(nodos).map_err(|e| AppError::Integridad(e.to_string()))?;
        let raiz = arbol.raiz();
        if hex::encode(raiz.hash) != declarada.merkle_root || monto(raiz.suma)? != declarada.total_pasivo {
            return Err(AppError::Integridad(format!(
                "la raíz recalculada en {} del corte {} no coincide",
                declarada.moneda, corte.id
            )));
        }
        arboles.insert(declarada.moneda.clone(), arbol);
    }
    Ok(arboles)
}

fn divisa_de_fila(f: &HojaDivisaCorte) -> AppResult<HojaDivisa> {
    Ok(HojaDivisa {
        moneda: f.moneda.clone(),
        cuenta_id: f.cuenta_id,
        saldo: unidades(f.saldo)?,
        sal: hash_desde_hex(&f.sal)?,
    })
}

fn arbol_del_efectivo(corte: &CorteReserva, hojas: &[HojaCorte]) -> AppResult<ArbolSuma> {
    if usize::try_from(corte.num_hojas).ok() != Some(hojas.len()) {
        return Err(AppError::Integridad(format!("el corte {} declara {} hojas", corte.id, corte.num_hojas)));
    }
    let mut nodos = Vec::with_capacity(hojas.len());
    for (i, h) in hojas.iter().enumerate() {
        if usize::try_from(h.indice).ok() != Some(i) {
            return Err(AppError::Integridad(format!("hojas del corte {} no contiguas", corte.id)));
        }
        let hoja = hoja_de_fila(h)?;
        let hash = hoja.hash();
        if hex::encode(hash) != h.hoja_hash {
            return Err(AppError::Integridad(format!("hash de hoja alterado en corte {} índice {i}", corte.id)));
        }
        nodos.push(Nodo { hash, suma: hoja.saldo });
    }
    let arbol = ArbolSuma::desde_nodos(nodos).map_err(|e| AppError::Integridad(e.to_string()))?;
    let raiz = arbol.raiz();
    if hex::encode(raiz.hash) != corte.merkle_root || monto(raiz.suma)? != corte.total_pasivo {
        return Err(AppError::Integridad(format!("la raíz recalculada del corte {} no coincide", corte.id)));
    }
    Ok(arbol)
}

/// Un árbol por cada activo declarado en el corte, y solo esos.
fn arboles_de_posiciones(
    corte: &CorteReserva,
    posiciones: Vec<HojaPosicionCorte>,
) -> AppResult<BTreeMap<String, ArbolSuma>> {
    let mut por_activo: BTreeMap<String, Vec<HojaPosicionCorte>> = BTreeMap::new();
    for p in posiciones {
        por_activo.entry(p.ticker.clone()).or_default().push(p);
    }
    let declarados: BTreeMap<&str, &ActivoCorte> = corte.activos.iter().map(|a| (a.ticker.as_str(), a)).collect();
    if por_activo.len() != declarados.len() || por_activo.keys().any(|t| !declarados.contains_key(t.as_str())) {
        return Err(AppError::Integridad(format!(
            "los árboles de posiciones del corte {} no son los declarados",
            corte.id
        )));
    }
    let mut arboles = BTreeMap::new();
    for (ticker, filas) in por_activo {
        let declarado = declarados[ticker.as_str()];
        if usize::try_from(declarado.num_hojas).ok() != Some(filas.len()) {
            return Err(AppError::Integridad(format!(
                "el árbol de {ticker} del corte {} declara {} hojas",
                corte.id, declarado.num_hojas
            )));
        }
        let mut nodos = Vec::with_capacity(filas.len());
        for (i, f) in filas.iter().enumerate() {
            if usize::try_from(f.indice).ok() != Some(i) {
                return Err(AppError::Integridad(format!("hojas de {ticker} del corte {} no contiguas", corte.id)));
            }
            let hoja = posicion_de_fila(f)?;
            let hash = hoja.hash();
            if hex::encode(hash) != f.hoja_hash {
                return Err(AppError::Integridad(format!(
                    "hash de posición alterado en corte {} ({ticker}, índice {i})",
                    corte.id
                )));
            }
            nodos.push(Nodo { hash, suma: hoja.cantidad });
        }
        let arbol = ArbolSuma::desde_nodos(nodos).map_err(|e| AppError::Integridad(e.to_string()))?;
        let raiz = arbol.raiz();
        if hex::encode(raiz.hash) != declarado.merkle_root || monto(raiz.suma)? != declarado.total_cantidad {
            return Err(AppError::Integridad(format!(
                "la raíz recalculada de {ticker} del corte {} no coincide",
                corte.id
            )));
        }
        arboles.insert(ticker, arbol);
    }
    Ok(arboles)
}

fn hoja_de_fila(h: &HojaCorte) -> AppResult<Hoja> {
    Ok(Hoja { cuenta_id: h.cuenta_id, saldo: unidades(h.saldo_total)?, sal: hash_desde_hex(&h.sal)? })
}

fn posicion_de_fila(p: &HojaPosicionCorte) -> AppResult<HojaPosicion> {
    Ok(HojaPosicion {
        ticker: p.ticker.clone(),
        cuenta_id: p.cuenta_id,
        cantidad: unidades(p.cantidad)?,
        sal: hash_desde_hex(&p.sal)?,
    })
}

// -----------------------------------------------------------------------------
// Pruebas de inclusión (formato JSON, verificable fuera del banco)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HojaJson {
    pub cuenta_id: Uuid,
    /// Saldo con 8 decimales (las unidades del árbol son este valor × 10^8).
    #[serde(with = "rust_decimal::serde::str")]
    pub saldo: Decimal,
    pub sal: String,
    #[serde(default)]
    pub hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PasoJson {
    pub lado: Lado,
    pub hash: String,
    #[serde(with = "rust_decimal::serde::str")]
    pub suma: Decimal,
}

/// Hoja de un árbol de posiciones en JSON (0018).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HojaPosicionJson {
    pub ticker: String,
    pub cuenta_id: Uuid,
    /// Cantidad con 8 decimales (las unidades del árbol son este valor × 10^8).
    #[serde(with = "rust_decimal::serde::str")]
    pub cantidad: Decimal,
    pub sal: String,
    #[serde(default)]
    pub hash: Option<String>,
}

/// De qué se componía el saldo de la hoja en el corte (0018). No entra en el
/// hash: la hoja compromete el total, y la base de datos comprobó al publicar
/// que el desglose era el de la cuenta.
#[derive(Debug, Clone, Serialize)]
pub struct DesgloseSaldo {
    pub disponible: Decimal,
    pub bloqueado: Decimal,
    pub comprometido: Decimal,
}

/// Prueba de inclusión de una posición en el árbol de su activo.
#[derive(Debug, Clone, Serialize)]
pub struct PruebaPosicion {
    pub indice: usize,
    pub hoja: HojaPosicionJson,
    pub ruta: Vec<PasoJson>,
    /// Verificación hecha por el servidor contra la raíz publicada del activo.
    pub valida: bool,
}

/// Hoja de un árbol en divisas en JSON (0030).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HojaDivisaJson {
    pub moneda: String,
    pub cuenta_id: Uuid,
    /// Saldo con 8 decimales (las unidades del árbol son este valor × 10^8).
    #[serde(with = "rust_decimal::serde::str")]
    pub saldo: Decimal,
    pub sal: String,
    #[serde(default)]
    pub hash: Option<String>,
}

/// Prueba de inclusión de un saldo en divisas en el árbol de su moneda (0030).
#[derive(Debug, Clone, Serialize)]
pub struct PruebaDivisa {
    pub indice: usize,
    pub hoja: HojaDivisaJson,
    pub ruta: Vec<PasoJson>,
    /// Verificación hecha por el servidor contra la raíz publicada de la moneda.
    pub valida: bool,
}

impl HojaDivisaJson {
    fn a_hoja(&self) -> AppResult<HojaDivisa> {
        if !merkle::es_moneda(&self.moneda) {
            return Err(AppError::validacion("moneda inválida"));
        }
        Ok(HojaDivisa {
            moneda: self.moneda.clone(),
            cuenta_id: self.cuenta_id,
            saldo: dinero::a_unidades_estricto(self.saldo)
                .ok_or_else(|| AppError::validacion("saldo inválido: no negativo y con 8 decimales como máximo"))?,
            sal: hash_desde_hex(&self.sal)?,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PruebaReserva {
    pub corte: CorteReserva,
    pub indice: usize,
    pub hoja: HojaJson,
    /// `None` en los cortes anteriores a 0018.
    pub desglose: Option<DesgloseSaldo>,
    pub ruta: Vec<PasoJson>,
    /// Una por cada posición abierta de la cuenta en el corte (0018).
    pub posiciones: Vec<PruebaPosicion>,
    /// Una por cada saldo en divisas de la cuenta en el corte (0030).
    pub divisas: Vec<PruebaDivisa>,
    /// Verificación hecha por el servidor, efectivo y posiciones (el cliente
    /// debe repetirla por su cuenta).
    pub valida: bool,
    /// Saldo actual de la cuenta, para comparar con el saldo del corte.
    pub saldo_actual: Decimal,
    /// Saldo actual en dólares (0030), para comparar con el del corte.
    pub saldo_actual_usd: Decimal,
}

fn hash_desde_hex(s: &str) -> AppResult<merkle::Hash> {
    let bytes = hex::decode(s).map_err(|_| AppError::validacion("hash hexadecimal inválido"))?;
    bytes.try_into().map_err(|_| AppError::validacion("el hash debe tener 32 bytes"))
}

impl HojaPosicionJson {
    fn a_hoja(&self) -> AppResult<HojaPosicion> {
        if !merkle::es_ticker(&self.ticker) {
            return Err(AppError::validacion("ticker inválido"));
        }
        Ok(HojaPosicion {
            ticker: self.ticker.clone(),
            cuenta_id: self.cuenta_id,
            cantidad: dinero::a_unidades_estricto(self.cantidad)
                .ok_or_else(|| AppError::validacion("cantidad inválida: no negativa y con 8 decimales como máximo"))?,
            sal: hash_desde_hex(&self.sal)?,
        })
    }
}

impl HojaJson {
    fn a_hoja(&self) -> AppResult<Hoja> {
        Ok(Hoja {
            cuenta_id: self.cuenta_id,
            saldo: dinero::a_unidades_estricto(self.saldo)
                .ok_or_else(|| AppError::validacion("saldo inválido: no negativo y con 8 decimales como máximo"))?,
            sal: hash_desde_hex(&self.sal)?,
        })
    }
}

fn ruta_a_json(ruta: &[Paso]) -> AppResult<Vec<PasoJson>> {
    ruta.iter()
        .map(|p| Ok(PasoJson { lado: p.lado, hash: hex::encode(p.hermano.hash), suma: monto(p.hermano.suma)? }))
        .collect()
}

fn ruta_desde_json(ruta: &[PasoJson]) -> AppResult<Vec<Paso>> {
    ruta.iter()
        .map(|p| {
            Ok(Paso {
                lado: p.lado,
                hermano: Nodo {
                    hash: hash_desde_hex(&p.hash)?,
                    suma: dinero::a_unidades_estricto(p.suma).ok_or_else(|| {
                        AppError::validacion("suma inválida: no negativa y con 8 decimales como máximo")
                    })?,
                },
            })
        })
        .collect()
}

/// Prueba de inclusión de la cuenta IFPE del cliente en el último corte.
///
/// Si la cuenta aún no está en un corte (cuenta nueva), se genera uno solo si
/// el último tiene al menos `min_intervalo_seg` de antigüedad y no hay otro en
/// curso; si no, responde `PRUEBA_PENDIENTE` y el siguiente corte la incluirá.
pub async fn prueba_de_cliente(
    pool: &PgPool,
    cache: &Arc<CacheCortes>,
    cliente_id: Uuid,
    min_intervalo_seg: u64,
) -> AppResult<PruebaReserva> {
    if let Some(p) = prueba_en_ultimo_corte(pool, cache, cliente_id).await? {
        return Ok(p);
    }
    let pendiente = || {
        AppError::negocio(
            "PRUEBA_PENDIENTE",
            "tu cuenta se incluirá en el próximo corte de reserva; inténtalo de nuevo en un momento",
        )
    };
    if let Some(ultimo) = ultimo_corte(pool).await? {
        let antiguedad = Utc::now().signed_duration_since(ultimo.creado_en).num_seconds();
        if antiguedad < i64::try_from(min_intervalo_seg).unwrap_or(i64::MAX) {
            return Err(pendiente());
        }
    }
    match generar_corte(pool).await {
        Ok(_) => {}
        Err(AppError::Conflicto { codigo, .. }) if codigo == "CORTE_EN_CURSO" => return Err(pendiente()),
        Err(e) => return Err(e),
    }
    prueba_en_ultimo_corte(pool, cache, cliente_id).await?.ok_or_else(pendiente)
}

async fn prueba_en_ultimo_corte(
    pool: &PgPool,
    cache: &Arc<CacheCortes>,
    cliente_id: Uuid,
) -> AppResult<Option<PruebaReserva>> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let cuenta: Option<(Uuid, Decimal)> = sqlx::query_as(
        "SELECT id, saldo_disponible + saldo_bloqueado + saldo_comprometido FROM ifpe.cuentas \
         WHERE cliente_id = $1 AND moneda = 'MXN'",
    )
    .bind(cliente_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((cuenta_id, saldo_actual)) = cuenta else {
        return Err(AppError::no_encontrado("el cliente no tiene cuenta en la bóveda IFPE"));
    };
    let corte: Option<CorteReserva> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva ORDER BY creado_en DESC, id DESC LIMIT 1")
            .fetch_optional(&mut *tx)
            .await?;
    let Some(mut corte) = corte else { return Ok(None) };
    con_activos(&mut tx, std::slice::from_mut(&mut corte)).await?;
    // Solo la hoja de esta cuenta (índice único por corte y cuenta)...
    let fila: Option<HojaCorte> =
        sqlx::query_as("SELECT * FROM ifpe.cortes_reserva_hojas WHERE corte_id = $1 AND cuenta_id = $2")
            .bind(corte.id)
            .bind(cuenta_id)
            .fetch_optional(&mut *tx)
            .await?;
    // ...y sus hojas en los árboles de posiciones (una por activo, como mucho).
    let posiciones: Vec<HojaPosicionCorte> = sqlx::query_as(
        "SELECT * FROM ifpe.cortes_reserva_posiciones WHERE corte_id = $1 AND cuenta_id = $2 ORDER BY ticker",
    )
    .bind(corte.id)
    .bind(cuenta_id)
    .fetch_all(&mut *tx)
    .await?;
    // ...y sus saldos en divisas (0030), con el de ahora.
    let divisas: Vec<HojaDivisaCorte> = sqlx::query_as(
        "SELECT * FROM ifpe.cortes_reserva_hojas_divisas WHERE corte_id = $1 AND cuenta_id = $2 ORDER BY moneda",
    )
    .bind(corte.id)
    .bind(cuenta_id)
    .fetch_all(&mut *tx)
    .await?;
    let saldo_actual_usd: Decimal = sqlx::query_scalar(
        "SELECT coalesce((SELECT saldo_disponible FROM ifpe.cuentas_divisas WHERE cliente_id = $1 AND moneda = 'USD'), 0)",
    )
    .bind(cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let Some(fila) = fila else { return Ok(None) };

    let arboles = cache.arboles(pool, &corte).await?;
    let hoja = hoja_de_fila(&fila)?;
    let indice = usize::try_from(fila.indice).map_err(|_| AppError::Integridad("índice de hoja inválido".into()))?;
    let prueba =
        arboles.efectivo.prueba(indice).ok_or_else(|| AppError::Integridad("índice fuera del árbol".into()))?;
    // La fila leída ahora debe ser la misma hoja con la que se verificó el árbol.
    if prueba.hoja != hoja.nodo() || hex::encode(prueba.hoja.hash) != fila.hoja_hash {
        return Err(AppError::Integridad(format!("hoja alterada en corte {} índice {indice}", corte.id)));
    }
    let raiz = arboles.efectivo.raiz();
    let efectivo_valido = merkle::verificar(&hoja, &prueba.ruta, &raiz) && hex::encode(raiz.hash) == corte.merkle_root;

    let mut pruebas_posiciones = Vec::with_capacity(posiciones.len());
    for f in &posiciones {
        let arbol = arboles
            .activos
            .get(&f.ticker)
            .ok_or_else(|| AppError::Integridad(format!("el corte {} no tiene el árbol de {}", corte.id, f.ticker)))?;
        let hoja = posicion_de_fila(f)?;
        let indice = usize::try_from(f.indice).map_err(|_| AppError::Integridad("índice de hoja inválido".into()))?;
        let p = arbol.prueba(indice).ok_or_else(|| AppError::Integridad("índice fuera del árbol".into()))?;
        if p.hoja != hoja.nodo() || hex::encode(p.hoja.hash) != f.hoja_hash {
            return Err(AppError::Integridad(format!(
                "posición alterada en corte {} ({}, índice {indice})",
                corte.id, f.ticker
            )));
        }
        let raiz = arbol.raiz();
        let publicada = corte.activos.iter().find(|a| a.ticker == f.ticker).map(|a| a.merkle_root.as_str());
        pruebas_posiciones.push(PruebaPosicion {
            indice,
            valida: merkle::verificar_posicion(&hoja, &p.ruta, &raiz)
                && publicada == Some(hex::encode(raiz.hash).as_str()),
            ruta: ruta_a_json(&p.ruta)?,
            hoja: HojaPosicionJson {
                ticker: f.ticker.clone(),
                cuenta_id: f.cuenta_id,
                cantidad: dinero::con_escala(f.cantidad),
                sal: f.sal.clone(),
                hash: Some(f.hoja_hash.clone()),
            },
        });
    }
    let mut pruebas_divisas = Vec::with_capacity(divisas.len());
    for f in &divisas {
        let arbol = arboles
            .divisas
            .get(&f.moneda)
            .ok_or_else(|| AppError::Integridad(format!("el corte {} no tiene el árbol en {}", corte.id, f.moneda)))?;
        let hoja = divisa_de_fila(f)?;
        let indice = usize::try_from(f.indice).map_err(|_| AppError::Integridad("índice de hoja inválido".into()))?;
        let p = arbol.prueba(indice).ok_or_else(|| AppError::Integridad("índice fuera del árbol".into()))?;
        if p.hoja != hoja.nodo() || hex::encode(p.hoja.hash) != f.hoja_hash {
            return Err(AppError::Integridad(format!(
                "saldo en {} alterado en corte {} (índice {indice})",
                f.moneda, corte.id
            )));
        }
        let raiz = arbol.raiz();
        let publicada = corte.divisas.iter().find(|d| d.moneda == f.moneda).map(|d| d.merkle_root.as_str());
        pruebas_divisas.push(PruebaDivisa {
            indice,
            valida: merkle::verificar_divisa(&hoja, &p.ruta, &raiz)
                && publicada == Some(hex::encode(raiz.hash).as_str()),
            ruta: ruta_a_json(&p.ruta)?,
            hoja: HojaDivisaJson {
                moneda: f.moneda.clone(),
                cuenta_id: f.cuenta_id,
                saldo: dinero::con_escala(f.saldo),
                sal: f.sal.clone(),
                hash: Some(f.hoja_hash.clone()),
            },
        });
    }
    let desglose = match (fila.saldo_disponible, fila.saldo_bloqueado, fila.saldo_comprometido) {
        (Some(disponible), Some(bloqueado), Some(comprometido)) => Some(DesgloseSaldo {
            disponible: dinero::con_escala(disponible),
            bloqueado: dinero::con_escala(bloqueado),
            comprometido: dinero::con_escala(comprometido),
        }),
        _ => None,
    };
    Ok(Some(PruebaReserva {
        indice,
        hoja: HojaJson {
            cuenta_id: fila.cuenta_id,
            saldo: dinero::con_escala(fila.saldo_total),
            sal: fila.sal,
            hash: Some(fila.hoja_hash),
        },
        desglose,
        ruta: ruta_a_json(&prueba.ruta)?,
        valida: efectivo_valido
            && pruebas_posiciones.iter().all(|p| p.valida)
            && pruebas_divisas.iter().all(|p| p.valida),
        posiciones: pruebas_posiciones,
        divisas: pruebas_divisas,
        saldo_actual: dinero::con_escala(saldo_actual),
        saldo_actual_usd: dinero::con_escala(saldo_actual_usd),
        corte,
    }))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudVerificacion {
    pub corte_id: Uuid,
    pub hoja: HojaJson,
    pub ruta: Vec<PasoJson>,
    /// Pruebas de posiciones (0018), cada una contra el árbol de su activo.
    #[serde(default)]
    pub posiciones: Vec<SolicitudPosicion>,
    /// Pruebas de saldos en divisas (0030), cada una contra el árbol de su moneda.
    #[serde(default)]
    pub divisas: Vec<SolicitudDivisa>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudDivisa {
    pub hoja: HojaDivisaJson,
    pub ruta: Vec<PasoJson>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudPosicion {
    pub hoja: HojaPosicionJson,
    pub ruta: Vec<PasoJson>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoVerificacionPrueba {
    /// El efectivo y todas las posiciones de la solicitud.
    pub valida: bool,
    pub raiz_calculada: String,
    pub suma_calculada: Decimal,
    pub raiz_publicada: String,
    pub total_pasivo_publicado: Decimal,
    pub total_reserva_publicado: Decimal,
    /// En el orden de la solicitud.
    pub posiciones: Vec<ResultadoPosicion>,
    /// En el orden de la solicitud (0030).
    pub divisas: Vec<ResultadoDivisa>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoDivisa {
    pub moneda: String,
    pub valida: bool,
    pub raiz_calculada: String,
    pub suma_calculada: Decimal,
    /// `None` si el corte no tiene árbol para esa moneda.
    pub raiz_publicada: Option<String>,
    pub total_publicado: Option<Decimal>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoPosicion {
    pub ticker: String,
    pub valida: bool,
    pub raiz_calculada: String,
    pub suma_calculada: Decimal,
    /// `None` si el corte no tiene árbol para ese activo.
    pub raiz_publicada: Option<String>,
    pub total_publicado: Option<Decimal>,
}

/// Máximo de posiciones por solicitud (una por activo del catálogo, con holgura).
const MAX_POSICIONES_VERIFICACION: usize = 64;

/// Verifica una prueba contra la raíz publicada de un corte (servicio público).
pub async fn verificar_prueba(pool: &PgPool, s: &SolicitudVerificacion) -> AppResult<ResultadoVerificacionPrueba> {
    if s.ruta.len() > 64
        || s.posiciones.iter().any(|p| p.ruta.len() > 64)
        || s.divisas.iter().any(|d| d.ruta.len() > 64)
    {
        return Err(AppError::validacion("ruta demasiado larga"));
    }
    if s.posiciones.len() > MAX_POSICIONES_VERIFICACION {
        return Err(AppError::validacion("demasiadas posiciones"));
    }
    if s.divisas.len() > 4 {
        return Err(AppError::validacion("demasiadas divisas"));
    }
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let corte: Option<CorteReserva> = sqlx::query_as("SELECT * FROM ifpe.cortes_reserva WHERE id = $1")
        .bind(s.corte_id)
        .fetch_optional(&mut *tx)
        .await?;
    let mut corte = corte.ok_or_else(|| AppError::no_encontrado("corte no encontrado"))?;
    con_activos(&mut tx, std::slice::from_mut(&mut corte)).await?;
    tx.commit().await?;

    let hoja = s.hoja.a_hoja()?;
    let ruta = ruta_desde_json(&s.ruta)?;
    let calculada = merkle::raiz_desde_ruta(&hoja.nodo(), &ruta).map_err(|e| AppError::validacion(e.to_string()))?;
    let raiz_calculada = hex::encode(calculada.hash);
    let suma_calculada = monto(calculada.suma)?;
    let efectivo_valido = raiz_calculada == corte.merkle_root && suma_calculada == corte.total_pasivo;

    let mut posiciones = Vec::with_capacity(s.posiciones.len());
    for p in &s.posiciones {
        let hoja = p.hoja.a_hoja()?;
        let ruta = ruta_desde_json(&p.ruta)?;
        let calculada =
            merkle::raiz_desde_ruta(&hoja.nodo(), &ruta).map_err(|e| AppError::validacion(e.to_string()))?;
        let raiz_calculada = hex::encode(calculada.hash);
        let suma_calculada = monto(calculada.suma)?;
        let publicado = corte.activos.iter().find(|a| a.ticker == hoja.ticker);
        posiciones.push(ResultadoPosicion {
            valida: publicado.is_some_and(|a| a.merkle_root == raiz_calculada && a.total_cantidad == suma_calculada),
            raiz_publicada: publicado.map(|a| a.merkle_root.clone()),
            total_publicado: publicado.map(|a| a.total_cantidad),
            ticker: hoja.ticker,
            raiz_calculada,
            suma_calculada,
        });
    }
    let mut divisas = Vec::with_capacity(s.divisas.len());
    for d in &s.divisas {
        let hoja = d.hoja.a_hoja()?;
        let ruta = ruta_desde_json(&d.ruta)?;
        let calculada =
            merkle::raiz_desde_ruta(&hoja.nodo(), &ruta).map_err(|e| AppError::validacion(e.to_string()))?;
        let raiz_calculada = hex::encode(calculada.hash);
        let suma_calculada = monto(calculada.suma)?;
        let publicado = corte.divisas.iter().find(|x| x.moneda == hoja.moneda);
        divisas.push(ResultadoDivisa {
            valida: publicado.is_some_and(|x| x.merkle_root == raiz_calculada && x.total_pasivo == suma_calculada),
            raiz_publicada: publicado.map(|x| x.merkle_root.clone()),
            total_publicado: publicado.map(|x| x.total_pasivo),
            moneda: hoja.moneda,
            raiz_calculada,
            suma_calculada,
        });
    }
    Ok(ResultadoVerificacionPrueba {
        valida: efectivo_valido && posiciones.iter().all(|p| p.valida) && divisas.iter().all(|d| d.valida),
        divisas,
        raiz_calculada,
        suma_calculada,
        raiz_publicada: corte.merkle_root,
        total_pasivo_publicado: corte.total_pasivo,
        total_reserva_publicado: corte.total_reserva,
        posiciones,
    })
}
