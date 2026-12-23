//! Transferencias de oro entre clientes de la bóveda
//! (`POST /api/v1/ifpe/oro/transferencias`): sin comisión, al instante y en
//! miligramos, de la cuenta en oro de un cliente a la de otro. El destino se
//! identifica por la CLABE de su bóveda, como una transferencia en pesos. La
//! reserva no se mueve: el oro sigue en el mismo fideicomiso, de otro dueño.
//!
//! En una sola transacción (rol `sc_oro`):
//!
//! 1. las dos bóvedas MXN `FOR NO KEY UPDATE`, por id ascendente (1 del orden
//!    global): ningún otro camino del oro toca a ninguno de los dos clientes
//!    hasta el COMMIT;
//! 2. idempotencia: la misma clave devuelve la transferencia; una clave usada
//!    para otra cosa es 409;
//! 3. reglas: el ordenante opera (KYC, Lista de Personas Bloqueadas) y no
//!    está congelado ni cerrado (el congelamiento preventivo llega a PLD); el
//!    beneficiario puede operar (KYC de persona física, o de persona moral
//!    con su representante) y su bóveda no está cerrada, con una sola
//!    respuesta neutra si no; el precio del oro se cotiza; el ordenante tiene
//!    el oro; su valor a la media es de al menos un centavo;
//! 4. PLD antes de escribir, con la entidad ORO y el valor a la media: la
//!    salida del ordenante (ORO_ENVIADO, puede bloquear) y la entrada del
//!    beneficiario (ORO_RECIBIDO; el oro no se retiene: un puntaje crítico
//!    congela al cliente, que ya no carga oro);
//! 5. la cuenta en oro del beneficiario (abierta la primera vez), las dos
//!    cuentas por id ascendente, el movimiento TRANSFERENCIA_ORO y la
//!    transferencia. La base de datos repite las reglas, revisa que el precio
//!    medio no haya cambiado (si cambió, la transacción se repite completa),
//!    escribe los dos lotes fiscales a valor de referencia y exige al COMMIT
//!    la cobertura PLD de las dos partes.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{calculo, clave_reutilizada, mg_api, oro_insuficiente, precio_api, rechazo, NuevaTxOro};
use crate::{
    aml::{self, Canal, Contraparte, Decision, Operacion},
    config::Config,
    db::{self, Rol, Tx},
    dinero,
    divisas::Eslabon,
    error::{AppError, AppResult},
    ledger,
    models::{ifpe::TransaccionOro, EstadoCuenta},
    pld,
    spei::clabe,
};

/// El concepto de una transferencia de oro: hasta 120 caracteres sin controles.
pub const MAX_CONCEPTO: usize = 120;

#[derive(Debug, Clone, FromRow)]
pub struct TransferenciaOroFila {
    pub id: Uuid,
    pub cliente_origen_id: Uuid,
    pub cuenta_oro_origen_id: Uuid,
    pub cliente_destino_id: Uuid,
    pub cuenta_oro_destino_id: Uuid,
    pub monto_mg: Decimal,
    pub precio_referencia: Decimal,
    pub valor_mxn: Decimal,
    pub concepto: Option<String>,
    pub tx_oro_id: Uuid,
    pub clave_idempotencia: String,
    pub creado_en: DateTime<Utc>,
}

/// La transferencia que pide el cliente.
#[derive(Debug, Clone)]
pub struct TransferenciaOro {
    pub cliente_origen_id: Uuid,
    pub clabe_destino: String,
    pub monto_mg: Decimal,
    pub concepto: Option<String>,
    /// Clave ya acotada al cliente (`Usuario::clave`).
    pub clave_idempotencia: String,
}

/// `GoldTransferReceipt`: lo que se envió, su valor de referencia, el
/// movimiento del ledger del oro y el oro que le quedó al ordenante. No dice
/// nada del beneficiario más allá de la CLABE que el ordenante escribió.
#[derive(Debug, Clone, Serialize)]
pub struct ReciboTransferenciaOro {
    pub transfer_id: Uuid,
    pub destination_clabe: String,
    pub amount_mg: Decimal,
    pub concept: Option<String>,
    /// Sin comisión: siempre "0".
    pub fee_mg: Decimal,
    /// El precio medio con que se valuó (MXN por gramo) y ese valor, al centavo.
    pub reference_price_per_gram: Decimal,
    pub reference_value_mxn: Decimal,
    pub executed_at: DateTime<Utc>,
    pub ledger: Eslabon,
    /// El oro del ordenante después de la transferencia.
    pub balance_mg: Decimal,
}

#[derive(Debug, Clone)]
pub struct ResultadoTransferenciaOro {
    pub recibo: ReciboTransferenciaOro,
    /// `true` si la clave ya existía y se devolvió la transferencia original.
    pub idempotente: bool,
}

/// El concepto, recortado: vacío es ninguno.
pub(crate) fn normalizar_concepto(concepto: Option<&str>) -> AppResult<Option<String>> {
    let concepto = concepto.map(str::trim).filter(|c| !c.is_empty());
    ledger::validar_texto("concepto", concepto, MAX_CONCEPTO)?;
    Ok(concepto.map(str::to_string))
}

fn destino_no_acreditable() -> AppError {
    AppError::negocio("DESTINO_NO_ACREDITABLE", "la cuenta destino no puede recibir esta transferencia")
}

pub async fn transferir(pool: &PgPool, config: &Config, t: &TransferenciaOro) -> AppResult<ResultadoTransferenciaOro> {
    db::exigir_sesion_de_salida()?;
    let mg = calculo::microgramos(t.monto_mg).map_err(rechazo).map(|_| t.monto_mg)?;
    let concepto = normalizar_concepto(t.concepto.as_deref())?;
    if !clabe::es_valida(&t.clabe_destino) {
        return Err(AppError::validacion("CLABE destino inválida"));
    }
    db::con_reintentos(|| transferir_tx(pool, config, t, mg, concepto.as_deref())).await
}

async fn transferir_tx(
    pool: &PgPool,
    config: &Config,
    t: &TransferenciaOro,
    mg: Decimal,
    concepto: Option<&str>,
) -> AppResult<ResultadoTransferenciaOro> {
    let mut tx = db::begin(pool, Rol::Oro).await?;
    let clave = t.clave_idempotencia.as_str();
    let origen_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, t.cliente_origen_id).await?;
    // Cualquier CLABE activa de la bóveda (la principal o una de STP).
    let destino_id: Uuid =
        sqlx::query_scalar("SELECT cuenta_id FROM ifpe.clabes_asignadas WHERE clabe = $1 AND activa")
            .bind(&t.clabe_destino)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                AppError::no_encontrado("la CLABE destino no corresponde a una cuenta de Synthetic Capital")
            })?;
    if origen_id == destino_id {
        return Err(AppError::validacion("no puedes transferirte oro a ti mismo"));
    }

    // 1. Orden global: las bóvedas por id ascendente.
    let (primero, segundo) = if origen_id < destino_id { (origen_id, destino_id) } else { (destino_id, origen_id) };
    let a = ledger::bloquear_cuenta_ifpe(&mut tx, primero).await?;
    let b = ledger::bloquear_cuenta_ifpe(&mut tx, segundo).await?;
    let (origen, destino) = if a.id == origen_id { (a, b) } else { (b, a) };

    // 2. Idempotencia.
    if let Some(previa) = transferencia_por_clave(&mut tx, clave).await? {
        if previa.cliente_origen_id != origen.cliente_id
            || previa.cliente_destino_id != destino.cliente_id
            || previa.monto_mg != mg
            || previa.concepto.as_deref() != concepto
        {
            return Err(clave_reutilizada());
        }
        let recibo = recibo(&mut tx, &previa, &t.clabe_destino).await?;
        tx.commit().await?;
        return Ok(ResultadoTransferenciaOro { recibo, idempotente: true });
    }
    if super::tx_oro_por_clave(&mut tx, clave).await?.is_some()
        || ledger::buscar_por_clave(&mut tx, clave).await?.is_some()
    {
        return Err(clave_reutilizada());
    }

    // 3. Reglas.
    pld::cargar_perfil(&mut tx, origen.cliente_id).await?.exigir_operable()?;
    // El beneficiario: que pueda operar (persona física con su KYC, o persona
    // moral con su expediente y su representante) y que su bóveda reciba. Una
    // sola respuesta: el ordenante no tiene por qué conocer la situación de
    // otro cliente (secreto bancario).
    let puede: bool =
        sqlx::query_scalar("SELECT kyc.puede_operar($1)").bind(destino.cliente_id).fetch_one(&mut *tx).await?;
    if !puede || destino.estado == EstadoCuenta::Cerrada {
        tracing::info!(destino = %destino.id, "transferencia de oro a una cuenta que no puede recibir");
        return Err(destino_no_acreditable());
    }
    // Deja pasar el congelamiento preventivo: PLD registra el intento y bloquea.
    ledger::exigir_debitable_salvo_aml(&origen)?;
    let media = super::media_ofrecida(&mut tx, config).await?;
    let saldo = super::saldo_oro(&mut tx, origen.cliente_id).await?;
    if saldo < mg {
        return Err(oro_insuficiente(saldo));
    }
    let valor = calculo::valor_a_la_media(mg, media).map_err(rechazo)?;
    if valor <= Decimal::ZERO {
        return Err(AppError::negocio("MONTO_INSUFICIENTE", "el oro a transferir vale menos de un centavo"));
    }

    // 4. PLD antes de escribir: la salida del ordenante, luego la entrada del beneficiario.
    let transferencia_id = Uuid::new_v4();
    let salida = aml::evaluar(
        &mut tx,
        &Operacion {
            cliente_id: origen.cliente_id,
            canal: Canal::OroEnviado,
            monto: valor,
            transaccion_id: transferencia_id,
            clave,
            contraparte: Contraparte {
                cuenta: Some(t.clabe_destino.clone()),
                cliente_id: Some(destino.cliente_id),
                ..Default::default()
            },
        },
    )
    .await?;
    if salida.decision == Decision::Bloquear {
        return aml::confirmar_bloqueo(tx, &salida).await;
    }
    aml::evaluar(
        &mut tx,
        &Operacion {
            cliente_id: destino.cliente_id,
            canal: Canal::OroRecibido,
            monto: valor,
            transaccion_id: transferencia_id,
            clave,
            contraparte: Contraparte {
                cuenta: Some(origen.clabe.clone()),
                cliente_id: Some(origen.cliente_id),
                ..Default::default()
            },
        },
    )
    .await?;

    // 5. Las dos cuentas en oro (la del beneficiario se abre la primera vez), por id ascendente.
    let cuenta_origen = super::abrir_cuenta(&mut tx, origen.cliente_id, origen.id).await?;
    let cuenta_destino = super::abrir_cuenta(&mut tx, destino.cliente_id, destino.id).await?;
    for id in
        if cuenta_origen < cuenta_destino { [cuenta_origen, cuenta_destino] } else { [cuenta_destino, cuenta_origen] }
    {
        super::bloquear_cuenta(&mut tx, id).await?;
    }
    super::mover_saldo(&mut tx, cuenta_origen, -mg).await?;
    super::mover_saldo(&mut tx, cuenta_destino, mg).await?;
    let movimiento_id = Uuid::new_v4();
    super::insertar_tx_oro(
        &mut tx,
        NuevaTxOro {
            id: movimiento_id,
            tipo: "TRANSFERENCIA_ORO",
            origen: Some(cuenta_origen),
            destino: Some(cuenta_destino),
            reserva: None,
            monto_mg: mg,
            referencia: transferencia_id,
            clave,
        },
    )
    .await?;
    let fila: TransferenciaOroFila = sqlx::query_as(
        "INSERT INTO ifpe.transferencias_oro \
         (id, cliente_origen_id, cuenta_oro_origen_id, cliente_destino_id, cuenta_oro_destino_id, monto_mg, \
          precio_referencia, valor_mxn, concepto, tx_oro_id, clave_idempotencia) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *",
    )
    .bind(transferencia_id)
    .bind(origen.cliente_id)
    .bind(cuenta_origen)
    .bind(destino.cliente_id)
    .bind(cuenta_destino)
    .bind(mg)
    .bind(media)
    .bind(valor)
    .bind(concepto)
    .bind(movimiento_id)
    .bind(clave)
    .fetch_one(&mut *tx)
    .await?;
    let recibo = recibo(&mut tx, &fila, &t.clabe_destino).await?;
    tx.commit().await?;
    tracing::info!(transferencia = %fila.id, "transferencia de oro ejecutada");
    Ok(ResultadoTransferenciaOro { recibo, idempotente: false })
}

async fn transferencia_por_clave(tx: &mut Tx, clave: &str) -> AppResult<Option<TransferenciaOroFila>> {
    Ok(sqlx::query_as("SELECT * FROM ifpe.transferencias_oro WHERE clave_idempotencia = $1")
        .bind(clave)
        .fetch_optional(&mut **tx)
        .await?)
}

async fn recibo(tx: &mut Tx, f: &TransferenciaOroFila, clabe_destino: &str) -> AppResult<ReciboTransferenciaOro> {
    let movimiento: TransaccionOro = sqlx::query_as("SELECT * FROM ifpe.transacciones_oro WHERE id = $1")
        .bind(f.tx_oro_id)
        .fetch_one(&mut **tx)
        .await?;
    let saldo: Decimal = sqlx::query_scalar("SELECT saldo_mg FROM ifpe.cuentas_oro WHERE id = $1")
        .bind(f.cuenta_oro_origen_id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(ReciboTransferenciaOro {
        transfer_id: f.id,
        destination_clabe: clabe_destino.to_string(),
        amount_mg: mg_api(f.monto_mg),
        concept: f.concepto.clone(),
        fee_mg: mg_api(Decimal::ZERO),
        reference_price_per_gram: precio_api(f.precio_referencia),
        reference_value_mxn: dinero::con_escala(f.valor_mxn),
        executed_at: f.creado_en,
        ledger: Eslabon { sequence: movimiento.secuencia, hash: movimiento.tx_hash },
        balance_mg: mg_api(saldo),
    })
}
