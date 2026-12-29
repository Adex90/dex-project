//! Perfil de inversionista (roadmap 19, migración 0029): la evaluación de la
//! razonabilidad que piden las disposiciones de la CNBV a quien presta
//! servicios de inversión.
//!
//! - **Las preguntas.** Cinco, con cuatro opciones cada una, de la más prudente
//!   a la más dispuesta al riesgo: el plazo (`horizon`), el objetivo
//!   (`objective`), cuánto podría necesitar en un año (`liquidity`), la
//!   experiencia en mercados (`experience`) y qué haría si su portafolio cayera
//!   20% en un mes (`drawdown`). El contrato las nombra en inglés; la base de
//!   datos guarda sus códigos en español.
//! - **La metodología `SC-PERFIL-v1`.** Cada respuesta vale su posición (0 a 3)
//!   y el puntaje es la suma (0 a 15): de 0 a 5, CONSERVADOR; de 6 a 10,
//!   MODERADO; de 11 a 15, CRECIMIENTO. Dos topes mandan sobre el puntaje: el
//!   dinero de menos de un año, o completo dentro del año, es CONSERVADOR; sin
//!   experiencia, o vendiendo todo tras la caída, a lo más MODERADO. La base de
//!   datos lo calcula al guardar (y un CHECK lo ata a las respuestas); aquí se
//!   calcula igual ([`evaluar`]) y lo que guardó la base de datos se compara:
//!   una diferencia es una falla de integridad.
//! - **Guardar** ([`responder`], `POST /api/v1/kyc/investor-profile`): solo un
//!   cliente con identidad verificada, como una versión nueva, inmutable y
//!   encadenada por hash, con su sesión, su IP y su dispositivo. Responder lo
//!   mismo que la versión vigente no crea otra: 200 con la vista. La base de
//!   datos deja PERFIL_INVERSIONISTA_ACTUALIZADO en la bitácora de seguridad (y
//!   en el centro de notificaciones).
//! - **Leer** ([`consultar`], `GET`): la vigente, el historial, la cadena
//!   recalculada aquí desde el génesis (`chain_verified`) y, por clase de
//!   activo, lo que el perfil admite ([`idoneidad`]). Cada versión trae todo lo
//!   que entra en su hash, para que el navegador también lo compruebe.
//!
//! Un cliente con la cuenta congelada responde como cualquiera: el perfil no
//! mueve dinero, y negarlo delataría el congelamiento. Lee con su rol y RLS;
//! escribe sc_kyc.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::beneficiarios::Autor;
use crate::{
    db::{self, Rol},
    error::{AppError, AppResult},
    ledger::hash::{sha256_hex, GENESIS},
};

/// La metodología vigente (`kyc.perfiles_inversionista.metodologia`).
pub const METODOLOGIA: &str = "SC-PERFIL-v1";
/// El puntaje más alto: cinco respuestas de 3 puntos.
pub const PUNTAJE_MAXIMO: i16 = 15;
/// Versiones del historial que devuelve la lectura (la cadena se comprueba completa).
pub const HISTORIAL_MAXIMO: usize = 100;

// -----------------------------------------------------------------------------
// Las preguntas
// -----------------------------------------------------------------------------

/// Una pregunta: sus opciones de la más prudente a la más dispuesta, con el
/// código del contrato (inglés) y el de la base de datos (`kyc.opciones_perfil`).
macro_rules! pregunta {
    ($(#[$doc:meta])* $nombre:ident, $clave:literal, [$(($variante:ident, $ingles:literal, $bd:literal)),+ $(,)?]) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum $nombre {
            $(#[serde(rename = $ingles)] $variante),+
        }

        impl $nombre {
            /// Las opciones, en orden: la posición es lo que vale.
            pub const TODAS: &'static [$nombre] = &[$($nombre::$variante),+];
            /// La clave de la respuesta en `respuestas` (JSONB).
            pub const CLAVE: &'static str = $clave;

            pub const fn codigo_bd(self) -> &'static str {
                match self {
                    $($nombre::$variante => $bd),+
                }
            }

            pub fn desde_bd(codigo: &str) -> Option<Self> {
                match codigo {
                    $($bd => Some($nombre::$variante),)+
                    _ => None,
                }
            }

            /// De 0 (la más prudente) a 3.
            pub fn puntos(self) -> i16 {
                Self::TODAS.iter().position(|o| *o == self).map_or(0, |p| p as i16)
            }
        }
    };
}

pregunta!(
    /// ¿En cuánto tiempo necesitará la mayor parte de este dinero?
    Horizonte, "horizonte", [
        (MenosDe1, "LESS_THAN_1_YEAR", "MENOS_DE_1"),
        (De1A3, "ONE_TO_THREE_YEARS", "DE_1_A_3"),
        (De3A5, "THREE_TO_FIVE_YEARS", "DE_3_A_5"),
        (MasDe5, "MORE_THAN_FIVE_YEARS", "MAS_DE_5"),
    ]
);
pregunta!(
    /// ¿Qué busca, sobre todo?
    Objetivo, "objetivo", [
        (Preservar, "PRESERVE_CAPITAL", "PRESERVAR"),
        (Ingresos, "INCOME", "INGRESOS"),
        (Equilibrio, "BALANCED", "EQUILIBRIO"),
        (Crecimiento, "GROWTH", "CRECIMIENTO"),
    ]
);
pregunta!(
    /// ¿Cuánto de lo que invierte podría necesitar en los próximos 12 meses?
    Liquidez, "liquidez", [
        (Todo, "ALL", "TODO"),
        (MasDeLaMitad, "MORE_THAN_HALF", "MAS_DE_LA_MITAD"),
        (MenosDeLaMitad, "LESS_THAN_HALF", "MENOS_DE_LA_MITAD"),
        (Nada, "NONE", "NADA"),
    ]
);
pregunta!(
    /// ¿Cuánta experiencia tiene invirtiendo en mercados?
    Experiencia, "experiencia", [
        (Ninguna, "NONE", "NINGUNA"),
        (Basica, "BASIC", "BASICA"),
        (Intermedia, "INTERMEDIATE", "INTERMEDIA"),
        (Avanzada, "ADVANCED", "AVANZADA"),
    ]
);
pregunta!(
    /// Si su portafolio cayera 20% en un mes, ¿qué haría?
    Tolerancia, "tolerancia", [
        (VenderTodo, "SELL_ALL", "VENDER_TODO"),
        (VenderParte, "SELL_SOME", "VENDER_PARTE"),
        (Mantener, "HOLD", "MANTENER"),
        (ComprarMas, "BUY_MORE", "COMPRAR_MAS"),
    ]
);

/// `POST /api/v1/kyc/investor-profile` (`InvestorProfileAnswers`): las cinco
/// respuestas, todas obligatorias.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Respuestas {
    pub horizon: Horizonte,
    pub objective: Objetivo,
    pub liquidity: Liquidez,
    pub experience: Experiencia,
    pub drawdown: Tolerancia,
}

impl Respuestas {
    /// Como las guarda la base de datos.
    fn a_bd(self) -> serde_json::Value {
        json!({
            Horizonte::CLAVE: self.horizon.codigo_bd(),
            Objetivo::CLAVE: self.objective.codigo_bd(),
            Liquidez::CLAVE: self.liquidity.codigo_bd(),
            Experiencia::CLAVE: self.experience.codigo_bd(),
            Tolerancia::CLAVE: self.drawdown.codigo_bd(),
        })
    }
}

/// El perfil que resulta.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub enum PerfilRiesgo {
    #[serde(rename = "CONSERVATIVE")]
    Conservador,
    #[serde(rename = "MODERATE")]
    Moderado,
    #[serde(rename = "GROWTH")]
    Crecimiento,
}

impl PerfilRiesgo {
    pub const fn codigo_bd(self) -> &'static str {
        match self {
            PerfilRiesgo::Conservador => "CONSERVADOR",
            PerfilRiesgo::Moderado => "MODERADO",
            PerfilRiesgo::Crecimiento => "CRECIMIENTO",
        }
    }

    pub fn desde_bd(codigo: &str) -> Option<Self> {
        match codigo {
            "CONSERVADOR" => Some(PerfilRiesgo::Conservador),
            "MODERADO" => Some(PerfilRiesgo::Moderado),
            "CRECIMIENTO" => Some(PerfilRiesgo::Crecimiento),
            _ => None,
        }
    }
}

/// `SC-PERFIL-v1`: el puntaje y el perfil (como `kyc.puntaje_perfil` y
/// `kyc.nivel_perfil` de la migración 0029).
pub fn evaluar(r: &Respuestas) -> (i16, PerfilRiesgo) {
    let puntaje =
        r.horizon.puntos() + r.objective.puntos() + r.liquidity.puntos() + r.experience.puntos() + r.drawdown.puntos();
    let perfil = if r.horizon == Horizonte::MenosDe1 || r.liquidity == Liquidez::Todo || puntaje <= 5 {
        PerfilRiesgo::Conservador
    } else if puntaje <= 10 || r.experience == Experiencia::Ninguna || r.drawdown == Tolerancia::VenderTodo {
        PerfilRiesgo::Moderado
    } else {
        PerfilRiesgo::Crecimiento
    };
    (puntaje, perfil)
}

// -----------------------------------------------------------------------------
// Lo que el perfil admite de cada clase de activo
// -----------------------------------------------------------------------------

/// Qué tanto conviene una clase de activo a un perfil.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Idoneidad {
    /// Puede ser el centro de su portafolio.
    #[serde(rename = "SUITABLE")]
    Adecuada,
    /// Una parte pequeña de su portafolio.
    #[serde(rename = "LIMITED")]
    Limitada,
    /// No corresponde a su perfil.
    #[serde(rename = "NOT_SUITABLE")]
    NoAdecuada,
}

/// Las clases que se evalúan: las de `mercado.activos` y la inversión a plazo
/// fijo de la SOFOM (sin ticker: no se compra en el mercado y no admite retiro
/// anticipado).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ClaseActivo {
    #[serde(rename = "FIXED_INCOME")]
    RentaFija,
    #[serde(rename = "FIXED_TERM")]
    PlazoFijo,
    #[serde(rename = "COMMODITIES")]
    MateriasPrimas,
    #[serde(rename = "FUNDS")]
    Fondos,
    #[serde(rename = "EQUITIES")]
    RentaVariable,
}

impl ClaseActivo {
    /// En orden de riesgo, de menor a mayor.
    pub const TODAS: [ClaseActivo; 5] = [
        ClaseActivo::RentaFija,
        ClaseActivo::PlazoFijo,
        ClaseActivo::MateriasPrimas,
        ClaseActivo::Fondos,
        ClaseActivo::RentaVariable,
    ];

    /// `mercado.activos.clase`; `None` para el plazo fijo.
    pub const fn clase_bd(self) -> Option<&'static str> {
        match self {
            ClaseActivo::RentaFija => Some("RENTA_FIJA"),
            ClaseActivo::PlazoFijo => None,
            ClaseActivo::MateriasPrimas => Some("MATERIA_PRIMA"),
            ClaseActivo::Fondos => Some("FONDO"),
            ClaseActivo::RentaVariable => Some("RENTA_VARIABLE"),
        }
    }
}

/// `SC-PERFIL-v1`: la renta fija gubernamental conviene a todos; el plazo fijo
/// (sin retiro anticipado), las materias primas y los fondos, a un perfil
/// conservador solo en parte; la renta variable no le corresponde, y a uno
/// moderado solo en parte.
pub fn idoneidad(perfil: PerfilRiesgo, clase: ClaseActivo) -> Idoneidad {
    use ClaseActivo::*;
    use Idoneidad::*;
    use PerfilRiesgo::*;
    match (clase, perfil) {
        (RentaFija, _) => Adecuada,
        (PlazoFijo | MateriasPrimas | Fondos, Conservador) => Limitada,
        (PlazoFijo | MateriasPrimas | Fondos, _) => Adecuada,
        (RentaVariable, Conservador) => NoAdecuada,
        (RentaVariable, Moderado) => Limitada,
        (RentaVariable, Crecimiento) => Adecuada,
    }
}

/// Una clase de activo, cuánto conviene al perfil vigente y los activos que la
/// forman hoy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Guia {
    pub asset_class: ClaseActivo,
    pub suitability: Idoneidad,
    pub tickers: Vec<String>,
}

// -----------------------------------------------------------------------------
// Payload canónico (el mismo que kyc.payload_perfil)
// -----------------------------------------------------------------------------

/// Una versión como se lee de la base de datos (la IP con `host()`).
#[derive(Debug, Clone, FromRow)]
struct Fila {
    cliente_id: Uuid,
    version: i32,
    horizonte: String,
    objetivo: String,
    liquidez: String,
    experiencia: String,
    tolerancia: String,
    puntaje: i16,
    perfil_riesgo: String,
    metodologia: String,
    sesion_id: Option<Uuid>,
    ip: Option<String>,
    dispositivo: Option<String>,
    creado_en: DateTime<Utc>,
    hash_anterior: String,
    hash: String,
}

fn campo(p: &mut String, valor: Option<&str>) {
    if !p.is_empty() {
        p.push('|');
    }
    match valor {
        None => p.push('~'),
        Some(v) => {
            p.push_str(&v.len().to_string());
            p.push(':');
            p.push_str(v);
        }
    }
}

/// `SC-PERFIL-v1` (ver la migración 0029).
fn payload(f: &Fila) -> String {
    let mut p = String::new();
    campo(&mut p, Some(METODOLOGIA));
    campo(&mut p, Some(&f.cliente_id.to_string()));
    campo(&mut p, Some(&f.version.to_string()));
    campo(&mut p, Some(&f.creado_en.timestamp_micros().to_string()));
    campo(&mut p, Some(&f.horizonte));
    campo(&mut p, Some(&f.objetivo));
    campo(&mut p, Some(&f.liquidez));
    campo(&mut p, Some(&f.experiencia));
    campo(&mut p, Some(&f.tolerancia));
    campo(&mut p, Some(&f.puntaje.to_string()));
    campo(&mut p, Some(&f.perfil_riesgo));
    campo(&mut p, Some(&f.metodologia));
    campo(&mut p, f.sesion_id.map(|s| s.to_string()).as_deref());
    campo(&mut p, f.ip.as_deref());
    campo(&mut p, f.dispositivo.as_deref());
    campo(&mut p, Some(&f.hash_anterior));
    p
}

/// Recalcula cada hash y cada enlace de la cadena, desde el génesis.
fn cadena_verificada(filas: &[Fila]) -> bool {
    let mut anterior = GENESIS.to_owned();
    for (i, f) in filas.iter().enumerate() {
        if usize::try_from(f.version).ok() != Some(i + 1)
            || f.hash_anterior != anterior
            || sha256_hex(payload(f).as_bytes()) != f.hash
        {
            return false;
        }
        anterior = f.hash.clone();
    }
    true
}

// -----------------------------------------------------------------------------
// Lectura
// -----------------------------------------------------------------------------

/// Una versión del perfil (`InvestorProfileVersion`), con todo lo que entra en
/// su hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Version {
    pub version: i32,
    pub answers: Respuestas,
    pub score: i16,
    pub risk_profile: PerfilRiesgo,
    pub methodology: String,
    pub created_at: DateTime<Utc>,
    /// `created_at` en microsegundos desde 1970, exacto: el valor del payload.
    pub created_at_micros: String,
    /// La sesión, la IP y el dispositivo de quien respondió.
    pub session_id: Option<Uuid>,
    pub ip: Option<String>,
    pub device: Option<String>,
    pub previous_hash: String,
    pub hash: String,
}

/// `GET /api/v1/kyc/investor-profile` (`InvestorProfile`).
#[derive(Debug, Clone, Serialize)]
pub struct VistaPerfil {
    /// Entra en el payload de cada versión.
    pub client_id: Uuid,
    pub methodology: &'static str,
    pub max_score: i16,
    /// El cliente puede responder (identidad verificada).
    pub can_submit: bool,
    /// La vigente; `None` si nunca respondió.
    pub current: Option<Version>,
    /// Las versiones, la más reciente primero (hasta [`HISTORIAL_MAXIMO`]).
    pub history: Vec<Version>,
    /// Cuántas versiones hay en total.
    pub versions: i32,
    /// Cada versión cuadra con su hash y con la anterior (recalculado aquí).
    pub chain_verified: bool,
    /// Lo que el perfil vigente admite de cada clase; vacía sin perfil.
    pub guidance: Vec<Guia>,
}

fn a_version(f: &Fila) -> AppResult<Version> {
    let corrupta = || AppError::Integridad(format!("la versión {} del perfil tiene códigos desconocidos", f.version));
    let answers = Respuestas {
        horizon: Horizonte::desde_bd(&f.horizonte).ok_or_else(corrupta)?,
        objective: Objetivo::desde_bd(&f.objetivo).ok_or_else(corrupta)?,
        liquidity: Liquidez::desde_bd(&f.liquidez).ok_or_else(corrupta)?,
        experience: Experiencia::desde_bd(&f.experiencia).ok_or_else(corrupta)?,
        drawdown: Tolerancia::desde_bd(&f.tolerancia).ok_or_else(corrupta)?,
    };
    let risk_profile = PerfilRiesgo::desde_bd(&f.perfil_riesgo).ok_or_else(corrupta)?;
    if evaluar(&answers) != (f.puntaje, risk_profile) {
        tracing::error!(cliente_id = %f.cliente_id, version = f.version, "FALLA DE INTEGRIDAD: el perfil no es el de sus respuestas");
        return Err(AppError::Integridad(format!("la versión {} del perfil no es la de sus respuestas", f.version)));
    }
    Ok(Version {
        version: f.version,
        answers,
        score: f.puntaje,
        risk_profile,
        methodology: f.metodologia.clone(),
        created_at: f.creado_en,
        created_at_micros: f.creado_en.timestamp_micros().to_string(),
        session_id: f.sesion_id,
        ip: f.ip.clone(),
        device: f.dispositivo.clone(),
        previous_hash: f.hash_anterior.clone(),
        hash: f.hash.clone(),
    })
}

const VERSIONES: &str = "SELECT cliente_id, version, respuestas ->> 'horizonte' AS horizonte, \
            respuestas ->> 'objetivo' AS objetivo, respuestas ->> 'liquidez' AS liquidez, \
            respuestas ->> 'experiencia' AS experiencia, respuestas ->> 'tolerancia' AS tolerancia, puntaje, \
            perfil_riesgo, metodologia, sesion_id, host(ip) AS ip, dispositivo, creado_en, hash_anterior, hash \
       FROM kyc.perfiles_inversionista WHERE cliente_id = $1 ORDER BY version";

/// El perfil del cliente: la vigente, el historial, la cadena comprobada y la
/// guía por clase de activo, de una sola foto.
pub async fn consultar(pool: &PgPool, cliente_id: Uuid) -> AppResult<VistaPerfil> {
    let mut tx = db::begin_lectura_instantanea_cliente(pool, cliente_id).await?;
    let estatus: Option<String> = sqlx::query_scalar("SELECT estatus_kyc FROM kyc.clientes WHERE id = $1")
        .bind(cliente_id)
        .fetch_optional(&mut *tx)
        .await?;
    let filas: Vec<Fila> = sqlx::query_as(VERSIONES).bind(cliente_id).fetch_all(&mut *tx).await?;
    let activos: Vec<(String, String)> =
        sqlx::query_as("SELECT clase, ticker FROM mercado.activos WHERE operable ORDER BY ticker")
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;

    let chain_verified = cadena_verificada(&filas);
    if !chain_verified {
        tracing::error!(%cliente_id, "FALLA DE INTEGRIDAD: la cadena del perfil de inversionista no cuadra");
    }
    let versiones = filas.iter().map(a_version).collect::<AppResult<Vec<_>>>()?;
    let current = versiones.last().cloned();
    let guidance = current
        .as_ref()
        .map(|v| {
            ClaseActivo::TODAS
                .iter()
                .filter_map(|&clase| {
                    let tickers: Vec<String> = match clase.clase_bd() {
                        Some(bd) => activos.iter().filter(|(c, _)| c == bd).map(|(_, t)| t.clone()).collect(),
                        None => Vec::new(),
                    };
                    // Una clase del mercado sin activos operables no se muestra.
                    (clase.clase_bd().is_none() || !tickers.is_empty()).then(|| Guia {
                        asset_class: clase,
                        suitability: idoneidad(v.risk_profile, clase),
                        tickers,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(VistaPerfil {
        client_id: cliente_id,
        methodology: METODOLOGIA,
        max_score: PUNTAJE_MAXIMO,
        can_submit: estatus.as_deref() == Some("VERIFICADO"),
        versions: versiones.last().map_or(0, |v| v.version),
        history: versiones.iter().rev().take(HISTORIAL_MAXIMO).cloned().collect(),
        current,
        chain_verified,
        guidance,
    })
}

// -----------------------------------------------------------------------------
// Escritura
// -----------------------------------------------------------------------------

/// Lo que pasó al responder.
pub struct Respuesta {
    /// Se guardó una versión nueva (201); `false`: eran las mismas respuestas (200).
    pub nueva: bool,
    pub vista: VistaPerfil,
}

/// Guarda las respuestas como una versión nueva del perfil. Si son las de la
/// versión vigente no guarda nada.
pub async fn responder(
    pool: &PgPool,
    cliente_id: Uuid,
    respuestas: &Respuestas,
    autor: &Autor<'_>,
) -> AppResult<Respuesta> {
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    let estatus: String = sqlx::query_scalar("SELECT estatus_kyc FROM kyc.clientes WHERE id = $1")
        .bind(cliente_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NoAutenticado)?;
    if estatus != "VERIFICADO" {
        return Err(AppError::negocio(
            "KYC_NO_VERIFICADO",
            "verifica tu identidad (KYC) para responder el perfil de inversionista",
        ));
    }
    let vigentes: Vec<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!("{VERSIONES} DESC LIMIT 1")))
        .bind(cliente_id)
        .fetch_all(&mut *tx)
        .await?;
    if let Some(vigente) = vigentes.first() {
        if a_version(vigente)?.answers == *respuestas {
            tx.rollback().await?;
            return Ok(Respuesta { nueva: false, vista: consultar(pool, cliente_id).await? });
        }
    }
    let guardada: Result<(i32, i16, String), AppError> = sqlx::query_as(
        "INSERT INTO kyc.perfiles_inversionista (id, cliente_id, respuestas, sesion_id, ip, dispositivo) \
         VALUES ($1, $2, $3, $4, $5::inet, $6) RETURNING version, puntaje, perfil_riesgo",
    )
    .bind(Uuid::new_v4())
    .bind(cliente_id)
    .bind(respuestas.a_bd())
    .bind(autor.sesion_id)
    .bind(autor.ip.map(|i| i.to_string()))
    .bind(autor.dispositivo)
    .fetch_one(&mut *tx)
    .await
    .map_err(AppError::from);
    let (version, puntaje, perfil) = match guardada {
        Ok(fila) => fila,
        // Otra sesión guardó estas mismas respuestas un instante antes: ya son la vigente.
        Err(e) if e.codigo() == "PERFIL_SIN_CAMBIOS" => {
            return Ok(Respuesta { nueva: false, vista: consultar(pool, cliente_id).await? });
        }
        Err(e) => return Err(e),
    };
    let (esperado, nivel) = evaluar(respuestas);
    if (puntaje, perfil.as_str()) != (esperado, nivel.codigo_bd()) {
        tracing::error!(%cliente_id, version, puntaje, %perfil, "FALLA DE INTEGRIDAD: la base de datos calculó otro perfil");
        return Err(AppError::Integridad(format!(
            "la base de datos calculó {perfil} ({puntaje}) para la versión {version}"
        )));
    }
    tx.commit().await?;
    tracing::info!(target: "kyc", %cliente_id, version, puntaje, %perfil, "perfil de inversionista actualizado");
    Ok(Respuesta { nueva: true, vista: consultar(pool, cliente_id).await? })
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn todas() -> Vec<Respuestas> {
        let mut todas = Vec::with_capacity(1024);
        for &horizon in Horizonte::TODAS {
            for &objective in Objetivo::TODAS {
                for &liquidity in Liquidez::TODAS {
                    for &experience in Experiencia::TODAS {
                        for &drawdown in Tolerancia::TODAS {
                            todas.push(Respuestas { horizon, objective, liquidity, experience, drawdown });
                        }
                    }
                }
            }
        }
        todas
    }

    fn r(h: Horizonte, o: Objetivo, l: Liquidez, e: Experiencia, t: Tolerancia) -> Respuestas {
        Respuestas { horizon: h, objective: o, liquidity: l, experience: e, drawdown: t }
    }

    #[test]
    fn el_contrato_en_ingles_y_la_base_de_datos_en_espanol() {
        let v: Respuestas = serde_json::from_value(json!({
            "horizon": "THREE_TO_FIVE_YEARS", "objective": "BALANCED", "liquidity": "LESS_THAN_HALF",
            "experience": "BASIC", "drawdown": "SELL_SOME"
        }))
        .unwrap();
        assert_eq!(
            v.a_bd(),
            json!({"horizonte": "DE_3_A_5", "objetivo": "EQUILIBRIO", "liquidez": "MENOS_DE_LA_MITAD",
                   "experiencia": "BASICA", "tolerancia": "VENDER_PARTE"})
        );
        assert_eq!(serde_json::to_value(v).unwrap()["drawdown"], "SELL_SOME");
        assert_eq!(serde_json::to_value(PerfilRiesgo::Crecimiento).unwrap(), "GROWTH");
        // Cada código de la base de datos vuelve a su opción.
        for &h in Horizonte::TODAS {
            assert_eq!(Horizonte::desde_bd(h.codigo_bd()), Some(h));
        }
        for &t in Tolerancia::TODAS {
            assert_eq!(Tolerancia::desde_bd(t.codigo_bd()), Some(t));
        }
        assert_eq!(Liquidez::desde_bd("NONE"), None, "el código en inglés no es el de la base de datos");
    }

    #[test]
    fn faltan_respuestas_o_sobran_campos_o_la_opcion_no_existe() {
        let base = json!({
            "horizon": "MORE_THAN_FIVE_YEARS", "objective": "GROWTH", "liquidity": "NONE",
            "experience": "ADVANCED", "drawdown": "BUY_MORE"
        });
        assert!(serde_json::from_value::<Respuestas>(base.clone()).is_ok());
        let mut falta = base.clone();
        falta.as_object_mut().unwrap().remove("drawdown");
        assert!(serde_json::from_value::<Respuestas>(falta).is_err());
        let mut sobra = base.clone();
        sobra["score"] = json!(15);
        assert!(serde_json::from_value::<Respuestas>(sobra).is_err(), "el puntaje no lo elige el cliente");
        let mut mala = base.clone();
        mala["horizon"] = json!("MAS_DE_5");
        assert!(serde_json::from_value::<Respuestas>(mala).is_err(), "el código de la base de datos no entra");
        let mut nula = base;
        nula["liquidity"] = json!(null);
        assert!(serde_json::from_value::<Respuestas>(nula).is_err());
    }

    #[test]
    fn el_puntaje_y_los_cortes() {
        use Experiencia as E;
        use Horizonte as H;
        use Liquidez as L;
        use Objetivo as O;
        use Tolerancia as T;
        assert_eq!(
            evaluar(&r(H::MenosDe1, O::Preservar, L::Todo, E::Ninguna, T::VenderTodo)),
            (0, PerfilRiesgo::Conservador)
        );
        assert_eq!(
            evaluar(&r(H::MasDe5, O::Crecimiento, L::Nada, E::Avanzada, T::ComprarMas)),
            (15, PerfilRiesgo::Crecimiento)
        );
        assert_eq!(
            evaluar(&r(H::De1A3, O::Ingresos, L::MasDeLaMitad, E::Basica, T::VenderParte)),
            (5, PerfilRiesgo::Conservador)
        );
        assert_eq!(
            evaluar(&r(H::De3A5, O::Ingresos, L::MasDeLaMitad, E::Basica, T::VenderParte)),
            (6, PerfilRiesgo::Moderado)
        );
        assert_eq!(
            evaluar(&r(H::De3A5, O::Equilibrio, L::MenosDeLaMitad, E::Intermedia, T::Mantener)),
            (10, PerfilRiesgo::Moderado)
        );
        assert_eq!(
            evaluar(&r(H::MasDe5, O::Equilibrio, L::MenosDeLaMitad, E::Intermedia, T::Mantener)),
            (11, PerfilRiesgo::Crecimiento)
        );
        // Los topes.
        assert_eq!(
            evaluar(&r(H::MenosDe1, O::Crecimiento, L::Nada, E::Avanzada, T::ComprarMas)),
            (12, PerfilRiesgo::Conservador)
        );
        assert_eq!(
            evaluar(&r(H::MasDe5, O::Crecimiento, L::Todo, E::Avanzada, T::ComprarMas)).1,
            PerfilRiesgo::Conservador
        );
        assert_eq!(
            evaluar(&r(H::MasDe5, O::Crecimiento, L::Nada, E::Ninguna, T::ComprarMas)).1,
            PerfilRiesgo::Moderado
        );
        assert_eq!(
            evaluar(&r(H::MasDe5, O::Crecimiento, L::Nada, E::Avanzada, T::VenderTodo)).1,
            PerfilRiesgo::Moderado
        );
    }

    #[test]
    fn las_1024_combinaciones_reparten_como_la_base_de_datos() {
        let todas = todas();
        assert_eq!(todas.len(), 1024);
        let cuantas = |p| todas.iter().filter(|r| evaluar(r).1 == p).count();
        // La misma distribución que fija tests/db/0029 con kyc.nivel_perfil.
        assert_eq!(cuantas(PerfilRiesgo::Conservador), 502);
        assert_eq!(cuantas(PerfilRiesgo::Moderado), 421);
        assert_eq!(cuantas(PerfilRiesgo::Crecimiento), 101);
        assert!(todas.iter().all(|r| (0..=PUNTAJE_MAXIMO).contains(&evaluar(r).0)));
    }

    #[test]
    fn mas_dispuesto_nunca_baja_el_perfil() {
        for r in todas() {
            let antes = evaluar(&r).1;
            let mut siguientes = Vec::new();
            let paso = |p: i16| p as usize + 1;
            if let Some(&h) = Horizonte::TODAS.get(paso(r.horizon.puntos())) {
                siguientes.push(Respuestas { horizon: h, ..r });
            }
            if let Some(&o) = Objetivo::TODAS.get(paso(r.objective.puntos())) {
                siguientes.push(Respuestas { objective: o, ..r });
            }
            if let Some(&l) = Liquidez::TODAS.get(paso(r.liquidity.puntos())) {
                siguientes.push(Respuestas { liquidity: l, ..r });
            }
            if let Some(&e) = Experiencia::TODAS.get(paso(r.experience.puntos())) {
                siguientes.push(Respuestas { experience: e, ..r });
            }
            if let Some(&t) = Tolerancia::TODAS.get(paso(r.drawdown.puntos())) {
                siguientes.push(Respuestas { drawdown: t, ..r });
            }
            for s in siguientes {
                assert!(evaluar(&s).1 >= antes, "{r:?} -> {s:?}");
            }
        }
    }

    #[test]
    fn la_guia_por_perfil() {
        use ClaseActivo::*;
        use Idoneidad::*;
        let fila = |p| ClaseActivo::TODAS.map(|c| idoneidad(p, c));
        assert_eq!(fila(PerfilRiesgo::Conservador), [Adecuada, Limitada, Limitada, Limitada, NoAdecuada]);
        assert_eq!(fila(PerfilRiesgo::Moderado), [Adecuada, Adecuada, Adecuada, Adecuada, Limitada]);
        assert_eq!(fila(PerfilRiesgo::Crecimiento), [Adecuada; 5]);
        assert_eq!(serde_json::to_value(NoAdecuada).unwrap(), "NOT_SUITABLE");
        assert_eq!(serde_json::to_value(PlazoFijo).unwrap(), "FIXED_TERM");
        assert_eq!(RentaVariable.clase_bd(), Some("RENTA_VARIABLE"));
    }

    #[test]
    fn el_payload_codifica_cada_campo_sin_ambiguedad() {
        let f = Fila {
            cliente_id: Uuid::nil(),
            version: 2,
            horizonte: "DE_3_A_5".into(),
            objetivo: "EQUILIBRIO".into(),
            liquidez: "MENOS_DE_LA_MITAD".into(),
            experiencia: "BASICA".into(),
            tolerancia: "VENDER_PARTE".into(),
            puntaje: 8,
            perfil_riesgo: "MODERADO".into(),
            metodologia: METODOLOGIA.into(),
            sesion_id: None,
            ip: Some("203.0.113.7".into()),
            dispositivo: Some("Chrome on macOS".into()),
            creado_en: DateTime::from_timestamp(1_795_000_000, 123_456_000).unwrap(),
            hash_anterior: GENESIS.into(),
            hash: String::new(),
        };
        assert_eq!(
            payload(&f),
            format!(
                "12:SC-PERFIL-v1|36:{n}|1:2|16:1795000000123456|8:DE_3_A_5|10:EQUILIBRIO|17:MENOS_DE_LA_MITAD\
                 |6:BASICA|12:VENDER_PARTE|1:8|8:MODERADO|12:SC-PERFIL-v1|~|11:203.0.113.7|15:Chrome on macOS|64:{g}",
                n = Uuid::nil(),
                g = GENESIS
            )
        );
        // Un solo campo distinto cambia el hash.
        let otro = Fila { dispositivo: Some("Chrome on macOS ".into()), ..f.clone() };
        assert_ne!(sha256_hex(payload(&f).as_bytes()), sha256_hex(payload(&otro).as_bytes()));
    }

    #[test]
    fn la_cadena_se_rompe_con_cualquier_cambio() {
        let mut v1 = Fila {
            cliente_id: Uuid::nil(),
            version: 1,
            horizonte: "MAS_DE_5".into(),
            objetivo: "CRECIMIENTO".into(),
            liquidez: "NADA".into(),
            experiencia: "AVANZADA".into(),
            tolerancia: "COMPRAR_MAS".into(),
            puntaje: 15,
            perfil_riesgo: "CRECIMIENTO".into(),
            metodologia: METODOLOGIA.into(),
            sesion_id: None,
            ip: None,
            dispositivo: None,
            creado_en: DateTime::from_timestamp(1_795_000_000, 0).unwrap(),
            hash_anterior: GENESIS.into(),
            hash: String::new(),
        };
        v1.hash = sha256_hex(payload(&v1).as_bytes());
        let mut v2 = Fila { version: 2, hash_anterior: v1.hash.clone(), puntaje: 12, ..v1.clone() };
        v2.horizonte = "MENOS_DE_1".into();
        v2.perfil_riesgo = "CONSERVADOR".into();
        v2.hash = sha256_hex(payload(&v2).as_bytes());
        assert!(cadena_verificada(&[v1.clone(), v2.clone()]));
        assert!(!cadena_verificada(&[v2.clone()]), "sin la primera");
        let alterada = Fila { objetivo: "INGRESOS".into(), ..v1.clone() };
        assert!(!cadena_verificada(&[alterada, v2.clone()]));
        let reencadenada = Fila { hash_anterior: "f".repeat(64), ..v2 };
        assert!(!cadena_verificada(&[v1, reencadenada]));
    }
}
