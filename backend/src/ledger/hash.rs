//! Hash SHA-256 encadenado de los ledgers.
//!
//! La base de datos asigna `secuencia`, `hash_anterior` y `tx_hash` en un
//! trigger (es la fuente de verdad del orden). Este módulo implementa el mismo
//! payload canónico de forma independiente para:
//!
//! 1. verificar, dentro de la misma transacción, que el hash que devolvió la
//!    base de datos es correcto (si no, se aborta), y
//! 2. auditar la cadena completa (`verificar_cadena_*`).
//!
//! Payload canónico v1: cada campo se codifica como `<bytes UTF-8>:<valor>`
//! (o `~` si es NULL) y se une con `|`. El prefijo de longitud hace la
//! codificación inyectiva aunque un concepto contenga `|`.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    db::{self, Rol},
    dinero,
    error::AppResult,
    mercado::{calculo, Lado, Orden},
    models::{
        ifpe::{LedgerCabeza, TipoTxIfpe, TransaccionDivisas, TransaccionIfpe, TransaccionOro},
        sofom::{ContratoMutuo, TipoTxSofom, TransaccionSofom},
    },
    sofom::puente,
};

/// Hash anterior del primer movimiento de cada ledger.
pub const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";

const VERSION_IFPE: &str = "SC-IFPE-v1";
const VERSION_SOFOM: &str = "SC-SOFOM-v1";
const VERSION_MERCADO: &str = "SC-MERCADO-v1";
const VERSION_DIVISAS: &str = "SC-FX-v1";
const VERSION_ORO: &str = "SC-ORO-v1";

pub fn sha256_hex(datos: &[u8]) -> String {
    hex::encode(Sha256::digest(datos))
}

/// Construye el payload canónico campo por campo (equivale a `nucleo.campo`).
#[derive(Default)]
struct Payload(String);

impl Payload {
    fn campo(&mut self, valor: Option<&str>) -> &mut Self {
        if !self.0.is_empty() {
            self.0.push('|');
        }
        match valor {
            None => self.0.push('~'),
            Some(v) => {
                self.0.push_str(&v.len().to_string());
                self.0.push(':');
                self.0.push_str(v);
            }
        }
        self
    }

    fn texto(&mut self, valor: &str) -> &mut Self {
        self.campo(Some(valor))
    }

    fn opcional<T: ToString>(&mut self, valor: Option<T>) -> &mut Self {
        let v = valor.map(|v| v.to_string());
        self.campo(v.as_deref())
    }
}

/// Microsegundos desde epoch (equivale a `nucleo.epoch_micros`).
fn epoch_micros(ts: &DateTime<Utc>) -> String {
    ts.timestamp_micros().to_string()
}

pub fn payload_ifpe(t: &TransaccionIfpe) -> String {
    let mut p = Payload::default();
    p.texto(VERSION_IFPE)
        .texto(&t.secuencia.to_string())
        .texto(&t.id.to_string())
        .texto(t.tipo.as_str())
        .opcional(t.cuenta_origen_id)
        .opcional(t.cuenta_destino_id)
        .opcional(t.reserva_id)
        .texto(&dinero::canonico(t.monto))
        .texto(&t.moneda)
        .campo(t.concepto.as_deref())
        .campo(t.referencia_externa.as_deref())
        .texto(&t.clave_idempotencia)
        .opcional(t.ref_movimiento_espejo)
        .texto(&epoch_micros(&t.creado_en))
        .texto(&t.hash_anterior);
    p.0
}

pub fn payload_sofom(t: &TransaccionSofom) -> String {
    let mut p = Payload::default();
    p.texto(VERSION_SOFOM)
        .texto(&t.secuencia.to_string())
        .texto(&t.id.to_string())
        .texto(t.tipo.as_str())
        .opcional(t.cuenta_id)
        .opcional(t.contrato_id)
        .opcional(t.credito_id)
        .opcional(t.caja_id)
        .texto(&dinero::canonico(t.monto))
        .texto(&t.moneda)
        .campo(t.concepto.as_deref())
        .texto(&t.clave_idempotencia)
        .opcional(t.ref_movimiento_espejo)
        .texto(&epoch_micros(&t.creado_en))
        .texto(&t.hash_anterior);
    p.0
}

/// Payload canónico de una orden (`mercado.payload_canonico`, migración 0013).
pub fn payload_mercado(o: &Orden) -> String {
    let mut p = Payload::default();
    p.texto(VERSION_MERCADO)
        .texto(&o.secuencia.to_string())
        .texto(&o.id.to_string())
        .texto(&o.cliente_id.to_string())
        .texto(&o.cuenta_ifpe_id.to_string())
        .texto(&o.ticker)
        .texto(o.lado.as_str())
        .texto(&dinero::canonico(o.monto_solicitado))
        .texto(&dinero::canonico(o.cantidad))
        .texto(&dinero::canonico(o.precio))
        .texto(&dinero::canonico(o.monto))
        .texto(&dinero::canonico(o.comision))
        .opcional(o.costo_liberado.map(dinero::canonico))
        .texto(o.fuente_precio.as_str())
        .texto(&o.tx_ifpe_id.to_string())
        .texto(&o.clave_idempotencia)
        .texto(&epoch_micros(&o.creado_en))
        .texto(&o.hash_anterior);
    p.0
}

/// Payload canónico de un movimiento en dólares (`ifpe.payload_canonico_divisas`, migración 0030).
pub fn payload_divisas(t: &TransaccionDivisas) -> String {
    let mut p = Payload::default();
    p.texto(VERSION_DIVISAS)
        .texto(&t.secuencia.to_string())
        .texto(&t.id.to_string())
        .texto(&t.tipo)
        .texto(&t.cuenta_divisas_id.to_string())
        .texto(&t.reserva_id.to_string())
        .texto(&dinero::canonico(t.monto))
        .texto(&t.moneda)
        .texto(&t.conversion_id.to_string())
        .texto(&t.clave_idempotencia)
        .texto(&epoch_micros(&t.creado_en))
        .texto(&t.hash_anterior);
    p.0
}

/// Payload canónico de un movimiento del oro (`ifpe.payload_canonico_oro`, migración 0036).
pub fn payload_oro(t: &TransaccionOro) -> String {
    let mut p = Payload::default();
    p.texto(VERSION_ORO)
        .texto(&t.secuencia.to_string())
        .texto(&t.id.to_string())
        .texto(&t.tipo)
        .opcional(t.cuenta_origen_id)
        .opcional(t.cuenta_destino_id)
        .opcional(t.reserva_oro_id)
        .texto(&dinero::canonico(t.monto_mg))
        .opcional(t.referencia_id)
        .texto(&t.clave_idempotencia)
        .texto(&epoch_micros(&t.creado_en))
        .texto(&t.hash_anterior);
    p.0
}

pub fn hash_oro(t: &TransaccionOro) -> String {
    sha256_hex(payload_oro(t).as_bytes())
}

pub fn hash_divisas(t: &TransaccionDivisas) -> String {
    sha256_hex(payload_divisas(t).as_bytes())
}

pub fn hash_mercado(o: &Orden) -> String {
    sha256_hex(payload_mercado(o).as_bytes())
}

pub fn hash_ifpe(t: &TransaccionIfpe) -> String {
    sha256_hex(payload_ifpe(t).as_bytes())
}

pub fn hash_sofom(t: &TransaccionSofom) -> String {
    sha256_hex(payload_sofom(t).as_bytes())
}

/// Hash canónico de una lista de campos (mismo esquema de codificación).
/// Se usa, por ejemplo, para el `hash_terminos` de un contrato de mutuo.
pub fn hash_campos(campos: &[&str]) -> String {
    let mut p = Payload::default();
    for c in campos {
        p.texto(c);
    }
    sha256_hex(p.0.as_bytes())
}

// -----------------------------------------------------------------------------
// Verificación de la cadena completa
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct FallaCadena {
    pub secuencia: i64,
    pub motivo: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoVerificacion {
    pub ledger: &'static str,
    pub valido: bool,
    pub movimientos_verificados: u64,
    pub ultima_secuencia: i64,
    pub ultimo_hash: String,
    /// `ledger_cabeza` apunta exactamente al último movimiento verificado.
    pub cabeza_coincide: bool,
    /// Primera ruptura de la cadena (continuidad, enlace o hash).
    pub falla: Option<FallaCadena>,
    /// Anclas publicadas (cortes de Proof of Reserve) comprobadas contra la cadena.
    pub anclas_verificadas: u64,
    /// Saldos vivos y sombra conciliados con la reproducción independiente del ledger.
    pub saldos_conciliados: u64,
    /// Anclas que ya no existen en la cadena, saldos que el ledger no justifica,
    /// movimientos espejo IFPE<->SOFOM rotos, conteos que no cuadran.
    pub discrepancias: Vec<String>,
}

/// Verificador incremental: recibe movimientos en orden de secuencia.
pub struct VerificadorCadena {
    siguiente: i64,
    hash_previo: String,
    verificados: u64,
}

impl Default for VerificadorCadena {
    fn default() -> Self {
        Self { siguiente: 1, hash_previo: GENESIS.to_string(), verificados: 0 }
    }
}

impl VerificadorCadena {
    pub fn verificar(
        &mut self,
        secuencia: i64,
        hash_anterior: &str,
        tx_hash: &str,
        hash_recalculado: &str,
    ) -> Result<(), FallaCadena> {
        let falla = |motivo: String| FallaCadena { secuencia, motivo };
        if secuencia != self.siguiente {
            return Err(falla(format!("secuencia {secuencia} rompe la continuidad (se esperaba {})", self.siguiente)));
        }
        if hash_anterior != self.hash_previo {
            return Err(falla("hash_anterior no enlaza con el movimiento previo".into()));
        }
        if tx_hash != hash_recalculado {
            return Err(falla(format!(
                "tx_hash almacenado {tx_hash} no coincide con el recalculado {hash_recalculado}"
            )));
        }
        self.siguiente += 1;
        self.hash_previo = tx_hash.to_string();
        self.verificados += 1;
        Ok(())
    }

    fn resultado(
        self,
        ledger: &'static str,
        cabeza: &LedgerCabeza,
        falla: Option<FallaCadena>,
    ) -> ResultadoVerificacion {
        let ultima_secuencia = self.siguiente - 1;
        let cabeza_coincide =
            falla.is_none() && cabeza.ultima_secuencia == ultima_secuencia && cabeza.ultimo_hash == self.hash_previo;
        ResultadoVerificacion {
            ledger,
            valido: falla.is_none() && cabeza_coincide,
            movimientos_verificados: self.verificados,
            ultima_secuencia,
            ultimo_hash: self.hash_previo,
            cabeza_coincide,
            falla,
            anclas_verificadas: 0,
            saldos_conciliados: 0,
            discrepancias: Vec::new(),
        }
    }
}

impl ResultadoVerificacion {
    fn cerrar(mut self) -> Self {
        self.valido = self.falla.is_none() && self.cabeza_coincide && self.discrepancias.is_empty();
        self
    }
}

const LOTE: i64 = 1_000;

/// Saldos reproducidos a partir del ledger (dos componentes: disponible y bloqueado).
#[derive(Default)]
struct Reproduccion(HashMap<Uuid, (Decimal, Decimal)>);

impl Reproduccion {
    fn mover(&mut self, id: Option<Uuid>, d1: Decimal, d2: Decimal) {
        if let Some(id) = id {
            let e = self.0.entry(id).or_default();
            e.0 += d1;
            e.1 += d2;
        }
    }

    /// Compara con los saldos de una tabla (vivos o sombra) y anota discrepancias.
    fn conciliar(&self, nombre: &str, saldos: &[(Uuid, Decimal, Decimal)], r: &mut ResultadoVerificacion) {
        let cero = (Decimal::ZERO, Decimal::ZERO);
        let mut vistos = std::collections::HashSet::new();
        for (id, a, b) in saldos {
            vistos.insert(*id);
            let esperado = self.0.get(id).copied().unwrap_or(cero);
            if (*a, *b) != esperado {
                r.discrepancias.push(format!(
                    "{nombre} {id}: saldo ({a}, {b}) pero el ledger justifica ({}, {})",
                    esperado.0, esperado.1
                ));
            }
            r.saldos_conciliados += 1;
        }
        for (id, v) in &self.0 {
            if !vistos.contains(id) && *v != cero {
                r.discrepancias.push(format!("{nombre} {id}: el ledger justifica ({}, {}) pero no existe", v.0, v.1));
            }
        }
    }
}

async fn conteo_ledger(tx: &mut db::Tx, tabla: &'static str) -> AppResult<(i64, Option<i64>)> {
    let sql = format!("SELECT count(*), min(secuencia) FROM {tabla}");
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(sql)).fetch_one(&mut **tx).await?)
}

fn verificar_conteo(r: &mut ResultadoVerificacion, conteo: (i64, Option<i64>), cabeza: &LedgerCabeza) {
    let (n, min) = conteo;
    if n != cabeza.ultima_secuencia || (n > 0 && min != Some(1)) {
        r.discrepancias.push(format!(
            "el ledger tiene {n} filas (mínima secuencia {min:?}) pero la cabeza declara {}",
            cabeza.ultima_secuencia
        ));
    }
}

/// Recorre todo el ledger IFPE (foto consistente): cadena de hashes, anclas de
/// los cortes publicados y reproducción de todos los saldos.
pub async fn verificar_cadena_ifpe(pool: &PgPool) -> AppResult<ResultadoVerificacion> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let cabeza: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_cabeza").fetch_one(&mut *tx).await?;
    // Anclas publicadas: (secuencia, hash, corte) en orden de publicación.
    let anclas: Vec<(i64, String, Uuid)> =
        sqlx::query_as("SELECT secuencia_ledger, hash_ledger, id FROM ifpe.cortes_reserva ORDER BY creado_en, id")
            .fetch_all(&mut *tx)
            .await?;
    let mut por_secuencia: HashMap<i64, Vec<(String, Uuid)>> = HashMap::new();
    for (sec, h, id) in &anclas {
        por_secuencia.entry(*sec).or_default().push((h.clone(), *id));
    }

    let mut v = VerificadorCadena::default();
    let mut cuentas = Reproduccion::default();
    // El efectivo comprometido en órdenes pendientes (0015), el tercer saldo de la cuenta.
    let mut comprometidos = Reproduccion::default();
    let mut reservas = Reproduccion::default();
    let mut anclas_ok = 0_u64;
    let mut discrepancias = Vec::new();
    let mut falla = None;
    // Desde i64::MIN: una fila con secuencia <= 0 rompe la continuidad.
    let mut desde = i64::MIN;
    'lotes: loop {
        let lote: Vec<TransaccionIfpe> =
            sqlx::query_as("SELECT * FROM ifpe.transacciones WHERE secuencia > $1 ORDER BY secuencia LIMIT $2")
                .bind(desde)
                .bind(LOTE)
                .fetch_all(&mut *tx)
                .await?;
        let Some(ultima) = lote.last() else { break };
        desde = ultima.secuencia;
        for t in &lote {
            if let Err(f) = v.verificar(t.secuencia, &t.hash_anterior, &t.tx_hash, &hash_ifpe(t)) {
                falla = Some(f);
                break 'lotes;
            }
            for (h, corte) in por_secuencia.get(&t.secuencia).into_iter().flatten() {
                if *h == t.tx_hash {
                    anclas_ok += 1;
                } else {
                    discrepancias.push(format!("el corte {corte} ancla la secuencia {} con otro hash", t.secuencia));
                }
            }
            let m = t.monto;
            let cero = Decimal::ZERO;
            match t.tipo {
                TipoTxIfpe::Deposito
                | TipoTxIfpe::RetornoDeSofom
                | TipoTxIfpe::VentaMercado
                | TipoTxIfpe::VentaDivisas
                | TipoTxIfpe::VentaOro => {
                    cuentas.mover(t.cuenta_destino_id, m, cero);
                    reservas.mover(t.reserva_id, m, cero);
                }
                TipoTxIfpe::Retiro
                | TipoTxIfpe::TraspasoASofom
                | TipoTxIfpe::CompraMercado
                | TipoTxIfpe::CompraDivisas
                | TipoTxIfpe::CompraOro => {
                    cuentas.mover(t.cuenta_origen_id, -m, cero);
                    reservas.mover(t.reserva_id, -m, cero);
                }
                TipoTxIfpe::Transferencia => {
                    cuentas.mover(t.cuenta_origen_id, -m, cero);
                    cuentas.mover(t.cuenta_destino_id, m, cero);
                }
                TipoTxIfpe::Retencion => cuentas.mover(t.cuenta_origen_id, -m, m),
                TipoTxIfpe::LiberacionRetencion => cuentas.mover(t.cuenta_origen_id, m, -m),
                TipoTxIfpe::CompromisoOrden => {
                    cuentas.mover(t.cuenta_origen_id, -m, cero);
                    comprometidos.mover(t.cuenta_origen_id, m, cero);
                }
                TipoTxIfpe::LiberacionOrden => {
                    cuentas.mover(t.cuenta_origen_id, m, cero);
                    comprometidos.mover(t.cuenta_origen_id, -m, cero);
                }
            }
        }
    }
    let mut r = v.resultado("IFPE", &cabeza, falla);
    r.discrepancias.append(&mut discrepancias);
    if r.falla.is_none() {
        r.anclas_verificadas = anclas_ok;
        verificar_conteo(&mut r, conteo_ledger(&mut tx, "ifpe.transacciones").await?, &cabeza);
        // Anclas que apuntan más allá de la cabeza: el ledger fue truncado.
        let mut maxima = 0_i64;
        for (sec, h, corte) in &anclas {
            if *sec > r.ultima_secuencia {
                r.discrepancias.push(format!(
                    "el corte {corte} ancla la secuencia {sec}, que ya no existe (cabeza en {}): ledger truncado",
                    r.ultima_secuencia
                ));
            } else if *sec == 0 {
                if h != GENESIS {
                    r.discrepancias
                        .push(format!("el corte {corte} ancla la secuencia 0 con un hash distinto al génesis"));
                } else {
                    r.anclas_verificadas += 1;
                }
            }
            if *sec < maxima {
                r.discrepancias.push(format!("el corte {corte} ancla la secuencia {sec}, anterior a un corte previo"));
            }
            maxima = maxima.max(*sec);
        }
        let vivos: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo_disponible, saldo_bloqueado FROM ifpe.cuentas")
                .fetch_all(&mut *tx)
                .await?;
        cuentas.conciliar("cuenta IFPE", &vivos, &mut r);
        let sombra: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT cuenta_id, disponible, bloqueado FROM ifpe.saldos_ledger")
                .fetch_all(&mut *tx)
                .await?;
        cuentas.conciliar("sombra de cuenta IFPE", &sombra, &mut r);
        let vivos: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo_comprometido, 0::numeric FROM ifpe.cuentas").fetch_all(&mut *tx).await?;
        comprometidos.conciliar("efectivo comprometido de cuenta IFPE", &vivos, &mut r);
        let sombra: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT cuenta_id, comprometido, 0::numeric FROM ifpe.saldos_ledger")
                .fetch_all(&mut *tx)
                .await?;
        comprometidos.conciliar("sombra del efectivo comprometido", &sombra, &mut r);
        let reserva: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo, 0::numeric FROM ifpe.reserva_custodia").fetch_all(&mut *tx).await?;
        reservas.conciliar("reserva en custodia", &reserva, &mut r);
        let sombra: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT reserva_id, saldo, 0::numeric FROM ifpe.reserva_ledger").fetch_all(&mut *tx).await?;
        reservas.conciliar("sombra de reserva", &sombra, &mut r);
    }
    tx.commit().await?;
    Ok(r.cerrar())
}

/// Recorre todo el ledger SOFOM (foto consistente): cadena de hashes,
/// reproducción de cuentas de inversión, caja y créditos, hash de los términos
/// de cada mutuo y movimientos espejo con la IFPE.
pub async fn verificar_cadena_sofom(pool: &PgPool) -> AppResult<ResultadoVerificacion> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Sofom).await?;
    let cabeza: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM sofom.ledger_cabeza").fetch_one(&mut *tx).await?;
    let mut v = VerificadorCadena::default();
    let mut cuentas = Reproduccion::default();
    let mut cajas = Reproduccion::default();
    let mut creditos = Reproduccion::default();
    // (retenido, enterado) del ISR por los movimientos, contra `sofom.isr_retenido`.
    let mut isr = Reproduccion::default();
    let mut falla = None;
    let mut desde = i64::MIN;
    'lotes: loop {
        let lote: Vec<TransaccionSofom> =
            sqlx::query_as("SELECT * FROM sofom.transacciones WHERE secuencia > $1 ORDER BY secuencia LIMIT $2")
                .bind(desde)
                .bind(LOTE)
                .fetch_all(&mut *tx)
                .await?;
        let Some(ultima) = lote.last() else { break };
        desde = ultima.secuencia;
        for t in &lote {
            if let Err(f) = v.verificar(t.secuencia, &t.hash_anterior, &t.tx_hash, &hash_sofom(t)) {
                falla = Some(f);
                break 'lotes;
            }
            let (m, cero) = (t.monto, Decimal::ZERO);
            match t.tipo {
                TipoTxSofom::AportacionMutuo => {
                    cuentas.mover(t.cuenta_id, cero, m);
                    cajas.mover(t.caja_id, m, cero);
                }
                TipoTxSofom::VencimientoMutuo => cuentas.mover(t.cuenta_id, m, -m),
                TipoTxSofom::PagoInteresMutuo => cuentas.mover(t.cuenta_id, m, cero),
                TipoTxSofom::RetornoAIfpe => {
                    cuentas.mover(t.cuenta_id, -m, cero);
                    cajas.mover(t.caja_id, -m, cero);
                }
                TipoTxSofom::DesembolsoCredito => {
                    cajas.mover(t.caja_id, -m, cero);
                    creditos.mover(t.credito_id, m, cero);
                }
                TipoTxSofom::CobroCredito | TipoTxSofom::AportacionCapital => cajas.mover(t.caja_id, m, cero),
                // El ISR retenido sale de la cuenta del cliente y se queda en la
                // caja (por enterar); el entero lo saca de la caja (0033).
                TipoTxSofom::RetencionIsr => {
                    cuentas.mover(t.cuenta_id, -m, cero);
                    isr.mover(Some(Uuid::nil()), m, cero);
                }
                TipoTxSofom::EnteroIsr => {
                    cajas.mover(t.caja_id, -m, cero);
                    isr.mover(Some(Uuid::nil()), cero, m);
                }
            }
        }
    }
    let mut r = v.resultado("SOFOM", &cabeza, falla);
    if r.falla.is_none() {
        verificar_conteo(&mut r, conteo_ledger(&mut tx, "sofom.transacciones").await?, &cabeza);
        // El principal de cada cobro reduce el saldo del crédito (el movimiento lleva principal + interés).
        let cobros: Vec<(Uuid, Decimal)> =
            sqlx::query_as("SELECT credito_id, principal FROM sofom.cobros").fetch_all(&mut *tx).await?;
        for (credito, principal) in cobros {
            creditos.mover(Some(credito), -principal, Decimal::ZERO);
        }
        let consultas: [(&str, &str, &Reproduccion); 6] = [
            ("cuenta SOFOM", "SELECT id, saldo_disponible, saldo_bloqueado FROM sofom.cuentas", &cuentas),
            ("sombra de cuenta SOFOM", "SELECT cuenta_id, disponible, bloqueado FROM sofom.saldos_ledger", &cuentas),
            ("caja SOFOM", "SELECT id, saldo, 0::numeric FROM sofom.caja", &cajas),
            ("sombra de caja", "SELECT caja_id, saldo, 0::numeric FROM sofom.caja_ledger", &cajas),
            ("crédito", "SELECT id, saldo_insoluto, 0::numeric FROM sofom.creditos", &creditos),
            (
                "sombra de crédito",
                "SELECT credito_id, saldo_insoluto, 0::numeric FROM sofom.creditos_ledger",
                &creditos,
            ),
        ];
        for (nombre, sql, rep) in consultas {
            let saldos: Vec<(Uuid, Decimal, Decimal)> = sqlx::query_as(sql).fetch_all(&mut *tx).await?;
            rep.conciliar(nombre, &saldos, &mut r);
        }
        // Lo retenido y lo enterado del ISR (0033): cada movimiento con su
        // renglón en la cuenta por pagar, el mismo monto y el mismo tipo.
        let por_pagar: Vec<(Uuid, Decimal, Decimal)> = sqlx::query_as(
            "SELECT '00000000-0000-0000-0000-000000000000'::uuid, \
                    coalesce(sum(monto) FILTER (WHERE tipo = 'RETENCION'), 0), \
                    coalesce(sum(monto) FILTER (WHERE tipo = 'ENTERO'), 0) \
               FROM sofom.isr_retenido HAVING count(*) > 0",
        )
        .fetch_all(&mut *tx)
        .await?;
        isr.conciliar("ISR retenido (por enterar)", &por_pagar, &mut r);
        let huerfanos: Vec<(i64, TipoTxSofom)> = sqlx::query_as(
            "SELECT t.secuencia, t.tipo FROM sofom.transacciones t \
               LEFT JOIN sofom.isr_retenido i ON i.transaccion_id = t.id \
              WHERE t.tipo IN ('RETENCION_ISR', 'ENTERO_ISR') \
                AND (i.id IS NULL OR i.monto <> t.monto \
                     OR i.tipo <> CASE t.tipo WHEN 'RETENCION_ISR' THEN 'RETENCION' ELSE 'ENTERO' END \
                     OR i.contrato_id IS DISTINCT FROM t.contrato_id)",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (secuencia, tipo) in huerfanos {
            r.discrepancias.push(format!(
                "SOFOM secuencia {secuencia} ({}) sin su renglón en la cuenta de ISR retenido",
                tipo.as_str()
            ));
        }
        // Los términos vigentes de cada mutuo deben ser los que el cliente aceptó.
        let contratos: Vec<ContratoMutuo> =
            sqlx::query_as("SELECT * FROM sofom.contratos_mutuo ORDER BY folio").fetch_all(&mut *tx).await?;
        for c in &contratos {
            if puente::verificar_terminos(c).is_err() {
                r.discrepancias.push(format!("mutuo folio {}: los términos no coinciden con hash_terminos", c.folio));
            }
        }
    }
    tx.commit().await?;
    let mut espejos = verificar_espejos(pool).await?;
    r.discrepancias.append(&mut espejos);
    Ok(r.cerrar())
}

/// Cada movimiento del puente existe en ambos ledgers, con referencias
/// recíprocas, el mismo monto y el tipo correspondiente. Se lee con el rol del
/// puente (el único que ve ambos ledgers) en una sola foto consistente.
async fn verificar_espejos(pool: &PgPool) -> AppResult<Vec<String>> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Puente).await?;
    let rotos: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT 'IFPE', i.secuencia, i.tipo FROM ifpe.transacciones i \
           LEFT JOIN sofom.transacciones s ON s.id = i.ref_movimiento_espejo \
          WHERE i.tipo IN ('TRASPASO_A_SOFOM', 'RETORNO_DE_SOFOM') \
            AND (s.id IS NULL OR s.ref_movimiento_espejo IS DISTINCT FROM i.id OR s.monto <> i.monto \
                 OR s.tipo <> CASE i.tipo WHEN 'TRASPASO_A_SOFOM' THEN 'APORTACION_MUTUO' ELSE 'RETORNO_A_IFPE' END) \
         UNION ALL \
         SELECT 'SOFOM', s.secuencia, s.tipo FROM sofom.transacciones s \
           LEFT JOIN ifpe.transacciones i ON i.id = s.ref_movimiento_espejo \
          WHERE s.tipo IN ('APORTACION_MUTUO', 'RETORNO_A_IFPE') \
            AND (i.id IS NULL OR i.ref_movimiento_espejo IS DISTINCT FROM s.id OR i.monto <> s.monto \
                 OR i.tipo <> CASE s.tipo WHEN 'APORTACION_MUTUO' THEN 'TRASPASO_A_SOFOM' ELSE 'RETORNO_DE_SOFOM' END)",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(rotos
        .into_iter()
        .map(|(ledger, sec, tipo)| format!("{ledger} secuencia {sec} ({tipo}) sin movimiento espejo válido"))
        .collect())
}

/// Recorre todo el ledger del mercado (foto consistente): cadena de hashes,
/// reproducción de cada posición (cantidad y costo), el costo promedio que
/// liberó cada venta, el par de cada orden con su movimiento IFPE y lo
/// comprometido en órdenes límite y stop pendientes.
/// Recorre todo el ledger en dólares (migración 0030, foto consistente):
/// cadena de hashes, anclas de los árboles en dólares publicados, la
/// reproducción de cada cuenta en dólares y de la custodia, y cada movimiento
/// con su conversión y el movimiento en pesos de esa conversión.
pub async fn verificar_cadena_divisas(pool: &PgPool) -> AppResult<ResultadoVerificacion> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let cabeza: LedgerCabeza = sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_divisas_cabeza")
        .fetch_one(&mut *tx)
        .await?;
    let anclas: Vec<(i64, String, Uuid)> = sqlx::query_as(
        "SELECT secuencia_ledger, hash_ledger, corte_id FROM ifpe.cortes_reserva_divisas WHERE secuencia_ledger > 0",
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut por_secuencia: HashMap<i64, Vec<(String, Uuid)>> = HashMap::new();
    for (s, h, c) in anclas {
        por_secuencia.entry(s).or_default().push((h, c));
    }
    let mut v = VerificadorCadena::default();
    let mut cuentas = Reproduccion::default();
    let mut reservas = Reproduccion::default();
    let mut discrepancias = Vec::new();
    let mut anclas_ok = 0;
    let mut falla = None;
    let mut desde = i64::MIN;
    'lotes: loop {
        let lote: Vec<TransaccionDivisas> =
            sqlx::query_as("SELECT * FROM ifpe.transacciones_divisas WHERE secuencia > $1 ORDER BY secuencia LIMIT $2")
                .bind(desde)
                .bind(LOTE)
                .fetch_all(&mut *tx)
                .await?;
        let Some(ultima) = lote.last() else { break };
        desde = ultima.secuencia;
        for t in &lote {
            if let Err(f) = v.verificar(t.secuencia, &t.hash_anterior, &t.tx_hash, &hash_divisas(t)) {
                falla = Some(f);
                break 'lotes;
            }
            for (h, corte) in por_secuencia.remove(&t.secuencia).into_iter().flatten() {
                if h == t.tx_hash {
                    anclas_ok += 1;
                } else {
                    discrepancias
                        .push(format!("el corte {corte} ancla la secuencia {} en dólares con otro hash", t.secuencia));
                }
            }
            let m = if t.tipo == "COMPRA_DIVISAS" { t.monto } else { -t.monto };
            cuentas.mover(Some(t.cuenta_divisas_id), m, Decimal::ZERO);
            reservas.mover(Some(t.reserva_id), m, Decimal::ZERO);
        }
    }
    let mut r = v.resultado("DIVISAS", &cabeza, falla);
    r.anclas_verificadas = anclas_ok;
    r.discrepancias.append(&mut discrepancias);
    if r.falla.is_none() {
        for (secuencia, anclas) in por_secuencia {
            for (_, corte) in anclas {
                r.discrepancias
                    .push(format!("el corte {corte} ancla la secuencia {secuencia} en dólares, que no existe"));
            }
        }
        verificar_conteo(&mut r, conteo_ledger(&mut tx, "ifpe.transacciones_divisas").await?, &cabeza);
        let vivas: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo_disponible, 0::numeric FROM ifpe.cuentas_divisas")
                .fetch_all(&mut *tx)
                .await?;
        cuentas.conciliar("cuenta en dólares", &vivas, &mut r);
        let sombras: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT cuenta_divisas_id, disponible, 0::numeric FROM ifpe.saldos_divisas_ledger")
                .fetch_all(&mut *tx)
                .await?;
        cuentas.conciliar("sombra de cuenta en dólares", &sombras, &mut r);
        let custodia: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo, 0::numeric FROM ifpe.reserva_divisas").fetch_all(&mut *tx).await?;
        reservas.conciliar("custodia en dólares", &custodia, &mut r);

        // Cada movimiento en dólares con su conversión, y cada conversión con su movimiento en pesos.
        let sin_conversion: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT t.id FROM ifpe.transacciones_divisas t \
               LEFT JOIN ifpe.conversiones_divisas c ON c.id = t.conversion_id \
              WHERE c.id IS NULL OR c.tx_divisas_id <> t.id OR c.monto_usd <> t.monto \
                 OR (c.sentido = 'MXN_A_USD') <> (t.tipo = 'COMPRA_DIVISAS') \
              ORDER BY t.secuencia LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (id,) in sin_conversion {
            r.discrepancias.push(format!("el movimiento en dólares {id} no es el de su conversión"));
        }
        let sin_pesos: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT c.id FROM ifpe.conversiones_divisas c LEFT JOIN ifpe.transacciones t ON t.id = c.tx_ifpe_id \
              WHERE t.id IS NULL OR t.ref_movimiento_espejo IS DISTINCT FROM c.id OR t.monto <> c.monto_mxn \
                 OR NOT ((c.sentido = 'MXN_A_USD' AND t.tipo = 'COMPRA_DIVISAS' AND t.cuenta_origen_id = c.cuenta_ifpe_id) \
                      OR (c.sentido = 'USD_A_MXN' AND t.tipo = 'VENTA_DIVISAS' AND t.cuenta_destino_id = c.cuenta_ifpe_id)) \
              ORDER BY c.creado_en LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (id,) in sin_pesos {
            r.discrepancias.push(format!("la conversión {id} no tiene su movimiento en pesos"));
        }
    }
    tx.commit().await?;
    Ok(r.cerrar())
}

/// Recorre todo el ledger del oro (migración 0036, foto consistente): cadena
/// de hashes, anclas de los árboles del oro publicados, la reproducción de
/// cada cuenta en oro y de la reserva de cada fideicomiso, y cada movimiento
/// con su explicación (conversión, transferencia o cobro de custodia; los
/// depósitos y retiros físicos no tienen) y cada conversión con su movimiento
/// en pesos.
pub async fn verificar_cadena_oro(pool: &PgPool) -> AppResult<ResultadoVerificacion> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let cabeza: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM ifpe.ledger_oro_cabeza").fetch_one(&mut *tx).await?;
    let anclas: Vec<(i64, String, Uuid)> = sqlx::query_as(
        "SELECT secuencia_ledger, hash_ledger, corte_id FROM ifpe.cortes_reserva_oro WHERE secuencia_ledger > 0",
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut por_secuencia: HashMap<i64, Vec<(String, Uuid)>> = HashMap::new();
    for (s, h, c) in anclas {
        por_secuencia.entry(s).or_default().push((h, c));
    }
    let mut v = VerificadorCadena::default();
    let mut cuentas = Reproduccion::default();
    let mut reservas = Reproduccion::default();
    let mut discrepancias = Vec::new();
    let mut anclas_ok = 0;
    let mut falla = None;
    let mut desde = i64::MIN;
    'lotes: loop {
        let lote: Vec<TransaccionOro> =
            sqlx::query_as("SELECT * FROM ifpe.transacciones_oro WHERE secuencia > $1 ORDER BY secuencia LIMIT $2")
                .bind(desde)
                .bind(LOTE)
                .fetch_all(&mut *tx)
                .await?;
        let Some(ultima) = lote.last() else { break };
        desde = ultima.secuencia;
        for t in &lote {
            if let Err(f) = v.verificar(t.secuencia, &t.hash_anterior, &t.tx_hash, &hash_oro(t)) {
                falla = Some(f);
                break 'lotes;
            }
            for (h, corte) in por_secuencia.remove(&t.secuencia).into_iter().flatten() {
                if h == t.tx_hash {
                    anclas_ok += 1;
                } else {
                    discrepancias
                        .push(format!("el corte {corte} ancla la secuencia {} del oro con otro hash", t.secuencia));
                }
            }
            // La forma (ck_ifpe_tx_oro_forma): origen carga, destino abona; la
            // reserva sube con un destino (depósito, compra) y baja sin él.
            let m = t.monto_mg;
            let cero = Decimal::ZERO;
            cuentas.mover(t.cuenta_origen_id, -m, cero);
            cuentas.mover(t.cuenta_destino_id, m, cero);
            let delta_reserva = if t.cuenta_destino_id.is_some() { m } else { -m };
            reservas.mover(t.reserva_oro_id, delta_reserva, cero);
        }
    }
    let mut r = v.resultado("ORO", &cabeza, falla);
    r.anclas_verificadas = anclas_ok;
    r.discrepancias.append(&mut discrepancias);
    if r.falla.is_none() {
        for (secuencia, anclas) in por_secuencia {
            for (_, corte) in anclas {
                r.discrepancias.push(format!("el corte {corte} ancla la secuencia {secuencia} del oro, que no existe"));
            }
        }
        verificar_conteo(&mut r, conteo_ledger(&mut tx, "ifpe.transacciones_oro").await?, &cabeza);
        let vivas: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo_mg, 0::numeric FROM ifpe.cuentas_oro").fetch_all(&mut *tx).await?;
        cuentas.conciliar("cuenta en oro", &vivas, &mut r);
        let sombras: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT cuenta_oro_id, saldo_mg, 0::numeric FROM ifpe.saldos_oro_ledger")
                .fetch_all(&mut *tx)
                .await?;
        cuentas.conciliar("sombra de cuenta en oro", &sombras, &mut r);
        let fideicomisos: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT id, saldo_mg, 0::numeric FROM ifpe.reserva_oro").fetch_all(&mut *tx).await?;
        reservas.conciliar("reserva del fideicomiso", &fideicomisos, &mut r);
        let sombras: Vec<(Uuid, Decimal, Decimal)> =
            sqlx::query_as("SELECT reserva_oro_id, saldo_mg, 0::numeric FROM ifpe.reserva_oro_ledger")
                .fetch_all(&mut *tx)
                .await?;
        reservas.conciliar("sombra de la reserva del fideicomiso", &sombras, &mut r);

        // Cada movimiento con su explicación, y cada conversión con su movimiento en pesos.
        let sin_explicacion: Vec<(i64, String)> = sqlx::query_as(
            "SELECT t.secuencia, t.tipo FROM ifpe.transacciones_oro t \
               LEFT JOIN ifpe.conversiones_oro c ON c.id = t.referencia_id AND c.tx_oro_id = t.id \
                    AND t.tipo IN ('COMPRA_ORO', 'VENTA_ORO') AND c.monto_mg = t.monto_mg \
                    AND (c.sentido = 'MXN_A_ORO') = (t.tipo = 'COMPRA_ORO') \
               LEFT JOIN ifpe.transferencias_oro x ON x.id = t.referencia_id AND x.tx_oro_id = t.id \
                    AND t.tipo = 'TRANSFERENCIA_ORO' AND x.monto_mg = t.monto_mg \
               LEFT JOIN ifpe.cobros_custodia_oro k ON k.id = t.referencia_id AND k.tx_oro_id = t.id \
                    AND t.tipo = 'COMISION_CUSTODIA_AUC' AND k.cobrado_mg = t.monto_mg \
              WHERE t.tipo NOT IN ('DEPOSITO_ORO', 'RETIRO_ORO') \
                AND c.id IS NULL AND x.id IS NULL AND k.id IS NULL \
              ORDER BY t.secuencia LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (secuencia, tipo) in sin_explicacion {
            r.discrepancias.push(format!("el movimiento del oro {secuencia} ({tipo}) no tiene su explicación"));
        }
        let sin_pesos: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT c.id FROM ifpe.conversiones_oro c LEFT JOIN ifpe.transacciones t ON t.id = c.tx_ifpe_id \
              WHERE t.id IS NULL OR t.ref_movimiento_espejo IS DISTINCT FROM c.id OR t.monto <> c.monto_mxn \
                 OR NOT ((c.sentido = 'MXN_A_ORO' AND t.tipo = 'COMPRA_ORO' AND t.cuenta_origen_id = c.cuenta_ifpe_id) \
                      OR (c.sentido = 'ORO_A_MXN' AND t.tipo = 'VENTA_ORO' AND t.cuenta_destino_id = c.cuenta_ifpe_id)) \
              ORDER BY c.creado_en LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (id,) in sin_pesos {
            r.discrepancias.push(format!("la conversión de oro {id} no tiene su movimiento en pesos"));
        }
    }
    tx.commit().await?;
    Ok(r.cerrar())
}

pub async fn verificar_cadena_mercado(pool: &PgPool) -> AppResult<ResultadoVerificacion> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Mercado).await?;
    let cabeza: LedgerCabeza =
        sqlx::query_as("SELECT ultima_secuencia, ultimo_hash FROM mercado.ledger_cabeza").fetch_one(&mut *tx).await?;
    let mut v = VerificadorCadena::default();
    // (cliente, ticker) -> (cantidad, costo), reproducidos orden por orden.
    let mut posiciones: HashMap<(Uuid, String), (Decimal, Decimal)> = HashMap::new();
    let mut discrepancias = Vec::new();
    let mut falla = None;
    let mut desde = i64::MIN;
    'lotes: loop {
        let lote: Vec<Orden> =
            sqlx::query_as("SELECT * FROM mercado.ordenes WHERE secuencia > $1 ORDER BY secuencia LIMIT $2")
                .bind(desde)
                .bind(LOTE)
                .fetch_all(&mut *tx)
                .await?;
        let Some(ultima) = lote.last() else { break };
        desde = ultima.secuencia;
        for o in &lote {
            if let Err(f) = v.verificar(o.secuencia, &o.hash_anterior, &o.tx_hash, &hash_mercado(o)) {
                falla = Some(f);
                break 'lotes;
            }
            let p = posiciones.entry((o.cliente_id, o.ticker.clone())).or_default();
            match o.lado {
                Lado::Compra => {
                    p.0 += o.cantidad;
                    p.1 += o.monto;
                }
                Lado::Venta => {
                    let esperado = calculo::costo_de_venta(p.1, o.cantidad, p.0).ok();
                    if o.costo_liberado.is_none() || esperado != o.costo_liberado {
                        discrepancias.push(format!(
                            "la venta {} (secuencia {}) libera {:?} de costo; el costo promedio de la posición da {:?}",
                            o.id, o.secuencia, o.costo_liberado, esperado
                        ));
                    }
                    p.0 -= o.cantidad;
                    p.1 -= o.costo_liberado.unwrap_or_default();
                }
            }
        }
    }
    let mut r = v.resultado("MERCADO", &cabeza, falla);
    r.discrepancias.append(&mut discrepancias);
    if r.falla.is_none() {
        verificar_conteo(&mut r, conteo_ledger(&mut tx, "mercado.ordenes").await?, &cabeza);

        let vivas: Vec<(Uuid, String, Decimal, Decimal)> =
            sqlx::query_as("SELECT cliente_id, ticker, cantidad, costo FROM mercado.posiciones")
                .fetch_all(&mut *tx)
                .await?;
        let cero = (Decimal::ZERO, Decimal::ZERO);
        for (cliente, ticker, cantidad, costo) in &vivas {
            let esperado = posiciones.remove(&(*cliente, ticker.clone())).unwrap_or(cero);
            if (*cantidad, *costo) != esperado {
                r.discrepancias.push(format!(
                    "posición de {cliente} en {ticker}: ({cantidad}, {costo}) pero el ledger justifica ({}, {})",
                    esperado.0, esperado.1
                ));
            }
            r.saldos_conciliados += 1;
        }
        for ((cliente, ticker), (cantidad, costo)) in posiciones {
            if (cantidad, costo) != cero {
                r.discrepancias.push(format!(
                    "posición de {cliente} en {ticker}: el ledger justifica ({cantidad}, {costo}) pero no existe"
                ));
            }
        }

        // Cada orden con su movimiento IFPE (monto, lado, cuenta y referencias) y viceversa.
        let sin_movimiento: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT o.id FROM mercado.ordenes o LEFT JOIN ifpe.transacciones t ON t.id = o.tx_ifpe_id               WHERE t.id IS NULL OR t.ref_movimiento_espejo IS DISTINCT FROM o.id OR t.monto <> o.monto                  OR NOT ((o.lado = 'COMPRA' AND t.tipo = 'COMPRA_MERCADO' AND t.cuenta_origen_id = o.cuenta_ifpe_id)                       OR (o.lado = 'VENTA' AND t.tipo = 'VENTA_MERCADO' AND t.cuenta_destino_id = o.cuenta_ifpe_id))               ORDER BY o.secuencia LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (id,) in sin_movimiento {
            r.discrepancias.push(format!("la orden {id} no tiene su movimiento IFPE"));
        }
        let sin_orden: Vec<(Uuid,)> = sqlx::query_as(
            "SELECT t.id FROM ifpe.transacciones t LEFT JOIN mercado.ordenes o ON o.id = t.ref_movimiento_espejo               WHERE t.tipo IN ('COMPRA_MERCADO', 'VENTA_MERCADO') AND (o.id IS NULL OR o.tx_ifpe_id IS DISTINCT FROM t.id)               ORDER BY t.secuencia LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        for (id,) in sin_orden {
            r.discrepancias.push(format!("el movimiento IFPE {id} es del mercado y no tiene su orden"));
        }

        // Órdenes límite y stop (0015): lo comprometido es lo de las órdenes
        // pendientes (efectivo de cada cuenta = sus compras; títulos de cada
        // posición = sus ventas) y cada compromiso o liberación del ledger
        // IFPE es el de su orden, por su monto.
        let descuadres: Vec<(String,)> = sqlx::query_as(
            "SELECT format('la cuenta %s tiene %s comprometido; sus compras pendientes suman %s', \
                           c.id, c.saldo_comprometido, coalesce(p.s, 0)) \
               FROM ifpe.cuentas c \
               LEFT JOIN (SELECT cuenta_ifpe_id, sum(efectivo_comprometido) AS s FROM mercado.ordenes_pendientes \
                           WHERE estado = 'PENDIENTE' GROUP BY cuenta_ifpe_id) p ON p.cuenta_ifpe_id = c.id \
              WHERE c.saldo_comprometido <> coalesce(p.s, 0) \
             UNION ALL \
             SELECT format('la posición de %s en %s tiene %s títulos comprometidos; sus ventas pendientes suman %s', \
                           x.cliente_id, x.ticker, x.cantidad_comprometida, coalesce(p.s, 0)) \
               FROM mercado.posiciones x \
               LEFT JOIN (SELECT cliente_id, ticker, sum(titulos_comprometidos) AS s FROM mercado.ordenes_pendientes \
                           WHERE estado = 'PENDIENTE' GROUP BY cliente_id, ticker) p USING (cliente_id, ticker) \
              WHERE x.cantidad_comprometida <> coalesce(p.s, 0) \
             UNION ALL \
             SELECT format('el movimiento IFPE %s (%s) no corresponde a su orden pendiente', t.id, t.tipo) \
               FROM ifpe.transacciones t LEFT JOIN mercado.ordenes_pendientes p ON p.id = t.ref_movimiento_espejo \
              WHERE t.tipo IN ('COMPROMISO_ORDEN', 'LIBERACION_ORDEN') \
                AND (p.id IS NULL OR p.lado <> 'COMPRA' OR p.efectivo_comprometido <> t.monto \
                     OR p.cuenta_ifpe_id IS DISTINCT FROM t.cuenta_origen_id \
                     OR NOT ((t.tipo = 'COMPROMISO_ORDEN' AND p.tx_compromiso_id = t.id) \
                          OR (t.tipo = 'LIBERACION_ORDEN' AND p.tx_liberacion_id = t.id))) \
             LIMIT 100",
        )
        .fetch_all(&mut *tx)
        .await?;
        r.discrepancias.extend(descuadres.into_iter().map(|(d,)| d));
    }
    tx.commit().await?;
    Ok(r.cerrar())
}

#[cfg(test)]
mod pruebas {
    use super::*;
    use crate::models::{ifpe::TipoTxIfpe, sofom::TipoTxSofom};
    use rust_decimal::Decimal;
    use std::str::FromStr;
    use uuid::Uuid;

    fn u(s: &str) -> Uuid {
        Uuid::parse_str(s).unwrap()
    }

    fn ts(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    /// Vector generado con `ifpe.payload_canonico` / `nucleo.sha256_hex` en PostgreSQL.
    #[test]
    fn paridad_con_postgres_ifpe() {
        let t = TransaccionIfpe {
            id: u("11111111-2222-3333-4444-555555555555"),
            secuencia: 42,
            tipo: TipoTxIfpe::Transferencia,
            cuenta_origen_id: Some(u("aaaaaaaa-0000-0000-0000-000000000001")),
            cuenta_destino_id: Some(u("bbbbbbbb-0000-0000-0000-000000000002")),
            reserva_id: None,
            monto: Decimal::from_str("1234.5").unwrap(),
            moneda: "MXN".into(),
            concepto: Some("Renta | octubre ñ".into()),
            referencia_externa: None,
            clave_idempotencia: "cli:abc:k-1".into(),
            ref_movimiento_espejo: None,
            hash_anterior: "ab".repeat(32),
            tx_hash: String::new(),
            creado_en: ts("2026-10-12T20:15:30.123456Z"),
        };
        assert_eq!(
            payload_ifpe(&t),
            "10:SC-IFPE-v1|2:42|36:11111111-2222-3333-4444-555555555555|13:TRANSFERENCIA|\
             36:aaaaaaaa-0000-0000-0000-000000000001|36:bbbbbbbb-0000-0000-0000-000000000002|~|\
             13:1234.50000000|3:MXN|18:Renta | octubre ñ|~|11:cli:abc:k-1|~|16:1791836130123456|\
             64:abababababababababababababababababababababababababababababababab"
        );
        assert_eq!(hash_ifpe(&t), "b0ed8c2a3a0d1679c73ffb1da181bc66ef5e3dd23f7b1be946b0719f3f0da389");
    }

    /// El vector de `tests/db/0036_fideicomiso_oro_y_b2b.sql` (`ifpe.payload_canonico_oro`);
    /// el navegador repite el mismo.
    #[test]
    fn paridad_con_postgres_oro() {
        let t = TransaccionOro {
            id: u("70000000-0000-0000-0000-000000000001"),
            secuencia: 1,
            tipo: "COMPRA_ORO".into(),
            cuenta_origen_id: None,
            cuenta_destino_id: Some(u("2a000000-0000-0000-0000-00000000002a")),
            reserva_oro_id: Some(u("e2000000-0000-0000-0000-0000000000e2")),
            monto_mg: Decimal::from(10_000),
            referencia_id: Some(u("cc000000-0000-0000-0000-000000000001")),
            clave_idempotencia: "oro:cc000000-0000-0000-0000-000000000001".into(),
            hash_anterior: GENESIS.into(),
            tx_hash: "f".repeat(64),
            creado_en: ts("2026-12-01T18:00:00Z"),
        };
        assert_eq!(
            payload_oro(&t),
            "9:SC-ORO-v1|1:1|36:70000000-0000-0000-0000-000000000001|10:COMPRA_ORO|~|\
             36:2a000000-0000-0000-0000-00000000002a|36:e2000000-0000-0000-0000-0000000000e2|14:10000.00000000|\
             36:cc000000-0000-0000-0000-000000000001|40:oro:cc000000-0000-0000-0000-000000000001|\
             16:1796148000000000|64:0000000000000000000000000000000000000000000000000000000000000000"
        );
        assert_eq!(hash_oro(&t), "f4268ebcc552e09a1c573df606a75c2b96103ebc2e81577f79442bbcadadfa86");
    }

    #[test]
    fn paridad_con_postgres_sofom() {
        let t = TransaccionSofom {
            id: u("99999999-8888-7777-6666-555555555555"),
            secuencia: 7,
            tipo: TipoTxSofom::AportacionMutuo,
            cuenta_id: Some(u("cccccccc-0000-0000-0000-000000000003")),
            contrato_id: Some(u("dddddddd-0000-0000-0000-000000000004")),
            credito_id: None,
            caja_id: Some(u("eeeeeeee-0000-0000-0000-000000000005")),
            monto: Decimal::from(600),
            moneda: "MXN".into(),
            concepto: None,
            clave_idempotencia: "cli:abc:mutuo-1".into(),
            ref_movimiento_espejo: Some(u("11111111-2222-3333-4444-555555555555")),
            hash_anterior: GENESIS.into(),
            tx_hash: String::new(),
            creado_en: ts("2026-01-01T00:00:00Z"),
        };
        assert_eq!(hash_sofom(&t), "1dee69af21ec769c6a87bd08a019fc4f23b0b60a5f2491a14cf095460545d728");
    }

    #[test]
    fn verificador_detecta_rupturas() {
        let mut v = VerificadorCadena::default();
        assert!(v.verificar(1, GENESIS, "h1", "h1").is_ok());
        assert!(v.verificar(2, "h1", "h2", "h2").is_ok());
        // salto de secuencia
        assert!(VerificadorCadena { siguiente: 3, hash_previo: "h2".into(), verificados: 2 }
            .verificar(4, "h2", "h4", "h4")
            .is_err());
        // eslabón que no enlaza
        assert!(v.verificar(3, "otro", "h3", "h3").is_err());
        // hash alterado
        assert!(v.verificar(3, "h2", "h3", "x3").is_err());
    }
}
