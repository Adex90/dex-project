//! Errores de la aplicación y su traducción a HTTP.
//!
//! Toda respuesta de error usa el mismo sobre JSON:
//! `{"error": {"codigo": "...", "mensaje": "..."}}`, también para rutas
//! inexistentes, métodos no permitidos y cuerpos que no se pueden leer.
//!
//! Los errores que levanta la base de datos al violar una regla de negocio
//! (mensajes `SC_*` de los triggers, CHECKs de saldo, unicidad de claves de
//! idempotencia) se convierten en respuestas 4xx con un código estable. Los
//! `SC_*` que solo pueden aparecer si el backend tiene un error o alguien
//! alteró la base de datos (reserva del 100%, ledger inmutable, saldos sin
//! ledger, cortes inválidos...) son fallas de integridad: 500 y log ERROR.
//! Cualquier `permission denied` es un error de programación: significa que el
//! código intentó cruzar el aislamiento IFPE/SOFOM, y se registra como tal.

use axum::{
    extract::rejection::{BytesRejection, JsonRejection, PathRejection, QueryRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("no autenticado")]
    NoAutenticado,
    #[error("{0}")]
    CredencialesInvalidas(String),
    #[error("no tienes permiso para esta operación")]
    Prohibido,
    /// El rol exige una sesión con segundo factor verificado (personal interno).
    #[error("tu rol exige verificar el segundo factor (TOTP) para esta operación")]
    MfaRequerido,
    /// Código TOTP incorrecto, vencido o ya usado.
    #[error("el código de verificación no es válido; usa el código actual de tu app autenticadora")]
    CodigoMfaInvalido,
    /// Token parcial (desafío MFA o de inscripción) vencido, revocado o ajeno.
    #[error("el inicio de sesión venció; vuelve a iniciar sesión")]
    DesafioVencido,
    /// Inicio de sesión con una llave de acceso desconocida, revocada o que
    /// no se pudo verificar (0027). No dice cuál de las tres.
    #[error("esa llave de acceso no es válida para este sitio o fue revocada")]
    PasskeyRechazada,
    /// Código de recuperación incorrecto, ya usado o reemplazado (0027), en el
    /// segundo paso del inicio de sesión.
    #[error("el código de recuperación no es válido o ya se usó")]
    CodigoRecuperacionInvalido,
    /// Acción sensible (sacar dinero de la cuenta, cambiar los beneficiarios)
    /// sin una verificación reforzada reciente en esta sesión (0022): antes,
    /// `POST /auth/step-up`.
    #[error("esta operación pide verificar de nuevo tu identidad: el código de tu app autenticadora o tu contraseña")]
    StepUpRequerido,
    /// Un operador que aún usa la contraseña con la que lo aprovisionaron
    /// (riesgo 15) intentó escribir: antes, `POST /auth/password/change`.
    #[error("cambia tu contraseña inicial antes de hacer cambios")]
    CambioPasswordRequerido,
    /// Actuar por una persona moral (0037): el papel de la persona en la
    /// tesorería de la empresa no permite esta ruta u operación (o no tiene uno
    /// activo). Antes de tocar nada; la base de datos lo repite.
    #[error("tu papel en la tesorería de la empresa no permite esta operación")]
    RolEmpresaInsuficiente,
    /// Credencial rechazada en una verificación que cuenta en el cupo de
    /// intentos del inicio de sesión; dice cuántos quedan antes del bloqueo.
    #[error("{mensaje}")]
    CredencialRechazada { codigo: &'static str, mensaje: String, intentos_restantes: i32 },
    /// El intento que agotó el cupo desde una sesión abierta: la cuenta quedó
    /// bloqueada y esa sesión se cerró (verificación reforzada, 0022).
    #[error("demasiados intentos fallidos: la cuenta quedó bloqueada {minutos} minutos y esta sesión se cerró")]
    SesionBloqueada { minutos: i64 },
    #[error("{0}")]
    NoEncontrado(String),
    #[error("{0}")]
    Validacion(String),
    /// Regla de negocio rechazada (por el backend o por la base de datos).
    #[error("{mensaje}")]
    Negocio { codigo: String, mensaje: String },
    #[error("{mensaje}")]
    Conflicto { codigo: String, mensaje: String },
    #[error("{0}")]
    Bloqueado(String),
    /// Operación rechazada por PLD (congelamiento preventivo, puntaje crítico o guardia de la base
    /// de datos). Mensaje constante: nunca incluye el texto del trigger ni el motivo.
    #[error("la operación no está disponible en este momento; si necesitas ayuda, contacta a soporte")]
    OperacionNoDisponible,
    /// Error de protocolo: ruta o método inexistente, tipo de contenido,
    /// cuerpo demasiado grande o demasiado lento.
    #[error("{mensaje}")]
    Peticion { status: StatusCode, codigo: &'static str, mensaje: String },
    /// Contención transitoria (deadlock, serialización, lock_timeout): reintentable.
    #[error("el sistema está ocupado; reintenta la operación")]
    Reintentable,
    /// El hash recalculado no coincide con el de la base de datos, o un
    /// agregado no cuadra. Nunca debe ocurrir; la transacción se aborta.
    #[error("integridad comprometida: {0}")]
    Integridad(String),
    #[error(transparent)]
    Interno(#[from] anyhow::Error),
}

impl AppError {
    pub fn negocio(codigo: &str, mensaje: impl Into<String>) -> Self {
        Self::Negocio { codigo: codigo.into(), mensaje: mensaje.into() }
    }

    pub fn conflicto(codigo: &str, mensaje: impl Into<String>) -> Self {
        Self::Conflicto { codigo: codigo.into(), mensaje: mensaje.into() }
    }

    pub fn validacion(mensaje: impl Into<String>) -> Self {
        Self::Validacion(mensaje.into())
    }

    pub fn no_encontrado(mensaje: impl Into<String>) -> Self {
        Self::NoEncontrado(mensaje.into())
    }

    /// Un pago de una empresa pedido desde la propia cuenta de la empresa (0038).
    pub fn empresa_no_pide_pagos() -> Self {
        Self::peticion(
            StatusCode::FORBIDDEN,
            "EMPRESA_NO_PIDE_PAGOS",
            "la cuenta de la empresa no pide pagos: lo hace una persona con un papel en su tesorería, desde su propia sesión",
        )
    }

    pub fn peticion(status: StatusCode, codigo: &'static str, mensaje: impl Into<String>) -> Self {
        Self::Peticion { status, codigo, mensaje: mensaje.into() }
    }

    /// Descripción completa para logs, con la cadena de causas de un error
    /// interno (el `Display` de la respuesta HTTP la oculta a propósito).
    pub fn detalle(&self) -> String {
        match self {
            Self::Interno(e) => format!("{e:#}"),
            otro => otro.to_string(),
        }
    }

    /// Código estable para clientes de la API.
    pub fn codigo(&self) -> &str {
        match self {
            Self::NoAutenticado => "NO_AUTENTICADO",
            Self::CredencialesInvalidas(_) => "CREDENCIALES_INVALIDAS",
            Self::Prohibido => "PROHIBIDO",
            Self::MfaRequerido => "MFA_REQUERIDO",
            Self::CodigoMfaInvalido => "CODIGO_MFA_INVALIDO",
            Self::DesafioVencido => "DESAFIO_MFA_VENCIDO",
            Self::PasskeyRechazada => "PASSKEY_RECHAZADA",
            Self::CodigoRecuperacionInvalido => "CODIGO_RECUPERACION_INVALIDO",
            Self::StepUpRequerido => "STEP_UP_REQUERIDO",
            Self::CambioPasswordRequerido => "CAMBIO_CONTRASENA_REQUERIDO",
            Self::RolEmpresaInsuficiente => "ROL_EMPRESA_INSUFICIENTE",
            Self::CredencialRechazada { codigo, .. } => codigo,
            Self::NoEncontrado(_) => "NO_ENCONTRADO",
            Self::Validacion(_) => "VALIDACION",
            Self::Negocio { codigo, .. } | Self::Conflicto { codigo, .. } => codigo,
            Self::Bloqueado(_) => "BLOQUEADO",
            Self::SesionBloqueada { .. } => "SESION_BLOQUEADA",
            Self::OperacionNoDisponible => "OPERACION_NO_DISPONIBLE",
            Self::Peticion { codigo, .. } => codigo,
            Self::Reintentable => "REINTENTAR",
            Self::Integridad(_) => "INTEGRIDAD",
            Self::Interno(_) => "ERROR_INTERNO",
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            Self::NoAutenticado
            | Self::CredencialesInvalidas(_)
            | Self::CodigoMfaInvalido
            | Self::DesafioVencido
            | Self::PasskeyRechazada
            | Self::CodigoRecuperacionInvalido => StatusCode::UNAUTHORIZED,
            Self::Prohibido
            | Self::MfaRequerido
            | Self::StepUpRequerido
            | Self::CambioPasswordRequerido
            | Self::RolEmpresaInsuficiente => StatusCode::FORBIDDEN,
            Self::NoEncontrado(_) => StatusCode::NOT_FOUND,
            Self::Validacion(_) => StatusCode::BAD_REQUEST,
            Self::Negocio { .. } | Self::CredencialRechazada { .. } | Self::OperacionNoDisponible => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
            Self::Conflicto { .. } => StatusCode::CONFLICT,
            Self::Bloqueado(_) | Self::SesionBloqueada { .. } => StatusCode::LOCKED,
            Self::Peticion { status, .. } => *status,
            Self::Reintentable => StatusCode::SERVICE_UNAVAILABLE,
            Self::Integridad(_) | Self::Interno(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => AppError::no_encontrado("recurso no encontrado"),
            sqlx::Error::Database(ref db) => {
                let codigo_sql = db.code().map(|c| c.into_owned()).unwrap_or_default();
                let mensaje = db.message().to_string();
                let restriccion = db.constraint().unwrap_or_default().to_string();
                traducir_error_bd(&codigo_sql, &mensaje, &restriccion)
                    .unwrap_or_else(|| AppError::Interno(anyhow::Error::new(e).context("error de base de datos")))
            }
            sqlx::Error::PoolTimedOut => AppError::Reintentable,
            otro => AppError::Interno(anyhow::Error::new(otro)),
        }
    }
}

/// Códigos `SC_*` que solo aparecen si el backend tiene un error o si alguien
/// alteró la base de datos por fuera de la aplicación. Nunca son una respuesta
/// normal a la petición de un cliente.
fn es_invariante(codigo: &str) -> bool {
    matches!(
        codigo,
        "RESERVA_100"
            | "LEDGER_INMUTABLE"
            | "SALDO_SIN_LEDGER"
            | "MUTUO_DESCUADRE"
            | "CORTE_INCOMPLETO"
            | "CORTE_INVALIDO"
            | "FONDEO_INCOMPLETO"
            | "COBRO_INVALIDO"
            | "SPEI_SIN_REGISTRO"
            | "SPEI_DESCUADRE"
            | "SPEI_TRANSICION"
            | "RETORNO_SIN_CONTRATO"
            | "MERCADO_SIN_ORDEN"
            | "ORDEN_SIN_MOVIMIENTO"
            | "ORDEN_INCOHERENTE"
            | "POSICION_SIN_LEDGER"
            | "COMPROMISO_DESCUADRE"
            | "COMPROMISO_SIN_ORDEN"
            | "ORDEN_SIN_COMPROMISO"
            | "MUTUO_TITULAR"
            | "AML_ESPEJO"
            | "AML_AISLAMIENTO"
            | "AML_PARAMETRO_INVALIDO"
            | "AML_CLAVE_RESERVADA"
            | "AML_EVALUACION_INCOHERENTE"
            | "AML_EVALUACION_HUERFANA"
            | "AML_RETENCION_FALTANTE"
            | "AML_REGLA_SIN_APROBACION"
            // Divisas (0030): una conversión que no es la suya, o sus movimientos sin ella.
            | "CONVERSION_INCOHERENTE"
            | "DIVISAS_SIN_CONVERSION"
            | "CUENTA_INMUTABLE"
            | "AML_LEVANTAMIENTO_SIN_APROBACION"
            | "AML_LIBERACION_SIN_APROBACION"
            | "MFA_SIN_SECRETO"
            | "MFA_SOLO_DUENO"
            | "DESIGNACION_INVALIDA"
            | "STEP_UP_INVALIDO"
            | "STEP_UP_SESION_NO_VIGENTE"
            | "PLAN_INCOHERENTE"
            | "PLAN_NO_ACTIVO"
            | "PLAN_NO_VENCIDO"
            | "PLAN_SIN_EJECUCION"
            | "PLAN_CALENDARIO"
            | "PLAN_TRANSICION"
            | "AVISO_INCOHERENTE"
            | "AVISO_TRANSICION"
            | "AVISO_CERRADO"
            | "ACLARACION_INCOHERENTE"
            // Un cambio de una aclaración del operador SPEI sin su operador
            // (0032): el backend siempre lo declara.
            | "ACLARACION_SIN_OPERADOR"
            // Retención de ISR (0033): el backend calcula la misma retención
            // que la base de datos, devuelve el neto, declara al operador de
            // cada entero y nunca escribe la cuenta por pagar directamente.
            | "ISR_RETENCION_INVALIDA"
            | "ISR_SIN_RETENCION"
            | "ISR_RETENCION_DIRECTA"
            | "ISR_ENTERO_INCOHERENTE"
            | "ISR_ENTERO_SIN_OPERADOR"
            | "ISR_ENTERO_SIN_REGISTRO"
            | "ISR_PLAZO_INVALIDO"
            | "NOTA_NO_NEUTRAL"
            // Llaves de acceso y códigos de recuperación (0027): el backend
            // solo es cliente, comprueba la llave y el contador bajo un lock,
            // gasta cada desafío con su filtro y escribe 8 códigos por generación.
            | "SOLO_CLIENTES"
            | "PASSKEY_INCOHERENTE"
            | "PASSKEY_CONTADOR"
            | "PASSKEY_REVOCADA"
            | "DESAFIO_USADO"
            | "DESAFIO_VENCIDO"
            | "DESAFIO_VIGENTE"
            | "LOTE_INCOMPLETO"
            | "LOTE_CERRADO"
            | "CODIGO_USADO"
            // Oro en fideicomiso (0036): el backend escribe cada conversión,
            // transferencia y cobro con sus movimientos, sus lotes fiscales y
            // la reserva de su fideicomiso respaldada por lingotes.
            | "ORO_INCOHERENTE"
            | "ORO_SIN_EXPLICACION"
            | "LOTES_INCOHERENTES"
            | "RESERVA_ORO_100"
            | "LINGOTES_RESPALDO_100"
            | "LINGOTE_INVALIDO"
            | "CUSTODIA_INVALIDA"
            // Cuatro ojos (0038): el backend pide la aprobación de cada pago de
            // una empresa y ejecuta lo que se guardó, desde la sesión de quien aprueba.
            | "APROBACION_REQUERIDA"
            | "PAGO_EMPRESA_INCOHERENTE"
            | "PAGO_EMPRESA_SESION"
            // 0039: el cambio aprobado se hace en la misma transacción.
            | "CAMBIO_REPRESENTANTE_INCOHERENTE"
            // 0040: el backend pone la sesión de cada orden, arma el estado de cuenta de los
            // mismos ledgers y nunca escribe una nota sin su plantilla o su aprobación.
            | "SALIDA_SIN_SESION"
            | "ESTADO_CUENTA_ABIERTO"
            | "ESTADO_CUENTA_DISTINTO"
            | "NOTA_SIN_APROBAR"
            | "RECLAMO_INCOHERENTE"
            | "DECLARACION_INCOHERENTE"
    ) || codigo.ends_with("_INMUTABLE")
}

/// Reglas de la consola PLD que describen un conflicto con el estado actual
/// (otra persona actuó primero, la solicitud ya se decidió...): 409.
fn es_conflicto_aml(codigo: &str) -> bool {
    matches!(
        codigo,
        "CLAVE_IDEMPOTENCIA_REUTILIZADA"
            | "AML_ALERTA_CERRADA"
            | "AML_ASIGNADA_A_OTRO"
            | "AML_SOLICITUD_PENDIENTE"
            | "AML_SOLICITUD_NO_PENDIENTE"
            | "AML_ALERTAS_ABIERTAS"
            | "AML_CONGELAMIENTO_NO_ACTIVO"
            | "AML_SIN_RETENCIONES"
            | "AML_PROPUESTA_NO_PENDIENTE"
            // Otra persona decidió antes, venció o cambió lo que se tenía en pantalla (0038).
            | "PAGO_EMPRESA_NO_PENDIENTE"
            | "PAGO_EMPRESA_VENCIDO"
            | "PAGO_EMPRESA_DISTINTO"
            // Lo mismo con el oro en custodia y el representante de una empresa (0039).
            | "CUSTODIA_ORO_NO_PENDIENTE"
            | "CUSTODIA_ORO_VENCIDA"
            | "CUSTODIA_ORO_DISTINTA"
            | "CUSTODIA_ORO_DESACTUALIZADA"
            | "CONSTANCIA_DUPLICADA"
            | "CAMBIO_REPRESENTANTE_ACTIVO"
            | "CAMBIO_REPRESENTANTE_CERRADO"
            | "CAMBIO_REPRESENTANTE_DISTINTO"
            | "CAMBIO_REPRESENTANTE_SIN_REVISAR"
            // Y con los factores de un cliente, las notas y los reclamos (0040).
            | "RETIRO_FACTOR_ABIERTO"
            | "RETIRO_FACTOR_NO_PENDIENTE"
            | "RETIRO_FACTOR_DISTINTO"
            | "NOTA_PENDIENTE"
            | "NOTA_NO_PENDIENTE"
            | "NOTA_DISTINTA"
            | "NOTA_CASO_CERRADO"
            | "PLANTILLA_DUPLICADA"
            | "RECLAMO_ACTIVO"
            | "RECLAMO_CERRADO"
            | "RECLAMO_TRANSICION"
            | "DECLARACION_NO_APLICA"
    )
}

/// Traduce un error de PostgreSQL a un error de dominio. `None` = error interno.
fn traducir_error_bd(codigo_sql: &str, mensaje: &str, restriccion: &str) -> Option<AppError> {
    // Reglas levantadas por los triggers: "SC_CODIGO: mensaje".
    if let Some(resto) = mensaje.strip_prefix("SC_") {
        let (codigo, detalle) = resto.split_once(':').unwrap_or((resto, ""));
        let detalle = detalle.trim();
        let detalle = if detalle.is_empty() { mensaje } else { detalle };
        if codigo == "MERCADO_PRECIO_CAMBIO" || codigo == "AVISO_NO_ALCANZADO" || codigo == "ORO_PRECIO_CAMBIO" {
            // El precio cambió entre la cotización y la orden (o entre que el
            // motor eligió una alerta y la disparó): la operación completa se
            // repite con el precio nuevo.
            return Some(AppError::Reintentable);
        }
        if codigo == "OPERACION_NO_DISPONIBLE" {
            tracing::warn!(target: "aml", "débito rechazado por la guardia PLD de la base de datos");
            return Some(AppError::OperacionNoDisponible); // ignora `detalle` a propósito (sin aviso)
        }
        if es_invariante(codigo) {
            return Some(AppError::Integridad(format!("SC_{codigo}: {detalle}")));
        }
        match codigo {
            "AML_NO_AUTORIZADO" | "OPERADOR_NO_AUTORIZADO" => return Some(AppError::Prohibido),
            "CUSTODIA_ORO_NO_ENCONTRADA"
            | "CAMBIO_REPRESENTANTE_NO_ENCONTRADO"
            | "RETIRO_FACTOR_NO_ENCONTRADO"
            | "NOTA_NO_ENCONTRADA"
            | "PLANTILLA_NO_ENCONTRADA" => return Some(AppError::no_encontrado(detalle)),
            // La designación de beneficiarios exige la ventana de su sesión (0022).
            "STEP_UP_REQUERIDO" => return Some(AppError::StepUpRequerido),
            // El papel de quien actúa por la empresa no alcanza (0037).
            "ROL_EMPRESA_INSUFICIENTE" => return Some(AppError::RolEmpresaInsuficiente),
            "PAGO_EMPRESA_NO_ENCONTRADO" => return Some(AppError::no_encontrado("la solicitud de pago no existe")),
            "EMPRESA_NO_PIDE_PAGOS" => return Some(AppError::empresa_no_pide_pagos()),
            // Decidir un pago de la empresa (0038): no con ese papel, o no lo pidió esa persona.
            "APROBADOR_NO_AUTORIZADO" | "PAGO_EMPRESA_AJENO" => {
                return Some(AppError::peticion(
                    StatusCode::FORBIDDEN,
                    if codigo == "PAGO_EMPRESA_AJENO" { "PAGO_EMPRESA_AJENO" } else { "APROBADOR_NO_AUTORIZADO" },
                    detalle,
                ))
            }
            "CUATRO_OJOS" => return Some(AppError::peticion(StatusCode::FORBIDDEN, "CUATRO_OJOS", detalle)),
            "AML_NO_ENCONTRADO" => return Some(AppError::no_encontrado(detalle)),
            // Otra petición (o el motor de disparo) cerró la orden primero.
            "ORDEN_NO_PENDIENTE" => return Some(AppError::conflicto("ORDEN_NO_PENDIENTE", detalle)),
            // Otra sesión canceló el plan de ahorro primero (0023).
            "PLAN_CANCELADO" => return Some(AppError::conflicto("PLAN_CANCELADO", detalle)),
            // Aclaraciones SPEI (0025): otra activa del mismo movimiento, o
            // otro operador la movió o la cerró primero.
            "ACLARACION_ACTIVA" | "ACLARACION_CERRADA" | "ACLARACION_TRANSICION" => {
                return Some(AppError::conflicto(codigo, detalle))
            }
            // El movimiento no es del cliente: para él no existe.
            "ACLARACION_AJENA" => return Some(AppError::no_encontrado("el SPEI no existe")),
            // La cotización venció entre que se pidió y la conversión (0030): se pide otra.
            "FX_COTIZACION_VENCIDA" => return Some(AppError::conflicto(codigo, detalle)),
            // Lo mismo con el oro (0036); y el precio del oro que dejó de cotizar.
            "ORO_COTIZACION_VENCIDA" => return Some(AppError::conflicto(codigo, detalle)),
            "ORO_NO_DISPONIBLE" => return Some(crate::oro::no_disponible()),
            // Otra réplica del backend ya publicó esa observación del oráculo (0037).
            "ORACULO_REPETIDO" => return Some(AppError::conflicto(codigo, detalle)),
            // La orden de un retiro no va a una cuenta vinculada activa del
            // cliente (0016), o va a una de demostración fuera de MODO_DEMO
            // (0034): para el cliente, la de siempre.
            "SPEI_CUENTA_VINCULADA" => {
                tracing::warn!(%detalle, "orden a una cuenta vinculada rechazada por la base de datos");
                return Some(crate::spei::outbound::cuenta_no_vinculada());
            }
            c if es_conflicto_aml(c) => return Some(AppError::conflicto(c, detalle)),
            _ => {}
        }
        // El backend valida antes de escribir: que la base de datos tenga que
        // rechazar la operación merece quedar registrado.
        tracing::warn!(codigo, %detalle, "regla rechazada por la base de datos");
        return Some(AppError::negocio(codigo, detalle));
    }
    match codigo_sql {
        // read_only_sql_transaction: quien actúa por la empresa con un papel o
        // una ruta de solo lectura intentó escribir (0037).
        "25006" if crate::db::actuacion().is_some() => Some(AppError::RolEmpresaInsuficiente),
        // check_violation
        "23514" => Some(if restriccion.contains("caja_saldo") {
            AppError::negocio(
                "LIQUIDEZ_SOFOM_INSUFICIENTE",
                "la caja de la SOFOM no tiene efectivo suficiente para esta operación",
            )
        } else if restriccion.contains("reserva_saldo") {
            AppError::negocio("RESERVA_INSUFICIENTE", "la reserva en custodia no cubre esta operación")
        } else if restriccion.contains("reserva_divisas_saldo") {
            AppError::negocio("RESERVA_INSUFICIENTE", "la custodia en dólares no cubre esta operación")
        } else if restriccion.contains("reserva_oro_saldo") {
            AppError::negocio("RESERVA_INSUFICIENTE", "la reserva en oro del fideicomiso no cubre esta operación")
        } else if restriccion.contains("cuentas_oro_saldo") {
            AppError::negocio("SALDO_INSUFICIENTE", "saldo en oro insuficiente")
        } else if restriccion.contains("saldo_disponible")
            || restriccion.contains("saldo_bloqueado")
            || restriccion.contains("cuentas_divisas_saldo")
        {
            AppError::negocio("SALDO_INSUFICIENTE", "saldo insuficiente")
        } else {
            AppError::negocio("RESTRICCION_VIOLADA", format!("la operación viola la restricción {restriccion}"))
        }),
        // unique_violation
        "23505" => Some(if restriccion.starts_with("ux_lingotes_serie") {
            AppError::conflicto("LINGOTE_DUPLICADO", "algún número de serie ya está registrado")
        } else if restriccion.starts_with("ux_documentos_empresa_archivo") {
            // El mismo archivo dos veces (0039).
            AppError::conflicto("DOCUMENTO_REGISTRADO", "ese archivo ya está registrado con ese tipo")
        } else if restriccion.starts_with("ux_cambio_representante_activo") {
            AppError::conflicto(
                "CAMBIO_REPRESENTANTE_ACTIVO",
                "la empresa ya tiene un cambio de representante en curso",
            )
        } else if restriccion.starts_with("ux_ifpe_conversiones_cotizacion") {
            // Dos conversiones con la misma cotización: gana una (0030).
            AppError::conflicto("FX_COTIZACION_USADA", "esa cotización ya se usó; pide una nueva")
        } else if restriccion.starts_with("ux_ifpe_conversiones_oro_cotizacion") {
            // Lo mismo con el oro (0036).
            AppError::conflicto("ORO_COTIZACION_USADA", "esa cotización ya se usó; pide una nueva")
        } else if restriccion.starts_with("ux_credenciales_webauthn") {
            // Un autenticador que ya registró esa misma llave (0027).
            AppError::conflicto("PASSKEY_YA_REGISTRADA", "esa llave de acceso ya está registrada")
        } else if restriccion.starts_with("ux_designaciones") {
            // Dos guardados de beneficiarios sobre la misma versión: gana uno.
            AppError::conflicto(
                "DESIGNACION_DESACTUALIZADA",
                "tus beneficiarios cambiaron en otra sesión; vuelve a cargarlos antes de guardar",
            )
        } else if restriccion.starts_with("ux_w8ben") {
            // Dos certificaciones del W-8BEN a la vez: gana una.
            AppError::conflicto(
                "W8BEN_CONCURRENTE",
                "otra sesión certificó tu W-8BEN al mismo tiempo; vuelve a cargarlo",
            )
        } else if restriccion.starts_with("ux_aclaraciones_activa") {
            // Dos aclaraciones del mismo movimiento a la vez: gana una (0025).
            AppError::conflicto("ACLARACION_ACTIVA", "ese SPEI ya tiene una aclaración activa")
        } else if restriccion.starts_with("ux_usuarios_empresa_vigente") {
            // Dos papeles vigentes para la misma persona a la vez: gana uno (0036).
            crate::kyc::empresa::papel_vigente()
        } else if restriccion.starts_with("empresas_perfil_pkey")
            || restriccion.starts_with("ux_usuarios_empresa_representante")
        {
            // Dos envíos del primer expediente a la vez: gana uno (0036).
            AppError::conflicto(
                "EMPRESA_CONCURRENTE",
                "otra sesión envió el expediente de la empresa al mismo tiempo; vuelve a cargarlo",
            )
        } else if restriccion.starts_with("ux_beneficiarios") {
            AppError::negocio("BENEFICIARIO_DUPLICADO", "un beneficiario aparece dos veces")
        } else if restriccion.starts_with("ux_perfiles") {
            AppError::conflicto(
                "IDENTIDAD_EN_USO",
                "esa CURP, RFC o clave de elector ya está en un expediente verificado o en revisión",
            )
        } else if restriccion.contains("deposito_spei") {
            AppError::conflicto("SPEI_DUPLICADO", "ese SPEI (clave de rastreo) ya fue acreditado")
        } else if restriccion.contains("clave_idempotencia") {
            AppError::conflicto("OPERACION_DUPLICADA", "ya existe una operación con esa clave de idempotencia")
        } else if restriccion.contains("email") {
            AppError::conflicto("EMAIL_REGISTRADO", "ese email ya está registrado")
        } else if restriccion.contains("curp") || restriccion.contains("rfc") {
            AppError::conflicto("IDENTIDAD_REGISTRADA", "ese CURP/RFC ya está registrado")
        } else if restriccion.contains("cliente_moneda") {
            AppError::conflicto("CUENTA_EXISTENTE", "el cliente ya tiene una cuenta en esa moneda")
        } else {
            AppError::conflicto("DUPLICADO", "registro duplicado")
        }),
        // foreign_key_violation
        "23503" => Some(AppError::validacion("referencia a un registro inexistente")),
        // Datos que no caben en la columna: entrada inválida, no un error interno.
        "22001" | "22003" | "22P02" | "22007" | "22008" | "23502" => {
            tracing::warn!(codigo_sql, %mensaje, "dato rechazado por la base de datos");
            Some(AppError::validacion(match codigo_sql {
                "22001" => "un campo excede la longitud permitida",
                "22003" => "un monto o número está fuera del rango permitido",
                "23502" => "falta un campo obligatorio",
                _ => "un campo tiene un formato inválido",
            }))
        }
        // serialization_failure, deadlock_detected, lock_not_available, query_canceled (timeout)
        "40001" | "40P01" | "55P03" | "57014" => Some(AppError::Reintentable),
        // Política RLS: el titular no tiene KYC verificado (la base de datos lo
        // impide aunque el backend no lo hubiera comprobado).
        "42501" if mensaje.contains("row-level security") => {
            tracing::warn!(%mensaje, "operación bloqueada por RLS: KYC no verificado");
            Some(AppError::negocio(
                "KYC_NO_VERIFICADO",
                "la operación requiere que el titular tenga su identidad verificada (KYC)",
            ))
        }
        // insufficient_privilege: el código intentó cruzar el aislamiento de roles.
        "42501" => {
            tracing::error!(%mensaje, "VIOLACIÓN DE AISLAMIENTO: una transacción intentó acceder fuera de su rol");
            None
        }
        _ => None,
    }
}

/// Rechazo de un extractor (cuerpo, query o ruta) en el formato de la API.
fn rechazo(status: StatusCode, texto: String, causa: &(dyn std::error::Error + 'static)) -> AppError {
    let lento = std::iter::successors(Some(causa), |e| e.source()).any(|e| e.is::<tower_http::timeout::TimeoutError>());
    if lento {
        return AppError::peticion(
            StatusCode::REQUEST_TIMEOUT,
            "TIEMPO_AGOTADO",
            "el cuerpo de la petición no llegó a tiempo",
        );
    }
    match status {
        StatusCode::UNSUPPORTED_MEDIA_TYPE => {
            AppError::peticion(status, "TIPO_NO_SOPORTADO", "el cuerpo debe ser JSON (Content-Type: application/json)")
        }
        StatusCode::PAYLOAD_TOO_LARGE => {
            AppError::peticion(status, "CUERPO_DEMASIADO_GRANDE", "el cuerpo de la petición excede el máximo permitido")
        }
        _ => AppError::Validacion(texto),
    }
}

impl From<JsonRejection> for AppError {
    fn from(r: JsonRejection) -> Self {
        rechazo(r.status(), r.body_text(), &r)
    }
}

impl From<BytesRejection> for AppError {
    fn from(r: BytesRejection) -> Self {
        rechazo(r.status(), r.body_text(), &r)
    }
}

impl From<QueryRejection> for AppError {
    fn from(r: QueryRejection) -> Self {
        rechazo(r.status(), r.body_text(), &r)
    }
}

impl From<PathRejection> for AppError {
    fn from(r: PathRejection) -> Self {
        rechazo(r.status(), r.body_text(), &r)
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = self.status();
        let mensaje = match &self {
            AppError::Interno(e) => {
                tracing::error!(error = %format!("{e:#}"), "error interno");
                "error interno del servidor".to_string()
            }
            AppError::Integridad(detalle) => {
                tracing::error!(%detalle, "FALLA DE INTEGRIDAD");
                "falla de integridad detectada; la operación fue revertida".to_string()
            }
            otro => otro.to_string(),
        };
        let mut cuerpo = json!({ "error": { "codigo": self.codigo(), "mensaje": mensaje } });
        if let AppError::CredencialRechazada { intentos_restantes, .. } = &self {
            cuerpo["error"]["intentos_restantes"] = json!(intentos_restantes);
        }
        (status, Json(cuerpo)).into_response()
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn traduce_reglas_de_triggers() {
        let e = traducir_error_bd("P0001", "SC_CALCE_PLAZOS: el mutuo vence antes que el crédito", "").unwrap();
        assert_eq!(e.codigo(), "CALCE_PLAZOS");
        assert_eq!(e.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(e.to_string(), "el mutuo vence antes que el crédito");
    }

    #[test]
    fn invariantes_de_la_base_son_fallas_de_integridad() {
        for mensaje in [
            "SC_RESERVA_100: pasivo (1) <> reserva (0).",
            "SC_SALDO_SIN_LEDGER: la cuenta x no coincide con el ledger",
            "SC_LEDGER_INMUTABLE: el ledger es de solo inserción",
            "SC_CORTE_INVALIDO: el ancla retrocede",
            "SC_MUTUO_INMUTABLE: los términos no se modifican",
            "SC_MERCADO_SIN_ORDEN: el movimiento x no tiene su orden",
            "SC_ORDEN_SIN_MOVIMIENTO: la orden x no tiene su movimiento IFPE",
            "SC_ORDEN_INCOHERENTE: 0.7751 AUG1 no es lo que compran 1250 MXN",
            "SC_POSICION_SIN_LEDGER: la posición no coincide con el ledger",
            "SC_ACTIVO_INMUTABLE: el incremento no cambia",
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!(e.codigo(), "INTEGRIDAD", "{mensaje}");
            assert_eq!(e.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert!(e.to_string().contains(mensaje.split(':').next().unwrap()));
        }
    }

    #[test]
    fn el_oro_reintenta_un_precio_que_cambio_y_traduce_sus_reglas() {
        // 0036: el precio medio cambió entre la evaluación PLD y la transferencia.
        let e = traducir_error_bd("40001", "SC_ORO_PRECIO_CAMBIO: el precio del oro cambió", "").unwrap();
        assert!(matches!(e, AppError::Reintentable));
        let e = traducir_error_bd("23514", "SC_ORO_COTIZACION_VENCIDA: la cotización x venció", "").unwrap();
        assert_eq!((e.codigo(), e.status()), ("ORO_COTIZACION_VENCIDA", StatusCode::CONFLICT));
        let e = traducir_error_bd("23514", "SC_ORO_NO_DISPONIBLE: el precio del oro no se cotiza", "").unwrap();
        assert_eq!((e.codigo(), e.status()), ("ORO_NO_DISPONIBLE", StatusCode::SERVICE_UNAVAILABLE));
        for mensaje in [
            "SC_ORO_INCOHERENTE: la conversión x no aplica los precios de la cotización y",
            "SC_ORO_SIN_EXPLICACION: el movimiento x no tiene su conversión",
            "SC_LOTES_INCOHERENTES: el movimiento x tiene 0 lotes fiscales",
            "SC_RESERVA_ORO_100: pasivo con clientes en oro (1 mg) <> reserva en oro (0 mg).",
            "SC_LINGOTES_RESPALDO_100: la reserva del fideicomiso F-1 excede sus lingotes",
            "SC_FIDEICOMISO_INMUTABLE: la fiduciaria no cambia",
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!(e.codigo(), "INTEGRIDAD", "{mensaje}");
        }
        let e = traducir_error_bd("23505", "duplicate key", "ux_ifpe_conversiones_oro_cotizacion").unwrap();
        assert_eq!((e.codigo(), e.status()), ("ORO_COTIZACION_USADA", StatusCode::CONFLICT));
        let e = traducir_error_bd("23514", "violates check", "ck_ifpe_cuentas_oro_saldo").unwrap();
        assert_eq!(e.codigo(), "SALDO_INSUFICIENTE");
        let e = traducir_error_bd("23514", "violates check", "ck_ifpe_reserva_oro_saldo").unwrap();
        assert_eq!(e.codigo(), "RESERVA_INSUFICIENTE");
    }

    #[test]
    fn mercado_reintenta_un_precio_que_cambio_y_traduce_sus_reglas() {
        // La orden completa se repite con el precio nuevo (con_reintentos).
        let e = traducir_error_bd("23514", "SC_MERCADO_PRECIO_CAMBIO: el precio de AUG1 cambió", "").unwrap();
        assert!(matches!(e, AppError::Reintentable));
        for (mensaje, codigo) in [
            ("SC_MERCADO_CERRADO: AUG1 no opera en este momento", "MERCADO_CERRADO"),
            ("SC_POSICION_INSUFICIENTE: excede lo que vale la posición", "POSICION_INSUFICIENTE"),
            ("SC_CUENTA_CONGELADA: la cuenta IFPE está congelada", "CUENTA_CONGELADA"),
        ] {
            let e = traducir_error_bd("23514", mensaje, "").unwrap();
            assert_eq!((e.status(), e.codigo()), (StatusCode::UNPROCESSABLE_ENTITY, codigo), "{mensaje}");
        }
    }

    #[test]
    fn planes_de_ahorro_conflictos_e_invariantes() {
        // Otra sesión lo canceló primero: 409.
        let e = traducir_error_bd("23514", "SC_PLAN_CANCELADO: el plan x ya está cancelado", "").unwrap();
        assert_eq!((e.status(), e.codigo()), (StatusCode::CONFLICT, "PLAN_CANCELADO"));
        // Reglas que el backend comprueba antes: 422 con su código.
        for (mensaje, codigo) in [
            ("SC_LIMITE_PLANES: el cliente ya tiene 20 planes", "LIMITE_PLANES"),
            ("SC_MONTO_INSUFICIENTE: 0.10 MXN no compran el incremento mínimo de AUG1", "MONTO_INSUFICIENTE"),
        ] {
            let e = traducir_error_bd("23514", mensaje, "").unwrap();
            assert_eq!((e.status(), e.codigo()), (StatusCode::UNPROCESSABLE_ENTITY, codigo), "{mensaje}");
        }
        // Lo que solo un error del backend (o una base alterada) provoca: 500.
        for mensaje in [
            "SC_PLAN_INCOHERENTE: la orden x no es la compra 3 del plan y",
            "SC_PLAN_NO_ACTIVO: el plan x no está activo",
            "SC_PLAN_NO_VENCIDO: la compra del plan x es hasta mañana",
            "SC_PLAN_SIN_EJECUCION: la orden x no es una compra registrada de su plan",
            "SC_PLAN_CALENDARIO: sin fecha siguiente",
            "SC_PLAN_TRANSICION: el plan x no pasa de CANCELADO a ACTIVO",
            "SC_PLAN_INMUTABLE: los términos del plan x no cambian",
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!(e.codigo(), "INTEGRIDAD", "{mensaje}");
        }
    }

    #[test]
    fn alertas_de_precio_y_seguimiento() {
        // El oráculo movió el precio desde que el motor eligió la alerta: se repite.
        let e = traducir_error_bd("P0001", "SC_AVISO_NO_ALCANZADO: AUG1 está en 1690", "").unwrap();
        assert!(matches!(e, AppError::Reintentable));
        for (mensaje, codigo) in [
            ("SC_AVISO_YA_ALCANZADO: AUG1 ya está en 1612.40", "AVISO_YA_ALCANZADO"),
            ("SC_LIMITE_AVISOS_PRECIO: el cliente ya tiene 50", "LIMITE_AVISOS_PRECIO"),
            ("SC_LIMITE_SEGUIMIENTO: el cliente ya sigue 50 activos", "LIMITE_SEGUIMIENTO"),
        ] {
            let e = traducir_error_bd("23514", mensaje, "").unwrap();
            assert_eq!((e.status(), e.codigo()), (StatusCode::UNPROCESSABLE_ENTITY, codigo), "{mensaje}");
        }
        for mensaje in [
            "SC_AVISO_INCOHERENTE: una alerta de precio nace activa",
            "SC_AVISO_TRANSICION: la alerta x sigue activa",
            "SC_AVISO_CERRADO: la alerta x ya está disparada",
            "SC_AVISO_INMUTABLE: los términos no cambian",
            "SC_SEGUIMIENTO_INMUTABLE: el renglón no se edita",
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!(e.codigo(), "INTEGRIDAD", "{mensaje}");
        }
    }

    #[test]
    fn aclaraciones_spei() {
        for (mensaje, codigo) in [
            ("SC_ACLARACION_ACTIVA: el SPEI X ya tiene una aclaración activa", "ACLARACION_ACTIVA"),
            ("SC_ACLARACION_CERRADA: la aclaración 3 ya se cerró", "ACLARACION_CERRADA"),
            ("SC_ACLARACION_TRANSICION: la aclaración 3 no pasa de EN_REVISION a ABIERTA", "ACLARACION_TRANSICION"),
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!((e.status(), e.codigo()), (StatusCode::CONFLICT, codigo), "{mensaje}");
        }
        for (mensaje, codigo) in [
            ("SC_LIMITE_ACLARACIONES: a lo más 10", "LIMITE_ACLARACIONES"),
            ("SC_ACLARACION_VENCIDA: dentro de los 90 días", "ACLARACION_VENCIDA"),
            ("SC_ACLARACION_NOTA: la nota la lee el cliente", "ACLARACION_NOTA"),
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!((e.status(), e.codigo()), (StatusCode::UNPROCESSABLE_ENTITY, codigo), "{mensaje}");
        }
        let ajena =
            traducir_error_bd("P0001", "SC_ACLARACION_AJENA: el movimiento SPEI no es del cliente", "").unwrap();
        assert_eq!(ajena.status(), StatusCode::NOT_FOUND);
        let carrera = traducir_error_bd("23505", "duplicate key", "ux_aclaraciones_activa_inbound").unwrap();
        assert_eq!((carrera.status(), carrera.codigo()), (StatusCode::CONFLICT, "ACLARACION_ACTIVA"));
        for mensaje in [
            "SC_ACLARACION_INCOHERENTE: una aclaración nace ABIERTA",
            "SC_ACLARACION_INMUTABLE: los términos no cambian",
        ] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!(e.codigo(), "INTEGRIDAD", "{mensaje}");
        }
    }

    #[test]
    fn datos_fuera_de_rango_son_validacion() {
        for codigo in ["22001", "22003", "22P02", "23502"] {
            let e = traducir_error_bd(codigo, "value too long for type character varying(13)", "").unwrap();
            assert_eq!(e.codigo(), "VALIDACION", "{codigo}");
            assert_eq!(e.status(), StatusCode::BAD_REQUEST);
        }
    }

    #[test]
    fn traduce_saldo_y_duplicados() {
        let e = traducir_error_bd("23514", "x", "ck_ifpe_cuentas_saldo_disponible_no_negativo").unwrap();
        assert_eq!(e.codigo(), "SALDO_INSUFICIENTE");
        let e = traducir_error_bd("23514", "x", "ck_sofom_caja_saldo_no_negativo").unwrap();
        assert_eq!(e.codigo(), "LIQUIDEZ_SOFOM_INSUFICIENTE");
        let e = traducir_error_bd("23505", "x", "transacciones_clave_idempotencia_key").unwrap();
        assert_eq!(e.status(), StatusCode::CONFLICT);
        assert!(traducir_error_bd("42501", "permission denied", "").is_none());
        assert_eq!(
            traducir_error_bd("42501", "new row violates row-level security policy for table \"transacciones\"", "")
                .unwrap()
                .codigo(),
            "KYC_NO_VERIFICADO"
        );
        assert_eq!(traducir_error_bd("23505", "dup", "ux_perfiles_curp").unwrap().codigo(), "IDENTIDAD_EN_USO");
        assert!(matches!(traducir_error_bd("40P01", "deadlock", ""), Some(AppError::Reintentable)));
    }

    #[test]
    fn traduce_codigos_aml() {
        let e = traducir_error_bd("23514", "SC_OPERACION_NO_DISPONIBLE: alerta PLD por estructuración", "").unwrap();
        assert_eq!(e.codigo(), "OPERACION_NO_DISPONIBLE");
        assert_eq!(e.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            e.to_string(),
            "la operación no está disponible en este momento; si necesitas ayuda, contacta a soporte"
        );
        assert!(!e.to_string().contains("PLD") && !e.to_string().contains("alerta"));

        let e = traducir_error_bd("P0001", "SC_AML_NO_AUTORIZADO: se requiere un oficial", "").unwrap();
        assert_eq!(e.status(), StatusCode::FORBIDDEN);
        let e = traducir_error_bd("P0001", "SC_AML_NO_ENCONTRADO: la alerta no existe", "").unwrap();
        assert_eq!(e.status(), StatusCode::NOT_FOUND);
        let e = traducir_error_bd("P0001", "SC_AML_ASIGNADA_A_OTRO: la alerta la revisa otro oficial", "").unwrap();
        assert_eq!((e.status(), e.codigo()), (StatusCode::CONFLICT, "AML_ASIGNADA_A_OTRO"));
        let e = traducir_error_bd("P0001", "SC_CLAVE_IDEMPOTENCIA_REUTILIZADA: otra acción", "").unwrap();
        assert_eq!((e.status(), e.codigo()), (StatusCode::CONFLICT, "CLAVE_IDEMPOTENCIA_REUTILIZADA"));
        let e = traducir_error_bd("P0001", "SC_AML_CUATRO_OJOS: otro oficial debe aprobar", "").unwrap();
        assert_eq!((e.status(), e.codigo()), (StatusCode::UNPROCESSABLE_ENTITY, "AML_CUATRO_OJOS"));
        for mensaje in ["SC_AML_ESPEJO: descuadre", "SC_PLD_LEGADO_INMUTABLE: histórico", "SC_AML_AISLAMIENTO: x"] {
            let e = traducir_error_bd("P0001", mensaje, "").unwrap();
            assert_eq!(e.codigo(), "INTEGRIDAD", "{mensaje}");
        }
        let e = traducir_error_bd("P0001", "SC_RETENCION_PROTEGIDA: la retención no puede liberarse", "").unwrap();
        assert_eq!((e.status(), e.codigo()), (StatusCode::UNPROCESSABLE_ENTITY, "RETENCION_PROTEGIDA"));
        let e = traducir_error_bd("23514", "SC_CUENTA_CONGELADA: la cuenta IFPE está congelada", "").unwrap();
        assert_eq!(e.codigo(), "CUENTA_CONGELADA");
    }

    #[test]
    fn verificacion_reforzada() {
        // La guardia de la designación (0022): el mismo 403 que el backend.
        let e =
            traducir_error_bd("42501", "SC_STEP_UP_REQUERIDO: cambiar los beneficiarios pide verificar", "").unwrap();
        assert_eq!((e.status(), e.codigo()), (StatusCode::FORBIDDEN, "STEP_UP_REQUERIDO"));
        assert_eq!(e.to_string(), AppError::StepUpRequerido.to_string(), "mensaje constante, sin el del trigger");
        // Una ventana fuera de la regla solo la escribe alguien por fuera de la aplicación.
        for mensaje in ["SC_STEP_UP_INVALIDO: nace sin ventana", "SC_STEP_UP_SESION_NO_VIGENTE: revocada"] {
            assert_eq!(traducir_error_bd("23514", mensaje, "").unwrap().codigo(), "INTEGRIDAD", "{mensaje}");
        }
    }

    #[tokio::test]
    async fn una_credencial_rechazada_dice_cuantos_intentos_quedan() {
        let e = AppError::CredencialRechazada {
            codigo: "CODIGO_MFA_INVALIDO",
            mensaje: "el código no es válido".into(),
            intentos_restantes: 3,
        };
        let r = e.into_response();
        assert_eq!(r.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let cuerpo = axum::body::to_bytes(r.into_body(), 1024).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&cuerpo).unwrap();
        assert_eq!(
            v,
            json!({ "error": { "codigo": "CODIGO_MFA_INVALIDO", "mensaje": "el código no es válido", "intentos_restantes": 3 } })
        );
    }
}
