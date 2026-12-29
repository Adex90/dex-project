//! Los documentos de una empresa y el cambio de su representante legal
//! (migración 0039, riesgo 68).
//!
//! **Documentos** ([`registrar_documento`]): tipo, nombre, formato, tamaño y
//! SHA-256 de cada archivo, que declara la empresa (su sesión, o su
//! ADMIN_TESORERIA) con verificación reforzada. **El archivo no pasa por aquí ni
//! se guarda en la base de datos**: la institución no tiene todavía un almacén de
//! objetos, así que el archivo llega a la mesa de KYC por su canal, y el operador
//! compara su SHA-256 con el registrado. `clave_almacenamiento` es el lugar que le
//! tocará ahí; la pone la base de datos, nunca quien registra. Solo altas.
//!
//! **Cambio de representante** de una empresa verificada, en cuatro pasos:
//!
//! 1. [`solicitar`]: la empresa nombra a la persona (por su correo) y el poder
//!    nuevo, ya registrado entre sus documentos. Nadie se nombra a sí mismo.
//! 2. [`responder`]: la persona acepta desde su propia sesión, con su KYC, o declina.
//! 3. [`revisar`]: un operador de la mesa de KYC coteja el poder y la identidad.
//! 4. [`aprobar`]: **otro** operador lo aprueba, y en esa transacción se releva
//!    al anterior: su papel queda REVOCADO y el nuevo es ADMIN_TESORERIA.
//!
//! La empresa lo cancela y cualquier operador lo rechaza (con un motivo que ella
//! lee) mientras no se haga; vence a los 30 días. A quién se releva, con qué
//! poder, y cada paso con su persona y su sesión, quedan para siempre
//! (`kyc.cambios_representante`, `nucleo.pasos_cuatro_ojos`). La base de datos
//! exige todo esto por sí sola: un expediente verificado no cambia por otro camino.

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{types::Json, FromRow, PgPool};
use uuid::Uuid;

use super::{
    aprobaciones::Quien,
    dictamen,
    empresa::{clave, email_de, exigir_persona_moral, persona_fisica, persona_invalida},
};
use crate::{
    auth::Usuario,
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    oro::registros::Paso,
    texto,
};

/// El archivo más grande que se registra: 20 MB (la base de datos lo repite).
pub const TAMANO_MAXIMO: i64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TipoDocumento {
    ActaConstitutiva,
    PoderNotarial,
    Identificacion,
    ConstanciaFiscal,
    ComprobanteDomicilio,
    Otro,
}

/// `POST /kyc/empresa/documentos`: los datos del archivo, nunca el archivo.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentoNuevo {
    pub tipo: TipoDocumento,
    pub nombre_archivo: String,
    pub mime: String,
    pub tamano_bytes: i64,
    pub sha256: String,
    /// De quién es una identificación, si es de un beneficiario controlador.
    #[serde(default)]
    pub beneficiario_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Documento {
    pub id: Uuid,
    pub tipo: TipoDocumento,
    pub nombre_archivo: String,
    pub mime: String,
    pub tamano_bytes: i32,
    pub sha256: String,
    pub beneficiario_id: Option<Uuid>,
    pub registrado_por_email: String,
    pub registrado_en: DateTime<Utc>,
}

const DOCUMENTOS: &str = "SELECT d.id, d.tipo, d.nombre_archivo, d.mime, d.tamano_bytes, d.sha256::text AS sha256, \
       d.beneficiario_id, p.email AS registrado_por_email, d.registrado_en \
  FROM kyc.documentos_empresa d JOIN kyc.clientes p ON p.id = d.registrado_por";

/// Los documentos de la empresa, el más reciente primero.
pub(crate) async fn documentos_tx(tx: &mut Tx, empresa_id: Uuid) -> AppResult<Vec<Documento>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{DOCUMENTOS} WHERE d.empresa_id = $1 ORDER BY d.registrado_en DESC, d.id"
    )))
    .bind(empresa_id)
    .fetch_all(&mut **tx)
    .await?)
}

pub async fn documentos(pool: &PgPool, empresa_id: Uuid) -> AppResult<Vec<Documento>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let lista = documentos_tx(&mut tx, empresa_id).await?;
    tx.commit().await?;
    Ok(lista)
}

struct DocumentoValido {
    nombre: String,
    mime: String,
    tamano: i32,
    sha256: String,
}

fn validar_documento(d: &DocumentoNuevo) -> AppResult<DocumentoValido> {
    let nombre = d.nombre_archivo.trim();
    if !(1..=150).contains(&nombre.chars().count()) || !texto::es_legible(nombre, false) || nombre.contains(['/', '\\'])
    {
        return Err(AppError::validacion("nombre_archivo: de 1 a 150 caracteres, sin / ni \\"));
    }
    let extensiones: &[&str] = match d.mime.as_str() {
        "application/pdf" => &["pdf"],
        "image/jpeg" => &["jpg", "jpeg"],
        "image/png" => &["png"],
        _ => return Err(AppError::validacion("mime: solo PDF, JPEG o PNG")),
    };
    let extension = nombre.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    if !extensiones.contains(&extension.as_str()) {
        return Err(AppError::validacion("la extensión del archivo no es la de su formato"));
    }
    if !(1..=TAMANO_MAXIMO).contains(&d.tamano_bytes) {
        return Err(AppError::validacion("tamano_bytes: un archivo de 1 byte a 20 MB"));
    }
    let sha256 = d.sha256.trim().to_ascii_lowercase();
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::validacion("sha256: 64 dígitos hexadecimales"));
    }
    if d.beneficiario_id.is_some() && d.tipo != TipoDocumento::Identificacion {
        return Err(AppError::validacion("beneficiario_id: solo en una IDENTIFICACION"));
    }
    Ok(DocumentoValido { nombre: nombre.to_owned(), mime: d.mime.clone(), tamano: d.tamano_bytes as i32, sha256 })
}

/// Registra los datos de un archivo. La base de datos exige la sesión con su
/// verificación reforzada y, si actúa una persona, su papel ADMIN_TESORERIA.
pub async fn registrar_documento(pool: &PgPool, u: &Usuario, d: &DocumentoNuevo) -> AppResult<Documento> {
    let v = validar_documento(d)?;
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, u.cliente_id).await?;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO kyc.documentos_empresa (empresa_id, tipo, beneficiario_id, nombre_archivo, mime, tamano_bytes, sha256, \
                sesion_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
    )
    .bind(u.cliente_id)
    .bind(d.tipo)
    .bind(d.beneficiario_id)
    .bind(&v.nombre)
    .bind(&v.mime)
    .bind(v.tamano)
    .bind(&v.sha256)
    .bind(u.sesion_id)
    .fetch_one(&mut *tx)
    .await?;
    let documento = sqlx::query_as(sqlx::AssertSqlSafe(format!("{DOCUMENTOS} WHERE d.id = $1")))
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(documento)
}

// -----------------------------------------------------------------------------
// El cambio de representante
// -----------------------------------------------------------------------------

/// `POST /kyc/empresa/representante`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CambioNuevo {
    /// El correo de su cuenta de persona física.
    pub email: String,
    pub poder_numero_escritura: String,
    pub poder_fecha: NaiveDate,
    /// El poder notarial, ya registrado entre los documentos de la empresa.
    pub documento_poder_id: Uuid,
}

/// Un cambio de representante, para la empresa, la persona nombrada y el personal.
#[derive(Debug, Clone, Serialize)]
pub struct VistaCambio {
    pub id: Uuid,
    pub empresa_id: Uuid,
    pub razon_social: String,
    pub rfc: String,
    /// `SOLICITADA`, `REVISADA`, `EJECUTADA`, `RECHAZADA`, `DECLINADA`, `CANCELADA` o `VENCIDA`.
    pub estado: String,
    pub anterior: Quien,
    pub poder_anterior_numero: String,
    pub poder_anterior_fecha: NaiveDate,
    pub nuevo: Quien,
    /// La persona nombrada tiene su identidad verificada.
    pub nuevo_verificado: bool,
    pub poder_numero_escritura: String,
    pub poder_fecha: NaiveDate,
    pub documento: Documento,
    /// SHA-256 de lo que se pide: el personal decide sobre la que tiene en pantalla.
    pub huella: String,
    pub solicitada_en: DateTime<Utc>,
    pub expira_en: DateTime<Utc>,
    pub aceptada_en: Option<DateTime<Utc>>,
    pub revisada_en: Option<DateTime<Utc>>,
    pub cerrada_en: Option<DateTime<Utc>>,
    /// Por qué se rechazó: lo lee la empresa.
    pub motivo: Option<String>,
    /// Cada paso. Fuera de la consola, sin decir qué operador lo dio.
    pub pasos: Vec<Paso>,
    /// Lo que puede hacer el operador que pregunta.
    pub puede_revisar: bool,
    pub puede_aprobar: bool,
}

#[derive(FromRow)]
struct Fila {
    id: Uuid,
    empresa_id: Uuid,
    razon_social: String,
    rfc: String,
    estado: String,
    anterior_email: String,
    anterior_nombre: String,
    poder_anterior_numero: String,
    poder_anterior_fecha: NaiveDate,
    nuevo_email: String,
    nuevo_nombre: String,
    nuevo_verificado: bool,
    poder_numero_escritura: String,
    poder_fecha: NaiveDate,
    documento: Json<DocumentoGuardado>,
    huella: String,
    solicitada_en: DateTime<Utc>,
    expira_en: DateTime<Utc>,
    aceptada_en: Option<DateTime<Utc>>,
    revisada_por: Option<Uuid>,
    revisada_en: Option<DateTime<Utc>>,
    cerrada_en: Option<DateTime<Utc>>,
    motivo: Option<String>,
    /// Quién lo pidió, lo revisó y lo cerró: solo para la consola.
    pidio: Option<String>,
    reviso: Option<String>,
    cerro: Option<String>,
}

#[derive(Deserialize)]
struct DocumentoGuardado {
    id: Uuid,
    tipo: TipoDocumento,
    nombre_archivo: String,
    mime: String,
    tamano_bytes: i32,
    sha256: String,
    registrado_por_email: String,
    registrado_en: DateTime<Utc>,
}

const FILAS: &str = "\
    SELECT c.id, c.empresa_id, e.razon_social, e.rfc::text AS rfc, \
           CASE WHEN c.estado IN ('SOLICITADA', 'REVISADA') AND c.expira_en <= clock_timestamp() THEN 'VENCIDA' \
                ELSE c.estado END AS estado, \
           a.email AS anterior_email, concat_ws(' ', a.nombre, a.apellido_paterno, a.apellido_materno) AS anterior_nombre, \
           c.poder_anterior_numero, c.poder_anterior_fecha, \
           n.email AS nuevo_email, concat_ws(' ', n.nombre, n.apellido_paterno, n.apellido_materno) AS nuevo_nombre, \
           n.estatus_kyc = 'VERIFICADO' AS nuevo_verificado, c.poder_numero_escritura, c.poder_fecha, \
           (SELECT jsonb_build_object('id', d.id, 'tipo', d.tipo, 'nombre_archivo', d.nombre_archivo, 'mime', d.mime, \
                                      'tamano_bytes', d.tamano_bytes, 'sha256', d.sha256, \
                                      'registrado_por_email', p.email, 'registrado_en', d.registrado_en) \
              FROM kyc.documentos_empresa d JOIN kyc.clientes p ON p.id = d.registrado_por \
             WHERE d.id = c.documento_poder_id) AS documento, \
           c.huella::text AS huella, c.solicitada_en, c.expira_en, c.aceptada_en, c.revisada_por, c.revisada_en, \
           c.cerrada_en, c.motivo, \
           (SELECT p.email FROM kyc.clientes p WHERE p.id = c.solicitada_por) AS pidio, \
           (SELECT p.email FROM kyc.clientes p WHERE p.id = c.revisada_por) AS reviso, \
           (SELECT p.email FROM kyc.clientes p WHERE p.id = c.cerrada_por) AS cerro \
      FROM kyc.cambios_representante c JOIN kyc.empresas_perfil e ON e.cliente_id = c.empresa_id \
      JOIN kyc.clientes a ON a.id = c.representante_anterior_id JOIN kyc.clientes n ON n.id = c.representante_nuevo_id";

/// Para quién es la vista: el personal ve a cada persona; los demás, sin operadores.
#[derive(Clone, Copy)]
enum Lector {
    Operador(Uuid),
    Cliente,
}

impl Fila {
    fn vista(self, lector: Lector) -> VistaCambio {
        let (operador, d) = (matches!(lector, Lector::Operador(_)), self.documento.0);
        let paso = |paso: &str, persona: Option<String>, en: Option<DateTime<Utc>>| {
            en.map(|ocurrido_en| Paso { paso: paso.to_owned(), persona, ocurrido_en })
        };
        // Antes de aceptar, la empresa no conoce el nombre de la persona: solo el correo que escribió.
        let interna = |persona: Option<String>| persona.filter(|_| operador);
        let nombre = if operador || self.aceptada_en.is_some() { self.nuevo_nombre } else { String::new() };
        let pasos = [
            paso("SOLICITADA", interna(self.pidio), Some(self.solicitada_en)),
            paso("ACEPTADA", Some(self.nuevo_email.clone()), self.aceptada_en),
            paso("REVISADA", interna(self.reviso), self.revisada_en),
            paso(&self.estado, interna(self.cerro), self.cerrada_en),
        ];
        VistaCambio {
            puede_revisar: operador && self.estado == "SOLICITADA" && self.aceptada_en.is_some(),
            puede_aprobar: self.estado == "REVISADA"
                && matches!(lector, Lector::Operador(id) if self.revisada_por != Some(id)),
            id: self.id,
            empresa_id: self.empresa_id,
            razon_social: self.razon_social,
            rfc: self.rfc,
            estado: self.estado,
            anterior: Quien { email: self.anterior_email, nombre: self.anterior_nombre },
            poder_anterior_numero: self.poder_anterior_numero,
            poder_anterior_fecha: self.poder_anterior_fecha,
            nuevo: Quien { email: self.nuevo_email, nombre },
            nuevo_verificado: self.nuevo_verificado,
            poder_numero_escritura: self.poder_numero_escritura,
            poder_fecha: self.poder_fecha,
            documento: Documento {
                id: d.id,
                tipo: d.tipo,
                nombre_archivo: d.nombre_archivo,
                mime: d.mime,
                tamano_bytes: d.tamano_bytes,
                sha256: d.sha256,
                beneficiario_id: None,
                registrado_por_email: d.registrado_por_email,
                registrado_en: d.registrado_en,
            },
            huella: self.huella,
            solicitada_en: self.solicitada_en,
            expira_en: self.expira_en,
            aceptada_en: self.aceptada_en,
            revisada_en: self.revisada_en,
            cerrada_en: self.cerrada_en,
            motivo: self.motivo,
            pasos: pasos.into_iter().flatten().collect(),
        }
    }
}

async fn filas(tx: &mut Tx, condicion: &'static str, id: Uuid) -> AppResult<Vec<Fila>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{FILAS} WHERE {condicion} ORDER BY c.solicitada_en DESC, c.id LIMIT 200"
    )))
    .bind(id)
    .fetch_all(&mut **tx)
    .await?)
}

async fn uno(pool: &PgPool, rol: Rol, id: Uuid, lector: Lector) -> AppResult<VistaCambio> {
    let mut tx = db::begin_lectura(pool, rol).await?;
    let fila = filas(&mut tx, "c.id = $1", id).await?.pop();
    tx.commit().await?;
    Ok(fila.ok_or_else(|| AppError::no_encontrado("el cambio de representante no existe"))?.vista(lector))
}

/// `GET /kyc/empresa/representante`: los de la empresa, con su historia.
pub async fn de_la_empresa(pool: &PgPool, empresa_id: Uuid) -> AppResult<Vec<VistaCambio>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let lista = filas(&mut tx, "c.empresa_id = $1", empresa_id).await?;
    tx.commit().await?;
    Ok(lista.into_iter().map(|f| f.vista(Lector::Cliente)).collect())
}

/// `GET /empresa/representaciones`: aquellos que nombran a la persona de la sesión.
pub async fn de_la_persona(pool: &PgPool, persona_id: Uuid) -> AppResult<Vec<VistaCambio>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let lista = filas(&mut tx, "c.representante_nuevo_id = $1", persona_id).await?;
    tx.commit().await?;
    Ok(lista.into_iter().map(|f| f.vista(Lector::Cliente)).collect())
}

/// `GET /operaciones/kyc/representantes`: los que esperan a la mesa de KYC, el más antiguo primero.
pub async fn pendientes(pool: &PgPool, operador_id: Uuid) -> AppResult<Vec<VistaCambio>> {
    let mut tx = db::begin_lectura(pool, Rol::KycVerificador).await?;
    let lista: Vec<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{FILAS} WHERE c.estado IN ('SOLICITADA', 'REVISADA') AND c.aceptada_en IS NOT NULL \
          AND c.expira_en > clock_timestamp() ORDER BY c.aceptada_en, c.id LIMIT 200"
    )))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(lista.into_iter().map(|f| f.vista(Lector::Operador(operador_id))).collect())
}

/// Los de una empresa, para su caso en la consola.
pub(crate) async fn del_caso(tx: &mut Tx, empresa_id: Uuid, operador_id: Uuid) -> AppResult<Vec<VistaCambio>> {
    let lista = filas(tx, "c.empresa_id = $1", empresa_id).await?;
    Ok(lista.into_iter().map(|f| f.vista(Lector::Operador(operador_id))).collect())
}

/// La empresa pide el cambio. Devuelve también a quién se releva: se le avisa.
pub async fn solicitar(pool: &PgPool, u: &Usuario, s: &CambioNuevo) -> AppResult<(VistaCambio, Uuid)> {
    let email = email_de("email", &s.email)?;
    let poder = clave("poder_numero_escritura", &s.poder_numero_escritura, "/-", 30)?;
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, u.cliente_id).await?;
    let nuevo = persona_fisica(&mut tx, &email).await?.ok_or_else(|| persona_invalida("el representante legal"))?;
    let id: Uuid = sqlx::query_scalar("SELECT kyc.solicitar_cambio_representante($1, $2, $3, $4, $5, $6)")
        .bind(u.cliente_id)
        .bind(nuevo)
        .bind(&poder)
        .bind(s.poder_fecha)
        .bind(s.documento_poder_id)
        .bind(u.sesion_id)
        .fetch_one(&mut *tx)
        .await?;
    let anterior = sqlx::query_scalar("SELECT representante_anterior_id FROM kyc.cambios_representante WHERE id = $1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    tracing::info!(empresa = %u.cliente_id, cambio = %id, "cambio de representante pedido");
    Ok((uno(pool, Rol::Kyc, id, Lector::Cliente).await?, anterior))
}

/// La empresa lo cancela mientras no se haga.
pub async fn cancelar(pool: &PgPool, u: &Usuario, id: Uuid) -> AppResult<VistaCambio> {
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    sqlx::query("SELECT kyc.cancelar_cambio_representante($1, $2, $3)")
        .bind(id)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    uno(pool, Rol::Kyc, id, Lector::Cliente).await
}

/// La persona nombrada acepta o declina, desde su propia sesión.
pub async fn responder(pool: &PgPool, u: &Usuario, id: Uuid, acepta: bool) -> AppResult<VistaCambio> {
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    sqlx::query("SELECT kyc.responder_cambio_representante($1, $2, $3, $4)")
        .bind(id)
        .bind(u.cliente_id)
        .bind(u.sesion_id)
        .bind(acepta)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    uno(pool, Rol::Kyc, id, Lector::Cliente).await
}

/// El primer operador cotejó el poder y la identidad.
pub async fn revisar(pool: &PgPool, u: &Usuario, id: Uuid, huella: &str) -> AppResult<VistaCambio> {
    decidir(pool, u, id, "SELECT kyc.revisar_cambio_representante($1, $2, $3, $4)", huella).await
}

/// Otro operador lo aprueba, y se hace.
pub async fn aprobar(pool: &PgPool, u: &Usuario, id: Uuid, huella: &str) -> AppResult<VistaCambio> {
    let v = decidir(pool, u, id, "SELECT kyc.aprobar_cambio_representante($1, $2, $3, $4)", huella).await?;
    tracing::info!(empresa = %v.empresa_id, cambio = %id, operador = %u.cliente_id, "representante legal cambiado");
    Ok(v)
}

/// Un operador lo rechaza, con un motivo neutral que lee la empresa.
pub async fn rechazar(pool: &PgPool, u: &Usuario, id: Uuid, motivo: &str) -> AppResult<VistaCambio> {
    let motivo = texto::nota_para_cliente("el motivo", motivo, 3, 500).map_err(AppError::validacion)?;
    dictamen::exigir_motivo_neutral(pool, Some(&motivo)).await?;
    decidir(pool, u, id, "SELECT kyc.rechazar_cambio_representante($1, $2, $3, $4)", &motivo).await
}

async fn decidir(pool: &PgPool, u: &Usuario, id: Uuid, sql: &'static str, ultimo: &str) -> AppResult<VistaCambio> {
    u.exigir_operador()?;
    let mut tx = db::begin(pool, Rol::KycVerificador).await?;
    sqlx::query(sql).bind(id).bind(u.cliente_id).bind(u.sesion_id).bind(ultimo).execute(&mut *tx).await?;
    tx.commit().await?;
    uno(pool, Rol::KycVerificador, id, Lector::Operador(u.cliente_id)).await
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn un_documento_dice_lo_que_es() {
        let bueno = DocumentoNuevo {
            tipo: TipoDocumento::PoderNotarial,
            nombre_archivo: " Poder 2026.PDF ".into(),
            mime: "application/pdf".into(),
            tamano_bytes: 1024,
            sha256: "AB".repeat(32),
            beneficiario_id: None,
        };
        let v = validar_documento(&bueno).unwrap();
        assert_eq!((v.nombre.as_str(), v.sha256.as_str()), ("Poder 2026.PDF", "ab".repeat(32).as_str()));
        type Cambio = fn(&mut DocumentoNuevo);
        let malos: [Cambio; 9] = [
            |d| d.nombre_archivo = "../../etc/poder.pdf".into(),
            |d| d.nombre_archivo = "poder\u{202E}fdp.pdf".into(),
            |d| d.nombre_archivo = "poder.exe".into(),
            |d| d.nombre_archivo = "poder".into(),
            |d| d.mime = "text/html".into(),
            |d| d.tamano_bytes = 0,
            |d| d.tamano_bytes = TAMANO_MAXIMO + 1,
            |d| d.sha256 = "zz".repeat(32),
            |d| d.beneficiario_id = Some(Uuid::nil()),
        ];
        for (i, cambio) in malos.into_iter().enumerate() {
            let mut d = bueno.clone();
            cambio(&mut d);
            assert_eq!(
                validar_documento(&d).err().map(|e| e.codigo().to_owned()).as_deref(),
                Some("VALIDACION"),
                "{i}"
            );
        }
    }
}
