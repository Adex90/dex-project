//! Interfaz con el participante liquidador, una pasarela simulada y la que
//! falla cerrado.
//!
//! El cliente real es [`super::stp::PasarelaStp`] (órdenes firmadas con RSA
//! sobre la "cadena original", consulta de estado y la clave de participante
//! del banco receptor). `AppState::nuevo` elige: STP si `STP_*` está completo;
//! si no, la [`PasarelaSimulada`] con `MODO_DEMO`; si no,
//! [`PasarelaNoConfigurada`] (no es [`Pasarela::operativa`]: retirar y
//! vincular cuentas responden 503 y el despachador no corre).
//!
//! Supuestos que el despachador NO hace sobre el proveedor:
//! - que reenviar una orden sea idempotente: un reenvío con la misma clave de
//!   rastreo puede volver "rechazado por duplicado" aunque la primera sí vaya a
//!   liquidarse;
//! - que una orden registrada aparezca de inmediato en la consulta;
//! - que el rechazo por duplicado valga entre días: como en Banxico, la clave
//!   de rastreo es única por emisor y día de operación, así que un reenvío
//!   registrado en otra fecha de operación puede aceptarse como un pago nuevo.
//!
//! La [`PasarelaSimulada`] reproduce esos casos y lleva el saldo de la cuenta
//! en el custodio para comprobar la conciliación.
//!
//! Verificación de CLABE (0034, 0035): el centavo sale de una cuenta operativa
//! de la institución y, ya liquidado, [`Pasarela::titular_cep`] da el titular
//! de la cuenta según el banco receptor (el beneficiario del CEP de Banxico),
//! con su RFC o CURP si el banco lo informa ([`TitularCep`]). En la
//! simulación, los centavos mueven el saldo operativo, nunca el del custodio,
//! y el resultado lo decide la CLABE (ver [`PasarelaSimulada::titular_demo`]).

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::Mutex,
};

use chrono::{Datelike, Days, NaiveDate, Weekday};
use rust_decimal::Decimal;
use serde::Serialize;

pub type Futuro<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Orden tal como se envía al proveedor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OrdenPasarela {
    pub clave_rastreo: String,
    pub fecha_solicitud: NaiveDate,
    pub monto: Decimal,
    pub ordenante_nombre: String,
    pub ordenante_clabe: String,
    pub ordenante_rfc_curp: Option<String>,
    /// Código de banco (3 dígitos) de la CLABE beneficiaria; el cliente real
    /// lo traduce a clave de participante con el catálogo del proveedor.
    pub banco_receptor: String,
    pub beneficiario_clabe: String,
    pub beneficiario_nombre: String,
    pub beneficiario_rfc_curp: Option<String>,
    pub concepto: String,
    pub referencia_numerica: i32,
}

/// Respuesta al registrar una orden.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Registro {
    /// El proveedor aceptó la orden (aún no está liquidada) para la fecha de
    /// operación indicada.
    Aceptada { id: String, fecha_operacion: Option<NaiveDate> },
    /// El proveedor rechazó esta llamada. Solo es definitivo en el primer
    /// intento: en un reenvío puede significar "ya la tengo".
    Rechazada { causa: i16, motivo: String },
}

/// Consulta de una orden. Nuestra clave de rastreo es única para siempre;
/// las fechas candidatas sirven a proveedores que consultan por día.
#[derive(Debug, Clone)]
pub struct ConsultaOrden {
    pub clave_rastreo: String,
    pub id_proveedor: Option<String>,
    pub fechas_candidatas: Vec<NaiveDate>,
}

/// Estado de una orden según el proveedor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EstadoProveedor {
    /// El proveedor no tiene la orden (o aún no la muestra).
    NoExiste,
    EnProceso {
        fecha_operacion: Option<NaiveDate>,
    },
    /// Liquidada en Banxico: el dinero salió.
    Liquidada {
        fecha_operacion: Option<NaiveDate>,
    },
    /// Liquidada y luego devuelta por el banco receptor: el dinero regresó.
    Devuelta {
        causa: i16,
        motivo: String,
    },
    /// Cancelada antes de liquidarse: el dinero no salió.
    Cancelada {
        causa: i16,
        motivo: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ErrorPasarela {
    /// Resultado desconocido: la orden pudo o no registrarse.
    #[error("tiempo de espera agotado con el proveedor SPEI")]
    Tiempo,
    #[error("error transitorio del proveedor SPEI: {0}")]
    Transitorio(String),
    /// La petición nunca llegó al proveedor (conexión rechazada, nombre sin
    /// resolver, error de TLS antes de enviar): nada pudo registrarse. El
    /// cliente real solo la usa cuando eso es seguro; ante la duda,
    /// [`ErrorPasarela::Tiempo`].
    #[error("la petición no llegó al proveedor SPEI: {0}")]
    NoRecibida(String),
}

pub trait Pasarela: Send + Sync {
    fn nombre(&self) -> &'static str;

    /// ¿Mueve dinero? `false` solo sin participante liquidador
    /// ([`PasarelaNoConfigurada`]): no se aceptan retiros ni verificaciones.
    fn operativa(&self) -> bool {
        true
    }

    fn registrar<'a>(&'a self, orden: &'a OrdenPasarela) -> Futuro<'a, Result<Registro, ErrorPasarela>>;

    fn consultar<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<EstadoProveedor, ErrorPasarela>>;

    /// El titular de la cuenta beneficiaria de una orden liquidada según su
    /// banco: el beneficiario del CEP de Banxico (lo informa el participante
    /// receptor al liquidar), con su RFC o CURP si lo informa. `Ok(None)`: aún
    /// no hay CEP, o la orden no está liquidada. Por omisión, `None`: un
    /// proveedor sin CEP no verifica cuentas (la verificación espera su plazo y
    /// falla).
    fn titular_cep<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<Option<TitularCep>, ErrorPasarela>> {
        let _ = consulta;
        Box::pin(async { Ok(None) })
    }
}

/// El beneficiario de una orden liquidada según el CEP de Banxico: el nombre
/// del titular de la cuenta que tiene su banco y, si el banco lo informa, su
/// RFC o CURP, tal como llegan (la verificación los normaliza; un RFC o CURP
/// con formato inválido no verifica nada). Son datos personales: no se
/// registran en los logs.
#[derive(Clone, PartialEq, Eq)]
pub struct TitularCep {
    pub nombre: String,
    pub rfc_curp: Option<String>,
}

impl TitularCep {
    /// Un CEP que no informa el RFC ni la CURP del titular.
    pub fn solo_nombre(nombre: impl Into<String>) -> Self {
        Self { nombre: nombre.into(), rfc_curp: None }
    }
}

/// Sin el nombre ni el RFC o CURP: un `{:?}` en un log no los expone.
impl std::fmt::Debug for TitularCep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TitularCep")
            .field("nombre", &"<omitido>")
            .field("rfc_curp", &self.rfc_curp.as_ref().map(|_| "<omitido>"))
            .finish()
    }
}

// -----------------------------------------------------------------------------
// Sin participante liquidador
// -----------------------------------------------------------------------------

/// Sin `STP_*` y fuera de `MODO_DEMO`: falla cerrado. No es
/// [`Pasarela::operativa`], así que nada llega a llamarla; si algo la llama,
/// la petición "no llegó al proveedor" (nada pudo registrarse).
#[derive(Debug, Default)]
pub struct PasarelaNoConfigurada;

const SIN_PROVEEDOR: &str = "no hay participante liquidador configurado (STP_*)";

impl Pasarela for PasarelaNoConfigurada {
    fn nombre(&self) -> &'static str {
        "no_configurada"
    }

    fn operativa(&self) -> bool {
        false
    }

    fn registrar<'a>(&'a self, orden: &'a OrdenPasarela) -> Futuro<'a, Result<Registro, ErrorPasarela>> {
        let _ = orden;
        Box::pin(async { Err(ErrorPasarela::NoRecibida(SIN_PROVEEDOR.into())) })
    }

    fn consultar<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<EstadoProveedor, ErrorPasarela>> {
        let _ = consulta;
        Box::pin(async { Err(ErrorPasarela::NoRecibida(SIN_PROVEEDOR.into())) })
    }
}

// -----------------------------------------------------------------------------
// Pasarela simulada
// -----------------------------------------------------------------------------

/// Comportamiento programado para las órdenes hacia una CLABE.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Comportamiento {
    /// El proveedor rechaza la orden al registrarla.
    RechazarAlRegistrar { causa: i16 },
    /// Las primeras `veces` llamadas a `registrar` agotan el tiempo. Si
    /// `registra` es `true`, la orden sí queda registrada en la primera llamada
    /// aunque la respuesta se pierda (resultado ambiguo).
    TiempoAgotadoAlRegistrar { veces: u32, registra: bool },
    /// La consulta responde "no existe" las primeras `veces` aunque la orden
    /// esté registrada (consistencia eventual del proveedor).
    OcultarEnConsulta { veces: u32 },
    /// Aceptada y cancelada antes de liquidarse.
    Cancelar { causa: i16 },
    /// Se liquida y en la consulta siguiente aparece devuelta.
    DevolverTrasLiquidar { causa: i16 },
    /// Las primeras `veces` consultas agotan el tiempo.
    TiempoAgotadoAlConsultar { veces: u32 },
    /// Las primeras `veces` llamadas a `registrar` no llegan al proveedor
    /// (conexión rechazada): nada se registra.
    SinConexionAlRegistrar { veces: u32 },
    /// El CEP de una orden liquidada nombra a este titular (el que tiene el
    /// banco receptor), con este RFC o CURP, en lugar del de la regla de
    /// demostración.
    TitularCep { nombre: String, rfc_curp: Option<String> },
    /// Las primeras `veces` consultas del CEP de una orden liquidada aún no
    /// lo encuentran.
    SinCep { veces: u32 },
}

/// El titular que da el CEP de un centavo a una cuenta cuyos últimos cuatro
/// dígitos de cuenta son 9999 (demostración: un titular que no es el cliente).
pub const TITULAR_DEMO_DISTINTO: &str = "TITULAR DISTINTO DE PRUEBA";

/// El RFC que da el CEP de un centavo a una cuenta cuyos últimos cuatro
/// dígitos de cuenta son 8888 (demostración: un homónimo, con el nombre del
/// cliente y otro RFC).
pub const RFC_DEMO_HOMONIMO: &str = "HOMO000101AAA";

#[derive(Debug, Clone)]
enum EstadoSimulado {
    EnProceso { consultas: u32 },
    Liquidada,
    Devuelta { causa: i16 },
    Cancelada { causa: i16 },
}

#[derive(Debug)]
struct OrdenSimulada {
    orden: OrdenPasarela,
    fecha_operacion: NaiveDate,
    estado: EstadoSimulado,
}

#[derive(Debug, Default)]
struct Simulacion {
    /// Por clave de rastreo: un registro por fecha de operación (el
    /// proveedor solo rechaza el duplicado del mismo día).
    ordenes: HashMap<String, Vec<OrdenSimulada>>,
    /// Fecha de operación vigente del proveedor; `None`: la que corresponde a
    /// la fecha de solicitud de la orden.
    fecha_operacion_vigente: Option<NaiveDate>,
    reglas: HashMap<String, Vec<Comportamiento>>,
    llamadas_registro: HashMap<String, u32>,
    llamadas_consulta: HashMap<String, u32>,
    siguiente_id: u64,
    saldo_custodio: Decimal,
    /// Veces que se liquidó cada orden (debe ser 0 o 1).
    liquidaciones: HashMap<String, u32>,
    /// CLABE de las cuentas operativas de la institución (el centavo de las
    /// verificaciones sale de ellas, no del custodio).
    cuentas_operativas: HashSet<String>,
    saldo_operativo: Decimal,
    llamadas_cep: HashMap<String, u32>,
}

impl Simulacion {
    /// Lo que sale (negativo) o regresa (positivo) por una orden: de la
    /// cuenta operativa si la ordena una, del custodio si no.
    fn mover(&mut self, orden: &OrdenPasarela, delta: Decimal) {
        if self.cuentas_operativas.contains(&orden.ordenante_clabe) {
            self.saldo_operativo += delta;
        } else {
            self.saldo_custodio += delta;
        }
    }

    /// Las reglas programadas para la CLABE beneficiaria y, en un centavo de
    /// verificación, la de demostración: una cuenta que termina en 0000 no
    /// existe (el banco devuelve el centavo, causa 1).
    fn reglas_de(&self, orden: &OrdenPasarela) -> Vec<Comportamiento> {
        let mut reglas = self.reglas.get(&orden.beneficiario_clabe).cloned().unwrap_or_default();
        if self.cuentas_operativas.contains(&orden.ordenante_clabe)
            && cuenta_final(&orden.beneficiario_clabe) == Some("0000")
        {
            reglas.push(Comportamiento::DevolverTrasLiquidar { causa: 1 });
        }
        reglas
    }
}

/// Los últimos cuatro dígitos de la cuenta de una CLABE (antes del verificador).
fn cuenta_final(clabe: &str) -> Option<&str> {
    clabe.get(13..17)
}

/// Pasarela en memoria. Cada orden queda en proceso hasta su
/// `consultas_para_liquidar`-ésima consulta, salvo regla en contrario. Como
/// STP, un reenvío con la misma clave de rastreo se rechaza por duplicado si
/// cae en el mismo día de operación; en otro día se registra otra vez.
#[derive(Debug)]
pub struct PasarelaSimulada {
    estado: Mutex<Simulacion>,
    consultas_para_liquidar: u32,
}

impl Default for PasarelaSimulada {
    fn default() -> Self {
        Self::new(1)
    }
}

/// Fecha de operación que asigna el sistema de pagos: sábado y domingo pasan
/// al lunes (sin calendario de días inhábiles en la simulación).
pub fn fecha_operacion_simulada(fecha: NaiveDate) -> NaiveDate {
    match fecha.weekday() {
        Weekday::Sat => fecha + Days::new(2),
        Weekday::Sun => fecha + Days::new(1),
        _ => fecha,
    }
}

pub const CAUSA_DUPLICADO: i16 = 99;

impl PasarelaSimulada {
    pub fn new(consultas_para_liquidar: u32) -> Self {
        Self { estado: Mutex::new(Simulacion::default()), consultas_para_liquidar }
    }

    fn sim(&self) -> std::sync::MutexGuard<'_, Simulacion> {
        self.estado.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Programa un comportamiento para las órdenes hacia `clabe` (se pueden
    /// combinar varios).
    pub fn programar(&self, clabe: &str, c: Comportamiento) {
        self.sim().reglas.entry(clabe.to_owned()).or_default().push(c);
    }

    /// Saldo inicial de la cuenta en el custodio (conciliación).
    pub fn fijar_saldo_custodio(&self, saldo: Decimal) {
        self.sim().saldo_custodio = saldo;
    }

    /// Un SPEI recibido llegó a la cuenta en el custodio.
    pub fn recibir(&self, monto: Decimal) {
        self.sim().saldo_custodio += monto;
    }

    pub fn saldo_custodio(&self) -> Decimal {
        self.sim().saldo_custodio
    }

    /// Registra una cuenta operativa de la institución: sus órdenes (los
    /// centavos de verificación) mueven el saldo operativo, no el custodio.
    pub fn fijar_cuenta_operativa(&self, clabe: &str) {
        self.sim().cuentas_operativas.insert(clabe.to_owned());
    }

    /// Lo que salió de las cuentas operativas (negativo: centavos liquidados).
    pub fn saldo_operativo(&self) -> Decimal {
        self.sim().saldo_operativo
    }

    /// Consultas de CEP recibidas para una clave de rastreo.
    pub fn llamadas_cep(&self, clave_rastreo: &str) -> u32 {
        self.sim().llamadas_cep.get(clave_rastreo).copied().unwrap_or(0)
    }

    /// El titular que informa el banco receptor en la simulación: el
    /// programado ([`Comportamiento::TitularCep`]) o, si no hay, la regla de
    /// demostración sobre los últimos cuatro dígitos de la cuenta: 9999, un
    /// titular que no es el cliente ([`TITULAR_DEMO_DISTINTO`]); 8888, un
    /// homónimo (el nombre con que se ordenó y otro RFC,
    /// [`RFC_DEMO_HOMONIMO`]); 0000, ninguno (la cuenta no existe); cualquier
    /// otra, el nombre con que se ordenó, sin RFC ni CURP (el centavo no los
    /// envía, así que la simulación no los conoce).
    pub fn titular_demo(reglas: &[Comportamiento], orden: &OrdenPasarela) -> Option<TitularCep> {
        if let Some(titular) = reglas.iter().find_map(|r| match r {
            Comportamiento::TitularCep { nombre, rfc_curp } => {
                Some(TitularCep { nombre: nombre.clone(), rfc_curp: rfc_curp.clone() })
            }
            _ => None,
        }) {
            return Some(titular);
        }
        let nombre = orden.beneficiario_nombre.to_uppercase();
        match cuenta_final(&orden.beneficiario_clabe) {
            Some("0000") => None,
            Some("9999") => Some(TitularCep::solo_nombre(TITULAR_DEMO_DISTINTO)),
            Some("8888") => Some(TitularCep { nombre, rfc_curp: Some(RFC_DEMO_HOMONIMO.to_owned()) }),
            _ => Some(TitularCep::solo_nombre(nombre)),
        }
    }

    /// Máximo de veces que una misma orden se liquidó (1 si todo va bien).
    pub fn max_liquidaciones_por_orden(&self) -> u32 {
        self.sim().liquidaciones.values().copied().max().unwrap_or(0)
    }

    /// Registros aceptados (un reenvío aceptado en otro día cuenta dos veces).
    pub fn ordenes_registradas(&self) -> usize {
        self.sim().ordenes.values().map(Vec::len).sum()
    }

    /// El proveedor pasa a otro día de operación (p. ej. tras el corte).
    pub fn fijar_fecha_operacion(&self, fecha: NaiveDate) {
        self.sim().fecha_operacion_vigente = Some(fecha);
    }

    /// Llamadas a `registrar` recibidas para una clave de rastreo.
    pub fn llamadas_registro(&self, clave_rastreo: &str) -> u32 {
        self.sim().llamadas_registro.get(clave_rastreo).copied().unwrap_or(0)
    }

    /// Registros aceptados de una clave de rastreo (2 o más: pago doble).
    pub fn registros_de(&self, clave_rastreo: &str) -> usize {
        self.sim().ordenes.get(clave_rastreo).map_or(0, Vec::len)
    }

    /// Estado actual de una orden en el proveedor (para pruebas).
    pub fn liquidada(&self, clave_rastreo: &str) -> bool {
        self.sim().liquidaciones.get(clave_rastreo).copied().unwrap_or(0) > 0
    }

    /// Fuerza la cancelación de una orden en proceso.
    pub fn cancelar(&self, clave_rastreo: &str, causa: i16) {
        for o in self.sim().ordenes.get_mut(clave_rastreo).into_iter().flatten() {
            if matches!(o.estado, EstadoSimulado::EnProceso { .. }) {
                o.estado = EstadoSimulado::Cancelada { causa };
            }
        }
    }

    /// Fuerza la liquidación (y opcionalmente la devolución) de una orden.
    pub fn liquidar(&self, clave_rastreo: &str) {
        let mut g = self.sim();
        let s = &mut *g;
        let mut movimientos = Vec::new();
        for o in s.ordenes.get_mut(clave_rastreo).into_iter().flatten() {
            if matches!(o.estado, EstadoSimulado::EnProceso { .. }) {
                o.estado = EstadoSimulado::Liquidada;
                movimientos.push((o.orden.clone(), -o.orden.monto));
                *s.liquidaciones.entry(clave_rastreo.to_owned()).or_default() += 1;
            }
        }
        for (orden, delta) in movimientos {
            s.mover(&orden, delta);
        }
    }

    pub fn devolver(&self, clave_rastreo: &str, causa: i16) {
        let mut g = self.sim();
        let s = &mut *g;
        let mut movimientos = Vec::new();
        for o in s.ordenes.get_mut(clave_rastreo).into_iter().flatten() {
            if matches!(o.estado, EstadoSimulado::Liquidada) {
                o.estado = EstadoSimulado::Devuelta { causa };
                movimientos.push((o.orden.clone(), o.orden.monto));
            }
        }
        for (orden, delta) in movimientos {
            s.mover(&orden, delta);
        }
    }

    fn registrar_sync(&self, orden: &OrdenPasarela) -> Result<Registro, ErrorPasarela> {
        let mut s = self.sim();
        let clave = orden.clave_rastreo.clone();
        let llamada = {
            let n = s.llamadas_registro.entry(clave.clone()).or_default();
            *n += 1;
            *n
        };
        let reglas = s.reglas_de(orden);
        // Una petición que no llega al proveedor no ve ni registra nada.
        if reglas.iter().any(|r| matches!(r, Comportamiento::SinConexionAlRegistrar { veces } if llamada <= *veces)) {
            return Err(ErrorPasarela::NoRecibida("conexión rechazada".into()));
        }
        let fecha = s.fecha_operacion_vigente.unwrap_or_else(|| fecha_operacion_simulada(orden.fecha_solicitud));
        if s.ordenes.get(&clave).is_some_and(|v| v.iter().any(|o| o.fecha_operacion == fecha)) {
            return Ok(Registro::Rechazada { causa: CAUSA_DUPLICADO, motivo: "clave de rastreo duplicada".into() });
        }
        for regla in reglas {
            match regla {
                Comportamiento::RechazarAlRegistrar { causa } => {
                    return Ok(Registro::Rechazada { causa, motivo: "rechazada por el proveedor".into() })
                }
                Comportamiento::TiempoAgotadoAlRegistrar { veces, registra } if llamada <= veces => {
                    if registra && llamada == 1 {
                        Self::alta(&mut s, orden, fecha);
                    }
                    return Err(ErrorPasarela::Tiempo);
                }
                _ => {}
            }
        }
        let id = Self::alta(&mut s, orden, fecha);
        Ok(Registro::Aceptada { id, fecha_operacion: Some(fecha) })
    }

    fn alta(s: &mut Simulacion, orden: &OrdenPasarela, fecha: NaiveDate) -> String {
        s.siguiente_id += 1;
        let id = format!("STP{:010}", s.siguiente_id);
        s.ordenes.entry(orden.clave_rastreo.clone()).or_default().push(OrdenSimulada {
            orden: orden.clone(),
            fecha_operacion: fecha,
            estado: EstadoSimulado::EnProceso { consultas: 0 },
        });
        id
    }

    fn consultar_sync(&self, consulta: &ConsultaOrden) -> Result<EstadoProveedor, ErrorPasarela> {
        let mut guardia = self.sim();
        let s = &mut *guardia;
        let clave = consulta.clave_rastreo.clone();
        let llamada = {
            let n = s.llamadas_consulta.entry(clave.clone()).or_default();
            *n += 1;
            *n
        };
        // La consulta muestra el primer registro de la clave de rastreo entre
        // las fechas candidatas (como un proveedor que consulta por día; sin
        // fechas, cualquiera).
        let candidatas = &consulta.fechas_candidatas;
        let visible = |o: &OrdenSimulada| candidatas.is_empty() || candidatas.contains(&o.fecha_operacion);
        let Some(orden) = s.ordenes.get(&clave).and_then(|v| v.iter().find(|o| visible(o))).map(|o| o.orden.clone())
        else {
            return Ok(EstadoProveedor::NoExiste);
        };
        let reglas = s.reglas_de(&orden);
        let o = s
            .ordenes
            .get_mut(&clave)
            .and_then(|v| v.iter_mut().find(|o| visible(o)))
            .expect("la orden se encontró arriba");
        for regla in &reglas {
            match regla {
                Comportamiento::TiempoAgotadoAlConsultar { veces } if llamada <= *veces => {
                    return Err(ErrorPasarela::Tiempo)
                }
                Comportamiento::OcultarEnConsulta { veces } if llamada <= *veces => {
                    return Ok(EstadoProveedor::NoExiste)
                }
                _ => {}
            }
        }
        let cancelar = reglas.iter().find_map(|r| match r {
            Comportamiento::Cancelar { causa } => Some(*causa),
            _ => None,
        });
        let devolver = reglas.iter().find_map(|r| match r {
            Comportamiento::DevolverTrasLiquidar { causa } => Some(*causa),
            _ => None,
        });
        let (mut movimiento, mut liquidada) = (None, false);
        let siguiente = match (&o.estado, cancelar, devolver) {
            (EstadoSimulado::EnProceso { .. }, Some(causa), _) => EstadoSimulado::Cancelada { causa },
            (EstadoSimulado::EnProceso { consultas }, None, _) if consultas + 1 >= self.consultas_para_liquidar => {
                movimiento = Some(-o.orden.monto);
                liquidada = true;
                EstadoSimulado::Liquidada
            }
            (EstadoSimulado::EnProceso { consultas }, None, _) => {
                EstadoSimulado::EnProceso { consultas: consultas + 1 }
            }
            (EstadoSimulado::Liquidada, _, Some(causa)) => {
                movimiento = Some(o.orden.monto);
                EstadoSimulado::Devuelta { causa }
            }
            (otro, _, _) => otro.clone(),
        };
        o.estado = siguiente;
        let fecha = Some(o.fecha_operacion);
        let estado = o.estado.clone();
        let orden = o.orden.clone();
        if let Some(delta) = movimiento {
            s.mover(&orden, delta);
        }
        if liquidada {
            *s.liquidaciones.entry(clave.clone()).or_default() += 1;
        }
        Ok(match &estado {
            EstadoSimulado::EnProceso { .. } => EstadoProveedor::EnProceso { fecha_operacion: fecha },
            EstadoSimulado::Liquidada => EstadoProveedor::Liquidada { fecha_operacion: fecha },
            EstadoSimulado::Devuelta { causa } => {
                EstadoProveedor::Devuelta { causa: *causa, motivo: "devuelta por el banco receptor".into() }
            }
            EstadoSimulado::Cancelada { causa } => {
                EstadoProveedor::Cancelada { causa: *causa, motivo: "cancelada por el proveedor".into() }
            }
        })
    }
}

impl PasarelaSimulada {
    fn titular_cep_sync(&self, consulta: &ConsultaOrden) -> Result<Option<TitularCep>, ErrorPasarela> {
        let mut guardia = self.sim();
        let s = &mut *guardia;
        let clave = consulta.clave_rastreo.clone();
        let llamada = {
            let n = s.llamadas_cep.entry(clave.clone()).or_default();
            *n += 1;
            *n
        };
        let candidatas = &consulta.fechas_candidatas;
        // El CEP existe solo para una orden liquidada.
        let Some(orden) = s
            .ordenes
            .get(&clave)
            .and_then(|v| {
                v.iter().find(|o| {
                    (candidatas.is_empty() || candidatas.contains(&o.fecha_operacion))
                        && matches!(o.estado, EstadoSimulado::Liquidada)
                })
            })
            .map(|o| o.orden.clone())
        else {
            return Ok(None);
        };
        let reglas = s.reglas_de(&orden);
        if reglas.iter().any(|r| matches!(r, Comportamiento::SinCep { veces } if llamada <= *veces)) {
            return Ok(None);
        }
        Ok(Self::titular_demo(&reglas, &orden))
    }
}

impl Pasarela for PasarelaSimulada {
    fn nombre(&self) -> &'static str {
        "simulada"
    }

    fn titular_cep<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<Option<TitularCep>, ErrorPasarela>> {
        Box::pin(async move { self.titular_cep_sync(consulta) })
    }

    fn registrar<'a>(&'a self, orden: &'a OrdenPasarela) -> Futuro<'a, Result<Registro, ErrorPasarela>> {
        Box::pin(async move { self.registrar_sync(orden) })
    }

    fn consultar<'a>(&'a self, consulta: &'a ConsultaOrden) -> Futuro<'a, Result<EstadoProveedor, ErrorPasarela>> {
        Box::pin(async move { self.consultar_sync(consulta) })
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn orden(clabe: &str, rastreo: &str) -> OrdenPasarela {
        OrdenPasarela {
            clave_rastreo: rastreo.into(),
            fecha_solicitud: NaiveDate::from_ymd_opt(2026, 10, 13).unwrap(),
            monto: Decimal::new(10_000, 2),
            ordenante_nombre: "ANA".into(),
            ordenante_clabe: "646180157000000017".into(),
            ordenante_rfc_curp: None,
            banco_receptor: clabe[..3].into(),
            beneficiario_clabe: clabe.into(),
            beneficiario_nombre: "BETO".into(),
            beneficiario_rfc_curp: None,
            concepto: "PAGO".into(),
            referencia_numerica: 1,
        }
    }

    fn consulta(rastreo: &str) -> ConsultaOrden {
        ConsultaOrden { clave_rastreo: rastreo.into(), id_proveedor: None, fechas_candidatas: vec![] }
    }

    #[tokio::test]
    async fn ciclo_normal_y_reenvio_rechazado_por_duplicado() {
        let p = PasarelaSimulada::new(2);
        p.fijar_saldo_custodio(Decimal::new(1_000, 0));
        let o = orden("012180001234567899", "SC1");
        assert!(matches!(p.registrar(&o).await.unwrap(), Registro::Aceptada { .. }));
        // Como STP: un reenvío con la misma clave de rastreo es "duplicado".
        assert_eq!(
            p.registrar(&o).await.unwrap(),
            Registro::Rechazada { causa: CAUSA_DUPLICADO, motivo: "clave de rastreo duplicada".into() }
        );
        assert!(matches!(p.consultar(&consulta("SC1")).await.unwrap(), EstadoProveedor::EnProceso { .. }));
        assert!(matches!(p.consultar(&consulta("SC1")).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        assert!(matches!(p.consultar(&consulta("SC1")).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        assert_eq!(p.saldo_custodio(), Decimal::new(900, 0));
        assert_eq!(p.max_liquidaciones_por_orden(), 1);
        assert_eq!(p.consultar(&consulta("NADA")).await.unwrap(), EstadoProveedor::NoExiste);
    }

    #[tokio::test]
    async fn tiempo_agotado_ambiguo_y_consulta_atrasada() {
        let p = PasarelaSimulada::new(1);
        let o = orden("012180001234567899", "SC2");
        p.programar(&o.beneficiario_clabe, Comportamiento::TiempoAgotadoAlRegistrar { veces: 1, registra: true });
        assert_eq!(p.registrar(&o).await, Err(ErrorPasarela::Tiempo));
        // La orden sí quedó registrada.
        assert!(matches!(p.consultar(&consulta("SC2")).await.unwrap(), EstadoProveedor::Liquidada { .. }));

        let o = orden("002010077777777771", "SC3");
        p.programar(&o.beneficiario_clabe, Comportamiento::OcultarEnConsulta { veces: 2 });
        p.registrar(&o).await.unwrap();
        assert_eq!(p.consultar(&consulta("SC3")).await.unwrap(), EstadoProveedor::NoExiste);
    }

    /// El riesgo que el despachador debe evitar: tras el cambio de día de
    /// operación, el proveedor acepta otra vez la misma clave de rastreo.
    #[tokio::test]
    async fn reenvio_en_otro_dia_de_operacion_se_acepta() {
        let p = PasarelaSimulada::new(5);
        let o = orden("012180001234567899", "SC4");
        assert!(matches!(p.registrar(&o).await.unwrap(), Registro::Aceptada { .. }));
        assert_eq!(
            p.registrar(&o).await.unwrap(),
            Registro::Rechazada { causa: CAUSA_DUPLICADO, motivo: "clave de rastreo duplicada".into() }
        );
        p.fijar_fecha_operacion(fecha_operacion_simulada(o.fecha_solicitud) + Days::new(1));
        assert!(matches!(p.registrar(&o).await.unwrap(), Registro::Aceptada { .. }));
        assert_eq!(p.ordenes_registradas(), 2);
        p.liquidar("SC4");
        assert_eq!(p.max_liquidaciones_por_orden(), 2, "pago doble");
    }

    /// El centavo de una verificación: sale de la cuenta operativa (no del
    /// custodio) y el CEP da el titular según la regla de demostración.
    #[tokio::test]
    async fn centavo_de_verificacion_y_titular_del_cep() {
        let p = PasarelaSimulada::new(1);
        p.fijar_saldo_custodio(Decimal::new(1_000, 0));
        p.fijar_cuenta_operativa("646180110400000007");
        let centavo = |clabe: &str, rastreo: &str| OrdenPasarela {
            monto: Decimal::new(1, 2),
            ordenante_clabe: "646180110400000007".into(),
            beneficiario_nombre: "Ana Prueba".into(),
            ..orden(clabe, rastreo)
        };
        // Cualquier cuenta: el titular es el nombre con que se ordenó.
        let o = centavo("012180001234567899", "SCV1");
        p.registrar(&o).await.unwrap();
        assert_eq!(p.titular_cep(&consulta("SCV1")).await.unwrap(), None, "sin liquidar no hay CEP");
        assert!(matches!(p.consultar(&consulta("SCV1")).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        assert_eq!(p.titular_cep(&consulta("SCV1")).await.unwrap(), Some(TitularCep::solo_nombre("ANA PRUEBA")));
        assert_eq!(p.saldo_custodio(), Decimal::new(1_000, 0), "el custodio no cambia");
        assert_eq!(p.saldo_operativo(), Decimal::new(-1, 2));

        // 9999: otro titular.
        let o = centavo("012180000000099990", "SCV2");
        p.registrar(&o).await.unwrap();
        p.consultar(&consulta("SCV2")).await.unwrap();
        assert_eq!(
            p.titular_cep(&consulta("SCV2")).await.unwrap(),
            Some(TitularCep::solo_nombre(TITULAR_DEMO_DISTINTO))
        );

        // 8888: un homónimo, con el nombre del cliente y otro RFC.
        let o = centavo("012180000000088888", "SCV5");
        p.registrar(&o).await.unwrap();
        p.consultar(&consulta("SCV5")).await.unwrap();
        assert_eq!(
            p.titular_cep(&consulta("SCV5")).await.unwrap(),
            Some(TitularCep { nombre: "ANA PRUEBA".into(), rfc_curp: Some(RFC_DEMO_HOMONIMO.into()) })
        );

        // 0000: la cuenta no existe; el banco devuelve el centavo y no hay titular.
        let o = centavo("012180000000000002", "SCV3");
        p.registrar(&o).await.unwrap();
        assert!(matches!(p.consultar(&consulta("SCV3")).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        assert_eq!(p.titular_cep(&consulta("SCV3")).await.unwrap(), None);
        assert!(matches!(p.consultar(&consulta("SCV3")).await.unwrap(), EstadoProveedor::Devuelta { causa: 1, .. }));
        assert_eq!(p.saldo_operativo(), Decimal::new(-3, 2), "el centavo devuelto regresa");

        // Lo programado manda, y el CEP puede tardar.
        let o = centavo("002010077777777771", "SCV4");
        p.programar(
            &o.beneficiario_clabe,
            Comportamiento::TitularCep { nombre: "JUAN PEREZ".into(), rfc_curp: Some("PEXJ800101AB1".into()) },
        );
        p.programar(&o.beneficiario_clabe, Comportamiento::SinCep { veces: 1 });
        p.registrar(&o).await.unwrap();
        p.consultar(&consulta("SCV4")).await.unwrap();
        assert_eq!(p.titular_cep(&consulta("SCV4")).await.unwrap(), None);
        assert_eq!(
            p.titular_cep(&consulta("SCV4")).await.unwrap(),
            Some(TitularCep { nombre: "JUAN PEREZ".into(), rfc_curp: Some("PEXJ800101AB1".into()) })
        );
        assert_eq!(p.llamadas_cep("SCV4"), 2);

        // Un retiro (del custodio) a una cuenta 0000 no sigue la regla del centavo.
        let o = orden("012180000000000002", "SC9");
        p.registrar(&o).await.unwrap();
        assert!(matches!(p.consultar(&consulta("SC9")).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        assert!(matches!(p.consultar(&consulta("SC9")).await.unwrap(), EstadoProveedor::Liquidada { .. }));
        assert_eq!(p.saldo_custodio(), Decimal::new(900, 0));
    }

    #[tokio::test]
    async fn sin_participante_liquidador_nada_sale() {
        let p = PasarelaNoConfigurada;
        assert!(!p.operativa());
        assert!(PasarelaSimulada::default().operativa());
        let o = orden("012180001234567899", "SC1");
        assert!(matches!(p.registrar(&o).await, Err(ErrorPasarela::NoRecibida(_))));
        assert!(matches!(p.consultar(&consulta("SC1")).await, Err(ErrorPasarela::NoRecibida(_))));
        assert_eq!(p.titular_cep(&consulta("SC1")).await.unwrap(), None);
    }

    #[test]
    fn fin_de_semana_pasa_al_lunes() {
        let sabado = NaiveDate::from_ymd_opt(2026, 10, 17).unwrap();
        assert_eq!(fecha_operacion_simulada(sabado), NaiveDate::from_ymd_opt(2026, 10, 19).unwrap());
    }
}
