//! Beneficiarios controladores de una persona moral (migración 0037): las
//! personas físicas que, directa o indirectamente, son dueñas de la empresa o
//! la controlan por otro medio.
//!
//! - [`registrar`] (`POST /kyc/empresa/beneficiarios-controladores`, con
//!   verificación reforzada): nombre completo, CURP (obligatoria para
//!   nacionalidad mexicana), RFC de persona física, nacionalidad (ISO 3166-1
//!   alfa-2), participación directa o indirecta (al centavo de punto
//!   porcentual), mecanismo de control y documento de identidad. Lo registra
//!   la empresa desde su sesión o su ADMIN_TESORERIA desde la suya.
//! - [`dar_de_baja`] (`POST .../{id}/baja`, con verificación reforzada): una
//!   baja con su motivo. Nada se borra ni se corrige: un dato equivocado es una
//!   baja y un alta.
//! - [`ver`] (`GET`): los vigentes, las bajas y la participación vigente.
//!
//! La base de datos repite cada regla (`kyc.fn_beneficiario_controlador_alta`,
//! `kyc.fn_beneficiario_controlador_baja`, `kyc.fn_empresa_con_beneficiarios`):
//! la participación vigente nunca suma más de 100.00 %, la misma CURP no está
//! dos veces, una empresa no se verifica sin al menos un beneficiario
//! controlador y una verificada no se queda sin ninguno. La mesa de KYC los
//! revisa con el expediente ([`de_empresa`]). La CURP y el RFC nunca van a la
//! bitácora.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    curp::Curp,
    empresa::{exigir_persona_moral, EstadoEmpresa},
    rfc, texto,
};
use crate::{
    db::{self, Rol, Tx},
    error::{AppError, AppResult},
};

/// Lo más que se registran vigentes en una empresa (una cota técnica, no una regla legal).
pub const MAXIMO_VIGENTES: i64 = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TipoParticipacion {
    Directa,
    Indirecta,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum MecanismoControl {
    /// Dueño de una parte del capital (participación mayor que cero).
    Propiedad,
    DerechosDeVoto,
    /// Designa a la administración o al consejo.
    DesignacionAdministracion,
    /// Otro medio, descrito.
    Otro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "text", rename_all = "SCREAMING_SNAKE_CASE")]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DocumentoIdentidad {
    Ine,
    Pasaporte,
    CedulaProfesional,
    TarjetaResidencia,
    Otro,
}

/// `POST /kyc/empresa/beneficiarios-controladores`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudBeneficiario {
    pub nombre_completo: String,
    #[serde(default)]
    pub curp: Option<String>,
    #[serde(default)]
    pub rfc: Option<String>,
    pub nacionalidad: String,
    pub tipo_participacion: TipoParticipacion,
    #[serde(with = "rust_decimal::serde::str")]
    pub porcentaje_participacion: Decimal,
    pub mecanismo_control: MecanismoControl,
    #[serde(default)]
    pub descripcion_control: Option<String>,
    pub documento_tipo: DocumentoIdentidad,
    pub documento_numero: String,
}

/// `POST /kyc/empresa/beneficiarios-controladores/{id}/baja`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SolicitudBaja {
    pub motivo: String,
}

/// Lo que se guarda, validado.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Datos {
    nombre_completo: String,
    curp: Option<String>,
    rfc: Option<String>,
    nacionalidad: String,
    tipo_participacion: TipoParticipacion,
    porcentaje_participacion: Decimal,
    mecanismo_control: MecanismoControl,
    descripcion_control: Option<String>,
    documento_tipo: DocumentoIdentidad,
    documento_numero: String,
}

fn opcional(v: &Option<String>) -> Option<&str> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn validar(s: &SolicitudBeneficiario) -> AppResult<Datos> {
    let nombre_completo =
        texto::texto_corto("nombre_completo", &s.nombre_completo, 200).map_err(AppError::validacion)?;
    if nombre_completo.chars().count() < 3 {
        return Err(AppError::validacion("nombre_completo debe tener al menos 3 caracteres"));
    }
    let nacionalidad = s.nacionalidad.trim().to_uppercase();
    if nacionalidad.len() != 2 || !nacionalidad.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(AppError::validacion("nacionalidad: el código de país de dos letras (ISO 3166-1), p. ej. MX"));
    }
    let curp = opcional(&s.curp)
        .map(|c| Curp::parse(c).map(|c| c.as_str().to_owned()).map_err(|e| AppError::validacion(format!("curp: {e}"))))
        .transpose()?;
    if nacionalidad == "MX" && curp.is_none() {
        return Err(AppError::validacion("curp: obligatoria para un beneficiario de nacionalidad mexicana"));
    }
    let rfc = opcional(&s.rfc)
        .map(|r| rfc::validar_persona_fisica(r).map_err(|e| AppError::validacion(format!("rfc: {e}"))))
        .transpose()?;
    let p = s.porcentaje_participacion;
    if p < Decimal::ZERO || p > Decimal::ONE_HUNDRED || p.normalize().scale() > 2 {
        return Err(AppError::validacion("porcentaje_participacion: de 0.00 a 100.00, con hasta dos decimales"));
    }
    if s.mecanismo_control == MecanismoControl::Propiedad && p.is_zero() {
        return Err(AppError::validacion(
            "porcentaje_participacion: un beneficiario por propiedad tiene una participación mayor que cero",
        ));
    }
    let descripcion_control = opcional(&s.descripcion_control)
        .map(|d| texto::texto_corto("descripcion_control", d, 300).map_err(AppError::validacion))
        .transpose()?;
    if descripcion_control.as_ref().is_some_and(|d| d.chars().count() < 3) {
        return Err(AppError::validacion("descripcion_control debe tener al menos 3 caracteres"));
    }
    if s.mecanismo_control == MecanismoControl::Otro && descripcion_control.is_none() {
        return Err(AppError::validacion("descripcion_control: describe el mecanismo de control"));
    }
    let documento_numero = s.documento_numero.trim().to_uppercase();
    if !(3..=40).contains(&documento_numero.len())
        || !documento_numero.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(AppError::validacion("documento_numero: de 3 a 40 letras, dígitos o guiones"));
    }
    Ok(Datos {
        nombre_completo,
        curp,
        rfc,
        nacionalidad,
        tipo_participacion: s.tipo_participacion,
        porcentaje_participacion: p.round_dp(2),
        mecanismo_control: s.mecanismo_control,
        descripcion_control,
        documento_tipo: s.documento_tipo,
        documento_numero,
    })
}

/// Quién registró un alta o una baja, para la empresa.
#[derive(Debug, Clone, Serialize)]
pub struct Registrante {
    /// EMPRESA (su propia sesión), PERSONA (quien actuó por ella) o MESA (el
    /// dueño del esquema, con el expediente en papel).
    pub tipo: &'static str,
    pub email: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Baja {
    pub motivo: String,
    pub registrado_por: Registrante,
    pub registrado_en: DateTime<Utc>,
}

/// Un beneficiario controlador, con su baja si la tiene.
#[derive(Debug, Clone, Serialize)]
pub struct BeneficiarioControlador {
    pub id: Uuid,
    pub nombre_completo: String,
    pub curp: Option<String>,
    pub rfc: Option<String>,
    pub nacionalidad: String,
    pub tipo_participacion: TipoParticipacion,
    #[serde(with = "rust_decimal::serde::str")]
    pub porcentaje_participacion: Decimal,
    pub mecanismo_control: MecanismoControl,
    pub descripcion_control: Option<String>,
    pub documento_tipo: DocumentoIdentidad,
    pub documento_numero: String,
    pub registrado_por: Registrante,
    pub registrado_en: DateTime<Utc>,
    pub baja: Option<Baja>,
}

/// `GET /kyc/empresa/beneficiarios-controladores`.
#[derive(Debug, Clone, Serialize)]
pub struct VistaBeneficiarios {
    pub empresa_id: Uuid,
    /// `None` mientras la empresa no envía su expediente.
    pub estado_empresa: Option<EstadoEmpresa>,
    /// La suma de la participación de los vigentes (100.00 a lo más).
    #[serde(with = "rust_decimal::serde::str")]
    pub participacion_vigente: Decimal,
    pub vigentes: Vec<BeneficiarioControlador>,
    /// Los dados de baja, del más reciente al más antiguo.
    pub bajas: Vec<BeneficiarioControlador>,
}

#[derive(sqlx::FromRow)]
struct Fila {
    id: Uuid,
    empresa_id: Uuid,
    nombre_completo: String,
    curp: Option<String>,
    rfc: Option<String>,
    nacionalidad: String,
    tipo_participacion: TipoParticipacion,
    porcentaje_participacion: Decimal,
    mecanismo_control: MecanismoControl,
    descripcion_control: Option<String>,
    documento_tipo: DocumentoIdentidad,
    documento_numero: String,
    registrado_por: Uuid,
    registrado_por_email: Option<String>,
    sesion: bool,
    registrado_en: DateTime<Utc>,
    baja_motivo: Option<String>,
    baja_por: Option<Uuid>,
    baja_por_email: Option<String>,
    baja_sesion: Option<bool>,
    baja_en: Option<DateTime<Utc>>,
}

const CONSULTA: &str = "SELECT b.id, b.empresa_id, b.nombre_completo, b.curp::text AS curp, b.rfc::text AS rfc, \
            b.nacionalidad::text AS nacionalidad, b.tipo_participacion, b.porcentaje_participacion, b.mecanismo_control, \
            b.descripcion_control, b.documento_tipo, b.documento_numero, b.registrado_por, \
            r.email AS registrado_por_email, b.sesion_id IS NOT NULL AS sesion, b.registrado_en, \
            x.motivo AS baja_motivo, x.registrado_por AS baja_por, xr.email AS baja_por_email, \
            x.sesion_id IS NOT NULL AS baja_sesion, x.registrado_en AS baja_en \
       FROM kyc.beneficiarios_controladores b \
       JOIN kyc.clientes r ON r.id = b.registrado_por \
       LEFT JOIN kyc.bajas_beneficiarios_controladores x ON x.beneficiario_id = b.id \
       LEFT JOIN kyc.clientes xr ON xr.id = x.registrado_por";

fn registrante(empresa_id: Uuid, quien: Uuid, email: Option<String>, sesion: bool) -> Registrante {
    if !sesion {
        Registrante { tipo: "MESA", email: None }
    } else if quien == empresa_id {
        Registrante { tipo: "EMPRESA", email: None }
    } else {
        Registrante { tipo: "PERSONA", email }
    }
}

impl From<Fila> for BeneficiarioControlador {
    fn from(f: Fila) -> Self {
        let baja = match (f.baja_motivo, f.baja_por, f.baja_en) {
            (Some(motivo), Some(por), Some(en)) => Some(Baja {
                motivo,
                registrado_por: registrante(f.empresa_id, por, f.baja_por_email, f.baja_sesion.unwrap_or(false)),
                registrado_en: en,
            }),
            _ => None,
        };
        Self {
            id: f.id,
            nombre_completo: f.nombre_completo,
            curp: f.curp,
            rfc: f.rfc,
            nacionalidad: f.nacionalidad,
            tipo_participacion: f.tipo_participacion,
            porcentaje_participacion: f.porcentaje_participacion,
            mecanismo_control: f.mecanismo_control,
            descripcion_control: f.descripcion_control,
            documento_tipo: f.documento_tipo,
            documento_numero: f.documento_numero,
            registrado_por: registrante(f.empresa_id, f.registrado_por, f.registrado_por_email, f.sesion),
            registrado_en: f.registrado_en,
            baja,
        }
    }
}

async fn uno(tx: &mut Tx, id: Uuid) -> AppResult<BeneficiarioControlador> {
    Ok(sqlx::query_as::<_, Fila>(sqlx::AssertSqlSafe(format!("{CONSULTA} WHERE b.id = $1")))
        .bind(id)
        .fetch_one(&mut **tx)
        .await?
        .into())
}

/// Los beneficiarios de la empresa, vigentes y dados de baja.
pub(crate) async fn de_empresa(tx: &mut Tx, empresa_id: Uuid) -> AppResult<VistaBeneficiarios> {
    let estado_empresa: Option<EstadoEmpresa> =
        sqlx::query_scalar("SELECT estado FROM kyc.empresas_perfil WHERE cliente_id = $1")
            .bind(empresa_id)
            .fetch_optional(&mut **tx)
            .await?;
    let filas: Vec<Fila> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{CONSULTA} WHERE b.empresa_id = $1 ORDER BY b.registrado_en, b.id"
    )))
    .bind(empresa_id)
    .fetch_all(&mut **tx)
    .await?;
    let (mut bajas, vigentes): (Vec<BeneficiarioControlador>, Vec<BeneficiarioControlador>) =
        filas.into_iter().map(BeneficiarioControlador::from).partition(|b| b.baja.is_some());
    bajas.sort_by(|a, b| b.baja.as_ref().map(|x| x.registrado_en).cmp(&a.baja.as_ref().map(|x| x.registrado_en)));
    let participacion_vigente = vigentes.iter().map(|b| b.porcentaje_participacion).sum();
    Ok(VistaBeneficiarios { empresa_id, estado_empresa, participacion_vigente, vigentes, bajas })
}

/// `GET /kyc/empresa/beneficiarios-controladores`: los de la empresa de la sesión.
pub async fn ver(pool: &PgPool, empresa_id: Uuid) -> AppResult<VistaBeneficiarios> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let vista = de_empresa(&mut tx, empresa_id).await?;
    tx.commit().await?;
    Ok(vista)
}

fn sin_expediente() -> AppError {
    AppError::negocio(
        "EMPRESA_SIN_EXPEDIENTE",
        "envía primero el expediente de la empresa; después registra a sus beneficiarios controladores",
    )
}

/// Registra un beneficiario controlador de la empresa `empresa_id` desde la
/// sesión `sesion_id` (la de la empresa o la de su ADMIN_TESORERIA, con su
/// verificación reforzada abierta: la base de datos lo exige).
pub async fn registrar(
    pool: &PgPool,
    empresa_id: Uuid,
    sesion_id: Uuid,
    s: &SolicitudBeneficiario,
) -> AppResult<BeneficiarioControlador> {
    let d = validar(s)?;
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    // El expediente primero, bloqueado: las altas, las bajas y el dictamen se ordenan.
    let estado: Option<EstadoEmpresa> =
        sqlx::query_scalar("SELECT estado FROM kyc.empresas_perfil WHERE cliente_id = $1 FOR NO KEY UPDATE")
            .bind(empresa_id)
            .fetch_optional(&mut *tx)
            .await?;
    if estado.is_none() {
        return Err(sin_expediente());
    }
    let (cuantos, suma, curp_repetida, documento_repetido): (i64, Decimal, bool, bool) = sqlx::query_as(
        "SELECT count(*), coalesce(sum(b.porcentaje_participacion), 0), \
                coalesce(bool_or(b.curp = $2), false), \
                coalesce(bool_or(b.documento_tipo = $3 AND b.documento_numero = $4), false) \
           FROM kyc.beneficiarios_controladores b \
          WHERE b.empresa_id = $1 \
            AND NOT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores x WHERE x.beneficiario_id = b.id)",
    )
    .bind(empresa_id)
    .bind(&d.curp)
    .bind(d.documento_tipo)
    .bind(&d.documento_numero)
    .fetch_one(&mut *tx)
    .await?;
    if curp_repetida || documento_repetido {
        return Err(AppError::conflicto(
            "BENEFICIARIO_CONTROLADOR_DUPLICADO",
            "esa persona ya está registrada como beneficiario controlador vigente (misma CURP o mismo documento)",
        ));
    }
    if cuantos >= MAXIMO_VIGENTES {
        return Err(AppError::negocio(
            "BENEFICIARIOS_CONTROLADORES_MAXIMO",
            format!("una empresa registra hasta {MAXIMO_VIGENTES} beneficiarios controladores vigentes"),
        ));
    }
    if suma + d.porcentaje_participacion > Decimal::ONE_HUNDRED {
        return Err(AppError::negocio(
            "BENEFICIARIOS_CONTROLADORES_PORCENTAJE",
            format!(
                "la participación declarada sumaría {} % (máximo 100.00 %); da de baja antes a quien ya no participa",
                (suma + d.porcentaje_participacion).round_dp(2)
            ),
        ));
    }
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO kyc.beneficiarios_controladores (empresa_id, nombre_completo, curp, rfc, nacionalidad, \
                tipo_participacion, porcentaje_participacion, mecanismo_control, descripcion_control, documento_tipo, \
                documento_numero, sesion_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id",
    )
    .bind(empresa_id)
    .bind(&d.nombre_completo)
    .bind(&d.curp)
    .bind(&d.rfc)
    .bind(&d.nacionalidad)
    .bind(d.tipo_participacion)
    .bind(d.porcentaje_participacion)
    .bind(d.mecanismo_control)
    .bind(&d.descripcion_control)
    .bind(d.documento_tipo)
    .bind(&d.documento_numero)
    .bind(sesion_id)
    .fetch_one(&mut *tx)
    .await?;
    let b = uno(&mut tx, id).await?;
    tx.commit().await?;
    tracing::info!(empresa = %empresa_id, beneficiario = %id, "beneficiario controlador registrado");
    Ok(b)
}

/// Da de baja al beneficiario `id` de la empresa `empresa_id`, con su motivo.
pub async fn dar_de_baja(
    pool: &PgPool,
    empresa_id: Uuid,
    sesion_id: Uuid,
    id: Uuid,
    s: &SolicitudBaja,
) -> AppResult<BeneficiarioControlador> {
    let motivo = texto::texto_corto("motivo", &s.motivo, 300).map_err(AppError::validacion)?;
    if motivo.chars().count() < 3 {
        return Err(AppError::validacion("motivo debe tener al menos 3 caracteres"));
    }
    let mut tx = db::begin(pool, Rol::Kyc).await?;
    exigir_persona_moral(&mut tx, empresa_id).await?;
    let estado: EstadoEmpresa =
        sqlx::query_scalar("SELECT estado FROM kyc.empresas_perfil WHERE cliente_id = $1 FOR NO KEY UPDATE")
            .bind(empresa_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(sin_expediente)?;
    let (dado_de_baja, vigentes): (bool, i64) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores WHERE beneficiario_id = $2), \
                (SELECT count(*) FROM kyc.beneficiarios_controladores b \
                  WHERE b.empresa_id = $1 \
                    AND NOT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores x WHERE x.beneficiario_id = b.id)) \
           FROM kyc.beneficiarios_controladores WHERE id = $2 AND empresa_id = $1",
    )
    .bind(empresa_id)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::no_encontrado("beneficiario controlador no encontrado"))?;
    if dado_de_baja {
        return Err(AppError::conflicto(
            "BENEFICIARIO_CONTROLADOR_DADO_DE_BAJA",
            "ese beneficiario controlador ya está dado de baja",
        ));
    }
    if estado == EstadoEmpresa::Verificada && vigentes <= 1 {
        return Err(AppError::negocio(
            "BENEFICIARIOS_CONTROLADORES_REQUERIDOS",
            "una empresa verificada conserva al menos un beneficiario controlador: registra el nuevo antes de dar de \
             baja al anterior",
        ));
    }
    sqlx::query(
        "INSERT INTO kyc.bajas_beneficiarios_controladores (beneficiario_id, empresa_id, motivo, sesion_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(id)
    .bind(empresa_id)
    .bind(&motivo)
    .bind(sesion_id)
    .execute(&mut *tx)
    .await?;
    let b = uno(&mut tx, id).await?;
    tx.commit().await?;
    tracing::info!(empresa = %empresa_id, beneficiario = %id, "beneficiario controlador dado de baja");
    Ok(b)
}

#[cfg(test)]
mod pruebas {
    use super::*;
    use crate::kyc::curp;

    fn curp_valida(base: &str) -> String {
        format!("{base}{}", curp::digito_verificador(base).unwrap())
    }

    fn solicitud() -> SolicitudBeneficiario {
        SolicitudBeneficiario {
            nombre_completo: "  Rosa   Prueba Socia ".into(),
            curp: Some(curp_valida("PUSR800101MDFRCS0").to_lowercase()),
            rfc: None,
            nacionalidad: "mx".into(),
            tipo_participacion: TipoParticipacion::Directa,
            porcentaje_participacion: "60.5".parse().unwrap(),
            mecanismo_control: MecanismoControl::Propiedad,
            descripcion_control: None,
            documento_tipo: DocumentoIdentidad::Ine,
            documento_numero: " idmex-123 ".into(),
        }
    }

    #[test]
    fn valida_y_normaliza() {
        let d = validar(&solicitud()).unwrap();
        assert_eq!(d.nombre_completo, "Rosa Prueba Socia");
        assert_eq!(d.curp.as_deref(), Some(curp_valida("PUSR800101MDFRCS0").as_str()));
        assert_eq!(d.nacionalidad, "MX");
        assert_eq!(d.porcentaje_participacion, "60.50".parse::<Decimal>().unwrap());
        assert_eq!(d.documento_numero, "IDMEX-123");
        // Un extranjero sin CURP, y un consejero sin participación.
        let mut s = solicitud();
        s.curp = None;
        s.nacionalidad = "US".into();
        s.documento_tipo = DocumentoIdentidad::Pasaporte;
        assert!(validar(&s).is_ok());
        let mut s = solicitud();
        s.porcentaje_participacion = Decimal::ZERO;
        s.mecanismo_control = MecanismoControl::DesignacionAdministracion;
        assert!(validar(&s).is_ok());
    }

    #[test]
    fn rechaza_lo_que_la_tabla_no_admite() {
        type Cambio = fn(&mut SolicitudBeneficiario);
        let casos: [(&str, Cambio); 10] = [
            ("sin CURP siendo mexicano", |s| s.curp = None),
            ("CURP con otro dígito", |s| s.curp = Some("PUSR800101MDFRCS01".into())),
            ("RFC inválido", |s| s.rfc = Some("PUSR800101XX".into())),
            ("nacionalidad", |s| s.nacionalidad = "MEX".into()),
            ("más de 100", |s| s.porcentaje_participacion = "100.01".parse().unwrap()),
            ("negativa", |s| s.porcentaje_participacion = "-1".parse().unwrap()),
            ("tres decimales", |s| s.porcentaje_participacion = "10.125".parse().unwrap()),
            ("propiedad en cero", |s| s.porcentaje_participacion = Decimal::ZERO),
            ("otro sin describir", |s| s.mecanismo_control = MecanismoControl::Otro),
            ("documento", |s| s.documento_numero = "12 34".into()),
        ];
        for (caso, cambio) in casos {
            let mut s = solicitud();
            cambio(&mut s);
            let e = validar(&s).unwrap_err();
            assert_eq!(e.codigo(), "VALIDACION", "{caso}");
            // Ni el mensaje repite la CURP.
            assert!(!e.to_string().contains("PUSR800101"), "{caso}: {e}");
        }
    }
}
