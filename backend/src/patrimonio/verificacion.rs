//! Verificación de CLABE (migración 0034, roadmap 16): el cliente vincula una
//! cuenta de banco a su nombre para retirar a ella, también fuera de
//! `MODO_DEMO`.
//!
//! 1. **Pedirla** ([`iniciar`], `POST /wealth/linked-accounts/link`): el
//!    cliente verificado, con su ventana de Step-Up abierta, da una CLABE
//!    válida (dígito verificador de Banxico) y externa. Queda una verificación
//!    PENDIENTE_ENVIO con la orden de un centavo: de la cuenta operativa de la
//!    institución (`SPEI_VERIFICACION_*`; nunca la del cliente: ni su saldo ni
//!    la reserva cambian) al cliente, en esa CLABE. A lo más 3 cuentas activas
//!    o en verificación y 5 verificaciones en 24 horas. La base de datos lo
//!    vuelve a exigir todo (0034).
//! 2. **El centavo** ([`despachar`], en cada ciclo del despachador SPEI): se
//!    registra con el proveedor (la misma [`Pasarela`] de los retiros: STP en
//!    producción, la simulada con `MODO_DEMO`) y se consulta hasta que se
//!    liquida, se devuelve o se cancela.
//! 3. **El titular** ([`aplicar`]): liquidado, el banco receptor informa el
//!    titular de la cuenta, el beneficiario del CEP de Banxico, y a veces su
//!    RFC o CURP ([`Pasarela::titular_cep`], o los webhooks firmados del
//!    proveedor: `/spei/webhook/estado` y `/spei/webhook/cep` con
//!    `nombreBeneficiario` y `rfcCurpBeneficiario`). Es el cliente si coincide
//!    el nombre (`ifpe.titular_coincide`: la regla de 0016, sin acentos,
//!    mayúsculas, signos ni espacios repetidos, con el corte de SPEI a 40
//!    caracteres) y, si el banco lo informa, el RFC o CURP de su expediente
//!    ([`rfc_curp_coincide`], 0035: un homónimo exacto no pasa). Entonces la
//!    verificación pasa a VERIFICADA y la base de datos vincula la cuenta en
//!    la misma transacción; si no, RECHAZADA_TITULAR. Un centavo que no sale,
//!    que el banco devuelve o cuyo CEP no aparece en
//!    `SPEI_VERIFICACION_ESPERA_HORAS`, o un RFC o CURP que no se puede
//!    comparar: FALLIDA.
//! 4. **La baja** ([`retirar_cuenta`], `POST /wealth/linked-accounts/{id}/retire`):
//!    con Step-Up y definitiva; los retiros ya en camino siguen.
//!
//! Cada paso queda en la bitácora de seguridad del cliente y sube la versión
//! de su bóveda (triggers de 0034): el WebSocket avisa y la pantalla cambia.
//! El cliente ve el estado de sus verificaciones, nunca el nombre ni el RFC o
//! CURP que informó el banco: el centavo no es una consulta del titular de una
//! CLABE. Tampoco van a los logs.

use std::net::IpAddr;

use axum::http::StatusCode;
use chrono::{DateTime, Days, Duration, NaiveDate, Utc};
use rust_decimal::Decimal;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::{
    modelos::{CuentaRetirada, CuentaVinculada, EstadoVerificacion, LimitesVinculacion, VistaVerificacion},
    vinculadas,
};
use crate::{
    config::{Config, ConfigSpei, CuentaVerificacion},
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    ledger,
    models::EstadoCuenta,
    pld,
    spei::{
        cep::OperacionEsperada,
        clabe::Clabe,
        outbound::con_limite,
        pasarela::{ConsultaOrden, EstadoProveedor, OrdenPasarela, Pasarela, Registro, TitularCep},
        DIAS_FECHA_OPERACION_FUTURA,
    },
};

/// Concepto SPEI del centavo (el juego de caracteres de SPEI).
pub const CONCEPTO_VERIFICACION: &str = "VERIFICACION DE CUENTA";

/// Verificaciones que ve el cliente: las en curso y las de los últimos días.
const DIAS_VISIBLES: i32 = 7;
const MAXIMO_VISIBLES: i64 = 20;

/// Arrendamiento de una verificación reclamada (como el de las órdenes): se
/// renueva justo antes de registrar el centavo, y una llamada al proveedor
/// dura a lo más `LLAMADA_PASARELA_SEG`.
const ARRENDAMIENTO_SEG: f64 = 60.0;

/// Rechazos de la alta de la cuenta vinculada (el trigger de 0016/0034) al
/// pasar a VERIFICADA: el titular es el cliente, pero la cuenta ya no se
/// puede vincular (el cliente dejó de poder operar, la CLABE se vinculó a
/// otro cliente o ya está activa, o llegó al máximo). La verificación falla
/// con el titular como evidencia.
const RECHAZOS_DE_ALTA: [&str; 6] = [
    "CUENTA_VINCULADA_KYC",
    "CUENTA_VINCULADA_OTRO_CLIENTE",
    "CUENTAS_VINCULADAS_LIMITE",
    "CUENTA_VINCULADA_PROPIA",
    "CUENTA_VINCULADA_TITULAR",
    "DUPLICADO",
];

// -----------------------------------------------------------------------------
// El RFC o CURP del titular (0035)
// -----------------------------------------------------------------------------

/// RFC genéricos del SAT (público en general y extranjeros): no identifican a
/// nadie, así que no deciden; decide el nombre.
pub const RFC_GENERICOS: [&str; 2] = ["XAXX010101000", "XEXX010101000"];

/// Motivo de la FALLIDA cuando el banco informa un RFC o CURP que no tiene el
/// formato de ninguno de los dos.
pub const MOTIVO_RFC_CURP_INVALIDO: &str = "el banco informó un RFC o CURP del titular con formato inválido";

/// Motivo de la FALLIDA cuando la regla de Rust y la de la base de datos no
/// dan lo mismo (no debería pasar; nada se decide con una de las dos).
pub const MOTIVO_RFC_CURP_DIVERGENTE: &str = "no se pudo comparar el RFC o CURP que informó el banco";

/// Lo que el banco informó como RFC o CURP no tiene el formato de un RFC (con
/// o sin homoclave) ni de una CURP.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RfcCurpInvalido;

/// El RFC o CURP que informa el banco (`rfcCurpBeneficiario` del CEP),
/// normalizado como lo guarda la base de datos: sin espacios ni guiones y en
/// mayúsculas. Vacío o "ND" (no disponible, el valor por omisión de STP):
/// `Ok(None)`, el banco no lo informó. Lo que no tiene el formato del CHECK de
/// `rfc_curp_devuelto` (0035): `Err`.
pub fn normalizar_rfc_curp(dato: Option<&str>) -> Result<Option<String>, RfcCurpInvalido> {
    let Some(dato) = dato else {
        return Ok(None);
    };
    let limpio: String =
        dato.chars().filter(|c| !c.is_whitespace() && *c != '-').flat_map(char::to_uppercase).collect();
    if limpio.is_empty() || limpio == "ND" {
        Ok(None)
    } else if es_rfc(&limpio) || es_curp(&limpio) {
        Ok(Some(limpio))
    } else {
        Err(RfcCurpInvalido)
    }
}

/// `^[A-ZÑ&]{3,4}[0-9]{6}([A-Z0-9]{3})?$`: 3 letras (persona moral) o 4
/// (física), la fecha, y la homoclave si la trae.
fn es_rfc(dato: &str) -> bool {
    let c: Vec<char> = dato.chars().collect();
    let letras = match c.len() {
        9 | 12 => 3,
        10 | 13 => 4,
        _ => return false,
    };
    c[..letras].iter().all(|x| x.is_ascii_uppercase() || matches!(x, 'Ñ' | '&'))
        && c[letras..letras + 6].iter().all(char::is_ascii_digit)
        && c[letras + 6..].iter().all(|x| x.is_ascii_uppercase() || x.is_ascii_digit())
}

/// `^[A-Z]{4}[0-9]{6}[HMX][A-Z]{5}[A-Z0-9][0-9]$` (el CHECK de
/// `kyc.clientes.curp`).
fn es_curp(dato: &str) -> bool {
    let c: Vec<char> = dato.chars().collect();
    c.len() == 18
        && c[..4].iter().all(char::is_ascii_uppercase)
        && c[4..10].iter().all(char::is_ascii_digit)
        && matches!(c[10], 'H' | 'M' | 'X')
        && c[11..16].iter().all(char::is_ascii_uppercase)
        && (c[16].is_ascii_uppercase() || c[16].is_ascii_digit())
        && c[17].is_ascii_digit()
}

/// El RFC o CURP que informó el banco (ya normalizado) es el del expediente
/// KYC del cliente. La regla de `ifpe.rfc_curp_coincide` (0035), que
/// [`aplicar`] compara con esta antes de decidir:
/// - sin dato, o un RFC genérico ([`RFC_GENERICOS`]): no decide (`true`);
/// - de 18 caracteres: la CURP del cliente;
/// - de 12 o 13: su RFC;
/// - de 9 o 10 (un RFC sin homoclave): el inicio de su RFC, que tiene
///   exactamente 3 caracteres más;
/// - cualquier otra cosa, o un dato que el expediente no tiene: `false`
///   (falla cerrado).
pub fn rfc_curp_coincide(devuelto: Option<&str>, rfc: Option<&str>, curp: Option<&str>) -> bool {
    let Some(devuelto) = devuelto else {
        return true;
    };
    if RFC_GENERICOS.contains(&devuelto) {
        return true;
    }
    let rfc = rfc.unwrap_or_default();
    match devuelto.chars().count() {
        18 => curp == Some(devuelto),
        12 | 13 => rfc == devuelto,
        n @ (9 | 10) => rfc.chars().count() == n + 3 && rfc.starts_with(devuelto),
        _ => false,
    }
}

/// Registro de `ifpe.verificaciones_clabe` (sin la IP ni el dispositivo de
/// quien la pidió).
#[derive(Debug, Clone, FromRow)]
pub struct VerificacionClabe {
    pub id: Uuid,
    pub cliente_id: Uuid,
    /// CHAR(18): 18 dígitos.
    pub clabe: String,
    pub banco: String,
    /// PENDIENTE_ENVIO, ENVIADA, VERIFICADA, RECHAZADA_TITULAR o FALLIDA.
    pub estado: String,
    pub clave_rastreo: String,
    pub monto_centavos: i16,
    pub fecha_solicitud: NaiveDate,
    pub ordenante_nombre: String,
    pub ordenante_clabe: String,
    pub ordenante_rfc_curp: Option<String>,
    pub beneficiario_nombre: String,
    pub concepto: String,
    pub referencia_numerica: i32,
    pub proveedor: String,
    pub id_proveedor: Option<String>,
    pub fecha_operacion: Option<NaiveDate>,
    pub intentos_envio: i32,
    pub proximo_intento_en: DateTime<Utc>,
    pub ultimo_error: Option<String>,
    pub causa_devolucion: Option<i16>,
    /// El titular según el banco receptor (CEP). Nunca sale hacia el cliente.
    pub titular_devuelto: Option<String>,
    /// Su RFC o CURP según el banco (0035), normalizado; `None` si no lo
    /// informó. Nunca sale hacia el cliente.
    pub rfc_curp_devuelto: Option<String>,
    pub motivo_falla: Option<String>,
    pub sesion_id: Uuid,
    pub creado_en: DateTime<Utc>,
    pub actualizado_en: DateTime<Utc>,
    pub enviada_en: Option<DateTime<Utc>>,
    pub liquidada_en: Option<DateTime<Utc>>,
    pub verificada_en: Option<DateTime<Utc>>,
    pub finalizada_en: Option<DateTime<Utc>>,
}

impl VerificacionClabe {
    pub fn es_final(&self) -> bool {
        matches!(self.estado.as_str(), "VERIFICADA" | "RECHAZADA_TITULAR" | "FALLIDA")
    }

    /// Lo que un CEP del centavo debe decir. La fecha no puede ser anterior a la
    /// solicitud ni posterior a la que el proveedor pudo asignarle.
    pub fn esperada_en_cep(&self, hoy: NaiveDate) -> OperacionEsperada<'_> {
        let ultima = self.fecha_operacion.unwrap_or(hoy).max(hoy).max(self.fecha_solicitud);
        OperacionEsperada {
            clave_rastreo: &self.clave_rastreo,
            cuenta_beneficiario: self.clabe.trim(),
            monto: Decimal::new(i64::from(self.monto_centavos), 2),
            desde: self.fecha_solicitud,
            hasta: ultima + Days::new(DIAS_FECHA_OPERACION_FUTURA),
        }
    }

    fn orden_pasarela(&self) -> OrdenPasarela {
        OrdenPasarela {
            clave_rastreo: self.clave_rastreo.clone(),
            fecha_solicitud: self.fecha_solicitud,
            monto: Decimal::new(i64::from(self.monto_centavos), 2),
            ordenante_nombre: self.ordenante_nombre.clone(),
            ordenante_clabe: self.ordenante_clabe.trim().to_owned(),
            ordenante_rfc_curp: self.ordenante_rfc_curp.clone(),
            banco_receptor: self.banco.trim().to_owned(),
            beneficiario_clabe: self.clabe.trim().to_owned(),
            beneficiario_nombre: self.beneficiario_nombre.clone(),
            beneficiario_rfc_curp: None,
            concepto: self.concepto.clone(),
            referencia_numerica: self.referencia_numerica,
        }
    }

    /// Consulta al proveedor: la fecha de operación confirmada o, sin ella,
    /// de la fecha de solicitud a hoy más [`DIAS_FECHA_OPERACION_FUTURA`].
    fn consulta(&self) -> ConsultaOrden {
        let mut fechas: Vec<NaiveDate> = self.fecha_operacion.into_iter().collect();
        let hoy = (Utc::now() - Duration::hours(6)).date_naive();
        let hasta = hoy.max(self.fecha_solicitud) + Days::new(DIAS_FECHA_OPERACION_FUTURA);
        for f in self.fecha_solicitud.iter_days().take_while(|f| *f <= hasta) {
            if !fechas.contains(&f) {
                fechas.push(f);
            }
        }
        ConsultaOrden {
            clave_rastreo: self.clave_rastreo.clone(),
            id_proveedor: self.id_proveedor.clone(),
            fechas_candidatas: fechas,
        }
    }

    /// Venció el plazo para liquidar el centavo e informar el titular:
    /// contado desde que salió (o desde que se pidió, si no ha salido).
    fn vencida(&self, cfg: &ConfigSpei, ahora: DateTime<Utc>) -> bool {
        let horas = i64::try_from(cfg.verificacion_espera_horas).unwrap_or(240);
        ahora - self.enviada_en.unwrap_or(self.creado_en) > Duration::hours(horas)
    }
}

// -----------------------------------------------------------------------------
// Disponibilidad y errores
// -----------------------------------------------------------------------------

/// ¿Se pueden vincular cuentas? Con la cuenta operativa configurada y un
/// proveedor que liquida de verdad: sin participante liquidador
/// ([`Pasarela::operativa`]) no sale el centavo, y fuera de `MODO_DEMO` la
/// pasarela simulada no verifica (la base de datos también rechaza su
/// VERIFICADA).
pub fn disponible(config: &Config, pasarela: &dyn Pasarela) -> bool {
    config.spei.verificacion.is_some() && pasarela.operativa() && (config.modo_demo || pasarela.nombre() != "simulada")
}

fn no_disponible() -> AppError {
    AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "VINCULACION_NO_DISPONIBLE",
        "vincular cuentas no está disponible por ahora",
    )
}

fn clabe_propia() -> AppError {
    AppError::negocio("CLABE_PROPIA", "esa CLABE es de Synthetic Capital: vincula una cuenta de otro banco")
}

fn ya_vinculada() -> AppError {
    AppError::conflicto("CUENTA_YA_VINCULADA", "esa cuenta ya está vinculada")
}

/// Activa para otro cliente: sin decirlo (no se revela de quién es una CLABE).
fn cuenta_no_disponible() -> AppError {
    AppError::negocio("CUENTA_NO_DISPONIBLE", "esa cuenta no se puede vincular")
}

fn limite_cuentas() -> AppError {
    AppError::negocio("LIMITE_CUENTAS_VINCULADAS", "llegaste al máximo de cuentas vinculadas o en verificación")
}

fn limite_verificaciones() -> AppError {
    AppError::negocio("LIMITE_VERIFICACIONES", "llegaste al máximo de verificaciones de cuenta en 24 horas")
}

/// Los rechazos de la base de datos con el código que ve el cliente (el
/// backend los revisa antes; la base de datos decide si dos peticiones se
/// cruzan).
fn traducir(e: AppError) -> AppError {
    match e.codigo() {
        "CUENTA_VINCULADA_PROPIA" => clabe_propia(),
        "CUENTA_VINCULADA_DUPLICADA" => ya_vinculada(),
        "CUENTA_VINCULADA_OTRO_CLIENTE" => cuenta_no_disponible(),
        "CUENTAS_VINCULADAS_LIMITE" => limite_cuentas(),
        "VERIFICACIONES_CLABE_LIMITE" => limite_verificaciones(),
        "CUENTA_VINCULADA_KYC" => {
            AppError::negocio("KYC_NO_VERIFICADO", "el expediente KYC del cliente no está verificado")
        }
        "VERIFICACION_CLABE_SIMULADA" => no_disponible(),
        _ => e,
    }
}

// -----------------------------------------------------------------------------
// Vista del cliente
// -----------------------------------------------------------------------------

fn vista_de(
    id: Uuid,
    clabe: &str,
    banco: &str,
    estado: &str,
    creada: DateTime<Utc>,
    terminada: Option<DateTime<Utc>>,
    cuenta_vinculada_id: Option<Uuid>,
) -> VistaVerificacion {
    let clabe = clabe.trim();
    let banco = banco.trim().to_owned();
    VistaVerificacion {
        id,
        nombre_banco: vinculadas::nombre_banco(&banco),
        banco,
        clabe_final: clabe[clabe.len().saturating_sub(4)..].to_owned(),
        estado: EstadoVerificacion::de_bd(estado),
        solicitada_en: creada,
        terminada_en: terminada,
        cuenta_vinculada_id,
    }
}

pub fn vista(v: &VerificacionClabe) -> VistaVerificacion {
    vista_de(v.id, &v.clabe, &v.banco, &v.estado, v.creado_en, v.finalizada_en, None)
}

/// Las verificaciones del cliente (en curso o de los últimos días, la más
/// reciente primero) y sus máximos. Lectura `sc_cliente`: RLS y solo las
/// columnas que puede leer (ni el titular que informó el banco ni el motivo).
pub async fn del_cliente(pool: &PgPool, cliente_id: Uuid) -> AppResult<(Vec<VistaVerificacion>, LimitesVinculacion)> {
    type Fila = (Uuid, String, String, String, DateTime<Utc>, Option<DateTime<Utc>>, Option<Uuid>);
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let filas: Vec<Fila> = sqlx::query_as(
        "SELECT v.id, v.clabe, v.banco, v.estado, v.creado_en, v.finalizada_en, cv.id \
           FROM ifpe.verificaciones_clabe v \
           LEFT JOIN ifpe.cuentas_vinculadas cv ON cv.verificacion_id = v.id \
          WHERE v.cliente_id = $1 \
            AND (v.estado IN ('PENDIENTE_ENVIO', 'ENVIADA') OR v.creado_en > now() - make_interval(days => $2)) \
          ORDER BY v.creado_en DESC, v.id DESC LIMIT $3",
    )
    .bind(cliente_id)
    .bind(DIAS_VISIBLES)
    .bind(MAXIMO_VISIBLES)
    .fetch_all(&mut *tx)
    .await?;
    let (max_cuentas, max_verificaciones, recientes): (i64, i64, i64) = sqlx::query_as(
        "SELECT ifpe.maximo_cuentas_vinculadas()::bigint, ifpe.maximo_verificaciones_clabe()::bigint, \
                (SELECT count(*) FROM ifpe.verificaciones_clabe \
                  WHERE cliente_id = $1 AND creado_en > now() - interval '24 hours')",
    )
    .bind(cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let verificaciones = filas
        .iter()
        .map(|(id, clabe, banco, estado, creada, terminada, cuenta)| {
            vista_de(*id, clabe, banco, estado, *creada, *terminada, *cuenta)
        })
        .collect();
    let limites = LimitesVinculacion {
        max_cuentas,
        intentos_por_dia: max_verificaciones,
        intentos_restantes: (max_verificaciones - recientes).max(0),
    };
    Ok((verificaciones, limites))
}

// -----------------------------------------------------------------------------
// Pedirla
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct SolicitudVinculacion {
    pub cliente_id: Uuid,
    /// La CLABE tal como la escribió el cliente (se valida aquí).
    pub clabe: String,
    /// La sesión del token: la base de datos exige su ventana de Step-Up.
    pub sesion_id: Uuid,
    pub ip: Option<IpAddr>,
    pub dispositivo: String,
}

#[derive(Debug, Clone)]
pub struct ResultadoVinculacion {
    pub verificacion: VistaVerificacion,
    /// `false`: la CLABE ya estaba en verificación; es la misma.
    pub creada: bool,
}

/// Pide verificar una CLABE: 201 con la verificación PENDIENTE_ENVIO (el
/// despachador envía el centavo); la misma, si esa CLABE ya estaba en
/// verificación. Sin cuenta operativa o sin un proveedor con CEP: 503
/// `VINCULACION_NO_DISPONIBLE`.
pub async fn iniciar(
    pool: &PgPool,
    config: &Config,
    pasarela: &dyn Pasarela,
    s: &SolicitudVinculacion,
) -> AppResult<ResultadoVinculacion> {
    let clabe = Clabe::parse(s.clabe.trim()).map_err(|e| AppError::validacion(format!("CLABE inválida: {e}")))?;
    let operativa = match &config.spei.verificacion {
        Some(c) if disponible(config, pasarela) => c,
        _ => return Err(no_disponible()),
    };
    let proveedor = pasarela.nombre();
    db::con_reintentos(|| iniciar_tx(pool, &config.spei, operativa, proveedor, s, &clabe)).await.map_err(traducir)
}

/// Lo que se revisa antes de escribir (la base de datos lo revisa otra vez).
#[derive(Debug, FromRow)]
struct Previa {
    propia: bool,
    ya_vinculada: bool,
    de_otro: bool,
    ocupadas: i64,
    recientes: i64,
    max_cuentas: i64,
    max_verificaciones: i64,
}

async fn iniciar_tx(
    pool: &PgPool,
    cfg: &ConfigSpei,
    operativa: &CuentaVerificacion,
    proveedor: &str,
    s: &SolicitudVinculacion,
    clabe: &Clabe,
) -> AppResult<ResultadoVinculacion> {
    let mut tx = db::begin(pool, Rol::Ifpe).await?;
    pld::cargar_perfil(&mut tx, s.cliente_id).await?.exigir_operable()?;
    // Las de un cliente, de una en una: el candado de su cuenta IFPE (el de
    // los retiros y las bajas; el trigger lo toma en el mismo orden).
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, s.cliente_id).await?;
    let cuenta = ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_id).await?;
    if cuenta.estado == EstadoCuenta::Cerrada {
        return Err(AppError::negocio("CUENTA_CERRADA", "la cuenta IFPE está cerrada"));
    }
    // La misma CLABE ya en verificación: la misma (un doble toque no envía
    // dos centavos).
    let en_curso: Option<VerificacionClabe> = sqlx::query_as(
        "SELECT * FROM ifpe.verificaciones_clabe \
          WHERE cliente_id = $1 AND clabe = $2 AND estado IN ('PENDIENTE_ENVIO', 'ENVIADA')",
    )
    .bind(s.cliente_id)
    .bind(clabe.as_str())
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(v) = en_curso {
        tx.commit().await?;
        return Ok(ResultadoVinculacion { verificacion: vista(&v), creada: false });
    }
    let p: Previa = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM ifpe.clabes_asignadas WHERE clabe = $2) \
                OR EXISTS (SELECT 1 FROM ifpe.cuentas WHERE clabe = $2) \
                OR EXISTS (SELECT 1 FROM ifpe.verificaciones_clabe WHERE ordenante_clabe = $2) \
                OR $2 = $3 AS propia, \
                EXISTS (SELECT 1 FROM ifpe.cuentas_vinculadas \
                         WHERE clabe = $2 AND estado = 'ACTIVA' AND cliente_id = $1) AS ya_vinculada, \
                EXISTS (SELECT 1 FROM ifpe.cuentas_vinculadas \
                         WHERE clabe = $2 AND estado = 'ACTIVA' AND cliente_id <> $1) AS de_otro, \
                (SELECT count(*) FROM ifpe.cuentas_vinculadas WHERE cliente_id = $1 AND estado = 'ACTIVA') \
                + (SELECT count(*) FROM ifpe.verificaciones_clabe \
                    WHERE cliente_id = $1 AND estado IN ('PENDIENTE_ENVIO', 'ENVIADA')) AS ocupadas, \
                (SELECT count(*) FROM ifpe.verificaciones_clabe \
                  WHERE cliente_id = $1 AND creado_en > now() - interval '24 hours') AS recientes, \
                ifpe.maximo_cuentas_vinculadas()::bigint AS max_cuentas, \
                ifpe.maximo_verificaciones_clabe()::bigint AS max_verificaciones",
    )
    .bind(s.cliente_id)
    .bind(clabe.as_str())
    .bind(&operativa.clabe)
    .fetch_one(&mut *tx)
    .await?;
    if p.propia {
        return Err(clabe_propia());
    }
    if p.ya_vinculada {
        return Err(ya_vinculada());
    }
    if p.de_otro {
        return Err(cuenta_no_disponible());
    }
    if p.ocupadas >= p.max_cuentas {
        return Err(limite_cuentas());
    }
    if p.recientes >= p.max_verificaciones {
        return Err(limite_verificaciones());
    }

    // El beneficiario del centavo: el cliente, con su nombre del expediente
    // en la forma comparable (mayúsculas sin acentos ni signos: apta para
    // SPEI) y, si pasa de 40 caracteres, cortado como lo corta SPEI.
    let beneficiario: String = sqlx::query_scalar(
        "SELECT rtrim(left(ifpe.nombre_comparable(concat_ws(' ', nombre, apellido_paterno, apellido_materno)), 40)) \
           FROM kyc.clientes WHERE id = $1",
    )
    .bind(s.cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    // Clave de rastreo del consecutivo de las órdenes SPEI: única para siempre.
    let (clave_rastreo, fecha_solicitud, referencia): (String, NaiveDate, i32) = sqlx::query_as(
        "SELECT $1 || to_char(d.f, 'YYYYMMDD') || lpad(d.n::text, 12, '0'), d.f, (d.n % 9999999 + 1)::int \
           FROM (SELECT (now() AT TIME ZONE 'America/Mexico_City')::date AS f, \
                        nextval('ifpe.spei_rastreo_seq') AS n) d",
    )
    .bind(&cfg.prefijo_rastreo)
    .fetch_one(&mut *tx)
    .await?;
    let v: VerificacionClabe = sqlx::query_as(
        "INSERT INTO ifpe.verificaciones_clabe \
         (cliente_id, clabe, banco, clave_rastreo, fecha_solicitud, ordenante_nombre, ordenante_clabe, \
          ordenante_rfc_curp, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id, ip, \
          dispositivo) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::inet, $15) RETURNING *",
    )
    .bind(s.cliente_id)
    .bind(clabe.as_str())
    .bind(clabe.banco())
    .bind(&clave_rastreo)
    .bind(fecha_solicitud)
    .bind(&operativa.nombre)
    .bind(&operativa.clabe)
    .bind(&operativa.rfc)
    .bind(&beneficiario)
    .bind(CONCEPTO_VERIFICACION)
    .bind(referencia)
    .bind(proveedor)
    .bind(s.sesion_id)
    .bind(s.ip.map(|i| i.to_string()))
    .bind(&s.dispositivo)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!(
        cliente_id = %s.cliente_id,
        rastreo = %v.clave_rastreo,
        banco = %v.banco,
        "verificación de CLABE pedida: centavo por enviar"
    );
    Ok(ResultadoVinculacion { verificacion: vista(&v), creada: true })
}

// -----------------------------------------------------------------------------
// La baja
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct SolicitudBaja {
    pub cliente_id: Uuid,
    pub cuenta_vinculada_id: Uuid,
    pub sesion_id: Uuid,
    pub ip: Option<IpAddr>,
    pub dispositivo: String,
}

#[derive(Debug, Clone)]
pub struct ResultadoBaja {
    pub cuenta: CuentaRetirada,
    /// `false`: ya estaba de baja.
    pub nueva: bool,
    pub terminacion: String,
}

/// Da de baja una cuenta vinculada del cliente, para siempre (otra vez
/// vinculada, sería con otra verificación). Ajena o inexistente: 404. Ya dada
/// de baja: la misma respuesta. La base de datos exige la ventana de Step-Up
/// de la sesión, fija la fecha y escribe CUENTA_VINCULADA_RETIRADA.
pub async fn retirar_cuenta(pool: &PgPool, s: &SolicitudBaja) -> AppResult<ResultadoBaja> {
    db::con_reintentos(|| retirar_cuenta_tx(pool, s)).await
}

async fn retirar_cuenta_tx(pool: &PgPool, s: &SolicitudBaja) -> AppResult<ResultadoBaja> {
    let mut tx = db::begin(pool, Rol::Ifpe).await?;
    // El candado de los retiros: una baja y un retiro a la misma cuenta no se cruzan.
    let cuenta_id = ledger::id_cuenta_ifpe_de_cliente(&mut tx, s.cliente_id).await?;
    ledger::bloquear_cuenta_ifpe(&mut tx, cuenta_id).await?;
    let actual: CuentaVinculada =
        sqlx::query_as("SELECT * FROM ifpe.cuentas_vinculadas WHERE id = $1 AND cliente_id = $2")
            .bind(s.cuenta_vinculada_id)
            .bind(s.cliente_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::no_encontrado("la cuenta vinculada no existe"))?;
    let mut nueva = false;
    let cuenta = if actual.estado == "ACTIVA" {
        let baja: Option<CuentaVinculada> = sqlx::query_as(
            "UPDATE ifpe.cuentas_vinculadas \
                SET estado = 'BAJA', baja_sesion_id = $2, baja_ip = $3::inet, baja_dispositivo = $4 \
              WHERE id = $1 AND estado = 'ACTIVA' RETURNING *",
        )
        .bind(actual.id)
        .bind(s.sesion_id)
        .bind(s.ip.map(|i| i.to_string()))
        .bind(&s.dispositivo)
        .fetch_optional(&mut *tx)
        .await?;
        match baja {
            Some(c) => {
                tracing::info!(cliente_id = %s.cliente_id, cuenta_vinculada = %c.id, "cuenta vinculada dada de baja por el cliente");
                nueva = true;
                c
            }
            // La institución la dio de baja primero.
            None => {
                sqlx::query_as("SELECT * FROM ifpe.cuentas_vinculadas WHERE id = $1")
                    .bind(actual.id)
                    .fetch_one(&mut *tx)
                    .await?
            }
        }
    } else {
        actual
    };
    tx.commit().await?;
    let baja_en = cuenta
        .baja_en
        .ok_or_else(|| AppError::Integridad(format!("la cuenta vinculada {} está de baja sin fecha", cuenta.id)))?;
    Ok(ResultadoBaja {
        cuenta: CuentaRetirada { cuenta: vinculadas::vista(&cuenta), baja_en },
        nueva,
        terminacion: crate::avisos::terminacion(&cuenta.clabe),
    })
}

// -----------------------------------------------------------------------------
// Lo que informa el proveedor
// -----------------------------------------------------------------------------

/// Un resultado del proveedor para el centavo de una verificación.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Evento {
    /// El proveedor aceptó el centavo.
    Aceptada { id_proveedor: Option<String>, fecha_operacion: Option<NaiveDate> },
    /// Sigue en proceso: se vuelve a consultar.
    EnProceso { fecha_operacion: Option<NaiveDate> },
    /// Liquidado; con el titular del CEP (y su RFC o CURP, si el banco lo
    /// informa) si ya se conoce.
    Liquidada { fecha_operacion: Option<NaiveDate>, titular: Option<TitularCep> },
    /// No salió, o el banco lo devolvió: la verificación falla.
    Fallida { causa: Option<i16>, motivo: String },
    /// Resultado desconocido o error transitorio: se reintenta más tarde,
    /// hasta el máximo de intentos o el plazo.
    Reintentar { error: String },
}

/// El resultado de aplicar un evento.
#[derive(Debug, Clone)]
pub struct Transicion {
    pub verificacion: VerificacionClabe,
    /// Cambió el estado, la liquidación o el id del proveedor.
    pub cambio: bool,
}

/// Aplica un resultado del proveedor (despachador o webhook). Idempotente:
/// una verificación terminada no cambia.
pub async fn aplicar(pool: &PgPool, cfg: &ConfigSpei, id: Uuid, evento: &Evento) -> AppResult<Transicion> {
    db::con_reintentos(|| aplicar_tx(pool, cfg, id, evento)).await
}

async fn aplicar_tx(pool: &PgPool, cfg: &ConfigSpei, id: Uuid, evento: &Evento) -> AppResult<Transicion> {
    let mut tx = db::begin(pool, Rol::Spei).await?;
    // Orden de candados: la verificación, luego (al vincular) la cuenta IFPE.
    let v: VerificacionClabe = sqlx::query_as("SELECT * FROM ifpe.verificaciones_clabe WHERE id = $1 FOR UPDATE")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("verificación de CLABE no encontrada"))?;
    if v.es_final() {
        tx.commit().await?;
        return Ok(Transicion { verificacion: v, cambio: false });
    }
    let ahora = Utc::now();
    let nueva = match evento {
        Evento::Aceptada { id_proveedor, fecha_operacion } => {
            enviada(&mut tx, cfg, &v, id_proveedor.as_deref(), *fecha_operacion).await?
        }
        Evento::EnProceso { .. } if v.vencida(cfg, ahora) => {
            fallar(&mut tx, &v, None, "el centavo no se liquidó en el plazo", None, None).await?
        }
        // Un reenvío que el proveedor ya tenía: salió.
        Evento::EnProceso { fecha_operacion } if v.estado == "PENDIENTE_ENVIO" => {
            enviada(&mut tx, cfg, &v, None, *fecha_operacion).await?
        }
        Evento::EnProceso { fecha_operacion } => {
            reprogramar(&mut tx, &v, *fecha_operacion, None, cfg.consulta_intervalo_seg).await?
        }
        Evento::Liquidada { fecha_operacion, titular } => {
            // Liquidado sin que se supiera que salió (webhook antes que el
            // registro, o un reenvío que el proveedor ya tenía).
            let salida = if v.estado == "PENDIENTE_ENVIO" {
                enviada(&mut tx, cfg, &v, None, *fecha_operacion).await?
            } else {
                v.clone()
            };
            let nombre = titular.as_ref().map(|t| limpiar_titular(&t.nombre)).filter(|t| !t.is_empty());
            match nombre {
                Some(nombre) => match normalizar_rfc_curp(titular.as_ref().and_then(|t| t.rfc_curp.as_deref())) {
                    Ok(rfc_curp) => decidir(&mut tx, &salida, &nombre, rfc_curp.as_deref(), *fecha_operacion).await?,
                    // No se puede comparar: falla cerrado, con el nombre como
                    // evidencia (el dato inválido no se guarda ni se registra).
                    Err(RfcCurpInvalido) => {
                        tracing::warn!(rastreo = %salida.clave_rastreo, "{MOTIVO_RFC_CURP_INVALIDO}");
                        fallar(&mut tx, &salida, None, MOTIVO_RFC_CURP_INVALIDO, Some(&nombre), None).await?
                    }
                },
                // El centavo llegó (queda la liquidación como evidencia para la
                // conciliación), pero sin el CEP en el plazo.
                None if salida.vencida(cfg, ahora) => {
                    let llegada = liquidada(&mut tx, cfg, &salida, *fecha_operacion).await?;
                    fallar(
                        &mut tx,
                        &llegada,
                        None,
                        "el banco no informó el titular de la cuenta (CEP) en el plazo",
                        None,
                        None,
                    )
                    .await?
                }
                // Se espera el CEP.
                None => liquidada(&mut tx, cfg, &salida, *fecha_operacion).await?,
            }
        }
        Evento::Fallida { causa, motivo } => fallar(&mut tx, &v, *causa, motivo, None, None).await?,
        Evento::Reintentar { error } => {
            let agotada = v.estado == "PENDIENTE_ENVIO" && v.intentos_envio >= cfg.max_intentos;
            if agotada || v.vencida(cfg, ahora) {
                fallar(
                    &mut tx,
                    &v,
                    None,
                    &format!("no se pudo confirmar el centavo con el proveedor: {error}"),
                    None,
                    None,
                )
                .await?
            } else {
                let espera = cfg.espera_incierto_seg.max(cfg.consulta_intervalo_seg);
                reprogramar(&mut tx, &v, None, Some(error), espera).await?
            }
        }
    };
    tx.commit().await?;
    let cambio =
        nueva.estado != v.estado || nueva.liquidada_en != v.liquidada_en || nueva.id_proveedor != v.id_proveedor;
    if cambio && nueva.estado != v.estado {
        tracing::info!(rastreo = %nueva.clave_rastreo, de = %v.estado, a = %nueva.estado, "verificación de CLABE");
    }
    Ok(Transicion { verificacion: nueva, cambio })
}

/// El titular como lo informa el banco: sin espacios repetidos y a lo más
/// 120 caracteres (lo que guarda la base de datos).
fn limpiar_titular(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect::<String>().trim().to_owned()
}

fn recortar(texto: &str, max: usize) -> String {
    texto.chars().take(max).collect()
}

fn segundos(s: u64) -> f64 {
    // A lo más un día entre consultas (los parámetros ya vienen acotados).
    s.min(86_400) as f64
}

async fn enviada(
    tx: &mut Tx,
    cfg: &ConfigSpei,
    v: &VerificacionClabe,
    id_proveedor: Option<&str>,
    fecha_operacion: Option<NaiveDate>,
) -> AppResult<VerificacionClabe> {
    Ok(sqlx::query_as(
        "UPDATE ifpe.verificaciones_clabe \
            SET estado = 'ENVIADA', id_proveedor = coalesce(id_proveedor, $2), \
                fecha_operacion = coalesce(fecha_operacion, $3), ultimo_error = NULL, \
                proximo_intento_en = now() + make_interval(secs => $4) \
          WHERE id = $1 RETURNING *",
    )
    .bind(v.id)
    .bind(id_proveedor.map(|i| recortar(i, 64)))
    .bind(fecha_operacion)
    .bind(segundos(cfg.consulta_intervalo_seg))
    .fetch_one(&mut **tx)
    .await?)
}

/// Liquidado sin titular todavía: se fija la liquidación y se espera el CEP.
async fn liquidada(
    tx: &mut Tx,
    cfg: &ConfigSpei,
    v: &VerificacionClabe,
    fecha_operacion: Option<NaiveDate>,
) -> AppResult<VerificacionClabe> {
    Ok(sqlx::query_as(
        "UPDATE ifpe.verificaciones_clabe \
            SET liquidada_en = coalesce(liquidada_en, now()), fecha_operacion = coalesce(fecha_operacion, $2), \
                ultimo_error = NULL, proximo_intento_en = now() + make_interval(secs => $3) \
          WHERE id = $1 RETURNING *",
    )
    .bind(v.id)
    .bind(fecha_operacion)
    .bind(segundos(cfg.consulta_intervalo_seg))
    .fetch_one(&mut **tx)
    .await?)
}

async fn reprogramar(
    tx: &mut Tx,
    v: &VerificacionClabe,
    fecha_operacion: Option<NaiveDate>,
    error: Option<&str>,
    espera_seg: u64,
) -> AppResult<VerificacionClabe> {
    Ok(sqlx::query_as(
        "UPDATE ifpe.verificaciones_clabe \
            SET fecha_operacion = coalesce(fecha_operacion, $2), ultimo_error = $3, \
                proximo_intento_en = now() + make_interval(secs => $4) \
          WHERE id = $1 RETURNING *",
    )
    .bind(v.id)
    .bind(fecha_operacion)
    .bind(error.map(|e| recortar(e, 500)))
    .bind(segundos(espera_seg))
    .fetch_one(&mut **tx)
    .await?)
}

/// El titular del CEP decide: el cliente (su nombre y, si el banco lo
/// informa, su RFC o CURP), VERIFICADA (y la base de datos vincula la
/// cuenta); otro, RECHAZADA_TITULAR. El nombre se compara con la regla de la
/// base de datos (`ifpe.titular_coincide`), la que exige su trigger; el RFC o
/// CURP, con la de Rust y la de la base de datos (`ifpe.rfc_curp_coincide`):
/// si no dan lo mismo, FALLIDA.
async fn decidir(
    tx: &mut Tx,
    v: &VerificacionClabe,
    titular: &str,
    rfc_curp: Option<&str>,
    fecha_operacion: Option<NaiveDate>,
) -> AppResult<VerificacionClabe> {
    let (nombre_coincide, rfc, curp, rfc_curp_en_bd): (bool, Option<String>, Option<String>, bool) = sqlx::query_as(
        "SELECT ifpe.titular_coincide($1, concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno)), \
                    c.rfc, c.curp, ifpe.rfc_curp_coincide($3, c.rfc, c.curp) \
               FROM kyc.clientes c WHERE c.id = $2",
    )
    .bind(titular)
    .bind(v.cliente_id)
    .bind(rfc_curp)
    .fetch_one(&mut **tx)
    .await?;
    let rfc_curp_en_rust = rfc_curp_coincide(rfc_curp, rfc.as_deref(), curp.as_deref());
    if rfc_curp_en_rust != rfc_curp_en_bd {
        tracing::error!(
            rastreo = %v.clave_rastreo,
            rust = rfc_curp_en_rust,
            base_de_datos = rfc_curp_en_bd,
            "la regla del RFC o CURP de Rust y la de la base de datos no coinciden; la verificación falla"
        );
        return fallar(tx, v, None, MOTIVO_RFC_CURP_DIVERGENTE, Some(titular), rfc_curp).await;
    }
    if !(nombre_coincide && rfc_curp_en_rust) {
        if nombre_coincide {
            tracing::warn!(
                rastreo = %v.clave_rastreo,
                "homónimo: el titular tiene el nombre del cliente, pero el banco informó otro RFC o CURP"
            );
        }
        return terminar(tx, v, "RECHAZADA_TITULAR", titular, rfc_curp, fecha_operacion).await;
    }
    // La alta de la cuenta puede rechazarse aunque el titular sea el cliente:
    // entonces la verificación falla, con el titular como evidencia.
    sqlx::query("SAVEPOINT vincular_cuenta").execute(&mut **tx).await?;
    match terminar(tx, v, "VERIFICADA", titular, rfc_curp, fecha_operacion).await {
        Ok(r) => {
            sqlx::query("RELEASE SAVEPOINT vincular_cuenta").execute(&mut **tx).await?;
            Ok(r)
        }
        Err(e) if RECHAZOS_DE_ALTA.contains(&e.codigo()) => {
            sqlx::query("ROLLBACK TO SAVEPOINT vincular_cuenta").execute(&mut **tx).await?;
            tracing::warn!(rastreo = %v.clave_rastreo, codigo = e.codigo(), "el titular es el cliente, pero la cuenta no se pudo vincular");
            let motivo = format!("el titular es el cliente, pero la cuenta no se pudo vincular ({})", e.codigo());
            fallar(tx, v, None, &motivo, Some(titular), rfc_curp).await
        }
        Err(e) => Err(e),
    }
}

async fn terminar(
    tx: &mut Tx,
    v: &VerificacionClabe,
    estado: &str,
    titular: &str,
    rfc_curp: Option<&str>,
    fecha_operacion: Option<NaiveDate>,
) -> AppResult<VerificacionClabe> {
    Ok(sqlx::query_as(
        "UPDATE ifpe.verificaciones_clabe \
            SET estado = $2, titular_devuelto = $3, rfc_curp_devuelto = $5, \
                fecha_operacion = coalesce(fecha_operacion, $4), ultimo_error = NULL \
          WHERE id = $1 RETURNING *",
    )
    .bind(v.id)
    .bind(estado)
    .bind(titular)
    .bind(fecha_operacion)
    .bind(rfc_curp)
    .fetch_one(&mut **tx)
    .await?)
}

/// FALLIDA. Con el titular (y su RFC o CURP) como evidencia si el banco lo
/// informó; se guarda solo si el centavo salió (ENVIADA), como exige 0034.
async fn fallar(
    tx: &mut Tx,
    v: &VerificacionClabe,
    causa: Option<i16>,
    motivo: &str,
    titular: Option<&str>,
    rfc_curp: Option<&str>,
) -> AppResult<VerificacionClabe> {
    let motivo = recortar(motivo.trim(), 200);
    Ok(sqlx::query_as(
        "UPDATE ifpe.verificaciones_clabe \
            SET estado = 'FALLIDA', motivo_falla = $2, causa_devolucion = coalesce(causa_devolucion, $3), \
                titular_devuelto = CASE WHEN estado = 'ENVIADA' THEN coalesce($4, titular_devuelto) END, \
                rfc_curp_devuelto = CASE WHEN estado = 'ENVIADA' AND $4::text IS NOT NULL THEN $5 END, \
                ultimo_error = NULL \
          WHERE id = $1 RETURNING *",
    )
    .bind(v.id)
    .bind(if motivo.is_empty() { "sin motivo informado".to_owned() } else { motivo })
    .bind(causa.filter(|c| (1..=99).contains(c)))
    .bind(titular)
    .bind(rfc_curp)
    .fetch_one(&mut **tx)
    .await?)
}

// -----------------------------------------------------------------------------
// Despachador
// -----------------------------------------------------------------------------

/// El resultado de una pasada del despachador.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Despacho {
    pub reclamadas: usize,
    pub cambios: usize,
    pub errores: usize,
    /// De quién es cada cuenta que quedó vinculada, y su terminación.
    pub vinculadas: Vec<(Uuid, String)>,
}

/// Un ciclo: reclama las verificaciones vencidas (contando el intento de las
/// PENDIENTE_ENVIO antes de llamar al proveedor), registra o consulta cada
/// centavo y aplica el resultado.
pub async fn despachar(pool: &PgPool, pasarela: &dyn Pasarela, cfg: &ConfigSpei) -> AppResult<Despacho> {
    let mut tx = db::begin(pool, Rol::Spei).await?;
    let mut reclamadas: Vec<VerificacionClabe> = sqlx::query_as(
        "UPDATE ifpe.verificaciones_clabe \
            SET proximo_intento_en = now() + make_interval(secs => $2), \
                intentos_envio = intentos_envio + CASE WHEN estado = 'PENDIENTE_ENVIO' THEN 1 ELSE 0 END \
          WHERE id IN (SELECT id FROM ifpe.verificaciones_clabe \
                        WHERE proximo_intento_en <= now() AND estado IN ('PENDIENTE_ENVIO', 'ENVIADA') \
                        ORDER BY proximo_intento_en LIMIT $1 FOR UPDATE SKIP LOCKED) \
         RETURNING *",
    )
    .bind(cfg.lote)
    .bind(ARRENDAMIENTO_SEG)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    reclamadas.sort_by_key(|v| (v.creado_en, v.id));

    let mut d = Despacho { reclamadas: reclamadas.len(), ..Despacho::default() };
    for v in reclamadas {
        let evento = match procesar(pool, pasarela, &v).await {
            Ok(Some(evento)) => evento,
            // El reclamo ya no es vigente: otro despachador la tiene.
            Ok(None) => continue,
            Err(e) => {
                d.errores += 1;
                tracing::error!(rastreo = %v.clave_rastreo, codigo = e.codigo(), error = %e.detalle(), "no se pudo renovar el reclamo de una verificación de CLABE");
                continue;
            }
        };
        match aplicar(pool, cfg, v.id, &evento).await {
            Ok(t) if t.verificacion.estado != v.estado => {
                d.cambios += 1;
                if t.cambio && t.verificacion.estado == "VERIFICADA" {
                    d.vinculadas.push((v.cliente_id, crate::avisos::terminacion(&v.clabe)));
                }
            }
            Ok(_) => {}
            Err(e) => {
                d.errores += 1;
                tracing::error!(rastreo = %v.clave_rastreo, codigo = e.codigo(), error = %e.detalle(), "no se pudo aplicar el resultado de una verificación de CLABE");
            }
        }
    }
    Ok(d)
}

/// Qué dice el proveedor del centavo. `None`: el reclamo se perdió y no se
/// le habló para registrarlo.
async fn procesar(pool: &PgPool, pasarela: &dyn Pasarela, v: &VerificacionClabe) -> AppResult<Option<Evento>> {
    let consulta = v.consulta();
    if v.estado == "PENDIENTE_ENVIO" {
        // Ya hubo un intento (que pudo registrarlo): primero se pregunta.
        if v.intentos_envio > 1 {
            match con_limite(pasarela.consultar(&consulta)).await {
                Err(e) => return Ok(Some(Evento::Reintentar { error: e.to_string() })),
                Ok(EstadoProveedor::NoExiste) => {}
                Ok(estado) => return Ok(Some(desde_consulta(estado))),
            }
        }
        if !renovar_reclamo(pool, v).await? {
            return Ok(None);
        }
        return Ok(Some(match con_limite(pasarela.registrar(&v.orden_pasarela())).await {
            Ok(Registro::Aceptada { id, fecha_operacion }) => {
                Evento::Aceptada { id_proveedor: Some(id), fecha_operacion }
            }
            // En el primer intento, el rechazo es definitivo.
            Ok(Registro::Rechazada { causa, motivo }) if v.intentos_envio <= 1 => Evento::Fallida {
                causa: Some(causa),
                motivo: format!("el proveedor rechazó el centavo (causa {causa}: {motivo})"),
            },
            // En un reenvío puede ser "duplicada": el anterior pudo registrarse.
            // Un centavo de más a la misma cuenta cuesta un centavo; se
            // vuelve a consultar hasta el máximo de intentos.
            Ok(Registro::Rechazada { causa, motivo }) => Evento::Reintentar {
                error: format!("rechazo en un reenvío (causa {causa}: {motivo}); el anterior pudo registrarse"),
            },
            Err(e) => Evento::Reintentar { error: e.to_string() },
        }));
    }
    Ok(Some(match con_limite(pasarela.consultar(&consulta)).await {
        Err(e) => Evento::Reintentar { error: e.to_string() },
        Ok(EstadoProveedor::NoExiste) => {
            Evento::Reintentar { error: "enviada pero el proveedor no la encuentra".into() }
        }
        Ok(EstadoProveedor::Liquidada { fecha_operacion }) => {
            let titular = match con_limite(pasarela.titular_cep(&consulta)).await {
                Ok(t) => t,
                Err(e) => {
                    tracing::warn!(rastreo = %v.clave_rastreo, error = %e, "no se pudo consultar el CEP del centavo");
                    None
                }
            };
            Evento::Liquidada { fecha_operacion, titular }
        }
        Ok(estado) => desde_consulta(estado),
    }))
}

fn desde_consulta(estado: EstadoProveedor) -> Evento {
    match estado {
        EstadoProveedor::NoExiste => Evento::Reintentar { error: "el proveedor no tiene el centavo".into() },
        EstadoProveedor::EnProceso { fecha_operacion } => Evento::EnProceso { fecha_operacion },
        EstadoProveedor::Liquidada { fecha_operacion } => Evento::Liquidada { fecha_operacion, titular: None },
        EstadoProveedor::Devuelta { causa, motivo } => Evento::Fallida {
            causa: Some(causa),
            motivo: format!("el banco devolvió el centavo (causa {causa}: {motivo})"),
        },
        EstadoProveedor::Cancelada { causa, motivo } => Evento::Fallida {
            causa: Some(causa),
            motivo: format!("el proveedor canceló el centavo (causa {causa}: {motivo})"),
        },
    }
}

/// Verifica contra la fila viva que el reclamo sigue vigente (misma
/// verificación PENDIENTE_ENVIO, mismos intentos) y lo renueva justo antes de
/// registrar el centavo.
async fn renovar_reclamo(pool: &PgPool, v: &VerificacionClabe) -> AppResult<bool> {
    let mut tx = db::begin(pool, Rol::Spei).await?;
    let fila: Option<Uuid> = sqlx::query_scalar(
        "UPDATE ifpe.verificaciones_clabe SET proximo_intento_en = now() + make_interval(secs => $3) \
          WHERE id = $1 AND estado = 'PENDIENTE_ENVIO' AND intentos_envio = $2 RETURNING id",
    )
    .bind(v.id)
    .bind(v.intentos_envio)
    .bind(ARRENDAMIENTO_SEG)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    if fila.is_none() {
        tracing::warn!(rastreo = %v.clave_rastreo, "reclamo de una verificación de CLABE vencido: no se llama al proveedor");
    }
    Ok(fila.is_some())
}

// -----------------------------------------------------------------------------
// Búsquedas (webhooks)
// -----------------------------------------------------------------------------

/// La verificación de un centavo por su clave de rastreo (única).
pub async fn buscar_por_rastreo(pool: &PgPool, clave_rastreo: &str) -> AppResult<Option<VerificacionClabe>> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let v = sqlx::query_as("SELECT * FROM ifpe.verificaciones_clabe WHERE clave_rastreo = $1")
        .bind(clave_rastreo.trim().to_ascii_uppercase())
        .fetch_optional(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(v)
}

/// La verificación de un centavo por el id que le dio el proveedor.
pub async fn buscar_por_id_proveedor(pool: &PgPool, id_proveedor: &str) -> AppResult<Option<VerificacionClabe>> {
    let mut tx = db::begin_lectura(pool, Rol::Spei).await?;
    let v = sqlx::query_as(
        "SELECT * FROM ifpe.verificaciones_clabe WHERE id_proveedor = $1 ORDER BY creado_en DESC LIMIT 1",
    )
    .bind(id_proveedor)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(v)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    /// (lo que informó el banco, RFC del expediente, CURP del expediente,
    /// coincide).
    type VectorRfcCurp = (Option<&'static str>, Option<&'static str>, Option<&'static str>, bool);

    const ANA_RFC: Option<&str> = Some("PUAN800101AB1");
    const ANA_CURP: Option<&str> = Some("PUAN800101MDFRBN09");
    const MORAL: Option<&str> = Some("ABC010203XY4");

    /// Los 21 vectores de tests/db/0035_stp_cep_rfc.sql, en el mismo orden.
    const VECTORES_RFC_CURP: [VectorRfcCurp; 21] = [
        (None, ANA_RFC, ANA_CURP, true),
        (Some("XAXX010101000"), ANA_RFC, ANA_CURP, true),
        (Some("XEXX010101000"), ANA_RFC, ANA_CURP, true),
        (Some("PUAN800101MDFRBN09"), ANA_RFC, ANA_CURP, true),
        (Some("PUAN800101HDFRBN01"), ANA_RFC, ANA_CURP, false),
        (Some("PUAN920315MJCRBN02"), ANA_RFC, ANA_CURP, false),
        (Some("PUAN800101AB1"), ANA_RFC, ANA_CURP, true),
        (Some("PUAN800101XY9"), ANA_RFC, ANA_CURP, false),
        (Some("PUAN800101"), ANA_RFC, ANA_CURP, true),
        (Some("PUAN920315"), ANA_RFC, ANA_CURP, false),
        (Some("PUAN800101AB1"), None, ANA_CURP, false),
        (Some("PUAN800101MDFRBN09"), ANA_RFC, None, false),
        (Some("PUAN800101"), None, None, false),
        (None, None, None, true),
        (Some("XAXX010101000"), None, None, true),
        (Some("ABC010203XY4"), MORAL, None, true),
        (Some("ABC010203"), MORAL, None, true),
        (Some("ABC010203XY5"), MORAL, None, false),
        (Some("ABC010203X"), MORAL, None, false),
        (Some("PUAN800101A"), ANA_RFC, ANA_CURP, false),
        (Some("PUAN800101MDFRBN0"), ANA_RFC, ANA_CURP, false),
    ];

    #[test]
    fn el_rfc_o_curp_coincide_como_en_la_base_de_datos() {
        for (i, (devuelto, rfc, curp, esperado)) in VECTORES_RFC_CURP.into_iter().enumerate() {
            assert_eq!(rfc_curp_coincide(devuelto, rfc, curp), esperado, "vector {}", i + 1);
        }
        // Un homónimo: el mismo nombre no basta si el banco informa otro RFC.
        assert!(!rfc_curp_coincide(Some("PUAN800101XY9"), ANA_RFC, ANA_CURP));
        // Un RFC sin homoclave solo es el inicio de un RFC con homoclave.
        assert!(!rfc_curp_coincide(Some("PUAN800101"), Some("PUAN800101"), None));
        assert!(!rfc_curp_coincide(Some("ABC010203"), Some("ABC010203XY4Z"), None));
        // La Ñ cuenta como un carácter, como char_length en la base de datos.
        assert!(rfc_curp_coincide(Some("NUÑE800101AB1"), Some("NUÑE800101AB1"), None));
        assert!(rfc_curp_coincide(Some("NUÑE800101"), Some("NUÑE800101AB1"), None));
        assert!(!rfc_curp_coincide(Some("NUÑE80010"), Some("NUÑE800101AB1"), None));
    }

    #[test]
    fn el_rfc_o_curp_del_cep_se_normaliza_o_se_rechaza() {
        let ok = |d: &str| normalizar_rfc_curp(Some(d));
        // Sin dato: el banco no lo informó.
        assert_eq!(normalizar_rfc_curp(None), Ok(None));
        for nada in ["", "   ", "ND", "nd", " n-d "] {
            assert_eq!(ok(nada), Ok(None), "{nada:?}");
        }
        // Mayúsculas, sin espacios ni guiones.
        assert_eq!(ok(" puan-800101-ab1 "), Ok(Some("PUAN800101AB1".into())));
        assert_eq!(ok("puan800101mdfrbn09"), Ok(Some("PUAN800101MDFRBN09".into())));
        assert_eq!(ok("nuñe800101ab1"), Ok(Some("NUÑE800101AB1".into())));
        assert_eq!(ok("A&B010203XY4"), Ok(Some("A&B010203XY4".into())));
        for valido in
            ["ABC010203", "PUAN800101", "ABC010203XY4", "PUAN800101AB1", "XAXX010101000", "PUAN800101XDFRBNA0"]
        {
            assert_eq!(ok(valido), Ok(Some(valido.into())), "{valido}");
        }
        // Lo que no es RFC ni CURP: el CHECK de la columna lo rechazaría.
        for invalido in [
            "N/D",
            "NA",
            "PUAN800101A",
            "PUAN800101AB",
            "PUAN800101MDFRBN0",
            "PUAN800101MDFRBN09X",
            "PUAN80010AAB1",
            "P1AN800101AB1",
            "PUAN800101AB!",
            "PUAN800101ZDFRBN09",
            "PUAÑ800101MDFRBN09",
            "PUAN800101MDFRBN0A",
            "ÉUAN800101AB1",
            "PUAN８00101AB1",
            "PUAN800101AB1PUAN800101AB1",
        ] {
            assert_eq!(ok(invalido), Err(RfcCurpInvalido), "{invalido}");
        }
        // Lo que se acepta cabe en la columna (VARCHAR(18)).
        assert!(ok("PUAN800101MDFRBN09").unwrap().unwrap().chars().count() <= 18);
    }

    #[test]
    fn el_titular_se_limpia_y_cabe_en_la_base_de_datos() {
        assert_eq!(limpiar_titular("  Ana   Prueba \n"), "Ana Prueba");
        assert_eq!(limpiar_titular(&"A".repeat(300)).chars().count(), 120);
        assert_eq!(limpiar_titular("   "), "");
    }

    #[test]
    fn la_vista_no_lleva_la_clabe_completa_ni_el_titular() {
        let ahora = Utc::now();
        let v = vista_de(Uuid::nil(), "012180001234567899", "012", "RECHAZADA_TITULAR", ahora, Some(ahora), None);
        let json = serde_json::to_value(&v).unwrap();
        assert_eq!(json["clabe_last4"], "7899");
        assert_eq!(json["status"], "name_mismatch");
        assert_eq!(json["bank_name"], "BBVA México");
        assert!(!json.to_string().contains("012180001234567899"), "{json}");
        for (bd, cliente) in [
            ("PENDIENTE_ENVIO", "sending"),
            ("ENVIADA", "verifying"),
            ("VERIFICADA", "verified"),
            ("RECHAZADA_TITULAR", "name_mismatch"),
            ("FALLIDA", "failed"),
        ] {
            assert_eq!(serde_json::to_value(EstadoVerificacion::de_bd(bd)).unwrap(), cliente);
        }
    }

    #[test]
    fn la_consulta_cubre_de_la_solicitud_a_hoy_mas_el_margen() {
        let hoy = (Utc::now() - Duration::hours(6)).date_naive();
        let mut v = ejemplo();
        v.fecha_solicitud = hoy - Days::new(2);
        let c = v.consulta();
        assert_eq!(c.fechas_candidatas.first(), Some(&(hoy - Days::new(2))));
        assert_eq!(c.fechas_candidatas.last(), Some(&(hoy + Days::new(DIAS_FECHA_OPERACION_FUTURA))));
        v.fecha_operacion = Some(hoy);
        assert_eq!(v.consulta().fechas_candidatas.first(), Some(&hoy), "la confirmada va primero");
        let o = v.orden_pasarela();
        assert_eq!((o.monto, o.concepto.as_str()), (Decimal::new(1, 2), CONCEPTO_VERIFICACION));
    }

    #[test]
    fn el_plazo_cuenta_desde_el_envio() {
        let cfg = ConfigSpei { verificacion_espera_horas: 48, ..ConfigSpei::default() };
        let mut v = ejemplo();
        let ahora = Utc::now();
        v.creado_en = ahora - Duration::hours(72);
        assert!(v.vencida(&cfg, ahora), "sin enviar, desde que se pidió");
        v.enviada_en = Some(ahora - Duration::hours(47));
        assert!(!v.vencida(&cfg, ahora));
        v.enviada_en = Some(ahora - Duration::hours(49));
        assert!(v.vencida(&cfg, ahora));
    }

    fn ejemplo() -> VerificacionClabe {
        let ahora = Utc::now();
        VerificacionClabe {
            id: Uuid::nil(),
            cliente_id: Uuid::nil(),
            clabe: "012180001234567899".into(),
            banco: "012".into(),
            estado: "ENVIADA".into(),
            clave_rastreo: "SC20261208000000000001".into(),
            monto_centavos: 1,
            fecha_solicitud: ahora.date_naive(),
            ordenante_nombre: "SYNTHETIC CAPITAL DEMO".into(),
            ordenante_clabe: crate::config::CLABE_VERIFICACION_DEMO.into(),
            ordenante_rfc_curp: None,
            beneficiario_nombre: "ANA PRUEBA".into(),
            concepto: CONCEPTO_VERIFICACION.into(),
            referencia_numerica: 1,
            proveedor: "simulada".into(),
            id_proveedor: None,
            fecha_operacion: None,
            intentos_envio: 1,
            proximo_intento_en: ahora,
            ultimo_error: None,
            causa_devolucion: None,
            titular_devuelto: None,
            rfc_curp_devuelto: None,
            motivo_falla: None,
            sesion_id: Uuid::nil(),
            creado_en: ahora,
            actualizado_en: ahora,
            enviada_en: None,
            liquidada_en: None,
            verificada_en: None,
            finalizada_en: None,
        }
    }
}
