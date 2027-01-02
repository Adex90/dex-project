//! Lecturas de la bóveda. Lo del cliente se lee con su rol (`sc_cliente`) y
//! RLS: un id equivocado no puede mostrar la bóveda de otro. La prueba de
//! reserva es pública y se lee con el rol de auditor, como `/api/v1/reserva`.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use sqlx::PgPool;
use uuid::Uuid;

use super::modelos::{
    Boveda, Direccion, EstadoPrueba, EstadoTransferencia, Mensaje, Posicion, PruebaReserva, SaldoBoveda,
    TransferenciaSpei,
};
use crate::{
    config::Config,
    db::{self, Rol},
    dinero, divisas,
    error::{AppError, AppResult},
    mercado::calculo,
    oro,
};

/// La raíz que se informa mientras no se ha publicado ningún corte.
pub const RAIZ_SIN_CORTE: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// La bóveda del cliente con la versión de la cuenta que la produjo y la de
/// su oro.
#[derive(Debug, Clone)]
pub struct Lectura {
    pub boveda: Boveda,
    pub seq: i64,
    /// La versión del oro del cliente ([`oro::OroDeBoveda`]): una transferencia
    /// de oro o una comisión de custodia no mueven pesos, así que no cambian
    /// `seq`. Una foto más reciente trae `(seq, version_oro)` mayor o igual en
    /// las dos.
    pub version_oro: i64,
    pub cuenta_id: Uuid,
}

impl Lectura {
    /// El orden de las fotos de un mismo cliente: primero la versión de la
    /// cuenta, luego la de su oro.
    pub fn version(&self) -> (i64, i64) {
        (self.seq, self.version_oro)
    }
}

#[derive(sqlx::FromRow)]
struct FilaCuenta {
    id: Uuid,
    clabe: String,
    saldo_disponible: Decimal,
    saldo_bloqueado: Decimal,
    saldo_comprometido: Decimal,
    seq: i64,
}

#[derive(sqlx::FromRow)]
struct FilaPosicion {
    ticker: String,
    nombre: String,
    cantidad: Decimal,
    cantidad_comprometida: Decimal,
    costo: Decimal,
    precio: Decimal,
    precio_cierre_previo: Decimal,
}

/// Una sola foto (REPEATABLE READ): la versión, los saldos, el principal
/// invertido y las posiciones vienen de la misma confirmación. Si no, una
/// inversión o una orden a medio leer mostraría el dinero dos veces o ninguna.
pub async fn leer(pool: &PgPool, config: &Config, cliente_id: Uuid) -> AppResult<Lectura> {
    let mut tx = db::begin_lectura_instantanea_cliente(pool, cliente_id).await?;
    let cuenta: Option<FilaCuenta> = sqlx::query_as(
        "SELECT id, clabe, saldo_disponible, saldo_bloqueado, saldo_comprometido, seq \
         FROM ifpe.cuentas WHERE cliente_id = $1 AND moneda = 'MXN'",
    )
    .bind(cliente_id)
    .fetch_optional(&mut *tx)
    .await?;
    // Un mutuo vencido sigue siendo del cliente hasta que se liquida a su
    // cuenta; esa liquidación mueve IFPE y SOFOM en la misma versión.
    let invertido: Decimal = sqlx::query_scalar(
        "SELECT coalesce(sum(principal), 0) FROM sofom.contratos_mutuo \
         WHERE cliente_id = $1 AND estado IN ('VIGENTE', 'VENCIDO')",
    )
    .bind(cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    // Las posiciones del mercado de valores (0013) al precio vigente del catálogo.
    let filas: Vec<FilaPosicion> = sqlx::query_as(
        "SELECT p.ticker, a.nombre, p.cantidad, p.cantidad_comprometida, p.costo, a.precio, a.precio_cierre_previo \
           FROM mercado.posiciones p JOIN mercado.activos a ON a.ticker = p.ticker \
          WHERE p.cliente_id = $1 AND p.cantidad > 0 ORDER BY p.ticker",
    )
    .bind(cliente_id)
    .fetch_all(&mut *tx)
    .await?;
    // Los dólares (0030) y la media con que se valoran, en la misma foto.
    let (dolares, tasa_usd) = divisas::dolares_del_cliente(&mut tx, cliente_id).await?;
    // El oro (0036), su media y su versión, en la misma foto.
    let oro = oro::oro_del_cliente(&mut tx, cliente_id).await?;
    // Lo que le costó: el costo total de su último lote fiscal, a costo promedio.
    let costo_oro: Option<Decimal> = sqlx::query_scalar(
        "SELECT costo_total_despues FROM kyc.lotes_fiscales_oro \
          WHERE cliente_id = $1 ORDER BY secuencia DESC LIMIT 1",
    )
    .bind(cliente_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;

    let cuenta = cuenta.ok_or_else(|| AppError::NoEncontrado("la bóveda del cliente".into()))?;
    let tasa_usd = tasa_usd.map(|(media, _)| media);
    let dolares_en_pesos = tasa_usd.map_or(Decimal::ZERO, |media| dolares * media);
    let oro_en_pesos = match oro.media {
        Some(media) => oro::calculo::valor_a_la_media(oro.mg, media).map_err(oro::rechazo)?,
        None => Decimal::ZERO,
    };
    let prueba_reserva = prueba_reserva(pool).await?;
    let posiciones: Vec<Posicion> = filas
        .iter()
        .map(|p| Posicion {
            ticker: p.ticker.clone(),
            nombre: p.nombre.clone(),
            titulos: dinero::con_escala(p.cantidad),
            titulos_comprometidos: dinero::con_escala(p.cantidad_comprometida),
            precio: dinero::con_escala(p.precio),
            valor: calculo::valor(p.cantidad, p.precio),
            cambio_diario: calculo::cambio_pct(p.precio, p.precio_cierre_previo),
        })
        .collect();
    let en_mercado: Decimal = posiciones.iter().map(|p| p.valor).sum();
    let costo_mercado: Decimal = filas.iter().map(|p| p.costo).sum();
    // Sin precio, el oro no tiene valor que comparar con su costo: queda fuera.
    let costo_oro = oro.media.and(costo_oro).unwrap_or_default();
    // Los mutuos van a costo (su interés se realiza al liquidarse): solo las
    // posiciones del mercado y el oro ganan o pierden mientras se tienen.
    let base = invertido + costo_mercado + costo_oro;
    let ganancia_no_realizada = (en_mercado - costo_mercado) + (oro_en_pesos - costo_oro);
    let rendimiento_no_realizado = if base > Decimal::ZERO {
        let mut r = (ganancia_no_realizada * Decimal::ONE_HUNDRED / base).round_dp(2);
        r.rescale(2);
        r
    } else {
        Decimal::new(0, 2)
    };
    let invertido = invertido + en_mercado;
    // Escala 8, como todo importe de la API (sin mutuos, la suma es un 0 sin decimales).
    // El efectivo comprometido en órdenes pendientes sigue siendo del cliente.
    let saldo = SaldoBoveda {
        total: dinero::con_escala(
            cuenta.saldo_disponible
                + cuenta.saldo_comprometido
                + cuenta.saldo_bloqueado
                + invertido
                + dolares_en_pesos
                + oro_en_pesos,
        ),
        disponible: dinero::con_escala(cuenta.saldo_disponible),
        comprometido: dinero::con_escala(cuenta.saldo_comprometido),
        invertido: dinero::con_escala(invertido),
        rendimiento_no_realizado,
        ganancia_no_realizada: dinero::con_escala(ganancia_no_realizada),
        costo_base: dinero::con_escala(base),
        dolares: dinero::con_escala(dolares),
        dolares_en_pesos: dinero::con_escala(dolares_en_pesos),
        tasa_usd,
        oro_mg: oro::mg_api(oro.mg),
        oro_en_pesos: dinero::con_escala(oro_en_pesos),
        precio_oro: oro.media,
    };
    Ok(Lectura {
        boveda: Boveda {
            cliente_id,
            clabe: cuenta.clabe,
            banco: config.spei.banco_nombre.clone(),
            saldo,
            prueba_reserva,
            posiciones,
        },
        seq: cuenta.seq,
        version_oro: oro.version,
        cuenta_id: cuenta.id,
    })
}

/// La prueba de reserva vigente: la raíz del último corte publicado y si
/// cubre los depósitos (en el corte y en vivo).
pub async fn prueba_reserva(pool: &PgPool) -> AppResult<PruebaReserva> {
    let mut tx = db::begin_lectura(pool, Rol::Auditor).await?;
    let corte: Option<(String, Decimal, Decimal)> = sqlx::query_as(
        "SELECT merkle_root, total_pasivo, total_reserva FROM ifpe.cortes_reserva \
         ORDER BY creado_en DESC, id DESC LIMIT 1",
    )
    .fetch_optional(&mut *tx)
    .await?;
    // En pesos, en cada divisa (0030) y en oro (0036): toda custodia cubre lo que debe.
    let reserva_100: bool = sqlx::query_scalar(
        "SELECT (SELECT pasivo_clientes = activo_reserva FROM ifpe.estado_reserva) \
            AND coalesce((SELECT bool_and(pasivo_clientes = activo_reserva) FROM ifpe.estado_reserva_divisas), TRUE) \
            AND coalesce((SELECT pasivo_clientes_mg = activo_reserva_mg FROM ifpe.estado_reserva_oro), TRUE)",
    )
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;

    Ok(match corte {
        None => PruebaReserva { estado: EstadoPrueba::Pendiente, raiz: RAIZ_SIN_CORTE.into() },
        Some((raiz, pasivo, reserva)) => PruebaReserva {
            estado: if reserva >= pasivo && reserva_100 { EstadoPrueba::Verificada } else { EstadoPrueba::Fallida },
            raiz,
        },
    })
}

#[derive(sqlx::FromRow)]
struct FilaSpei {
    clave_rastreo: String,
    entrante: bool,
    monto: Decimal,
    contraparte: String,
    banco: String,
    ocurrio_en: DateTime<Utc>,
}

/// El SPEI que movió la cuenta en la transacción `xact` (la del aviso
/// `sc_boveda`), si fue un SPEI: un entrante acreditado o el reembolso de una
/// orden saliente (migración 0012 sella ambos con su transacción).
pub async fn transferencia_de(
    pool: &PgPool,
    cliente_id: Uuid,
    cuenta_id: Uuid,
    xact: &str,
) -> AppResult<Option<TransferenciaSpei>> {
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let fila: Option<FilaSpei> = sqlx::query_as(
        "SELECT clave_rastreo::text, TRUE AS entrante, monto, coalesce(nombre_ordenante, '') AS contraparte, \
                right(institucion_emisora::text, 3) AS banco, recibido_en AS ocurrio_en \
           FROM ifpe.spei_inbound \
          WHERE cuenta_id = $1 AND xact = $2::xid8 AND estado = 'ABONADO' \
         UNION ALL \
         SELECT clave_rastreo::text, FALSE, monto, beneficiario_nombre, banco_receptor::text, \
                coalesce(finalizada_en, actualizado_en) \
           FROM ifpe.spei_outbound \
          WHERE cuenta_id = $1 AND xact_reverso = $2::xid8 \
         LIMIT 1",
    )
    .bind(cuenta_id)
    .bind(xact)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;

    Ok(fila.map(|f| TransferenciaSpei {
        clave_rastreo: f.clave_rastreo,
        direccion: if f.entrante { Direccion::Entrante } else { Direccion::Saliente },
        estado: if f.entrante { EstadoTransferencia::Liquidada } else { EstadoTransferencia::Devuelta },
        monto: dinero::con_escala(f.monto),
        contraparte: f.contraparte,
        banco_contraparte: f.banco.trim().to_string(),
        ocurrio_en: f.ocurrio_en,
    }))
}

/// Un mensaje para los sockets del cliente con la versión de la foto que lo
/// produjo (`(seq, version_oro)`, que no viaja al navegador): el socket solo
/// envía lo que es más nuevo que lo último que envió.
#[derive(Debug, Clone)]
pub struct Cambio {
    pub mensaje: Mensaje,
    pub version: (i64, i64),
}

/// El mensaje para un cambio de versión: `spei.transfer` si lo causó un SPEI,
/// `vault.snapshot` si no. Lleva la versión que se leyó, que puede ser mayor
/// que la del aviso si otra transacción confirmó entretanto: los valores
/// siempre corresponden a la versión que dice.
pub async fn mensaje_por_cambio(pool: &PgPool, config: &Config, cliente_id: Uuid, xact: &str) -> AppResult<Cambio> {
    let lectura = leer(pool, config, cliente_id).await?;
    let version = lectura.version();
    let mensaje = match transferencia_de(pool, cliente_id, lectura.cuenta_id, xact).await? {
        Some(transferencia) => Mensaje::Spei { seq: lectura.seq, transferencia, saldo: lectura.boveda.saldo },
        None => Mensaje::Instantanea { seq: lectura.seq, boveda: lectura.boveda },
    };
    Ok(Cambio { mensaje, version })
}

/// El oro del cliente cambió sin mover sus pesos (una transferencia de oro o
/// una comisión de custodia) o con ellos (una conversión): una foto completa,
/// con la versión que se leyó.
pub async fn foto_por_oro(pool: &PgPool, config: &Config, cliente_id: Uuid) -> AppResult<Cambio> {
    let lectura = leer(pool, config, cliente_id).await?;
    let version = lectura.version();
    Ok(Cambio { mensaje: Mensaje::Instantanea { seq: lectura.seq, boveda: lectura.boveda }, version })
}
