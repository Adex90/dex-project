//! La consola del oro en fideicomiso (`/operaciones/oro/*`, riesgo 62): para el
//! personal, cada fideicomiso con sus lingotes, las constancias de su
//! fiduciaria y las tarifas de custodia; y la revisión de un lote de lingotes o
//! de una constancia **antes** de registrarlos.
//!
//! **Registrar, con cuatro ojos** (0039, [`super::registros`]): un operador pide
//! el cambio y otro lo aprueba. Aquí se comprueba contra el inventario vivo lo
//! que se va a registrar ([`revisar`]), al revisarlo y otra vez al pedirlo: un
//! renglón mal escrito ya no se corrige. La revisión también da la sentencia
//! para el dueño del esquema, por si la consola no sirve (DEPLOYMENT.md §10.11).
//! Dar de alta un fideicomiso o una tarifa sigue siendo suyo.
//!
//! La sentencia no confía en que nada cambió desde la revisión: bloquea los
//! lingotes, y solo confirma si el hash del inventario es el que se revisó. Lo
//! demás lo exige la base de datos, como siempre: una serie por refinador, lo
//! registrado no cambia, y el oro de los clientes nunca excede los lingotes en
//! custodia (`SC_LINGOTES_RESPALDO_100`).
//!
//! El hash (`SC-POR-v1:lingotes`) y el orden canónico son los de
//! [`crate::reserva`]: los mismos que publica un corte.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fmt::Write,
};

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use super::calculo;
use crate::{
    config::Config,
    db::{self, Rol, Tx},
    dinero,
    error::{AppError, AppResult},
    models::ifpe::LingoteCorte,
    reserva::{self, ConstanciaVista},
    spei::hoy_cdmx,
};

/// Lingotes por lote, a lo más: con textos de largo normal caben en los 64 KB
/// de una petición.
pub const MAX_LOTE: usize = 200;
/// La única ley que admite la base de datos.
const LEY: Decimal = Decimal::from_parts(9999, 0, 0, false, 1);

// -----------------------------------------------------------------------------
// Lo que se ve
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct ConsolaOro {
    /// Con MODO_DEMO, el fideicomiso de demostración sirve para operar.
    pub modo_demo: bool,
    /// Los lingotes y las constancias se registran aquí, con cuatro ojos (0039).
    pub registro_en_consola: bool,
    pub clientes_mg: Decimal,
    pub reserva_100: bool,
    pub num_lingotes: usize,
    pub lingotes_mg: Decimal,
    /// El hash `SC-POR-v1:lingotes` de todos los lingotes en custodia: el que
    /// publicaría un corte ahora.
    pub hash_inventario: String,
    pub ultimo_corte: Option<UltimoCorte>,
    pub fideicomisos: Vec<ResumenFideicomiso>,
    /// Solo lectura: una tarifa nueva es un renglón nuevo del dueño del esquema.
    pub tarifas: Vec<Tarifa>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UltimoCorte {
    pub id: Uuid,
    pub creado_en: DateTime<Utc>,
    pub hash_inventario: String,
    /// El inventario no ha cambiado desde ese corte.
    pub coincide: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResumenFideicomiso {
    pub id: Uuid,
    pub institucion_fiduciaria: String,
    pub folio_fideicomiso: String,
    pub tipo_contrato: String,
    pub irrevocable: bool,
    pub activo: bool,
    /// Sus lingotes no existen (MODO_DEMO).
    pub es_demostracion: bool,
    /// El backend lo usa para operar: uno de demostración, solo con MODO_DEMO.
    pub en_uso: bool,
    /// El oro de los clientes en este fideicomiso.
    pub clientes_mg: Decimal,
    pub num_lingotes: usize,
    pub lingotes_mg: Decimal,
    /// Lo que sus lingotes tienen de más: lo único que puede salir o venderse.
    pub libre_mg: Decimal,
    /// El hash de sus lingotes en custodia, el que su fiduciaria puede hacer constar.
    pub hash_inventario: String,
    /// La última constancia de su fiduciaria.
    pub constancia: Option<ConstanciaVista>,
    /// Si declara lo que hay hoy en custodia. `None` sin constancia.
    pub constancia_coincide: Option<bool>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Tarifa {
    pub tasa_anual_pb: i32,
    pub vigente_desde: NaiveDate,
    pub vigente: bool,
}

/// Un fideicomiso con todos sus lingotes (los retirados también) y constancias.
#[derive(Debug, Clone, Serialize)]
pub struct DetalleFideicomiso {
    #[serde(flatten)]
    pub resumen: ResumenFideicomiso,
    pub lingotes: Vec<LingoteConsola>,
    /// Más reciente primero.
    pub constancias: Vec<ConstanciaVista>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct LingoteConsola {
    pub id: Uuid,
    pub refinador: String,
    pub numero_serie: String,
    pub ley: Decimal,
    pub peso_fino_mg: Decimal,
    /// No se publica en los cortes: solo la ve el personal.
    pub ubicacion_boveda: String,
    /// `EN_CUSTODIA` o `RETIRADO`.
    pub estado: String,
    pub es_demostracion: bool,
    pub ingresado_en: DateTime<Utc>,
    pub retirado_en: Option<DateTime<Utc>>,
    /// Está en la lista publicada del último corte.
    pub en_ultimo_corte: bool,
}

#[derive(FromRow)]
struct FilaFideicomiso {
    id: Uuid,
    institucion_fiduciaria: String,
    folio_fideicomiso: String,
    tipo_contrato: String,
    irrevocable: bool,
    activa: bool,
    es_demostracion: bool,
    saldo_mg: Decimal,
}

#[derive(FromRow)]
struct FilaConstancia {
    reserva_oro_id: Uuid,
    #[sqlx(flatten)]
    constancia: ConstanciaVista,
}

fn peso(lingotes: &[&LingoteCorte]) -> Decimal {
    lingotes.iter().map(|l| l.peso_fino_mg).sum()
}

fn resumir(
    f: FilaFideicomiso,
    lingotes: &[LingoteCorte],
    constancia: Option<ConstanciaVista>,
    config: &Config,
) -> ResumenFideicomiso {
    let suyos: Vec<&LingoteCorte> = lingotes.iter().filter(|l| l.reserva_oro_id == f.id).collect();
    let (mg, hash) = (peso(&suyos), reserva::hash_inventario(&suyos));
    ResumenFideicomiso {
        constancia_coincide: constancia.as_ref().map(|c| c.declara(suyos.len(), mg, &hash)),
        constancia: constancia.map(con_escala),
        id: f.id,
        institucion_fiduciaria: f.institucion_fiduciaria,
        folio_fideicomiso: f.folio_fideicomiso,
        tipo_contrato: f.tipo_contrato,
        irrevocable: f.irrevocable,
        activo: f.activa,
        es_demostracion: f.es_demostracion,
        en_uso: config.modo_demo || !f.es_demostracion,
        clientes_mg: dinero::con_escala(f.saldo_mg),
        num_lingotes: suyos.len(),
        lingotes_mg: dinero::con_escala(mg),
        libre_mg: dinero::con_escala(mg - f.saldo_mg),
        hash_inventario: hash,
    }
}

fn con_escala(mut c: ConstanciaVista) -> ConstanciaVista {
    c.peso_fino_total_mg = dinero::con_escala(c.peso_fino_total_mg);
    c
}

const FIDEICOMISOS: &str = "SELECT id, institucion_fiduciaria, folio_fideicomiso, tipo_contrato, irrevocable, activa, \
                                   es_demostracion, saldo_mg FROM ifpe.reserva_oro";
const CONSTANCIAS: &str = "reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg, hash_inventario, \
                           documento_sha256, referencia_documento, registrada_en FROM ifpe.constancias_fideicomiso";

async fn en_custodia(tx: &mut Tx) -> AppResult<Vec<LingoteCorte>> {
    Ok(sqlx::query_as(reserva::SQL_LINGOTES_EN_CUSTODIA).fetch_all(&mut **tx).await?)
}

/// `GET /operaciones/oro/fideicomisos`.
pub async fn consola(pool: &PgPool, config: &Config) -> AppResult<ConsolaOro> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let (pasivo, activo): (Decimal, Decimal) =
        sqlx::query_as("SELECT pasivo_clientes_mg, activo_reserva_mg FROM ifpe.estado_reserva_oro WHERE metal = 'XAU'")
            .fetch_one(&mut *tx)
            .await?;
    let lingotes = en_custodia(&mut tx).await?;
    let filas: Vec<FilaFideicomiso> =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("{FIDEICOMISOS} ORDER BY es_demostracion, creado_en, id")))
            .fetch_all(&mut *tx)
            .await?;
    let ultimas: Vec<FilaConstancia> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT DISTINCT ON (reserva_oro_id) {CONSTANCIAS} ORDER BY reserva_oro_id, fecha_constancia DESC"
    )))
    .fetch_all(&mut *tx)
    .await?;
    let corte: Option<(Uuid, DateTime<Utc>, String)> = sqlx::query_as(
        "SELECT c.id, c.creado_en, o.hash_inventario::text FROM ifpe.cortes_reserva c \
           JOIN ifpe.cortes_reserva_oro o ON o.corte_id = c.id ORDER BY c.creado_en DESC, c.id DESC LIMIT 1",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let tarifas: Vec<Tarifa> = sqlx::query_as(
        "SELECT tasa_anual_pb, vigente_desde, \
                vigente_desde = max(vigente_desde) FILTER (WHERE vigente_desde <= ifpe.dia_cdmx(now())) OVER () AS vigente \
           FROM ifpe.tarifas_custodia WHERE concepto = 'ALMACENAJE_Y_SEGURO_ORO' ORDER BY vigente_desde DESC",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;

    let hash = reserva::hash_inventario(&lingotes);
    let mut ultimas: HashMap<Uuid, ConstanciaVista> =
        ultimas.into_iter().map(|f| (f.reserva_oro_id, f.constancia)).collect();
    Ok(ConsolaOro {
        modo_demo: config.modo_demo,
        registro_en_consola: true,
        clientes_mg: dinero::con_escala(pasivo),
        reserva_100: pasivo == activo,
        num_lingotes: lingotes.len(),
        lingotes_mg: dinero::con_escala(lingotes.iter().map(|l| l.peso_fino_mg).sum()),
        ultimo_corte: corte.map(|(id, creado_en, publicado)| UltimoCorte {
            id,
            creado_en,
            coincide: publicado == hash,
            hash_inventario: publicado,
        }),
        fideicomisos: filas
            .into_iter()
            .map(|f| {
                let constancia = ultimas.remove(&f.id);
                resumir(f, &lingotes, constancia, config)
            })
            .collect(),
        hash_inventario: hash,
        tarifas,
    })
}

async fn fideicomiso(tx: &mut Tx, id: Uuid) -> AppResult<FilaFideicomiso> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!("{FIDEICOMISOS} WHERE id = $1")))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("el fideicomiso no existe"))
}

/// `GET /operaciones/oro/fideicomisos/{id}`.
pub async fn detalle(pool: &PgPool, config: &Config, id: Uuid) -> AppResult<DetalleFideicomiso> {
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let fila = fideicomiso(&mut tx, id).await?;
    let custodia = en_custodia(&mut tx).await?;
    let lingotes: Vec<LingoteConsola> = sqlx::query_as(
        "SELECT l.id, l.refinador, l.numero_serie, l.ley, l.peso_fino_mg, l.ubicacion_boveda, l.estado, \
                l.es_demostracion, l.ingresado_en, l.retirado_en, \
                EXISTS (SELECT 1 FROM ifpe.cortes_reserva_lingotes_oro p WHERE p.lingote_id = l.id AND p.corte_id = \
                         (SELECT c.id FROM ifpe.cortes_reserva c JOIN ifpe.cortes_reserva_oro o ON o.corte_id = c.id \
                           ORDER BY c.creado_en DESC, c.id DESC LIMIT 1)) AS en_ultimo_corte \
           FROM ifpe.lingotes_fideicomiso l WHERE l.reserva_oro_id = $1 \
          ORDER BY l.estado, l.refinador COLLATE \"C\", l.numero_serie COLLATE \"C\"",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let constancias: Vec<FilaConstancia> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {CONSTANCIAS} WHERE reserva_oro_id = $1 ORDER BY fecha_constancia DESC"
    )))
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let constancias: Vec<ConstanciaVista> = constancias.into_iter().map(|f| con_escala(f.constancia)).collect();
    Ok(DetalleFideicomiso {
        resumen: resumir(fila, &custodia, constancias.first().cloned(), config),
        lingotes: lingotes
            .into_iter()
            .map(|l| LingoteConsola { peso_fino_mg: dinero::con_escala(l.peso_fino_mg), ..l })
            .collect(),
        constancias,
    })
}

// -----------------------------------------------------------------------------
// Lo que se revisa antes de registrar
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LingoteNuevo {
    pub numero_serie: String,
    pub refinador: String,
    #[serde(with = "rust_decimal::serde::str")]
    pub ley: Decimal,
    /// Miligramos de oro fino, al µg.
    #[serde(with = "rust_decimal::serde::str")]
    pub peso_fino_mg: Decimal,
    pub ubicacion_boveda: String,
}

/// Un lote, con los totales del inventario de la fiduciaria: se comparan.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoteNuevo {
    pub lingotes: Vec<LingoteNuevo>,
    pub num_lingotes: usize,
    #[serde(with = "rust_decimal::serde::str")]
    pub peso_fino_total_mg: Decimal,
    /// El hash de todos los lingotes del fideicomiso con este lote, si la
    /// fiduciaria lo calculó.
    #[serde(default)]
    pub hash_inventario: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConstanciaNueva {
    pub fecha_constancia: NaiveDate,
    pub num_lingotes: usize,
    #[serde(with = "rust_decimal::serde::str")]
    pub peso_fino_total_mg: Decimal,
    #[serde(default)]
    pub hash_inventario: Option<String>,
    pub documento_sha256: String,
    pub referencia_documento: String,
}

/// Los lingotes que salen de la bóveda.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RetiroNuevo {
    pub lingotes: Vec<Uuid>,
}

/// Un cambio del oro en custodia: lo que se revisa, se pide y se aprueba.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "tipo", content = "datos", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Cambio {
    AltaLingotes(LoteNuevo),
    RetiroLingotes(RetiroNuevo),
    Constancia(ConstanciaNueva),
}

impl Cambio {
    /// `ifpe.solicitudes_custodia_oro.tipo`.
    pub fn tipo(&self) -> &'static str {
        match self {
            Cambio::AltaLingotes(_) => "ALTA_LINGOTES",
            Cambio::RetiroLingotes(_) => "RETIRO_LINGOTES",
            Cambio::Constancia(_) => "CONSTANCIA",
        }
    }

    /// Lo que se registra, normalizado, con los pesos como texto. El mismo
    /// cambio da siempre la misma carga.
    pub fn carga(&self) -> AppResult<Value> {
        Ok(match self {
            Cambio::AltaLingotes(lote) => json!({
                "lingotes": normalizar_lote(lote)?.iter().map(|l| json!({
                    "numero_serie": l.numero_serie,
                    "refinador": l.refinador,
                    "ley": l.ley.to_string(),
                    "peso_fino_mg": l.peso_fino_mg.normalize().to_string(),
                    "ubicacion_boveda": l.ubicacion_boveda,
                })).collect::<Vec<_>>(),
            }),
            Cambio::RetiroLingotes(retiro) => json!({
                "lingotes": lingotes_que_salen(retiro)?.iter().map(|id| json!({ "id": id })).collect::<Vec<_>>(),
            }),
            Cambio::Constancia(c) => {
                let c = normalizar_constancia(c)?;
                json!({
                    "fecha_constancia": c.fecha_constancia,
                    "num_lingotes": c.num_lingotes,
                    "peso_fino_total_mg": c.peso_fino_total_mg.normalize().to_string(),
                    "hash_inventario": c.hash_inventario,
                    "documento_sha256": c.documento_sha256,
                    "referencia_documento": c.referencia_documento,
                })
            }
        })
    }
}

/// Revisa el cambio contra el inventario vivo, sin escribir nada.
pub async fn revisar(pool: &PgPool, config: &Config, id: Uuid, cambio: &Cambio) -> AppResult<Revision> {
    match cambio {
        Cambio::AltaLingotes(lote) => revisar_lote(pool, config, id, lote).await,
        Cambio::RetiroLingotes(retiro) => revisar_retiro(pool, id, retiro).await,
        Cambio::Constancia(c) => revisar_constancia(pool, config, id, c).await,
    }
}

/// Un registro revisado, todavía sin hacer.
#[derive(Debug, Clone, Serialize)]
pub struct Revision {
    /// Siempre `false`: nada se guardó.
    pub registrado: bool,
    pub fideicomiso_id: Uuid,
    pub institucion_fiduciaria: String,
    pub folio_fideicomiso: String,
    pub es_demostracion: bool,
    /// Cómo quedarían los lingotes del fideicomiso.
    pub num_lingotes: usize,
    pub lingotes_mg: Decimal,
    pub clientes_mg: Decimal,
    pub libre_mg: Decimal,
    /// El hash de los lingotes del fideicomiso, y el del inventario completo,
    /// que la sentencia exige antes de confirmar.
    pub hash_fideicomiso: String,
    pub hash_inventario: String,
    /// Para el procedimiento del DBA (DEPLOYMENT.md §10.11).
    pub sentencia: String,
}

/// Texto de una columna sin formato propio: recortado, con largo y sin
/// caracteres que rompan el inventario (`|`, controles) ni la sentencia.
fn texto(campo: &str, valor: &str, max: usize) -> AppResult<String> {
    let v = valor.trim();
    if v.is_empty() || v.chars().count() > max || v.chars().any(|c| c.is_control() || c == '|' || c == '\\') {
        return Err(AppError::validacion(format!("{campo}: de 1 a {max} caracteres, sin |, \\ ni controles")));
    }
    Ok(v.to_owned())
}

fn sha256_hex(campo: &str, valor: &str) -> AppResult<String> {
    let v = valor.trim().to_ascii_lowercase();
    if v.len() != 64 || !v.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::validacion(format!("{campo}: un SHA-256 son 64 dígitos hexadecimales")));
    }
    Ok(v)
}

fn numero_serie(valor: &str) -> AppResult<String> {
    let v = valor.trim();
    let permitido = |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit();
    if !(2..=40).contains(&v.len()) || !permitido(v.as_bytes()[0]) || !v.bytes().all(|b| permitido(b) || b == b'-') {
        return Err(AppError::validacion("numero_serie: de 2 a 40 mayúsculas, dígitos y guiones"));
    }
    Ok(v.to_owned())
}

/// Una serie es una por refinador; «REFINADORA  uno» y «Refinadora Uno» son el mismo.
fn identidad(refinador: &str, serie: &str) -> (String, String) {
    (refinador.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase(), serie.to_owned())
}

fn no_cuadra(mensaje: String) -> AppError {
    AppError::negocio("INVENTARIO_NO_CUADRA", mensaje)
}

/// Solo se registra en un fideicomiso activo; en el de demostración, solo con MODO_DEMO.
fn exigir_registrable(f: &FilaFideicomiso, config: &Config) -> AppResult<()> {
    if f.es_demostracion && !config.modo_demo {
        return Err(AppError::negocio(
            "FIDEICOMISO_DE_DEMOSTRACION",
            "es un fideicomiso de demostración: sus lingotes no existen y fuera de MODO_DEMO no se usa",
        ));
    }
    if !f.activa {
        return Err(AppError::negocio("FIDEICOMISO_INACTIVO", "el fideicomiso no está activo: no recibe registros"));
    }
    Ok(())
}

fn literal(v: &str) -> String {
    format!("'{}'", v.replace('\'', "''"))
}

/// La sentencia completa: con el fideicomiso y los lingotes bloqueados,
/// `cambio` y, solo si el inventario que queda es el revisado, el COMMIT. El
/// renglón del fideicomiso se bloquea como en una compra (`oro::fideicomiso`):
/// la base de datos compara reserva y lingotes al COMMIT sin bloquear, y un
/// retiro a la vez que una compra podría pasar sin respaldo. En los
/// comentarios no va nada de lo capturado.
fn sentencia(que: &str, f: &FilaFideicomiso, cambio: &str, hash: &str) -> String {
    let demo = if f.es_demostracion { "\n-- DEMOSTRACIÓN: este fideicomiso y sus lingotes no existen." } else { "" };
    format!(
        "-- {que}. Fideicomiso {id}.{demo}\n\
         -- Como dueño del esquema, con su ticket y un segundo aprobador (DEPLOYMENT.md, 10.11).\n\
         BEGIN;\n\
         SELECT 1 FROM ifpe.reserva_oro WHERE id = '{id}' FOR UPDATE;\n\
         LOCK TABLE ifpe.lingotes_fideicomiso IN SHARE ROW EXCLUSIVE MODE;\n\
         {cambio}\n\
         DO $sc$ BEGIN\n    \
             IF ifpe.hash_inventario_lingotes() <> '{hash}' THEN\n        \
                 RAISE EXCEPTION 'el inventario no es el que se revisó: no se registra nada; revisa de nuevo';\n    \
             END IF;\n\
         END $sc$;\n\
         COMMIT;\n",
        id = f.id
    )
}

fn revision(f: &FilaFideicomiso, inventario: &[LingoteCorte], que: &str, cambio: &str) -> AppResult<Revision> {
    let suyos: Vec<&LingoteCorte> = inventario.iter().filter(|l| l.reserva_oro_id == f.id).collect();
    let mg = peso(&suyos);
    // El mismo límite que la base de datos exige en cada COMMIT.
    if f.saldo_mg > mg {
        return Err(AppError::negocio(
            "LINGOTES_RESPALDO_100",
            format!(
                "quedarían {} mg en lingotes para {} mg de clientes: esos lingotes no pueden salir",
                mg.normalize(),
                f.saldo_mg.normalize()
            ),
        ));
    }
    let hash_inventario = reserva::hash_inventario(inventario);
    Ok(Revision {
        registrado: false,
        fideicomiso_id: f.id,
        institucion_fiduciaria: f.institucion_fiduciaria.clone(),
        folio_fideicomiso: f.folio_fideicomiso.clone(),
        es_demostracion: f.es_demostracion,
        num_lingotes: suyos.len(),
        lingotes_mg: dinero::con_escala(mg),
        clientes_mg: dinero::con_escala(f.saldo_mg),
        libre_mg: dinero::con_escala(mg - f.saldo_mg),
        hash_fideicomiso: reserva::hash_inventario(&suyos),
        sentencia: sentencia(que, f, cambio, &hash_inventario),
        hash_inventario,
    })
}

/// El lote con la forma que exige la base de datos, y sus sumas las de la fiduciaria.
fn normalizar_lote(lote: &LoteNuevo) -> AppResult<Vec<LingoteNuevo>> {
    if lote.lingotes.is_empty() || lote.lingotes.len() > MAX_LOTE {
        return Err(AppError::validacion(format!("un lote lleva de 1 a {MAX_LOTE} lingotes")));
    }
    let mut nuevos = Vec::with_capacity(lote.lingotes.len());
    for (i, l) in lote.lingotes.iter().enumerate() {
        let fila = |e: AppError| AppError::validacion(format!("lingote {}: {}", i + 1, detalle_de(e)));
        let limpio = LingoteNuevo {
            numero_serie: numero_serie(&l.numero_serie).map_err(fila)?,
            refinador: texto("refinador", &l.refinador, 120).map_err(fila)?,
            ley: l.ley,
            peso_fino_mg: l.peso_fino_mg,
            ubicacion_boveda: texto("ubicacion_boveda", &l.ubicacion_boveda, 200).map_err(fila)?,
        };
        if limpio.ley != LEY {
            return Err(fila(AppError::validacion("ley: solo oro de 999.9 milésimas")));
        }
        calculo::microgramos(limpio.peso_fino_mg)
            .map_err(|_| fila(AppError::validacion("peso_fino_mg: positivo y con 3 decimales a lo más")))?;
        nuevos.push(limpio);
    }
    let total: Decimal = nuevos.iter().map(|l| l.peso_fino_mg).sum();
    if nuevos.len() != lote.num_lingotes || total != lote.peso_fino_total_mg {
        return Err(no_cuadra(format!(
            "el lote suma {} lingotes y {total} mg; la fiduciaria declara {} y {} mg",
            nuevos.len(),
            lote.num_lingotes,
            lote.peso_fino_total_mg
        )));
    }
    Ok(nuevos)
}

/// `POST /operaciones/oro/fideicomisos/{id}/lingotes/revision`: el lote tiene
/// la forma que exige la base de datos, ninguna serie se repite (ni en el lote
/// ni con un lingote registrado, aunque ya haya salido), y cuadra con los
/// totales de la fiduciaria.
pub async fn revisar_lote(pool: &PgPool, config: &Config, id: Uuid, lote: &LoteNuevo) -> AppResult<Revision> {
    let nuevos = normalizar_lote(lote)?;
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let f = fideicomiso(&mut tx, id).await?;
    exigir_registrable(&f, config)?;
    let registrados: Vec<(String, String)> =
        sqlx::query_as("SELECT refinador, numero_serie FROM ifpe.lingotes_fideicomiso WHERE numero_serie = ANY($1)")
            .bind(nuevos.iter().map(|l| l.numero_serie.clone()).collect::<Vec<_>>())
            .fetch_all(&mut *tx)
            .await?;
    let mut inventario = en_custodia(&mut tx).await?;
    tx.commit().await?;

    let mut vistos: HashSet<(String, String)> = registrados.iter().map(|(r, s)| identidad(r, s)).collect();
    let repetidos: Vec<&str> = nuevos
        .iter()
        .filter(|l| !vistos.insert(identidad(&l.refinador, &l.numero_serie)))
        .map(|l| l.numero_serie.as_str())
        .collect();
    if !repetidos.is_empty() {
        return Err(AppError::conflicto(
            "LINGOTE_DUPLICADO",
            format!("ya registrados, o repetidos en el lote: {}", repetidos.join(", ")),
        ));
    }
    if !f.es_demostracion {
        if let Some(l) = nuevos.iter().find(|l| l.numero_serie.starts_with("DEMO-")) {
            return Err(AppError::negocio(
                "FIDEICOMISO_DE_DEMOSTRACION",
                format!("{}: una serie DEMO- es de demostración y no va en un fideicomiso real", l.numero_serie),
            ));
        }
    }

    inventario.extend(nuevos.iter().map(|l| LingoteCorte {
        indice: 0,
        lingote_id: Uuid::nil(),
        reserva_oro_id: f.id,
        institucion_fiduciaria: f.institucion_fiduciaria.clone(),
        folio_fideicomiso: f.folio_fideicomiso.clone(),
        refinador: l.refinador.clone(),
        numero_serie: l.numero_serie.clone(),
        ley: l.ley,
        peso_fino_mg: l.peso_fino_mg,
        es_demostracion: f.es_demostracion,
    }));
    inventario.sort_by(|a, b| reserva::clave_canonica(a).cmp(&reserva::clave_canonica(b)));

    let mut valores = String::new();
    for (i, l) in nuevos.iter().enumerate() {
        let _ = write!(
            valores,
            "{}\n    ({}, {}, {}::numeric, {})",
            if i == 0 { "" } else { "," },
            literal(&l.numero_serie),
            literal(&l.refinador),
            l.peso_fino_mg,
            literal(&l.ubicacion_boveda)
        );
    }
    let cambio = format!(
        "INSERT INTO ifpe.lingotes_fideicomiso\n    \
             (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie, refinador, peso_fino_mg,\n     \
              ubicacion_boveda, es_demostracion)\n\
         SELECT r.id, r.institucion_fiduciaria, r.folio_fideicomiso, v.serie, v.refinador, v.peso, v.ubicacion, r.es_demostracion\n  \
           FROM ifpe.reserva_oro r CROSS JOIN (VALUES{valores}\n  ) v (serie, refinador, peso, ubicacion)\n \
          WHERE r.id = '{}';",
        f.id
    );
    let r = revision(&f, &inventario, &format!("Alta de {} lingotes", nuevos.len()), &cambio)?;
    if let Some(h) = &lote.hash_inventario {
        if sha256_hex("hash_inventario", h)? != r.hash_fideicomiso {
            return Err(no_cuadra(format!(
                "con este lote, el hash de los lingotes del fideicomiso es {}, no el de la fiduciaria",
                r.hash_fideicomiso
            )));
        }
    }
    Ok(r)
}

/// Los lingotes de un retiro, en orden y sin repetir.
fn lingotes_que_salen(retiro: &RetiroNuevo) -> AppResult<BTreeSet<Uuid>> {
    let salen: BTreeSet<Uuid> = retiro.lingotes.iter().copied().collect();
    if salen.is_empty() || salen.len() != retiro.lingotes.len() || salen.len() > MAX_LOTE {
        return Err(AppError::validacion(format!("un retiro lleva de 1 a {MAX_LOTE} lingotes, sin repetir")));
    }
    Ok(salen)
}

/// `POST /operaciones/oro/fideicomisos/{id}/retiros/revision`: los lingotes
/// están en custodia en este fideicomiso y los que quedan respaldan todo el oro
/// de sus clientes. Vale también en un fideicomiso inactivo, que se vacía.
pub async fn revisar_retiro(pool: &PgPool, id: Uuid, retiro: &RetiroNuevo) -> AppResult<Revision> {
    let salen = lingotes_que_salen(retiro)?;
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let f = fideicomiso(&mut tx, id).await?;
    let mut inventario = en_custodia(&mut tx).await?;
    tx.commit().await?;
    let antes = inventario.len();
    inventario.retain(|l| l.reserva_oro_id != f.id || !salen.contains(&l.lingote_id));
    if antes - inventario.len() != salen.len() {
        return Err(AppError::conflicto(
            "LINGOTE_FUERA_DE_CUSTODIA",
            "algún lingote ya no está en custodia en este fideicomiso; recarga el inventario",
        ));
    }
    let ids: Vec<String> = salen.iter().map(|l| format!("'{l}'")).collect();
    let cambio = format!(
        "UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO'\n \
          WHERE reserva_oro_id = '{}' AND estado = 'EN_CUSTODIA' AND id IN (\n    {});",
        f.id,
        ids.join(",\n    ")
    );
    revision(&f, &inventario, &format!("Retiro de {} lingotes", salen.len()), &cambio)
}

fn normalizar_constancia(c: &ConstanciaNueva) -> AppResult<ConstanciaNueva> {
    if c.fecha_constancia > hoy_cdmx() {
        return Err(AppError::validacion("fecha_constancia: no puede ser futura"));
    }
    Ok(ConstanciaNueva {
        documento_sha256: sha256_hex("documento_sha256", &c.documento_sha256)?,
        referencia_documento: texto("referencia_documento", &c.referencia_documento, 120)?,
        hash_inventario: c.hash_inventario.as_deref().map(|h| sha256_hex("hash_inventario", h)).transpose()?,
        ..c.clone()
    })
}

/// `POST /operaciones/oro/fideicomisos/{id}/constancias/revision`: la
/// constancia declara lo que hay en custodia. Si no, no es un error de captura
/// que se corrija registrándola: es un incidente con la fiduciaria.
pub async fn revisar_constancia(pool: &PgPool, config: &Config, id: Uuid, c: &ConstanciaNueva) -> AppResult<Revision> {
    let c = &normalizar_constancia(c)?;
    let (documento, referencia, hash) = (&c.documento_sha256, &c.referencia_documento, &c.hash_inventario);
    let mut tx = db::begin_lectura_instantanea(pool, Rol::Auditor).await?;
    let f = fideicomiso(&mut tx, id).await?;
    exigir_registrable(&f, config)?;
    let ultima: Option<NaiveDate> =
        sqlx::query_scalar("SELECT max(fecha_constancia) FROM ifpe.constancias_fideicomiso WHERE reserva_oro_id = $1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    let inventario = en_custodia(&mut tx).await?;
    tx.commit().await?;
    // Se compara con lo que hay hoy: una fecha anterior a la última hablaría de otro inventario.
    if let Some(u) = ultima.filter(|u| *u >= c.fecha_constancia) {
        return Err(AppError::conflicto(
            "CONSTANCIA_DUPLICADA",
            format!("el fideicomiso ya tiene una constancia del {u}; la nueva debe ser posterior"),
        ));
    }

    let cambio = format!(
        "INSERT INTO ifpe.constancias_fideicomiso\n    \
             (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg, hash_inventario, documento_sha256,\n     \
              referencia_documento)\n\
         VALUES ('{}', '{}', {}, {}, {},\n        '{documento}', {});",
        f.id,
        c.fecha_constancia,
        c.num_lingotes,
        c.peso_fino_total_mg,
        hash.as_deref().map_or("NULL".to_owned(), literal),
        literal(referencia)
    );
    let r = revision(&f, &inventario, "Constancia de la fiduciaria", &cambio)?;
    if c.num_lingotes != r.num_lingotes || c.peso_fino_total_mg != r.lingotes_mg {
        return Err(no_cuadra(format!(
            "la constancia declara {} lingotes y {} mg; en custodia hay {} y {} mg",
            c.num_lingotes,
            c.peso_fino_total_mg,
            r.num_lingotes,
            r.lingotes_mg.normalize()
        )));
    }
    if hash.as_ref().is_some_and(|h| *h != r.hash_fideicomiso) {
        return Err(no_cuadra(format!(
            "el hash de los lingotes en custodia es {}, no el de la constancia",
            r.hash_fideicomiso
        )));
    }
    Ok(r)
}

fn detalle_de(e: AppError) -> String {
    match e {
        AppError::Validacion(m) => m,
        otro => otro.to_string(),
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn la_forma_de_cada_campo() {
        assert_eq!(LEY.to_string(), "999.9");
        assert_eq!(numero_serie(" AB-1001 ").unwrap(), "AB-1001");
        for mala in ["", "A", "ab1001", "-AB1", "AB 1", "AB1;", &"A".repeat(41), "ÑB1001"] {
            assert!(numero_serie(mala).is_err(), "{mala}");
        }
        for malo in ["", "  ", "Uno|Dos", "Uno\nDos", "Uno\\", &"x".repeat(121)] {
            assert!(texto("refinador", malo, 120).is_err(), "{malo:?}");
        }
        assert!(sha256_hex("h", &"g".repeat(64)).is_err());
        assert_eq!(sha256_hex("h", &"AB".repeat(32)).unwrap(), "ab".repeat(32));
        assert_eq!(literal("D'Or"), "'D''Or'");
        assert_eq!(identidad("REFINADORA  uno", "A1"), identidad("Refinadora Uno ", "A1"));
    }
}
