//! Personas morales (migración 0036): el expediente de la empresa y los
//! papeles en su tesorería.
//!
//! La empresa es un cliente MORAL con su propia bóveda, su propio correo y su
//! propia sesión. Su identidad no pasa por la biometría (es de personas
//! físicas): la empresa captura su expediente y lo dictamina un operador de la
//! mesa de KYC.
//!
//! 1. [`guardar`] (`POST /kyc/empresa`, sesión de la empresa): RFC de 12
//!    posiciones, razón social, acta constitutiva (escritura, fedatario y
//!    entidad), folio mercantil electrónico y el representante legal con su
//!    poder. El representante es una persona física con su propia cuenta (se
//!    le identifica por su correo) y recibe el papel ADMIN_TESORERIA de
//!    representante, pendiente de su aceptación. Corregir un expediente en
//!    revisión o rechazado lo devuelve a la fila de revisión; uno verificado
//!    ya no cambia.
//! 2. [`responder`] (`POST /empresa/usuarios/{id}/aceptar`, sesión del
//!    representante): acepta la representación, con su identidad verificada.
//! 3. [`dictaminar`] (`POST /operaciones/kyc/empresas/{id}`, operador):
//!    VERIFICADA (la cuenta de la empresa queda VERIFICADO con su razón
//!    social, su RFC y su acta, y opera mientras su representante pueda
//!    operar) o RECHAZADA con su motivo (la empresa corrige y vuelve a enviar).
//!    Es sobre el envío que el operador revisó (`enviado_en`).
//! 4. Verificada, la empresa delega su tesorería ([`otorgar`], con
//!    verificación reforzada): ADMIN_TESORERIA, OPERADOR_PAGOS o
//!    AUDITOR_EXTERNO, a personas físicas registradas, que aceptan o rechazan
//!    desde su propia sesión ([`responder`]); la empresa los revoca
//!    ([`revocar`]). Dejar un papel aceptado es una revocación de la empresa.
//!
//! 5. 0037: con un papel ACTIVO, la persona opera la bóveda de la empresa
//!    desde su propia sesión (`X-Empresa-Id`, `routes::actuacion`):
//!    ADMIN_TESORERIA todo (también los papeles, los beneficiarios
//!    controladores y los contratos), OPERADOR_PAGOS conversiones y pagos
//!    dentro de sus límites por operación y por día ([`SolicitudPapel`]),
//!    AUDITOR_EXTERNO solo lectura. [`papel_para_actuar`], [`actuacion`] y
//!    [`operaciones`] (la bitácora de lo que cada persona hizo por la
//!    empresa).
//!
//! La base de datos repite cada regla (`kyc.fn_empresa_coherente`,
//! `kyc.fn_usuario_empresa_coherente`, `kyc.puede_operar`,
//! `kyc.autorizar_por_papel`); este módulo responde antes y con un error
//! claro. Los papeles quedan en la historia y dan visibilidad (RLS).

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

use super::{controladores, email_valido, representante, rfc, texto};
use crate::{
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
    models::kyc::{EstatusKyc, TipoPersona},
    pld,
};

/// `kyc.empresas_perfil.estado`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EstadoEmpresa {
    EnRevision,
    Verificada,
    Rechazada,
}

/// `kyc.usuarios_empresa.rol`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RolEmpresa {
    AdminTesoreria,
    OperadorPagos,
    AuditorExterno,
}

/// Lo que una ruta pide a quien actúa por la empresa (0037).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Permiso {
    /// Leer la bóveda, el centro fiscal, la reserva y los documentos.
    Lectura,
    /// Cotizar, convertir y pagar (dentro de los límites de un OPERADOR_PAGOS).
    Operacion,
    /// Los papeles, los beneficiarios controladores y los contratos de la empresa.
    Administracion,
}

impl RolEmpresa {
    pub fn permite(self, p: Permiso) -> bool {
        match self {
            RolEmpresa::AdminTesoreria => true,
            RolEmpresa::OperadorPagos => p != Permiso::Administracion,
            RolEmpresa::AuditorExterno => p == Permiso::Lectura,
        }
    }
}

/// `kyc.usuarios_empresa.estado`: PENDIENTE de la respuesta de la persona,
/// ACTIVO (aceptó), RECHAZADO (no aceptó) o REVOCADO (por la empresa).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EstadoPapel {
    Pendiente,
    Activo,
    Rechazado,
    Revocado,
}

// -----------------------------------------------------------------------------
// Captura
// -----------------------------------------------------------------------------

/// El acta constitutiva: la escritura pública y su fedatario (notario o
/// corredor público).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActaConstitutiva {
    pub numero_escritura: String,
    pub fedatario_nombre: String,
    pub fedatario_numero: String,
    /// Entidad federativa del fedatario.
    pub entidad: String,
}

/// El representante legal: una persona física con su propia cuenta, y su poder.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatosRepresentante {
    /// El correo de su cuenta de persona física.
    pub email: String,
    /// La escritura del poder notarial y su fecha.
    pub poder_numero_escritura: String,
    pub poder_fecha: NaiveDate,
}

/// `POST /kyc/empresa`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatosEmpresa {
    pub rfc: String,
    pub razon_social: String,
    pub fecha_constitucion: NaiveDate,
    pub acta: ActaConstitutiva,
    /// Folio mercantil electrónico del Registro Público de Comercio.
    pub folio_mercantil: String,
    pub representante: DatosRepresentante,
}

/// Los datos validados, como se guardan.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
struct Datos {
    rfc: String,
    razon_social: String,
    fecha_constitucion: NaiveDate,
    acta_numero_escritura: String,
    acta_fedatario_nombre: String,
    acta_fedatario_numero: String,
    acta_entidad: String,
    folio_mercantil: String,
    representante_cliente_id: Uuid,
    poder_numero_escritura: String,
    poder_fecha: NaiveDate,
}

/// Aviso de la captura: no la impide; la mesa de KYC lo revisa.
const FECHA_RFC_DISTINTA: &str =
    "la fecha del RFC no coincide con la fecha de constitución del acta; la mesa de KYC lo revisará";

fn fecha_minima() -> NaiveDate {
    NaiveDate::from_ymd_opt(1900, 1, 1).expect("fecha válida")
}

/// Texto libre de 2 a `max` caracteres, sin caracteres de control.
fn texto_libre(campo: &str, v: &str, max: usize) -> AppResult<String> {
    let t = texto::texto_corto(campo, v, max).map_err(AppError::validacion)?;
    if t.chars().count() < 2 {
        return Err(AppError::validacion(format!("{campo} debe tener al menos 2 caracteres")));
    }
    Ok(t)
}

/// Un número de escritura, de fedatario o un folio, como los CHECK de la
/// tabla: empieza con una letra o un dígito; sin espacios; los signos de
/// `signos`; hasta `max` caracteres.
pub(crate) fn clave(campo: &str, v: &str, signos: &str, max: usize) -> AppResult<String> {
    let t = v.trim();
    let mut c = t.chars();
    let valida = c.next().is_some_and(|p| p.is_ascii_alphanumeric())
        && c.all(|ch| ch.is_ascii_alphanumeric() || signos.contains(ch))
        && t.chars().count() <= max;
    if !valida {
        let permitidos: Vec<String> = signos.chars().map(String::from).collect();
        return Err(AppError::validacion(format!(
            "{campo}: hasta {max} letras o dígitos (sin acentos ni espacios; también {})",
            permitidos.join(" ")
        )));
    }
    Ok(t.to_owned())
}

pub(crate) fn email_de(campo: &str, v: &str) -> AppResult<String> {
    let email = v.trim().to_lowercase();
    if email.len() > 254 || !email_valido(&email) {
        return Err(AppError::validacion(format!("{campo} inválido")));
    }
    Ok(email)
}

/// Valida la captura contra la fecha `hoy` (CDMX). Devuelve los datos sin el
/// representante (se busca por su correo) y su correo.
fn validar(d: &DatosEmpresa, hoy: NaiveDate) -> AppResult<(Datos, String)> {
    let rfc = rfc::validar_persona_moral(&d.rfc).map_err(|e| AppError::validacion(e.to_string()))?;
    let razon_social = texto_libre("razon_social", &d.razon_social, 250)?;
    if d.fecha_constitucion < fecha_minima() || d.fecha_constitucion > hoy {
        return Err(AppError::validacion("fecha_constitucion: la del acta constitutiva, desde 1900 y no futura"));
    }
    let acta_numero_escritura = clave("acta.numero_escritura", &d.acta.numero_escritura, "/-", 30)?;
    let acta_fedatario_nombre = texto_libre("acta.fedatario_nombre", &d.acta.fedatario_nombre, 200)?;
    let acta_fedatario_numero = clave("acta.fedatario_numero", &d.acta.fedatario_numero, "-", 10)?;
    let acta_entidad = texto_libre("acta.entidad", &d.acta.entidad, 60)?;
    let folio_mercantil = clave("folio_mercantil", &d.folio_mercantil, "*/-", 40)?;
    let email = email_de("representante.email", &d.representante.email)?;
    let poder_numero_escritura =
        clave("representante.poder_numero_escritura", &d.representante.poder_numero_escritura, "/-", 30)?;
    let poder_fecha = d.representante.poder_fecha;
    if poder_fecha < d.fecha_constitucion || poder_fecha > hoy {
        return Err(AppError::validacion(
            "representante.poder_fecha: no anterior a la constitución de la empresa y no futura",
        ));
    }
    let datos = Datos {
        rfc,
        razon_social,
        fecha_constitucion: d.fecha_constitucion,
        acta_numero_escritura,
        acta_fedatario_nombre,
        acta_fedatario_numero,
        acta_entidad,
        folio_mercantil,
        representante_cliente_id: Uuid::nil(),
        poder_numero_escritura,
        poder_fecha,
    };
    Ok((datos, email))
}

fn advertencias(rfc_moral: &str, fecha_constitucion: NaiveDate) -> Vec<String> {
    if rfc::coincide_con_la_constitucion(rfc_moral, fecha_constitucion) {
        Vec::new()
    } else {
        vec![FECHA_RFC_DISTINTA.to_owned()]
    }
}

fn solo_persona_moral() -> AppError {
    AppError::negocio(
        "EMPRESA_SOLO_PERSONA_MORAL",
        "el expediente y los usuarios de una empresa son de su propia cuenta de persona moral",
    )
}

pub(crate) fn persona_invalida(quien: &str) -> AppError {
    AppError::negocio(
        "PERSONA_NO_REGISTRADA",
        format!("{quien} debe tener su propia cuenta de persona física registrada con ese correo"),
    )
}

async fn tipo_de(tx: &mut Tx, cliente_id: Uuid) -> AppResult<(TipoPersona, EstatusKyc)> {
    sqlx::query_as("SELECT tipo_persona, estatus_kyc FROM kyc.clientes WHERE id = $1")
        .bind(cliente_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| AppError::no_encontrado("cliente no encontrado"))
}

pub(crate) async fn exigir_persona_moral(tx: &mut Tx, cliente_id: Uuid) -> AppResult<EstatusKyc> {
    match tipo_de(tx, cliente_id).await? {
        (TipoPersona::Moral, estatus) => Ok(estatus),
        (TipoPersona::Fisica, _) => Err(solo_persona_moral()),
    }
}

/// El cliente persona física (con acceso de cliente, no personal interno)
/// de ese correo.
pub(crate) async fn persona_fisica(tx: &mut Tx, email: &str) -> AppResult<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT c.id FROM kyc.clientes c \
          WHERE lower(c.email) = $1 AND c.tipo_persona = 'FISICA' \
            AND EXISTS (SELECT 1 FROM kyc.credenciales k WHERE k.cliente_id = c.id AND k.rol = 'CLIENTE')",
    )
    .bind(email)
    .fetch_optional(&mut **tx)
    .await?)
}

async fn puede_operar(tx: &mut Tx, cliente_id: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar("SELECT kyc.puede_operar($1)").bind(cliente_id).fetch_one(&mut **tx).await?)
}

/// Resultado de [`guardar`].
#[derive(Debug, Clone)]
pub struct Guardado {
    pub vista: VistaEmpresa,
    /// Primer envío (201); si no, corrección o el mismo envío (200).
    pub creado: bool,
}

/// Captura o corrige el expediente de la empresa `empresa_id` (su propia
/// sesión) y deja a su representante legal con el papel de representante
/// pendiente de su aceptación (o aceptado, si ya lo había aceptado).
pub async fn guardar(pool: &PgPool, empresa_id: Uuid, d: &DatosEmpresa, hoy: NaiveDate) -> AppResult<Guardado> {
    let (mut datos, email) = validar(d, hoy)?;
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    datos.representante_cliente_id =
        persona_fisica(&mut tx, &email).await?.ok_or_else(|| persona_invalida("el representante legal"))?;

    let actual: Option<(EstadoEmpresa, Datos)> = sqlx::query_as::<_, FilaEstado>(sqlx::AssertSqlSafe(format!(
        "SELECT estado, {COLUMNAS_DATOS} FROM kyc.empresas_perfil WHERE cliente_id = $1 FOR UPDATE"
    )))
    .bind(empresa_id)
    .fetch_optional(&mut *tx)
    .await?
    .map(|f| (f.estado, f.datos));
    if matches!(actual, Some((EstadoEmpresa::Verificada, _))) {
        return Err(AppError::conflicto(
            "EMPRESA_VERIFICADA",
            "el expediente de la empresa ya está verificado; un cambio de datos o de representante se tramita con la \
             mesa de KYC",
        ));
    }
    let en_uso: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM kyc.empresas_perfil WHERE rfc = $1 AND cliente_id <> $2) \
             OR EXISTS (SELECT 1 FROM kyc.clientes WHERE rfc = $1 AND id <> $2)",
    )
    .bind(&datos.rfc)
    .bind(empresa_id)
    .fetch_one(&mut *tx)
    .await?;
    if en_uso {
        return Err(AppError::conflicto("IDENTIDAD_REGISTRADA", "ese RFC ya está registrado en otra cuenta"));
    }

    let creado = actual.is_none();
    match actual {
        None => {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO kyc.empresas_perfil (cliente_id, {COLUMNAS_DATOS}) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)"
            )))
            .bind(empresa_id)
            .bind(&datos.rfc)
            .bind(&datos.razon_social)
            .bind(datos.fecha_constitucion)
            .bind(&datos.acta_numero_escritura)
            .bind(&datos.acta_fedatario_nombre)
            .bind(&datos.acta_fedatario_numero)
            .bind(&datos.acta_entidad)
            .bind(&datos.folio_mercantil)
            .bind(datos.representante_cliente_id)
            .bind(&datos.poder_numero_escritura)
            .bind(datos.poder_fecha)
            .execute(&mut *tx)
            .await?;
        }
        // El mismo envío, todavía en revisión: no lo manda al final de la fila
        // ni deja sin efecto la revisión en curso.
        Some((EstadoEmpresa::EnRevision, ref previos)) if *previos == datos => {}
        Some(_) => {
            sqlx::query(
                "UPDATE kyc.empresas_perfil \
                    SET rfc = $2, razon_social = $3, fecha_constitucion = $4, acta_numero_escritura = $5, \
                        acta_fedatario_nombre = $6, acta_fedatario_numero = $7, acta_entidad = $8, \
                        folio_mercantil = $9, representante_cliente_id = $10, poder_numero_escritura = $11, \
                        poder_fecha = $12, estado = 'EN_REVISION' \
                  WHERE cliente_id = $1",
            )
            .bind(empresa_id)
            .bind(&datos.rfc)
            .bind(&datos.razon_social)
            .bind(datos.fecha_constitucion)
            .bind(&datos.acta_numero_escritura)
            .bind(&datos.acta_fedatario_nombre)
            .bind(&datos.acta_fedatario_numero)
            .bind(&datos.acta_entidad)
            .bind(&datos.folio_mercantil)
            .bind(datos.representante_cliente_id)
            .bind(&datos.poder_numero_escritura)
            .bind(datos.poder_fecha)
            .execute(&mut *tx)
            .await?;
        }
    }
    asegurar_representante(&mut tx, empresa_id, datos.representante_cliente_id).await?;
    let vista = vista_tx(&mut tx, empresa_id).await?;
    tx.commit().await?;
    tracing::info!(empresa = %empresa_id, creado, "expediente de empresa enviado a revisión");
    Ok(Guardado { vista, creado })
}

/// El papel de representante, vigente y de quien el expediente nombra: si
/// era de otra persona, se revoca; si no hay uno vigente (o el representante
/// lo había rechazado), se le otorga de nuevo.
async fn asegurar_representante(tx: &mut Tx, empresa_id: Uuid, representante: Uuid) -> AppResult<()> {
    let vigente: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, usuario_id FROM kyc.usuarios_empresa \
          WHERE empresa_id = $1 AND es_representante AND estado IN ('PENDIENTE', 'ACTIVO') FOR UPDATE",
    )
    .bind(empresa_id)
    .fetch_optional(&mut **tx)
    .await?;
    match vigente {
        Some((_, usuario)) if usuario == representante => return Ok(()),
        Some((id, _)) => {
            sqlx::query("UPDATE kyc.usuarios_empresa SET estado = 'REVOCADO', revocado_por = $2 WHERE id = $1")
                .bind(id)
                .bind(empresa_id)
                .execute(&mut **tx)
                .await?;
        }
        None => {}
    }
    sqlx::query(
        "INSERT INTO kyc.usuarios_empresa (empresa_id, usuario_id, rol, es_representante, otorgado_por) \
         VALUES ($1, $2, 'ADMIN_TESORERIA', TRUE, $1)",
    )
    .bind(empresa_id)
    .bind(representante)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

// -----------------------------------------------------------------------------
// Lectura
// -----------------------------------------------------------------------------

const COLUMNAS_DATOS: &str = "rfc, razon_social, fecha_constitucion, acta_numero_escritura, acta_fedatario_nombre, \
     acta_fedatario_numero, acta_entidad, folio_mercantil, representante_cliente_id, poder_numero_escritura, poder_fecha";

#[derive(sqlx::FromRow)]
struct FilaEstado {
    estado: EstadoEmpresa,
    #[sqlx(flatten)]
    datos: Datos,
}

#[derive(sqlx::FromRow)]
struct FilaExpediente {
    #[sqlx(flatten)]
    datos: Datos,
    estado: EstadoEmpresa,
    motivo_rechazo: Option<String>,
    revisado_por: Option<Uuid>,
    revisado_en: Option<DateTime<Utc>>,
    enviado_en: DateTime<Utc>,
    representante_email: String,
    representante_nombre: String,
    representante_rfc: Option<String>,
    representante_estatus: EstatusKyc,
    representante_identidad_verificada: bool,
    aceptacion: Option<EstadoPapel>,
}

const CONSULTA_EXPEDIENTE: &str = "SELECT e.rfc::text AS rfc, e.razon_social, e.fecha_constitucion, \
            e.acta_numero_escritura, e.acta_fedatario_nombre, e.acta_fedatario_numero, e.acta_entidad, \
            e.folio_mercantil, e.representante_cliente_id, e.poder_numero_escritura, e.poder_fecha, e.estado, \
            e.motivo_rechazo, e.revisado_por, e.revisado_en, e.enviado_en, \
            r.email AS representante_email, \
            concat_ws(' ', r.nombre, r.apellido_paterno, r.apellido_materno) AS representante_nombre, \
            r.rfc::text AS representante_rfc, r.estatus_kyc AS representante_estatus, \
            (r.estatus_kyc = 'VERIFICADO' AND rp.estado_kyc IS NOT DISTINCT FROM 'VERIFICADO') \
                AS representante_identidad_verificada, \
            u.estado AS aceptacion \
       FROM kyc.empresas_perfil e \
       JOIN kyc.clientes r ON r.id = e.representante_cliente_id \
       LEFT JOIN kyc.kyc_perfiles rp ON rp.cliente_id = r.id \
       LEFT JOIN LATERAL (SELECT x.estado FROM kyc.usuarios_empresa x \
                           WHERE x.empresa_id = e.cliente_id AND x.usuario_id = e.representante_cliente_id \
                             AND x.es_representante \
                           ORDER BY x.otorgado_en DESC, x.id DESC LIMIT 1) u ON TRUE \
      WHERE e.cliente_id = $1";

/// El acta constitutiva, como se capturó.
#[derive(Debug, Clone, Serialize)]
pub struct Acta {
    pub numero_escritura: String,
    pub fedatario_nombre: String,
    pub fedatario_numero: String,
    pub entidad: String,
}

/// El representante legal, para la empresa.
#[derive(Debug, Clone, Serialize)]
pub struct Representante {
    pub email: String,
    /// Su nombre, una vez que aceptó la representación.
    pub nombre: Option<String>,
    pub poder_numero_escritura: String,
    pub poder_fecha: NaiveDate,
    /// Su respuesta al papel de representante: PENDIENTE, ACTIVO (aceptó) o
    /// RECHAZADO (la empresa corrige el expediente para invitarlo de nuevo o
    /// nombrar a otro).
    pub aceptacion: Option<EstadoPapel>,
}

/// El expediente de la empresa.
#[derive(Debug, Clone, Serialize)]
pub struct Expediente {
    pub rfc: String,
    pub razon_social: String,
    pub fecha_constitucion: NaiveDate,
    pub acta: Acta,
    pub folio_mercantil: String,
    pub representante: Representante,
    pub estado: EstadoEmpresa,
    /// El motivo de un expediente RECHAZADO.
    pub motivo_rechazo: Option<String>,
    /// El envío que se revisa (o que se dictaminó).
    pub enviado_en: DateTime<Utc>,
    pub revisado_en: Option<DateTime<Utc>>,
}

/// `GET|POST /kyc/empresa`.
#[derive(Debug, Clone, Serialize)]
pub struct VistaEmpresa {
    pub cliente_id: Uuid,
    /// La cuenta de la empresa (`kyc.clientes.estatus_kyc`): PENDIENTE hasta
    /// que la mesa de KYC verifica su expediente.
    pub estatus_cuenta: EstatusKyc,
    /// `None` mientras la empresa no envía su expediente.
    pub expediente: Option<Expediente>,
    /// Avisos sobre los datos del expediente (no impiden el envío; la mesa
    /// de KYC los revisa).
    pub advertencias: Vec<String>,
}

impl FilaExpediente {
    fn expediente(&self, nombre_siempre: bool) -> Expediente {
        let d = &self.datos;
        let acepto = self.aceptacion == Some(EstadoPapel::Activo);
        Expediente {
            rfc: d.rfc.clone(),
            razon_social: d.razon_social.clone(),
            fecha_constitucion: d.fecha_constitucion,
            acta: Acta {
                numero_escritura: d.acta_numero_escritura.clone(),
                fedatario_nombre: d.acta_fedatario_nombre.clone(),
                fedatario_numero: d.acta_fedatario_numero.clone(),
                entidad: d.acta_entidad.clone(),
            },
            folio_mercantil: d.folio_mercantil.clone(),
            representante: Representante {
                email: self.representante_email.clone(),
                nombre: (nombre_siempre || acepto).then(|| self.representante_nombre.clone()),
                poder_numero_escritura: d.poder_numero_escritura.clone(),
                poder_fecha: d.poder_fecha,
                aceptacion: self.aceptacion,
            },
            estado: self.estado,
            motivo_rechazo: self.motivo_rechazo.clone(),
            enviado_en: self.enviado_en,
            revisado_en: self.revisado_en,
        }
    }
}

async fn fila_expediente(tx: &mut Tx, empresa_id: Uuid) -> AppResult<Option<FilaExpediente>> {
    Ok(sqlx::query_as(CONSULTA_EXPEDIENTE).bind(empresa_id).fetch_optional(&mut **tx).await?)
}

async fn vista_tx(tx: &mut Tx, empresa_id: Uuid) -> AppResult<VistaEmpresa> {
    let estatus_cuenta = exigir_persona_moral(tx, empresa_id).await?;
    let fila = fila_expediente(tx, empresa_id).await?;
    let advertencias =
        fila.as_ref().map(|f| advertencias(&f.datos.rfc, f.datos.fecha_constitucion)).unwrap_or_default();
    Ok(VistaEmpresa {
        cliente_id: empresa_id,
        estatus_cuenta,
        expediente: fila.map(|f| f.expediente(false)),
        advertencias,
    })
}

/// El expediente de la empresa de la sesión (`GET /kyc/empresa`).
pub async fn ver(pool: &PgPool, empresa_id: Uuid) -> AppResult<VistaEmpresa> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let vista = vista_tx(&mut tx, empresa_id).await?;
    tx.commit().await?;
    Ok(vista)
}

// -----------------------------------------------------------------------------
// Papeles
// -----------------------------------------------------------------------------

/// `POST /empresa/usuarios`: la persona (por el correo de su cuenta), su papel
/// y, para un OPERADOR_PAGOS (0037), sus límites en pesos: lo más que saca de la
/// empresa una operación y un día (hora de la Ciudad de México). No cambian:
/// se revoca el papel y se otorga otro.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudPapel {
    pub email: String,
    pub rol: RolEmpresa,
    #[serde(default, with = "rust_decimal::serde::str_option")]
    pub limite_operacion: Option<Decimal>,
    #[serde(default, with = "rust_decimal::serde::str_option")]
    pub limite_diario: Option<Decimal>,
}

/// Los límites de un papel: solo y siempre los de un OPERADOR_PAGOS.
fn limites(s: &SolicitudPapel) -> AppResult<(Option<Decimal>, Option<Decimal>)> {
    let maximo = Decimal::new(99_999_999_999, 2);
    let valido = |d: Decimal| d > Decimal::ZERO && d.normalize().scale() <= 2 && d <= maximo;
    match (s.rol, s.limite_operacion, s.limite_diario) {
        (RolEmpresa::OperadorPagos, Some(op), Some(dia)) => {
            if !valido(op) || !valido(dia) {
                return Err(AppError::validacion(
                    "los límites van en pesos: mayores que cero, con hasta dos decimales y hasta 999,999,999.99",
                ));
            }
            if op > dia {
                return Err(AppError::validacion("limite_operacion no puede exceder limite_diario"));
            }
            Ok((Some(op.round_dp(2)), Some(dia.round_dp(2))))
        }
        (RolEmpresa::OperadorPagos, _, _) => {
            Err(AppError::validacion("un OPERADOR_PAGOS lleva sus límites: limite_operacion y limite_diario, en pesos"))
        }
        (_, None, None) => Ok((None, None)),
        _ => Err(AppError::validacion(
            "solo un OPERADOR_PAGOS lleva límites (ADMIN_TESORERIA no tiene; AUDITOR_EXTERNO no opera)",
        )),
    }
}

/// La empresa, para quien tiene (o tuvo) un papel en ella.
#[derive(Debug, Clone, Serialize)]
pub struct EmpresaResumen {
    pub cliente_id: Uuid,
    pub razon_social: String,
    pub rfc: String,
    pub estado: EstadoEmpresa,
}

/// La persona de un papel, para la empresa.
#[derive(Debug, Clone, Serialize)]
pub struct Persona {
    pub email: String,
    /// Su nombre, una vez que aceptó el papel.
    pub nombre: Option<String>,
}

/// Un papel, visto por la empresa (con su historia).
#[derive(Debug, Clone, Serialize)]
pub struct PapelEnEmpresa {
    pub id: Uuid,
    pub persona: Persona,
    pub rol: RolEmpresa,
    pub es_representante: bool,
    pub estado: EstadoPapel,
    /// Solo OPERADOR_PAGOS (0037): por operación y por día, en pesos.
    #[serde(with = "rust_decimal::serde::str_option")]
    pub limite_operacion: Option<Decimal>,
    #[serde(with = "rust_decimal::serde::str_option")]
    pub limite_diario: Option<Decimal>,
    pub otorgado_en: DateTime<Utc>,
    pub respondido_en: Option<DateTime<Utc>>,
    pub revocado_en: Option<DateTime<Utc>>,
}

/// Un papel, visto por la persona que lo tiene (o a quien se le ofreció).
#[derive(Debug, Clone, Serialize)]
pub struct PapelPropio {
    pub id: Uuid,
    pub empresa: EmpresaResumen,
    pub rol: RolEmpresa,
    pub es_representante: bool,
    pub estado: EstadoPapel,
    #[serde(with = "rust_decimal::serde::str_option")]
    pub limite_operacion: Option<Decimal>,
    #[serde(with = "rust_decimal::serde::str_option")]
    pub limite_diario: Option<Decimal>,
    pub otorgado_en: DateTime<Utc>,
    pub respondido_en: Option<DateTime<Utc>>,
    pub revocado_en: Option<DateTime<Utc>>,
}

/// `GET /empresa/usuarios`.
#[derive(Debug, Clone, Serialize)]
pub struct VistaUsuarios {
    /// Sesión de una empresa con su expediente: el resumen de la empresa...
    pub empresa: Option<EmpresaResumen>,
    /// ...y todos sus papeles, con su historia.
    pub usuarios: Vec<PapelEnEmpresa>,
    /// Sesión de una persona física: sus papeles en empresas, las
    /// invitaciones pendientes incluidas.
    pub papeles: Vec<PapelPropio>,
}

#[derive(sqlx::FromRow)]
struct FilaPapel {
    id: Uuid,
    rol: RolEmpresa,
    es_representante: bool,
    estado: EstadoPapel,
    limite_operacion_mxn: Option<Decimal>,
    limite_diario_mxn: Option<Decimal>,
    otorgado_en: DateTime<Utc>,
    respondido_en: Option<DateTime<Utc>>,
    revocado_en: Option<DateTime<Utc>>,
    email: String,
    nombre: String,
    empresa_id: Uuid,
    razon_social: String,
    rfc: String,
    estado_empresa: EstadoEmpresa,
}

const CONSULTA_PAPELES: &str = "SELECT u.id, u.rol, u.es_representante, u.estado, u.limite_operacion_mxn, \
            u.limite_diario_mxn, u.otorgado_en, u.respondido_en, \
            u.revocado_en, p.email, concat_ws(' ', p.nombre, p.apellido_paterno, p.apellido_materno) AS nombre, \
            u.empresa_id, e.razon_social, e.rfc::text AS rfc, e.estado AS estado_empresa \
       FROM kyc.usuarios_empresa u \
       JOIN kyc.clientes p ON p.id = u.usuario_id \
       JOIN kyc.empresas_perfil e ON e.cliente_id = u.empresa_id";

impl FilaPapel {
    fn en_empresa(self, nombre_siempre: bool) -> PapelEnEmpresa {
        let acepto = self.estado == EstadoPapel::Activo;
        PapelEnEmpresa {
            id: self.id,
            persona: Persona { email: self.email, nombre: (nombre_siempre || acepto).then_some(self.nombre) },
            rol: self.rol,
            es_representante: self.es_representante,
            estado: self.estado,
            limite_operacion: self.limite_operacion_mxn,
            limite_diario: self.limite_diario_mxn,
            otorgado_en: self.otorgado_en,
            respondido_en: self.respondido_en,
            revocado_en: self.revocado_en,
        }
    }

    fn propio(self) -> PapelPropio {
        PapelPropio {
            id: self.id,
            empresa: EmpresaResumen {
                cliente_id: self.empresa_id,
                razon_social: self.razon_social,
                rfc: self.rfc,
                estado: self.estado_empresa,
            },
            rol: self.rol,
            es_representante: self.es_representante,
            estado: self.estado,
            limite_operacion: self.limite_operacion_mxn,
            limite_diario: self.limite_diario_mxn,
            otorgado_en: self.otorgado_en,
            respondido_en: self.respondido_en,
            revocado_en: self.revocado_en,
        }
    }
}

async fn papeles_de_empresa(tx: &mut Tx, empresa_id: Uuid) -> AppResult<Vec<FilaPapel>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{CONSULTA_PAPELES} WHERE u.empresa_id = $1 ORDER BY u.otorgado_en, u.id"
    )))
    .bind(empresa_id)
    .fetch_all(&mut **tx)
    .await?)
}

async fn papel(tx: &mut Tx, id: Uuid) -> AppResult<FilaPapel> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!("{CONSULTA_PAPELES} WHERE u.id = $1")))
        .bind(id)
        .fetch_one(&mut **tx)
        .await?)
}

/// Los papeles de la sesión: los de su empresa (sesión de una persona moral)
/// o los suyos en empresas (sesión de una persona física).
pub async fn usuarios(pool: &PgPool, cliente_id: Uuid) -> AppResult<VistaUsuarios> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let vista = match tipo_de(&mut tx, cliente_id).await?.0 {
        TipoPersona::Moral => {
            let empresa: Option<EmpresaResumen> = sqlx::query_as::<_, (Uuid, String, String, EstadoEmpresa)>(
                "SELECT cliente_id, razon_social, rfc::text, estado FROM kyc.empresas_perfil WHERE cliente_id = $1",
            )
            .bind(cliente_id)
            .fetch_optional(&mut *tx)
            .await?
            .map(|(cliente_id, razon_social, rfc, estado)| EmpresaResumen { cliente_id, razon_social, rfc, estado });
            let usuarios = match empresa {
                Some(_) => {
                    papeles_de_empresa(&mut tx, cliente_id).await?.into_iter().map(|f| f.en_empresa(false)).collect()
                }
                None => Vec::new(),
            };
            VistaUsuarios { empresa, usuarios, papeles: Vec::new() }
        }
        TipoPersona::Fisica => {
            let papeles: Vec<FilaPapel> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "{CONSULTA_PAPELES} WHERE u.usuario_id = $1 ORDER BY u.otorgado_en DESC, u.id"
            )))
            .bind(cliente_id)
            .fetch_all(&mut *tx)
            .await?;
            VistaUsuarios {
                empresa: None,
                usuarios: Vec::new(),
                papeles: papeles.into_iter().map(FilaPapel::propio).collect(),
            }
        }
    };
    tx.commit().await?;
    Ok(vista)
}

/// El papel vigente de una persona en la empresa, al otorgar otro.
#[derive(sqlx::FromRow)]
struct PapelVigente {
    id: Uuid,
    rol: RolEmpresa,
    es_representante: bool,
    limite_operacion_mxn: Option<Decimal>,
    limite_diario_mxn: Option<Decimal>,
}

/// Resultado de [`otorgar`].
#[derive(Debug, Clone)]
pub struct Otorgado {
    pub papel: PapelEnEmpresa,
    /// Un papel nuevo (201); si no, el mismo papel vigente (200).
    pub creado: bool,
}

/// La empresa verificada otorga un papel a una persona física registrada,
/// pendiente de su aceptación. Repetir la misma solicitud devuelve el papel
/// vigente; otro papel vigente para la misma persona se revoca antes.
pub async fn otorgar(pool: &PgPool, empresa_id: Uuid, s: &SolicitudPapel) -> AppResult<Otorgado> {
    let email = email_de("email", &s.email)?;
    let (limite_operacion, limite_diario) = limites(s)?;
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let estado: Option<EstadoEmpresa> =
        sqlx::query_scalar("SELECT estado FROM kyc.empresas_perfil WHERE cliente_id = $1")
            .bind(empresa_id)
            .fetch_optional(&mut *tx)
            .await?;
    if estado != Some(EstadoEmpresa::Verificada) {
        return Err(AppError::negocio(
            "EMPRESA_NO_VERIFICADA",
            "la empresa delega su tesorería una vez que la mesa de KYC verifica su expediente",
        ));
    }
    if !puede_operar(&mut tx, empresa_id).await? {
        return Err(AppError::OperacionNoDisponible);
    }
    let usuario = persona_fisica(&mut tx, &email).await?.ok_or_else(|| persona_invalida("la persona"))?;
    let vigente: Option<PapelVigente> = sqlx::query_as(
        "SELECT id, rol, es_representante, limite_operacion_mxn, limite_diario_mxn FROM kyc.usuarios_empresa \
          WHERE empresa_id = $1 AND usuario_id = $2 AND estado IN ('PENDIENTE', 'ACTIVO') FOR UPDATE",
    )
    .bind(empresa_id)
    .bind(usuario)
    .fetch_optional(&mut *tx)
    .await?;
    let (id, creado) = match vigente {
        Some(v)
            if v.rol == s.rol
                && !v.es_representante
                && (v.limite_operacion_mxn, v.limite_diario_mxn) == (limite_operacion, limite_diario) =>
        {
            (v.id, false)
        }
        Some(_) => return Err(papel_vigente()),
        None => {
            let id: Uuid = sqlx::query_scalar(
                "INSERT INTO kyc.usuarios_empresa (empresa_id, usuario_id, rol, otorgado_por, limite_operacion_mxn, \
                        limite_diario_mxn) \
                 VALUES ($1, $2, $3, $1, $4, $5) RETURNING id",
            )
            .bind(empresa_id)
            .bind(usuario)
            .bind(s.rol)
            .bind(limite_operacion)
            .bind(limite_diario)
            .fetch_one(&mut *tx)
            .await?;
            (id, true)
        }
    };
    let papel = papel(&mut tx, id).await?.en_empresa(false);
    tx.commit().await?;
    if creado {
        tracing::info!(empresa = %empresa_id, papel = %id, rol = ?s.rol, "papel de tesorería otorgado");
    }
    Ok(Otorgado { papel, creado })
}

pub(crate) fn papel_vigente() -> AppError {
    AppError::conflicto(
        "PAPEL_VIGENTE",
        "esa persona ya tiene un papel vigente en la empresa (otro papel u otros límites); revócalo antes de otorgarle \
         otro",
    )
}

// -----------------------------------------------------------------------------
// Actuar por la empresa (0037)
// -----------------------------------------------------------------------------

/// El papel ACTIVO con el que una persona actúa por la empresa.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PapelActivo {
    pub id: Uuid,
    pub rol: RolEmpresa,
}

/// El papel ACTIVO de `persona_id` en la persona moral `empresa_id`, si la
/// persona está en condiciones de operar (su KYC). Lo lee la capa de las rutas
/// antes de abrir el alcance de la actuación.
pub async fn papel_para_actuar(pool: &PgPool, empresa_id: Uuid, persona_id: Uuid) -> AppResult<Option<PapelActivo>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    let papel: Option<(Uuid, RolEmpresa)> = sqlx::query_as(
        "SELECT u.id, u.rol FROM kyc.usuarios_empresa u JOIN kyc.clientes c ON c.id = u.empresa_id \
          WHERE u.empresa_id = $1 AND u.usuario_id = $2 AND u.estado = 'ACTIVO' AND c.tipo_persona = 'MORAL' \
            AND kyc.puede_operar($2)",
    )
    .bind(empresa_id)
    .bind(persona_id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(papel.map(|(id, rol)| PapelActivo { id, rol }))
}

/// Lo que permite el papel de quien actúa.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Permisos {
    pub lectura: bool,
    pub operacion: bool,
    pub administracion: bool,
}

/// `GET /empresa/actuacion`: la empresa por la que actúa la persona, su papel,
/// lo que le permite y, si es OPERADOR_PAGOS, sus límites y lo usado hoy.
#[derive(Debug, Clone, Serialize)]
pub struct VistaActuacion {
    pub empresa: EmpresaResumen,
    pub papel_id: Uuid,
    pub rol: RolEmpresa,
    pub permisos: Permisos,
    #[serde(with = "rust_decimal::serde::str_option")]
    pub limite_operacion: Option<Decimal>,
    #[serde(with = "rust_decimal::serde::str_option")]
    pub limite_diario: Option<Decimal>,
    /// Lo que ya sacó hoy de la empresa (hora de la Ciudad de México): el cargo
    /// mayor de cada operación.
    #[serde(with = "rust_decimal::serde::str")]
    pub usado_hoy: Decimal,
    /// Lo que le queda hoy, si tiene límite diario.
    #[serde(with = "rust_decimal::serde::str_option")]
    pub disponible_hoy: Option<Decimal>,
}

pub async fn actuacion(pool: &PgPool, empresa_id: Uuid, persona_id: Uuid) -> AppResult<VistaActuacion> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    #[derive(sqlx::FromRow)]
    struct Fila {
        id: Uuid,
        rol: RolEmpresa,
        limite_operacion_mxn: Option<Decimal>,
        limite_diario_mxn: Option<Decimal>,
        razon_social: String,
        rfc: String,
        estado: EstadoEmpresa,
    }
    let fila: Option<Fila> = sqlx::query_as(
        "SELECT u.id, u.rol, u.limite_operacion_mxn, u.limite_diario_mxn, e.razon_social, e.rfc::text AS rfc, \
                e.estado \
           FROM kyc.usuarios_empresa u JOIN kyc.empresas_perfil e ON e.cliente_id = u.empresa_id \
          WHERE u.empresa_id = $1 AND u.usuario_id = $2 AND u.estado = 'ACTIVO'",
    )
    .bind(empresa_id)
    .bind(persona_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Fila {
        id: papel_id,
        rol,
        limite_operacion_mxn: limite_operacion,
        limite_diario_mxn: limite_diario,
        razon_social,
        rfc,
        estado,
    } = fila.ok_or(AppError::RolEmpresaInsuficiente)?;
    let usado_hoy: Decimal = sqlx::query_scalar(
        "SELECT coalesce(sum(m), 0) FROM (\
             SELECT max(o.monto_mxn) AS m FROM kyc.operaciones_empresa o \
              WHERE o.empresa_id = $1 AND o.usuario_id = $2 \
                AND o.creado_en >= ifpe.fin_dia_cdmx(ifpe.dia_cdmx(clock_timestamp()) - 1) \
              GROUP BY o.txid) x",
    )
    .bind(empresa_id)
    .bind(persona_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(VistaActuacion {
        empresa: EmpresaResumen { cliente_id: empresa_id, razon_social, rfc, estado },
        papel_id,
        rol,
        permisos: Permisos {
            lectura: rol.permite(Permiso::Lectura),
            operacion: rol.permite(Permiso::Operacion),
            administracion: rol.permite(Permiso::Administracion),
        },
        limite_operacion,
        limite_diario,
        usado_hoy: usado_hoy.round_dp(2),
        disponible_hoy: limite_diario.map(|l| (l - usado_hoy).max(Decimal::ZERO).round_dp(2)),
    })
}

/// Lo que una persona hizo por la empresa desde su propia sesión.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct OperacionDelegada {
    pub id: i64,
    pub persona_email: String,
    pub persona_nombre: String,
    pub rol: RolEmpresa,
    /// P. ej. MXN_TRANSFERENCIA, ORO_VENTA_ORO, PAPEL_OTORGADO, BENEFICIARIO_ALTA, CONTRATO_ACEPTADO.
    pub accion: String,
    pub referencia_id: Option<Uuid>,
    /// Lo que la escritura sacó de la empresa, valuado en pesos.
    #[serde(with = "rust_decimal::serde::str_option")]
    pub monto_mxn: Option<Decimal>,
    pub creado_en: DateTime<Utc>,
}

/// `GET /empresa/operaciones`: la bitácora de la empresa, lo más reciente primero.
pub async fn operaciones(pool: &PgPool, empresa_id: Uuid, limite: i64) -> AppResult<Vec<OperacionDelegada>> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let filas = sqlx::query_as(
        "SELECT o.id, p.email AS persona_email, \
                concat_ws(' ', p.nombre, p.apellido_paterno, p.apellido_materno) AS persona_nombre, o.rol, o.accion, \
                o.referencia_id, o.monto_mxn, o.creado_en \
           FROM kyc.operaciones_empresa o JOIN kyc.clientes p ON p.id = o.usuario_id \
          WHERE o.empresa_id = $1 \
          ORDER BY o.id DESC LIMIT $2",
    )
    .bind(empresa_id)
    .bind(limite.clamp(1, 500))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}

/// La persona `usuario_id` acepta (`aceptar`) o rechaza un papel pendiente
/// desde su propia sesión. Aceptar exige su identidad verificada. Repetir la
/// misma respuesta devuelve el papel como quedó.
pub async fn responder(pool: &PgPool, usuario_id: Uuid, papel_id: Uuid, aceptar: bool) -> AppResult<PapelPropio> {
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    let estado: EstadoPapel =
        sqlx::query_scalar("SELECT estado FROM kyc.usuarios_empresa WHERE id = $1 AND usuario_id = $2 FOR UPDATE")
            .bind(papel_id)
            .bind(usuario_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::no_encontrado("papel no encontrado"))?;
    let destino = if aceptar { EstadoPapel::Activo } else { EstadoPapel::Rechazado };
    if estado != destino {
        match estado {
            EstadoPapel::Pendiente => {}
            EstadoPapel::Activo => {
                return Err(AppError::conflicto(
                    "PAPEL_RESPONDIDO",
                    "ya aceptaste ese papel; para dejarlo, la empresa lo revoca",
                ))
            }
            EstadoPapel::Rechazado => {
                return Err(AppError::conflicto("PAPEL_RESPONDIDO", "ya rechazaste ese papel"));
            }
            EstadoPapel::Revocado => {
                return Err(AppError::conflicto("PAPEL_RESPONDIDO", "la empresa revocó ese papel"));
            }
        }
        if aceptar {
            pld::cargar_perfil(&mut tx, usuario_id).await?.exigir_operable()?;
            if !puede_operar(&mut tx, usuario_id).await? {
                return Err(AppError::negocio(
                    "KYC_NO_VERIFICADO",
                    "para aceptar un papel en una empresa verifica primero tu identidad",
                ));
            }
        }
        sqlx::query("UPDATE kyc.usuarios_empresa SET estado = $2 WHERE id = $1")
            .bind(papel_id)
            .bind(destino)
            .execute(&mut *tx)
            .await?;
    }
    let papel = papel(&mut tx, papel_id).await?.propio();
    tx.commit().await?;
    Ok(papel)
}

/// La empresa revoca un papel pendiente o aceptado. El del representante
/// legal se cambia en el expediente (antes de verificarlo) o con la mesa de
/// KYC (después). Repetirlo devuelve el papel revocado.
pub async fn revocar(pool: &PgPool, empresa_id: Uuid, papel_id: Uuid) -> AppResult<PapelEnEmpresa> {
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let (estado, es_representante): (EstadoPapel, bool) = sqlx::query_as(
        "SELECT estado, es_representante FROM kyc.usuarios_empresa WHERE id = $1 AND empresa_id = $2 FOR UPDATE",
    )
    .bind(papel_id)
    .bind(empresa_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::no_encontrado("papel no encontrado"))?;
    if es_representante {
        return Err(AppError::negocio(
            "REPRESENTANTE_LEGAL",
            "el representante legal se cambia en el expediente de la empresa; ya verificada, con un cambio de \
             representante",
        ));
    }
    match estado {
        EstadoPapel::Revocado => {}
        EstadoPapel::Rechazado => {
            return Err(AppError::conflicto("PAPEL_RESPONDIDO", "la persona rechazó ese papel; no hay qué revocar"));
        }
        EstadoPapel::Pendiente | EstadoPapel::Activo => {
            sqlx::query("UPDATE kyc.usuarios_empresa SET estado = 'REVOCADO', revocado_por = $2 WHERE id = $1")
                .bind(papel_id)
                .bind(empresa_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    let papel = papel(&mut tx, papel_id).await?.en_empresa(false);
    tx.commit().await?;
    Ok(papel)
}

// -----------------------------------------------------------------------------
// Mesa de KYC
// -----------------------------------------------------------------------------

/// Un expediente en la fila de revisión.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct EmpresaEnRevision {
    pub cliente_id: Uuid,
    pub razon_social: String,
    pub rfc: String,
    pub enviado_en: DateTime<Utc>,
    /// El representante legal ya aceptó la representación (sin eso no se verifica).
    pub representante_acepto: bool,
    /// Sus beneficiarios controladores vigentes (sin uno no se verifica, 0037).
    pub beneficiarios_vigentes: i64,
}

/// La fila de revisión, del envío más antiguo al más reciente.
pub async fn pendientes(pool: &PgPool, limite: i64) -> AppResult<Vec<EmpresaEnRevision>> {
    let mut tx = db::begin_lectura(pool, Rol::KycVerificador).await?;
    let filas = sqlx::query_as(
        "SELECT e.cliente_id, e.razon_social, e.rfc::text AS rfc, e.enviado_en, \
                EXISTS (SELECT 1 FROM kyc.usuarios_empresa u \
                         WHERE u.empresa_id = e.cliente_id AND u.usuario_id = e.representante_cliente_id \
                           AND u.es_representante AND u.estado = 'ACTIVO') AS representante_acepto, \
                (SELECT count(*) FROM kyc.beneficiarios_controladores b \
                  WHERE b.empresa_id = e.cliente_id \
                    AND NOT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores x \
                                     WHERE x.beneficiario_id = b.id)) AS beneficiarios_vigentes \
           FROM kyc.empresas_perfil e \
          WHERE e.estado = 'EN_REVISION' \
          ORDER BY e.enviado_en, e.cliente_id \
          LIMIT $1",
    )
    .bind(limite.clamp(1, 500))
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(filas)
}

/// El representante legal, para la mesa de KYC.
#[derive(Debug, Clone, Serialize)]
pub struct RepresentanteCaso {
    pub cliente_id: Uuid,
    pub nombre: String,
    pub email: String,
    pub rfc: Option<String>,
    pub estatus_kyc: EstatusKyc,
    /// Su cuenta y su expediente biométrico, VERIFICADO.
    pub identidad_verificada: bool,
    pub aceptacion: Option<EstadoPapel>,
}

/// El caso de una empresa para su dictamen.
#[derive(Debug, Clone, Serialize)]
pub struct CasoEmpresa {
    pub cliente_id: Uuid,
    /// El correo de la cuenta de la empresa.
    pub email: String,
    pub estatus_cuenta: EstatusKyc,
    pub expediente: Expediente,
    pub representante: RepresentanteCaso,
    /// La credencial del operador que dictaminó.
    pub revisado_por: Option<Uuid>,
    /// Todos los papeles de la empresa, con su historia.
    pub usuarios: Vec<PapelEnEmpresa>,
    /// Sus beneficiarios controladores, vigentes y dados de baja (0037).
    pub beneficiarios_controladores: controladores::VistaBeneficiarios,
    /// Sus documentos y los cambios de su representante legal (0039).
    pub documentos: Vec<representante::Documento>,
    pub cambios_representante: Vec<representante::VistaCambio>,
    pub advertencias: Vec<String>,
}

async fn caso_tx(tx: &mut Tx, empresa_id: Uuid, operador_id: Uuid) -> AppResult<CasoEmpresa> {
    let fila = fila_expediente(tx, empresa_id)
        .await?
        .ok_or_else(|| AppError::no_encontrado("expediente de empresa no encontrado"))?;
    let (email, estatus_cuenta): (String, EstatusKyc) =
        sqlx::query_as("SELECT email, estatus_kyc FROM kyc.clientes WHERE id = $1")
            .bind(empresa_id)
            .fetch_one(&mut **tx)
            .await?;
    let usuarios = papeles_de_empresa(tx, empresa_id).await?.into_iter().map(|f| f.en_empresa(true)).collect();
    let beneficiarios_controladores = controladores::de_empresa(tx, empresa_id).await?;
    let documentos = representante::documentos_tx(tx, empresa_id).await?;
    let cambios_representante = representante::del_caso(tx, empresa_id, operador_id).await?;
    Ok(CasoEmpresa {
        cliente_id: empresa_id,
        email,
        estatus_cuenta,
        expediente: fila.expediente(true),
        representante: RepresentanteCaso {
            cliente_id: fila.datos.representante_cliente_id,
            nombre: fila.representante_nombre.clone(),
            email: fila.representante_email.clone(),
            rfc: fila.representante_rfc.clone(),
            estatus_kyc: fila.representante_estatus,
            identidad_verificada: fila.representante_identidad_verificada,
            aceptacion: fila.aceptacion,
        },
        revisado_por: fila.revisado_por,
        usuarios,
        beneficiarios_controladores,
        documentos,
        cambios_representante,
        advertencias: advertencias(&fila.datos.rfc, fila.datos.fecha_constitucion),
    })
}

/// El caso de la empresa `empresa_id` (consola de operaciones).
pub async fn caso(pool: &PgPool, empresa_id: Uuid, operador_id: Uuid) -> AppResult<CasoEmpresa> {
    let mut tx = db::begin_lectura(pool, Rol::KycVerificador).await?;
    let caso = caso_tx(&mut tx, empresa_id, operador_id).await?;
    tx.commit().await?;
    Ok(caso)
}

/// `POST /operaciones/kyc/empresas/{id}`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DictamenEmpresa {
    /// VERIFICADA o RECHAZADA.
    pub estado: EstadoEmpresa,
    /// Obligatorio para rechazar: lo lee la empresa.
    #[serde(default)]
    pub motivo: Option<String>,
    /// El `enviado_en` del caso que se revisó: si la empresa corrigió su
    /// expediente después, el dictamen ya no aplica.
    pub enviado_en: DateTime<Utc>,
}

fn desactualizado(mensaje: &str) -> AppError {
    AppError::conflicto("KYC_DICTAMEN_DESACTUALIZADO", mensaje)
}

/// El dictamen del operador `operador_id` sobre el expediente de la empresa
/// `empresa_id`, tal como se envió.
pub async fn dictaminar(
    pool: &PgPool,
    operador_id: Uuid,
    empresa_id: Uuid,
    d: &DictamenEmpresa,
) -> AppResult<CasoEmpresa> {
    // Lo lee la empresa: sin caracteres de control ni invisibles.
    let motivo = d
        .motivo
        .as_deref()
        .filter(|m| !m.trim().is_empty())
        .map(|m| crate::texto::nota_para_cliente("el motivo", m, 1, 500))
        .transpose()
        .map_err(AppError::validacion)?;
    let motivo = motivo.as_deref();
    match (d.estado, motivo) {
        (EstadoEmpresa::EnRevision, _) => {
            return Err(AppError::validacion("el dictamen es VERIFICADA o RECHAZADA"));
        }
        (EstadoEmpresa::Rechazada, None) => {
            return Err(AppError::validacion("para rechazar un expediente indica el motivo"));
        }
        (EstadoEmpresa::Verificada, Some(_)) => {
            return Err(AppError::validacion("un expediente verificado no lleva motivo"));
        }
        _ => {}
    }
    if operador_id == empresa_id {
        return Err(autodictamen());
    }

    super::dictamen::exigir_motivo_neutral(pool, motivo).await?;

    let mut tx = db::begin(pool, Rol::KycVerificador).await?;
    sqlx::query("SELECT set_config('sc.operador_id', $1, true)")
        .bind(operador_id.to_string())
        .execute(&mut *tx)
        .await?;
    let (estado, enviado_en, representante): (EstadoEmpresa, DateTime<Utc>, Uuid) = sqlx::query_as(
        "SELECT estado, enviado_en, representante_cliente_id FROM kyc.empresas_perfil \
          WHERE cliente_id = $1 FOR UPDATE",
    )
    .bind(empresa_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::no_encontrado("expediente de empresa no encontrado"))?;
    if operador_id == representante {
        return Err(autodictamen());
    }
    if estado != EstadoEmpresa::EnRevision {
        return Err(desactualizado("el expediente ya tiene dictamen; vuelve a cargar la fila"));
    }
    if enviado_en != d.enviado_en {
        return Err(desactualizado("la empresa corrigió su expediente después de tu revisión; vuelve a cargarlo"));
    }
    if d.estado == EstadoEmpresa::Verificada {
        let (acepto, opera, verificable): (bool, bool, bool) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM kyc.usuarios_empresa u \
                             WHERE u.empresa_id = $1 AND u.usuario_id = $2 AND u.es_representante \
                               AND u.estado = 'ACTIVO'), \
                    kyc.puede_operar($2), \
                    (SELECT estatus_kyc IN ('PENDIENTE', 'VERIFICADO') AND NOT en_lista_bloqueadas \
                       FROM kyc.clientes WHERE id = $1)",
        )
        .bind(empresa_id)
        .bind(representante)
        .fetch_one(&mut *tx)
        .await?;
        if !acepto {
            return Err(AppError::negocio(
                "REPRESENTANTE_SIN_ACEPTAR",
                "el representante legal aún no acepta la representación",
            ));
        }
        if !opera {
            return Err(AppError::negocio(
                "REPRESENTANTE_SIN_KYC",
                "el representante legal debe tener su identidad verificada y su cuenta en condiciones de operar",
            ));
        }
        if !verificable {
            return Err(AppError::negocio(
                "EMPRESA_NO_VERIFICABLE",
                "la cuenta de la empresa no está en condiciones de verificarse",
            ));
        }
        // 0037: al menos un beneficiario controlador vigente, con la participación en 100 % o menos.
        let (vigentes, suma): (i64, Decimal) = sqlx::query_as(
            "SELECT count(*), coalesce(sum(b.porcentaje_participacion), 0) FROM kyc.beneficiarios_controladores b \
              WHERE b.empresa_id = $1 \
                AND NOT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores x WHERE x.beneficiario_id = b.id)",
        )
        .bind(empresa_id)
        .fetch_one(&mut *tx)
        .await?;
        if vigentes == 0 {
            return Err(AppError::negocio(
                "BENEFICIARIOS_CONTROLADORES_REQUERIDOS",
                "la empresa aún no registra a sus beneficiarios controladores",
            ));
        }
        if suma > Decimal::ONE_HUNDRED {
            return Err(AppError::negocio(
                "BENEFICIARIOS_CONTROLADORES_PORCENTAJE",
                "la participación declarada suma más de 100 %",
            ));
        }
    }
    sqlx::query("UPDATE kyc.empresas_perfil SET estado = $2, motivo_rechazo = $3 WHERE cliente_id = $1")
        .bind(empresa_id)
        .bind(d.estado)
        .bind(motivo)
        .execute(&mut *tx)
        .await?;
    let caso = caso_tx(&mut tx, empresa_id, operador_id).await?;
    tx.commit().await?;
    tracing::info!(empresa = %empresa_id, operador = %operador_id, estado = ?d.estado, "expediente de empresa dictaminado");
    Ok(caso)
}

fn autodictamen() -> AppError {
    AppError::negocio("KYC_AUTODICTAMEN", "un operador no dictamina el expediente de su empresa")
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn rfc_de(base: &str) -> String {
        format!("{base}{}", rfc::digito_verificador(base).unwrap())
    }

    fn datos() -> DatosEmpresa {
        DatosEmpresa {
            rfc: rfc_de("DCO150302AB").to_lowercase(),
            razon_social: "  Dorado   Comercial, S.A. de C.V. ".into(),
            fecha_constitucion: NaiveDate::from_ymd_opt(2015, 3, 2).unwrap(),
            acta: ActaConstitutiva {
                numero_escritura: " 12345 ".into(),
                fedatario_nombre: "Lic. Ana Notaria".into(),
                fedatario_numero: "151".into(),
                entidad: "Ciudad de México".into(),
            },
            folio_mercantil: "N-2015012345".into(),
            representante: DatosRepresentante {
                email: " Rosa@Example.MX ".into(),
                poder_numero_escritura: "12345/2".into(),
                poder_fecha: NaiveDate::from_ymd_opt(2016, 1, 10).unwrap(),
            },
        }
    }

    fn hoy() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 15).unwrap()
    }

    #[test]
    fn valida_y_normaliza_la_captura() {
        let (d, email) = validar(&datos(), hoy()).unwrap();
        assert_eq!(d.rfc, rfc_de("DCO150302AB"));
        assert_eq!(d.razon_social, "Dorado Comercial, S.A. de C.V.");
        assert_eq!(d.acta_numero_escritura, "12345");
        assert_eq!(email, "rosa@example.mx");
        assert!(advertencias(&d.rfc, d.fecha_constitucion).is_empty());
        // La fecha del RFC es la de constitución: si no coincide, un aviso.
        assert_eq!(advertencias(&d.rfc, NaiveDate::from_ymd_opt(2015, 3, 3).unwrap()), vec![FECHA_RFC_DISTINTA]);
    }

    #[test]
    fn rechaza_lo_que_la_tabla_no_admite() {
        type Cambio = fn(&mut DatosEmpresa);
        let casos: [(&str, Cambio); 11] = [
            ("rfc", |d| d.rfc = "GODE561231GR8".into()),
            ("rfc", |d| {
                let mut r = rfc_de("DCO150302AB");
                let digito = r.pop().unwrap();
                r.push(if digito == '0' { '1' } else { '0' });
                d.rfc = r;
            }),
            ("razon_social", |d| d.razon_social = "D".into()),
            ("fecha_constitucion", |d| d.fecha_constitucion = NaiveDate::from_ymd_opt(2027, 1, 1).unwrap()),
            ("fecha_constitucion", |d| d.fecha_constitucion = NaiveDate::from_ymd_opt(1899, 12, 31).unwrap()),
            ("numero_escritura", |d| d.acta.numero_escritura = "12 345".into()),
            ("fedatario_numero", |d| d.acta.fedatario_numero = "151/2".into()),
            ("folio_mercantil", |d| d.folio_mercantil = "-123".into()),
            ("email", |d| d.representante.email = "rosa@sin-dominio".into()),
            ("poder_fecha", |d| d.representante.poder_fecha = NaiveDate::from_ymd_opt(2014, 1, 1).unwrap()),
            ("poder_fecha", |d| d.representante.poder_fecha = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap()),
        ];
        for (campo, cambio) in casos {
            let mut d = datos();
            cambio(&mut d);
            let e = validar(&d, hoy()).unwrap_err();
            assert_eq!(e.codigo(), "VALIDACION", "{campo}");
        }
        let mut d = datos();
        d.acta.numero_escritura = "1".repeat(31);
        assert!(validar(&d, hoy()).is_err());
        d.acta.numero_escritura = "1".repeat(30);
        assert!(validar(&d, hoy()).is_ok());
    }
}
