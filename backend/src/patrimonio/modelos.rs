//! Tipos de patrimonio. Los de la API usan los nombres en inglés del
//! frontend (`frontend/src/types/wealth.ts`).

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use uuid::Uuid;

/// Registro de `ifpe.cuentas_vinculadas` (migración 0016).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct CuentaVinculada {
    pub id: Uuid,
    pub cliente_id: Uuid,
    /// CHAR(18): 18 dígitos.
    pub clabe: String,
    pub banco: String,
    pub titular: String,
    /// DEMO o VERIFICACION.
    pub origen: String,
    /// ACTIVA o BAJA.
    pub estado: String,
    pub creado_en: DateTime<Utc>,
    pub baja_en: Option<DateTime<Utc>>,
}

impl CuentaVinculada {
    /// La de demostración de MODO_DEMO (sin verificación con el banco).
    pub fn es_demo(&self) -> bool {
        self.origen == "DEMO"
    }
}

/// `LinkedAccount`: la cuenta como la ve su cliente. La CLABE completa no
/// sale de la API: basta con sus últimos cuatro dígitos para reconocerla.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VistaCuentaVinculada {
    pub id: Uuid,
    /// Clave de 3 dígitos del banco ("012").
    #[serde(rename = "bank_code")]
    pub banco: String,
    /// Nombre del banco, si está en el catálogo (`null` si no).
    #[serde(rename = "bank_name")]
    pub nombre_banco: Option<&'static str>,
    #[serde(rename = "clabe_last4")]
    pub clabe_final: String,
    /// El titular: el cliente, con su nombre del expediente KYC.
    #[serde(rename = "holder_name")]
    pub titular: String,
    #[serde(rename = "linked_at")]
    pub vinculada_en: DateTime<Utc>,
    /// Cómo se probó que es del cliente.
    #[serde(rename = "source")]
    pub origen: OrigenCuenta,
}

/// `LinkedAccountSource`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum OrigenCuenta {
    /// Centavo SPEI y titular del CEP (0034).
    #[serde(rename = "verified")]
    Verificada,
    /// La cuenta de demostración de MODO_DEMO.
    #[serde(rename = "demo")]
    Demostracion,
}

/// `LinkedAccounts`: las cuentas vinculadas activas (la más antigua primero),
/// las verificaciones en curso o recientes, los máximos y si vincular está
/// disponible.
#[derive(Debug, Clone, Serialize)]
pub struct CuentasVinculadas {
    #[serde(rename = "accounts")]
    pub cuentas: Vec<VistaCuentaVinculada>,
    #[serde(rename = "verifications")]
    pub verificaciones: Vec<VistaVerificacion>,
    #[serde(rename = "limits")]
    pub limites: LimitesVinculacion,
    /// `false`: sin cuenta operativa o sin un proveedor SPEI con CEP (fuera
    /// de MODO_DEMO); el cliente no puede vincular cuentas por ahora.
    #[serde(rename = "linking_available")]
    pub vinculacion_disponible: bool,
}

/// `LinkingLimits`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LimitesVinculacion {
    /// Cuentas activas o en verificación a la vez.
    #[serde(rename = "max_accounts")]
    pub max_cuentas: i64,
    /// Verificaciones por 24 horas, de cualquier resultado.
    #[serde(rename = "attempts_per_day")]
    pub intentos_por_dia: i64,
    #[serde(rename = "attempts_left")]
    pub intentos_restantes: i64,
}

/// `LinkVerificationStatus`: el estado de una verificación como lo ve el
/// cliente (sin el nombre que informó el banco ni el motivo interno).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum EstadoVerificacion {
    /// PENDIENTE_ENVIO: el centavo aún no sale.
    #[serde(rename = "sending")]
    Enviando,
    /// ENVIADA: el centavo viaja o se espera el CEP.
    #[serde(rename = "verifying")]
    Verificando,
    /// VERIFICADA: la cuenta quedó vinculada.
    #[serde(rename = "verified")]
    Verificada,
    /// RECHAZADA_TITULAR: el banco informa otro titular.
    #[serde(rename = "name_mismatch")]
    TitularDistinto,
    /// FALLIDA: el centavo no llegó o no hubo CEP a tiempo.
    #[serde(rename = "failed")]
    Fallida,
}

impl EstadoVerificacion {
    pub fn de_bd(estado: &str) -> Self {
        match estado {
            "PENDIENTE_ENVIO" => Self::Enviando,
            "ENVIADA" => Self::Verificando,
            "VERIFICADA" => Self::Verificada,
            "RECHAZADA_TITULAR" => Self::TitularDistinto,
            _ => Self::Fallida,
        }
    }
}

/// `LinkVerification`. Como la cuenta, solo los últimos 4 dígitos de la CLABE.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VistaVerificacion {
    pub id: Uuid,
    #[serde(rename = "bank_code")]
    pub banco: String,
    #[serde(rename = "bank_name")]
    pub nombre_banco: Option<&'static str>,
    #[serde(rename = "clabe_last4")]
    pub clabe_final: String,
    #[serde(rename = "status")]
    pub estado: EstadoVerificacion,
    #[serde(rename = "requested_at")]
    pub solicitada_en: DateTime<Utc>,
    #[serde(rename = "completed_at")]
    pub terminada_en: Option<DateTime<Utc>>,
    /// VERIFICADA: la cuenta vinculada que creó.
    #[serde(rename = "linked_account_id")]
    pub cuenta_vinculada_id: Option<Uuid>,
}

/// `LinkResponse`: la respuesta de `POST /api/v1/wealth/linked-accounts/link`.
#[derive(Debug, Clone, Serialize)]
pub struct RespuestaVinculacion {
    #[serde(rename = "verification")]
    pub verificacion: VistaVerificacion,
}

/// `RetiredLinkedAccount`: la respuesta de
/// `POST /api/v1/wealth/linked-accounts/{id}/retire`.
#[derive(Debug, Clone, Serialize)]
pub struct CuentaRetirada {
    #[serde(rename = "account")]
    pub cuenta: VistaCuentaVinculada,
    #[serde(rename = "retired_at")]
    pub baja_en: DateTime<Utc>,
}

/// `WithdrawalStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum EstadoRetiro {
    /// La orden espera o viaja por la red SPEI (PENDIENTE o ENVIADA): el
    /// dinero ya salió del disponible.
    #[serde(rename = "processing")]
    EnProceso,
    /// Liquidada: el dinero llegó al banco del cliente.
    #[serde(rename = "settled")]
    Liquidado,
    /// Rechazada o devuelta: el dinero regresó al disponible.
    #[serde(rename = "returned")]
    Devuelto,
}

/// `Withdrawal`.
#[derive(Debug, Clone, Serialize)]
pub struct VistaRetiro {
    /// La orden SPEI.
    pub id: Uuid,
    #[serde(rename = "status")]
    pub estado: EstadoRetiro,
    /// MXN, escala 8.
    #[serde(rename = "amount")]
    pub monto: Decimal,
    #[serde(rename = "linked_account")]
    pub cuenta: VistaCuentaVinculada,
    /// La clave de rastreo SPEI: con ella el banco del cliente (o el CEP de
    /// Banxico) encuentra el pago.
    #[serde(rename = "tracking_key")]
    pub clave_rastreo: String,
    #[serde(rename = "requested_at")]
    pub solicitado_en: DateTime<Utc>,
}

/// `WithdrawalReceipt`: la respuesta de `POST /api/v1/wealth/withdraw`.
#[derive(Debug, Clone, Serialize)]
pub struct ReciboRetiro {
    #[serde(rename = "withdrawal")]
    pub retiro: VistaRetiro,
}
