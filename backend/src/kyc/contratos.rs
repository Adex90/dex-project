//! Contratos legales con su versión y su aceptación (migración 0037).
//!
//! - `kyc.contratos_legales`: el texto completo de cada versión de la cuenta
//!   IFPE, del fideicomiso de oro, del mercado, del mutuo de la SOFOM y del
//!   aviso de privacidad, con su SHA-256 (de su texto en UTF-8, lo calcula la
//!   base de datos) y su entrada en vigor. Los publica el dueño del esquema con
//!   los textos que entrega el área legal. Con `MODO_DEMO`, el arranque publica
//!   textos de demostración marcados como tales ([`asegurar_demostracion`]),
//!   que no describen términos reales y solo se ofrecen y aceptan en
//!   demostración.
//! - [`vigentes`] (`GET /legal/contratos`, público): la versión vigente de
//!   cada uno, completa.
//! - [`aceptar`] (`POST /legal/contratos/{codigo}/aceptar`, con verificación
//!   reforzada): el cliente acepta la versión vigente devolviendo su versión y
//!   el SHA-256 del texto que leyó; si el texto cambió, 409. Se guardan la IP,
//!   el navegador y la sesión. Por una persona moral acepta su
//!   ADMIN_TESORERIA desde su propia sesión (la base de datos lo exige y lo
//!   deja en la bitácora de la empresa).
//! - [`firmados`] y [`documento`] (`GET /wealth/contratos`, `/{id}`): los
//!   contratos aceptados y el acuerdo firmado (el texto completo con su
//!   aceptación), que dibuja el PDF ([`pdf`], `GET /wealth/contratos/{id}/pdf`)
//!   sellado con el SHA-256 de ese JSON en `X-Document-Digest`.
//!
//! Aceptar un contrato no condiciona todavía ninguna operación: queda
//! registrado y descargable (ver DEPLOYMENT.md).

use crate::plantillas::pdf as t;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    config::Config,
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    ledger::hash::sha256_hex,
    patrimonio::pdf::{resumen_de, ArchivoPdf},
    pdf,
};

/// `kyc.contratos_legales.codigo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CodigoContrato {
    IfpeCuenta,
    FideicomisoOro,
    BrokerMercado,
    SofomMutuo,
    AvisoPrivacidad,
}

impl CodigoContrato {
    pub const TODOS: [CodigoContrato; 5] = [
        CodigoContrato::IfpeCuenta,
        CodigoContrato::FideicomisoOro,
        CodigoContrato::BrokerMercado,
        CodigoContrato::SofomMutuo,
        CodigoContrato::AvisoPrivacidad,
    ];

    pub fn como_str(self) -> &'static str {
        match self {
            CodigoContrato::IfpeCuenta => "IFPE_CUENTA",
            CodigoContrato::FideicomisoOro => "FIDEICOMISO_ORO",
            CodigoContrato::BrokerMercado => "BROKER_MERCADO",
            CodigoContrato::SofomMutuo => "SOFOM_MUTUO",
            CodigoContrato::AvisoPrivacidad => "AVISO_PRIVACIDAD",
        }
    }

    /// El contrato de un módulo prototipo (el mercado y la SOFOM): sin
    /// `MODULOS_PROTOTIPO` no se ofrece ni se acepta.
    pub fn es_de_prototipo(self) -> bool {
        matches!(self, CodigoContrato::BrokerMercado | CodigoContrato::SofomMutuo)
    }

    pub fn desde(codigo: &str) -> Option<Self> {
        Self::TODOS.into_iter().find(|c| c.como_str() == codigo)
    }
}

/// Una versión publicada (`GET /legal/contratos`).
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct Contrato {
    pub id: Uuid,
    pub codigo: CodigoContrato,
    pub version: String,
    pub titulo: String,
    /// El texto completo, en UTF-8.
    pub texto: String,
    /// SHA-256 del texto en UTF-8, en hexadecimal.
    pub hash_contenido: String,
    pub vigente_desde: DateTime<Utc>,
    /// Texto de demostración, sin efectos jurídicos (solo con MODO_DEMO).
    pub es_demostracion: bool,
}

const CONSULTA_VIGENTES: &str = "SELECT DISTINCT ON (codigo) id, codigo, version, titulo, texto, \
            hash_contenido::text AS hash_contenido, vigente_desde, es_demostracion \
       FROM kyc.contratos_legales \
      WHERE vigente_desde <= now() AND (NOT es_demostracion OR $1) \
      ORDER BY codigo, vigente_desde DESC";

/// Qué contratos se ofrecen: `MODO_DEMO` y `MODULOS_PROTOTIPO`.
#[derive(Debug, Clone, Copy)]
pub struct Oferta {
    pub modo_demo: bool,
    pub prototipo: bool,
}

impl From<&Config> for Oferta {
    fn from(c: &Config) -> Self {
        Self { modo_demo: c.modo_demo, prototipo: c.modulos_prototipo }
    }
}

async fn vigentes_tx(tx: &mut Tx, oferta: Oferta) -> AppResult<Vec<Contrato>> {
    let mut lista: Vec<Contrato> =
        sqlx::query_as(CONSULTA_VIGENTES).bind(oferta.modo_demo).fetch_all(&mut **tx).await?;
    lista.retain(|c| oferta.prototipo || !c.codigo.es_de_prototipo());
    Ok(lista)
}

/// La versión vigente de cada contrato. Fuera de MODO_DEMO, nunca un texto de
/// demostración: sin textos del área legal, la lista sale vacía. Sin
/// `MODULOS_PROTOTIPO`, tampoco los de esos módulos; los ya aceptados siguen en
/// [`firmados`].
pub async fn vigentes(pool: &PgPool, oferta: Oferta) -> AppResult<Vec<Contrato>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let lista = vigentes_tx(&mut tx, oferta).await?;
    tx.commit().await?;
    Ok(lista)
}

/// `POST /legal/contratos/{codigo}/aceptar`: la versión que el cliente leyó y
/// el SHA-256 de su texto.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudAceptacion {
    pub version: String,
    pub hash_contenido: String,
}

/// De dónde vino la aceptación.
#[derive(Debug, Clone)]
pub struct OrigenAceptacion {
    pub sesion_id: Uuid,
    pub ip: Option<std::net::IpAddr>,
    pub user_agent: Option<String>,
}

/// El navegador, como lo guarda la tabla: hasta 512 caracteres, sin control.
fn navegador(ua: Option<&str>) -> Option<String> {
    let limpio: String = ua?.chars().filter(|c| !c.is_control()).take(512).collect();
    let limpio = limpio.trim().to_owned();
    (!limpio.is_empty()).then_some(limpio)
}

/// Una aceptación, para el cliente.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct Aceptacion {
    pub id: Uuid,
    pub contrato_id: Uuid,
    pub codigo: CodigoContrato,
    pub version: String,
    pub hash_contenido: String,
    pub aceptado_en: DateTime<Utc>,
    /// El cliente mismo, o la persona que actuó por la empresa.
    pub aceptado_por: Uuid,
}

const CONSULTA_ACEPTACION: &str = "SELECT a.id, a.contrato_id, a.codigo, a.version, a.hash_contenido::text AS \
     hash_contenido, a.aceptado_en, a.aceptado_por FROM kyc.aceptaciones_contratos a";

/// Resultado de [`aceptar`].
#[derive(Debug, Clone)]
pub struct Aceptado {
    pub aceptacion: Aceptacion,
    /// Una aceptación nueva (201); si no, la que ya había (200).
    pub creada: bool,
}

fn desactualizado() -> AppError {
    AppError::conflicto(
        "CONTRATO_DESACTUALIZADO",
        "el texto que aceptas no es el de la versión vigente; vuelve a cargarlo y léelo de nuevo",
    )
}

/// El cliente `cliente_id` acepta la versión vigente del contrato `codigo`.
pub async fn aceptar(
    pool: &PgPool,
    oferta: Oferta,
    cliente_id: Uuid,
    codigo: CodigoContrato,
    s: &SolicitudAceptacion,
    origen: &OrigenAceptacion,
) -> AppResult<Aceptado> {
    let hash = s.hash_contenido.trim().to_ascii_lowercase();
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::validacion("hash_contenido: el SHA-256 del texto, 64 caracteres hexadecimales"));
    }
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    let contrato = vigentes_tx(&mut tx, oferta)
        .await?
        .into_iter()
        .find(|c| c.codigo == codigo)
        .ok_or_else(|| AppError::no_encontrado("ese contrato no tiene una versión vigente publicada"))?;
    if contrato.version != s.version.trim() || contrato.hash_contenido != hash {
        return Err(desactualizado());
    }
    let previa: Option<Aceptacion> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{CONSULTA_ACEPTACION} WHERE a.cliente_id = $1 AND a.contrato_id = $2"
    )))
    .bind(cliente_id)
    .bind(contrato.id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(aceptacion) = previa {
        tx.commit().await?;
        return Ok(Aceptado { aceptacion, creada: false });
    }
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO kyc.aceptaciones_contratos (cliente_id, contrato_id, hash_contenido, sesion_id, ip, user_agent) \
         VALUES ($1, $2, $3, $4, $5::inet, $6) RETURNING id",
    )
    .bind(cliente_id)
    .bind(contrato.id)
    .bind(&hash)
    .bind(origen.sesion_id)
    .bind(origen.ip.map(|ip| ip.to_string()))
    .bind(navegador(origen.user_agent.as_deref()))
    .fetch_one(&mut *tx)
    .await?;
    let aceptacion = sqlx::query_as(sqlx::AssertSqlSafe(format!("{CONSULTA_ACEPTACION} WHERE a.id = $1")))
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    tracing::info!(cliente = %cliente_id, contrato = codigo.como_str(), version = %contrato.version, "contrato aceptado");
    Ok(Aceptado { aceptacion, creada: true })
}

// -----------------------------------------------------------------------------
// Los contratos firmados (API de patrimonio: nombres en inglés)
// -----------------------------------------------------------------------------

/// Quién aceptó, para el cliente.
#[derive(Debug, Clone, Serialize)]
pub struct AcceptedBy {
    /// CLIENT (el cliente mismo) o TREASURY_ADMIN (quien actuó por la empresa).
    pub kind: &'static str,
    pub email: Option<String>,
}

/// Un contrato aceptado (`GET /wealth/contratos`).
#[derive(Debug, Clone, Serialize)]
pub struct SignedAgreement {
    pub id: Uuid,
    pub code: CodigoContrato,
    pub version: String,
    pub title: String,
    pub content_sha256: String,
    pub effective_from: DateTime<Utc>,
    pub demo: bool,
    pub accepted_at: DateTime<Utc>,
    pub accepted_by: AcceptedBy,
}

/// El acuerdo firmado completo (`GET /wealth/contratos/{id}`): el texto que se
/// aceptó y la aceptación. Lo dibuja el PDF.
#[derive(Debug, Clone, Serialize)]
pub struct SignedAgreementDocument {
    pub id: Uuid,
    pub reference: String,
    pub client: AgreementClient,
    pub agreement: AgreementText,
    pub acceptance: AgreementAcceptance,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgreementClient {
    pub id: Uuid,
    pub name: String,
    pub rfc: Option<String>,
    pub person_type: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgreementText {
    pub code: CodigoContrato,
    pub version: String,
    pub title: String,
    pub effective_from: DateTime<Utc>,
    pub demo: bool,
    pub content_sha256: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgreementAcceptance {
    pub accepted_at: DateTime<Utc>,
    pub accepted_by: AcceptedBy,
    /// La sesión que aceptó, con su verificación reforzada abierta.
    pub session_id: Uuid,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
}

#[derive(sqlx::FromRow)]
struct FilaFirmada {
    id: Uuid,
    cliente_id: Uuid,
    codigo: CodigoContrato,
    version: String,
    titulo: String,
    texto: String,
    hash_contenido: String,
    vigente_desde: DateTime<Utc>,
    es_demostracion: bool,
    aceptado_en: DateTime<Utc>,
    aceptado_por: Uuid,
    aceptado_por_email: String,
    sesion_id: Uuid,
    ip: Option<String>,
    user_agent: Option<String>,
    cliente_nombre: String,
    cliente_rfc: Option<String>,
    tipo_persona: String,
}

const CONSULTA_FIRMADOS: &str = "SELECT a.id, a.cliente_id, a.codigo, a.version, c.titulo, c.texto, \
            a.hash_contenido::text AS hash_contenido, c.vigente_desde, c.es_demostracion, a.aceptado_en, \
            a.aceptado_por, p.email AS aceptado_por_email, a.sesion_id, host(a.ip) AS ip, a.user_agent, \
            concat_ws(' ', k.nombre, k.apellido_paterno, k.apellido_materno) AS cliente_nombre, \
            k.rfc::text AS cliente_rfc, k.tipo_persona::text AS tipo_persona \
       FROM kyc.aceptaciones_contratos a \
       JOIN kyc.contratos_legales c ON c.id = a.contrato_id \
       JOIN kyc.clientes p ON p.id = a.aceptado_por \
       JOIN kyc.clientes k ON k.id = a.cliente_id";

impl FilaFirmada {
    fn aceptado_por(&self) -> AcceptedBy {
        if self.aceptado_por == self.cliente_id {
            AcceptedBy { kind: "CLIENT", email: None }
        } else {
            AcceptedBy { kind: "TREASURY_ADMIN", email: Some(self.aceptado_por_email.clone()) }
        }
    }

    fn resumen(&self) -> SignedAgreement {
        SignedAgreement {
            id: self.id,
            code: self.codigo,
            version: self.version.clone(),
            title: self.titulo.clone(),
            content_sha256: self.hash_contenido.clone(),
            effective_from: self.vigente_desde,
            demo: self.es_demostracion,
            accepted_at: self.aceptado_en,
            accepted_by: self.aceptado_por(),
        }
    }

    fn documento(self) -> SignedAgreementDocument {
        let accepted_by = self.aceptado_por();
        SignedAgreementDocument {
            id: self.id,
            reference: format!("AC-{}-{}-{}", self.codigo.como_str(), self.version, &self.id.simple().to_string()[..8]),
            client: AgreementClient {
                id: self.cliente_id,
                name: self.cliente_nombre,
                rfc: self.cliente_rfc,
                person_type: self.tipo_persona,
            },
            agreement: AgreementText {
                code: self.codigo,
                version: self.version,
                title: self.titulo,
                effective_from: self.vigente_desde,
                demo: self.es_demostracion,
                content_sha256: self.hash_contenido,
                text: self.texto,
            },
            acceptance: AgreementAcceptance {
                accepted_at: self.aceptado_en,
                accepted_by,
                session_id: self.sesion_id,
                ip: self.ip,
                user_agent: self.user_agent,
            },
        }
    }
}

/// Los contratos que aceptó el cliente, el más reciente primero.
pub async fn firmados(pool: &PgPool, cliente_id: Uuid) -> AppResult<Vec<SignedAgreement>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let filas: Vec<FilaFirmada> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{CONSULTA_FIRMADOS} WHERE a.cliente_id = $1 ORDER BY a.aceptado_en DESC, a.id"
    )))
    .bind(cliente_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas.iter().map(FilaFirmada::resumen).collect())
}

/// El acuerdo firmado `id` del cliente (uno ajeno no existe).
pub async fn documento(pool: &PgPool, cliente_id: Uuid, id: Uuid) -> AppResult<SignedAgreementDocument> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let fila: FilaFirmada =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("{CONSULTA_FIRMADOS} WHERE a.id = $1 AND a.cliente_id = $2")))
            .bind(id)
            .bind(cliente_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::no_encontrado("contrato firmado no encontrado"))?;
    tx.commit().await?;
    Ok(fila.documento())
}

/// La hora de la Ciudad de México (UTC−6, sin horario de verano).
fn fecha_hora(t: DateTime<Utc>) -> String {
    format!("{} CDMX", (t - chrono::Duration::hours(6)).format("%Y-%m-%d %H:%M:%S"))
}

/// El acuerdo firmado en PDF: determinista (el mismo documento, los mismos
/// bytes) y sellado con el SHA-256 del JSON que dibuja.
pub fn pdf(d: &SignedAgreementDocument) -> AppResult<ArchivoPdf> {
    let resumen = resumen_de(d)?;
    let a = &d.agreement;
    let mut doc = pdf::Documento::nuevo(
        &t::contrato_firmado(&d.reference),
        &format!("{} {}", a.code.como_str(), a.version),
        &d.reference,
        t::ACUSE_PIE,
    );
    doc.titulo(&a.title, &[&t::version_vigente(&a.version.to_string(), &fecha_hora(a.effective_from))]);
    if a.demo {
        doc.recuadro(t::DEMOSTRACION, &[(t::AVISO.to_owned(), t::DEMOSTRACION_AVISO.to_owned())]);
    }
    doc.seccion(t::PARTES);
    doc.campo(t::CLIENTE, &d.client.name, pdf::Fuente::Normal);
    if let Some(rfc) = &d.client.rfc {
        doc.campo("RFC", rfc, pdf::Fuente::Mono);
    }
    doc.campo(t::ACEPTADO_EN, &fecha_hora(d.acceptance.accepted_at), pdf::Fuente::Normal);
    let por = match &d.acceptance.accepted_by.email {
        Some(email) => t::por_administrador(email),
        None => t::EL_CLIENTE.to_owned(),
    };
    doc.campo(t::ACEPTADO_POR, &por, pdf::Fuente::Normal);
    doc.campo(t::SESION_REFORZADA, &d.acceptance.session_id.to_string(), pdf::Fuente::Mono);
    doc.campo(t::DIRECCION_IP, d.acceptance.ip.as_deref().unwrap_or("-"), pdf::Fuente::Mono);
    doc.campo(t::NAVEGADOR, d.acceptance.user_agent.as_deref().unwrap_or("-"), pdf::Fuente::Normal);
    doc.recuadro(
        t::HUELLA_TEXTO,
        &[
            (t::SHA_TEXTO.to_owned(), a.content_sha256.clone()),
            (t::BYTES_TEXTO.to_owned(), format!("{} (UTF-8)", a.text.len())),
        ],
    );
    doc.seccion(t::TEXTO_COMPLETO);
    for linea in a.text.lines() {
        if linea.trim().is_empty() {
            doc.espacio(6.0);
        } else {
            doc.parrafo(linea, 8.0);
        }
    }
    doc.recuadro(
        t::HUELLA_DOCUMENTO,
        &[
            ("SHA-256".to_owned(), resumen.clone()),
            (t::DEL_JSON.to_owned(), format!("GET /api/v1/wealth/contratos/{}", d.id)),
        ],
    );
    doc.parrafo(t::COMO_VERIFICAR, 7.0);
    let bytes = doc.terminar(&hex::decode(&resumen[..32]).unwrap_or_default());
    Ok(ArchivoPdf { nombre: format!("{}.pdf", d.reference), bytes, resumen })
}

// -----------------------------------------------------------------------------
// Textos de demostración (MODO_DEMO)
// -----------------------------------------------------------------------------

/// El texto de demostración de un contrato: dice qué es y qué no es, sin
/// términos, cifras ni obligaciones.
pub fn texto_demostracion(codigo: CodigoContrato) -> (String, String) {
    let (titulo, materia) = match codigo {
        CodigoContrato::IfpeCuenta => {
            ("Contrato de la cuenta de fondos de pago electrónico", "la apertura y la operación de la cuenta")
        }
        CodigoContrato::FideicomisoOro => {
            ("Adhesión al fideicomiso de custodia de oro", "la custodia del oro asignado en el fideicomiso")
        }
        CodigoContrato::BrokerMercado => {
            ("Contrato de intermediación bursátil", "la operación en el mercado de valores")
        }
        CodigoContrato::SofomMutuo => ("Contrato de mutuo con la SOFOM", "los mutuos con la SOFOM"),
        CodigoContrato::AvisoPrivacidad => ("Aviso de privacidad integral", "el tratamiento de los datos personales"),
    };
    let titulo = format!("{titulo} (texto de demostración)");
    let texto = format!(
        "{}\n\nTEXTO DE DEMOSTRACIÓN. NO ES UN CONTRATO NI TIENE EFECTOS JURÍDICOS.\n\nEste texto existe para probar \
         la publicación de una versión completa, su lectura, su aceptación con verificación reforzada y el recibo \
         firmado. No describe términos, comisiones, tasas, plazos ni obligaciones reales sobre {materia}.\n\nEl \
         texto definitivo lo entrega el área legal de la institución y lo publica el dueño del esquema como una \
         versión nueva, con su propio SHA-256 y su fecha de entrada en vigor.",
        titulo.to_uppercase()
    );
    (titulo, texto)
}

/// Con MODO_DEMO, publica la versión 2026-12 de demostración de cada contrato
/// que aún no tiene ninguna (arranque, dueño del esquema).
pub async fn asegurar_demostracion(pool: &PgPool) -> AppResult<()> {
    for codigo in CodigoContrato::TODOS {
        let (titulo, texto) = texto_demostracion(codigo);
        sqlx::query(
            "INSERT INTO kyc.contratos_legales (codigo, version, titulo, texto, hash_contenido, vigente_desde, \
                    es_demostracion) \
             SELECT $1, '2026-12', $2, $3, $4, TIMESTAMPTZ '2026-12-01 06:00:00+00', TRUE \
              WHERE NOT EXISTS (SELECT 1 FROM kyc.contratos_legales WHERE codigo = $1)",
        )
        .bind(codigo)
        .bind(&titulo)
        .bind(&texto)
        .bind(sha256_hex(texto.as_bytes()))
        .execute(pool)
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn los_textos_de_demostracion_dicen_lo_que_son() {
        let vedadas = regex_lite();
        for codigo in CodigoContrato::TODOS {
            let (titulo, texto) = texto_demostracion(codigo);
            assert!(titulo.contains("demostración") && texto.contains("NO ES UN CONTRATO"), "{codigo:?}");
            assert!((100..=200_000).contains(&texto.chars().count()));
            assert!(!texto.chars().any(|c| c.is_control() && c != '\n'));
            let minusculas = texto.to_lowercase();
            for palabra in &vedadas {
                assert!(!minusculas.contains(palabra), "{codigo:?}: «{palabra}»");
            }
            assert_eq!(CodigoContrato::desde(codigo.como_str()), Some(codigo));
        }
        assert_eq!(CodigoContrato::desde("OTRO"), None);
        assert_eq!(navegador(Some("  Mozilla/5.0\n(Mac)  ")), Some("Mozilla/5.0(Mac)".to_owned()));
        assert_eq!(navegador(Some(" \t ")), None);
    }

    /// Lo que ninguna pantalla ni PDF del cliente menciona.
    fn regex_lite() -> Vec<&'static str> {
        vec![
            "compliance",
            "frozen",
            "freeze",
            "restrict",
            "aml",
            "pld",
            "suspicious",
            "alert",
            "congel",
            "preventiv",
            "uif",
            "investigat",
            "risk",
        ]
    }
}
