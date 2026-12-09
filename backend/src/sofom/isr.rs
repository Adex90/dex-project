//! Retención de ISR sobre los intereses del plazo fijo (LISR art. 54; 0033).
//!
//! Al pagar el interés de un mutuo, la SOFOM (integrante del sistema
//! financiero) retiene ISR sobre el capital que lo generó:
//!
//! ```text
//! ISR = Σ capital × tasa(ejercicio) / 100 × días(ejercicio) / 365
//! ```
//!
//! a 10^-8 (la mitad hacia arriba) y nunca más que el interés. Los días del
//! plazo `[inicio, vencimiento)` se reparten por año calendario, cada uno con
//! la tasa anual de la LIF de su ejercicio (`kyc.parametros_fiscales`, 0021).
//!
//! Los tramos los da la base de datos (`sofom.isr_tramos`): una sola regla
//! para repartir los días y buscar las tasas. La cuenta se hace aquí en
//! aritmética entera ([`retencion`]) y la base de datos la repite
//! (`sofom.isr_retencion`) al registrar la retención: si no coinciden, la
//! liquidación no ocurre.
//!
//! - Estricto (la liquidación): un año del plazo sin tasa publicada es
//!   `ISR_TASA_NO_PUBLICADA` (422) y el contrato espera; la tasa nunca se
//!   supone.
//! - Proyección (un contrato vigente): ese año usa la última tasa publicada y
//!   el tramo queda marcado (`publicada: false`).

use chrono::{Datelike, Days, NaiveDate};
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use super::{bloquear_caja, buscar_tx_por_clave, insertar_tx_sofom, NuevaTxSofom};
use crate::{
    db::{self, Rol, Tx},
    dinero,
    error::{AppError, AppResult},
    models::sofom::{TipoTxSofom, TransaccionSofom},
};

/// Días del año con los que se prorratea la tasa anual (LISR art. 54; RLISR).
pub const DIAS_PRORRATEO: i64 = 365;

/// Los días de un plazo dentro de un ejercicio, con la tasa de ese ejercicio.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow)]
pub struct Tramo {
    pub ejercicio: i32,
    pub dias: i32,
    /// % anual sobre el capital (NUMERIC(6, 4)).
    pub tasa: Decimal,
    /// `false`: el ejercicio no tiene tasa todavía y se proyectó con la última publicada.
    pub publicada: bool,
}

/// Los días de `[inicio, inicio + dias)` por año calendario.
pub fn dias_por_anio(inicio: NaiveDate, dias: i32) -> Vec<(i32, i64)> {
    let fin = inicio + Days::new(u64::try_from(dias.max(0)).unwrap_or(0));
    let mut d = inicio;
    let mut tramos = Vec::new();
    while d < fin {
        let siguiente = NaiveDate::from_ymd_opt(d.year() + 1, 1, 1).expect("1 de enero");
        let hasta = fin.min(siguiente);
        tramos.push((d.year(), (hasta - d).num_days()));
        d = hasta;
    }
    tramos
}

/// `d × 10^escala` como entero (con la mitad hacia arriba si trae más decimales).
fn unidades(d: Decimal, escala: u32) -> i128 {
    let mut x = d.round_dp_with_strategy(escala, RoundingStrategy::MidpointAwayFromZero);
    x.rescale(escala);
    x.mantissa()
}

/// La retención sobre `capital` por sus tramos `(días, tasa %)`: a 10^-8, la
/// mitad hacia arriba, sin exceder `interes`. La misma cuenta que
/// `sofom.isr_retencion` (0033).
pub fn retencion_por_tramos(capital: Decimal, tramos: &[(i64, Decimal)], interes: Decimal) -> Decimal {
    let c = unidades(capital, dinero::ESCALA).max(0);
    let s: i128 = tramos.iter().map(|&(dias, tasa)| c * unidades(tasa, 4).max(0) * i128::from(dias.max(0))).sum();
    // capital (10^-8) × tasa (10^-4 de por ciento) × días / (100 × 365) en 10^-8.
    let divisor: i128 = 10_000 * 100 * i128::from(DIAS_PRORRATEO);
    let isr = Decimal::from_i128_with_scale((s + divisor / 2) / divisor, dinero::ESCALA);
    dinero::con_escala(isr.min(interes.max(Decimal::ZERO)))
}

/// La retención por los tramos de la base de datos.
pub fn retencion(capital: Decimal, tramos: &[Tramo], interes: Decimal) -> Decimal {
    let pares: Vec<(i64, Decimal)> = tramos.iter().map(|t| (i64::from(t.dias), t.tasa)).collect();
    retencion_por_tramos(capital, &pares, interes)
}

/// Los tramos de un plazo (`sofom.isr_tramos`). Estricto: un ejercicio sin
/// tasa es `ISR_TASA_NO_PUBLICADA` (la base de datos lo levanta).
pub async fn tramos(tx: &mut Tx, inicio: NaiveDate, plazo_dias: i32, estricto: bool) -> AppResult<Vec<Tramo>> {
    Ok(sqlx::query_as(
        "SELECT (t ->> 'ejercicio')::int AS ejercicio, (t ->> 'dias')::int AS dias, \
                (t ->> 'tasa')::numeric AS tasa, (t ->> 'publicada')::boolean AS publicada \
           FROM jsonb_array_elements(sofom.isr_tramos($1, $2, $3)) t",
    )
    .bind(inicio)
    .bind(plazo_dias)
    .bind(estricto)
    .fetch_all(&mut **tx)
    .await?)
}

/// La proyección de la retención de un contrato vigente: el ISR a retener y
/// si alguna tasa del plazo todavía no está publicada.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Proyeccion {
    pub isr: Decimal,
    pub tasa_publicada: bool,
}

impl Proyeccion {
    pub fn de(capital: Decimal, tramos: &[Tramo], interes: Decimal) -> Self {
        Self { isr: retencion(capital, tramos, interes), tasa_publicada: tramos.iter().all(|t| t.publicada) }
    }
}

/// Las proyecciones de varios contratos en una consulta (sin tasa estricta):
/// `(contrato, tramos)`.
pub async fn tramos_de_contratos(tx: &mut Tx, contratos: &[Uuid]) -> AppResult<Vec<(Uuid, Vec<Tramo>)>> {
    #[derive(sqlx::FromRow)]
    struct Fila {
        contrato_id: Uuid,
        ejercicio: i32,
        dias: i32,
        tasa: Decimal,
        publicada: bool,
    }
    if contratos.is_empty() {
        return Ok(Vec::new());
    }
    let filas: Vec<Fila> = sqlx::query_as(
        "SELECT c.id AS contrato_id, (e.valor ->> 'ejercicio')::int AS ejercicio, (e.valor ->> 'dias')::int AS dias, \
                (e.valor ->> 'tasa')::numeric AS tasa, (e.valor ->> 'publicada')::boolean AS publicada \
           FROM sofom.contratos_mutuo c \
          CROSS JOIN LATERAL jsonb_array_elements(sofom.isr_tramos(c.fecha_inicio, c.plazo_dias, false)) \
                WITH ORDINALITY AS e (valor, n) \
          WHERE c.id = ANY($1) \
          ORDER BY c.id, e.n",
    )
    .bind(contratos)
    .fetch_all(&mut **tx)
    .await?;
    let mut salida: Vec<(Uuid, Vec<Tramo>)> = Vec::new();
    for f in filas {
        let tramo = Tramo { ejercicio: f.ejercicio, dias: f.dias, tasa: f.tasa, publicada: f.publicada };
        match salida.last_mut() {
            Some((id, tramos)) if *id == f.contrato_id => tramos.push(tramo),
            _ => salida.push((f.contrato_id, vec![tramo])),
        }
    }
    Ok(salida)
}

// -----------------------------------------------------------------------------
// La cuenta por pagar: lo retenido, lo enterado y lo que falta (operador)
// -----------------------------------------------------------------------------

/// Un periodo (mes de la Ciudad de México) de la cuenta de ISR retenido.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct PeriodoIsr {
    /// "2026-12".
    pub periodo: String,
    pub retenido: Decimal,
    pub enterado: Decimal,
    pub por_enterar: Decimal,
    pub retenciones: i64,
    pub enteros: i64,
}

/// `GET /api/v1/operaciones/isr`.
#[derive(Debug, Clone, Serialize)]
pub struct CuentaIsr {
    /// El más reciente primero.
    pub periodos: Vec<PeriodoIsr>,
    pub retenido: Decimal,
    pub enterado: Decimal,
    /// Lo que la caja guarda para el SAT (parte de `sofom.requerido_liquidez`).
    pub por_enterar: Decimal,
}

/// La cuenta de ISR retenido por periodo (`sofom.v_isr_por_enterar`).
pub async fn cuenta(pool: &PgPool) -> AppResult<CuentaIsr> {
    let mut tx = db::begin_lectura(pool, Rol::Sofom).await?;
    let periodos: Vec<PeriodoIsr> = sqlx::query_as(
        "SELECT periodo::text AS periodo, retenido, enterado, por_enterar, retenciones, enteros \
           FROM sofom.v_isr_por_enterar ORDER BY periodo DESC",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let suma = |f: fn(&PeriodoIsr) -> Decimal| dinero::con_escala(periodos.iter().map(f).sum());
    Ok(CuentaIsr {
        retenido: suma(|p| p.retenido),
        enterado: suma(|p| p.enterado),
        por_enterar: suma(|p| p.por_enterar),
        periodos,
    })
}

/// Un entero de ISR al SAT: el periodo cuyas retenciones se pagan, el monto
/// y la referencia del pago (línea de captura u operación bancaria).
#[derive(Debug, Clone)]
pub struct SolicitudEntero {
    pub periodo: String,
    pub monto: Decimal,
    pub referencia_sat: String,
    /// Clave ya acotada al operador.
    pub clave_idempotencia: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResultadoEntero {
    pub periodo: String,
    pub monto: Decimal,
    pub referencia_sat: String,
    pub operador_id: Uuid,
    pub transaccion: TransaccionSofom,
    /// Lo que queda por enterar del periodo después de este entero.
    pub por_enterar: Decimal,
    pub idempotente: bool,
}

fn periodo_valido(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() == 7
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && p[..2] == *"20"
        && matches!(p[5..].parse::<u8>(), Ok(1..=12))
        && b[5..].iter().all(u8::is_ascii_digit)
}

fn referencia_valida(r: &str) -> bool {
    (6..=40).contains(&r.len()) && r.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

/// Registra el entero de ISR de un periodo: la caja paga al SAT y la cuenta
/// por pagar recibe su renglón inmutable con el operador que lo declaró
/// (`sc.operador_id`; la base de datos no acepta un entero sin OPERADOR, ni
/// más de lo retenido en el periodo). Idempotente por clave.
pub async fn enterar(pool: &PgPool, operador_id: Uuid, s: &SolicitudEntero) -> AppResult<ResultadoEntero> {
    let monto = dinero::validar_monto(s.monto)?;
    if !periodo_valido(&s.periodo) {
        return Err(AppError::validacion("periodo: AAAA-MM, el mes de las retenciones que se enteran"));
    }
    if !referencia_valida(&s.referencia_sat) {
        return Err(AppError::validacion("referencia_sat: de 6 a 40 letras, dígitos o guiones"));
    }
    db::con_reintentos(|| async {
        let mut tx = db::begin(pool, Rol::Sofom).await?;
        sqlx::query("SELECT set_config('sc.operador_id', $1, true)")
            .bind(operador_id.to_string())
            .execute(&mut *tx)
            .await?;
        // La caja serializa los enteros (y las retenciones de cada liquidación).
        let caja = bloquear_caja(&mut tx).await?;
        if let Some(previa) = buscar_tx_por_clave(&mut tx, &s.clave_idempotencia).await? {
            let renglon: Option<(String, Option<String>, Option<Uuid>)> = sqlx::query_as(
                "SELECT periodo::text, referencia_sat, operador_id FROM sofom.isr_retenido WHERE transaccion_id = $1",
            )
            .bind(previa.id)
            .fetch_optional(&mut *tx)
            .await?;
            return match renglon {
                Some((periodo, Some(referencia), Some(operador)))
                    if previa.tipo == TipoTxSofom::EnteroIsr
                        && previa.monto == monto
                        && periodo == s.periodo
                        && referencia == s.referencia_sat =>
                {
                    let por_enterar = por_enterar_del_periodo(&mut tx, &periodo).await?;
                    tx.commit().await?;
                    Ok(ResultadoEntero {
                        periodo,
                        monto: previa.monto,
                        referencia_sat: referencia,
                        operador_id: operador,
                        transaccion: previa,
                        por_enterar,
                        idempotente: true,
                    })
                }
                _ => {
                    Err(AppError::conflicto("CLAVE_IDEMPOTENCIA_REUTILIZADA", "la clave ya se usó para otra operación"))
                }
            };
        }
        let pendiente = por_enterar_del_periodo(&mut tx, &s.periodo).await?;
        if monto > pendiente {
            return Err(AppError::negocio(
                "ISR_ENTERO_EXCEDE",
                format!("el periodo {} tiene {pendiente} por enterar; {monto} lo excede", s.periodo),
            ));
        }
        sqlx::query("UPDATE sofom.caja SET saldo = saldo - $1 WHERE id = $2")
            .bind(monto)
            .bind(caja.id)
            .execute(&mut *tx)
            .await?;
        let concepto = format!("Entero de ISR del periodo {} al SAT ({})", s.periodo, s.referencia_sat);
        let t = insertar_tx_sofom(
            &mut tx,
            NuevaTxSofom {
                id: Uuid::new_v4(),
                tipo: TipoTxSofom::EnteroIsr,
                cuenta: None,
                contrato: None,
                credito: None,
                caja: Some(caja.id),
                monto,
                concepto: Some(&concepto),
                clave: &s.clave_idempotencia,
                espejo: None,
            },
        )
        .await?;
        let operador: Uuid = sqlx::query_scalar(
            "INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, referencia_sat) \
             VALUES ('ENTERO', $1, $2, $3, $4) RETURNING operador_id",
        )
        .bind(t.id)
        .bind(&s.periodo)
        .bind(monto)
        .bind(&s.referencia_sat)
        .fetch_one(&mut *tx)
        .await?;
        let por_enterar = por_enterar_del_periodo(&mut tx, &s.periodo).await?;
        tx.commit().await?;
        tracing::info!(periodo = %s.periodo, %monto, operador = %operador, "ISR enterado al SAT");
        Ok(ResultadoEntero {
            periodo: s.periodo.clone(),
            monto,
            referencia_sat: s.referencia_sat.clone(),
            operador_id: operador,
            transaccion: t,
            por_enterar,
            idempotente: false,
        })
    })
    .await
}

async fn por_enterar_del_periodo(tx: &mut Tx, periodo: &str) -> AppResult<Decimal> {
    let v: Option<Decimal> = sqlx::query_scalar("SELECT por_enterar FROM sofom.v_isr_por_enterar WHERE periodo = $1")
        .bind(periodo)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(dinero::con_escala(v.unwrap_or(Decimal::ZERO)))
}

#[cfg(test)]
mod pruebas {
    use super::*;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn tramo(ejercicio: i32, dias: i32, tasa: &str) -> Tramo {
        Tramo { ejercicio, dias, tasa: d(tasa), publicada: true }
    }

    #[test]
    fn los_dias_del_plazo_se_reparten_por_anio() {
        let f = |s: &str| NaiveDate::from_str(s).unwrap();
        assert_eq!(dias_por_anio(f("2026-03-01"), 28), vec![(2026, 28)]);
        assert_eq!(dias_por_anio(f("2025-12-01"), 91), vec![(2025, 31), (2026, 60)]);
        assert_eq!(dias_por_anio(f("2025-12-31"), 1), vec![(2025, 1)]);
        assert_eq!(dias_por_anio(f("2024-12-20"), 728), vec![(2024, 12), (2025, 365), (2026, 351)]);
        assert_eq!(dias_por_anio(f("2026-03-01"), 0), vec![]);
    }

    #[test]
    fn la_retencion_es_la_de_la_base_de_datos() {
        // Los mismos casos que tests/db/0033_retencion_isr_nota_neutral.sql.
        assert_eq!(retencion(d("100000"), &[tramo(2026, 28, "0.9000")], d("350.00")).to_string(), "69.04109589");
        assert_eq!(
            retencion(d("50000"), &[tramo(2025, 31, "0.5000"), tramo(2026, 60, "0.9000")], d("758.33")).to_string(),
            "95.20547945"
        );
        // Nunca más que el interés, ni negativa.
        assert_eq!(retencion(d("100000"), &[tramo(2026, 28, "0.9000")], d("7.78")).to_string(), "7.78000000");
        assert_eq!(retencion(d("100000"), &[tramo(2026, 28, "0.9000")], Decimal::ZERO), Decimal::ZERO);
        // La mitad hacia arriba a 10^-8: 0.01 × 0.90% / 365 = 0.000000246... -> 0.00000025.
        assert_eq!(retencion(d("0.01"), &[tramo(2026, 1, "0.9000")], d("1")).to_string(), "0.00000025");
        assert_eq!(retencion(d("0.00000001"), &[tramo(2026, 1, "0.9000")], d("1")), Decimal::ZERO);
        // Sin tasa (0%), sin retención.
        assert_eq!(retencion(d("100000"), &[tramo(2027, 28, "0")], d("350")), Decimal::ZERO);
    }

    #[test]
    fn la_retencion_no_se_desborda_con_el_maximo_representable() {
        // 9 999 999 999.99999999 a 3 650 días al 99.9999%: cabe en i128.
        let maximo = dinero::maximo();
        let isr = retencion(maximo, &[tramo(2026, 3650, "99.9999")], maximo);
        assert_eq!(isr, maximo);
    }

    #[test]
    fn el_periodo_y_la_referencia_del_entero() {
        for bueno in ["2026-01", "2026-12", "2099-09"] {
            assert!(periodo_valido(bueno), "{bueno}");
        }
        for malo in ["2026-00", "2026-13", "1999-12", "2026-1", "2026/12", "26-12", "2026-1a", "", "2026-+1"] {
            assert!(!periodo_valido(malo), "{malo}");
        }
        assert!(referencia_valida("0423-ABCD-99"));
        for mala in ["12345", "con espacio 1", "línea-captura", &"9".repeat(41)] {
            assert!(!referencia_valida(mala), "{mala}");
        }
    }

    #[test]
    fn la_proyeccion_dice_si_alguna_tasa_no_esta_publicada() {
        let mut tramos = vec![tramo(2026, 12, "0.9000"), tramo(2027, 16, "0.9000")];
        assert!(Proyeccion::de(d("100000"), &tramos, d("350")).tasa_publicada);
        tramos[1].publicada = false;
        let p = Proyeccion::de(d("100000"), &tramos, d("350"));
        assert!(!p.tasa_publicada);
        assert_eq!(p.isr.to_string(), "69.04109589");
    }
}
