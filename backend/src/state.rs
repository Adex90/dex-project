use std::sync::Arc;

use sqlx::PgPool;

use crate::{
    auth::{
        correo::{Correo, CorreoHttp, CorreoNoConfigurado},
        jwt::ClavesJwt,
    },
    boveda::CentralBoveda,
    config::Config,
    crypto::cifrado::Cifrador,
    kyc::biometria::{ProveedorBiometrico, ProveedorNoConfigurado, ProveedorSimulado},
    patrimonio::actividad::CacheTotales,
    reserva::CacheCortes,
    spei::{
        pasarela::{Pasarela, PasarelaNoConfigurada, PasarelaSimulada},
        stp::PasarelaStp,
    },
};

/// Estado compartido por todos los handlers.
#[derive(Clone)]
pub struct AppState {
    pub pool: PgPool,
    pub config: Arc<Config>,
    pub jwt: Arc<ClavesJwt>,
    /// Cifrado de los secretos TOTP (AES-256-GCM, `MFA_CLAVE_CIFRADO`).
    pub mfa: Arc<Cifrador>,
    /// Correo saliente (restablecimiento de contraseña): el proveedor HTTPS si
    /// `CORREO_*` está completo (config.rs ya lo validó); si no, el simulado
    /// con MODO_DEMO; si no, ninguno (pedir un enlace responde 503).
    pub correo: Correo,
    /// Árbol Merkle verificado del último corte (una construcción por corte).
    pub cortes: Arc<CacheCortes>,
    /// Participante liquidador SPEI ([`AppState::nuevo`]): STP, la simulada
    /// (solo MODO_DEMO) o ninguna (falla cerrado).
    pub pasarela: Arc<dyn Pasarela>,
    /// Proveedor biométrico (prueba de vida, comparación facial, OCR de la
    /// INE). El simulado solo en MODO_DEMO: fuera de él, mientras no haya un
    /// proveedor certificado integrado, el onboarding responde 503 (falla
    /// cerrado) y la base de datos rechaza resultados del simulado.
    pub biometria: Arc<dyn ProveedorBiometrico>,
    /// Los WebSocket de la bóveda abiertos en esta tarea y los avisos de
    /// PostgreSQL que los alimentan (`boveda::central::escuchar`).
    pub boveda: Arc<CentralBoveda>,
    /// Los totales de la actividad de cada cliente, ya sumados en este proceso.
    pub totales: Arc<CacheTotales>,
}

impl AppState {
    /// La pasarela sale de la configuración: STP si `STP_*` está completo
    /// (config.rs lo rechaza con MODO_DEMO y ya validó sus credenciales); si
    /// no, la simulada con MODO_DEMO; si no, ninguna ([`PasarelaNoConfigurada`]:
    /// retirar y vincular cuentas responden 503 y el despachador no corre).
    pub fn nuevo(pool: PgPool, config: Config) -> Self {
        let pasarela: Arc<dyn Pasarela> = match &config.spei.stp {
            Some(stp) => {
                Arc::new(PasarelaStp::nueva(stp).expect("config.rs ya armó el cliente TLS de STP con sus credenciales"))
            }
            None if config.modo_demo => {
                let simulada = PasarelaSimulada::default();
                // El centavo de las verificaciones de CLABE sale de la cuenta operativa (0034).
                if let Some(cuenta) = &config.spei.verificacion {
                    simulada.fijar_cuenta_operativa(&cuenta.clabe);
                }
                Arc::new(simulada)
            }
            None => Arc::new(PasarelaNoConfigurada),
        };
        tracing::info!(pasarela = pasarela.nombre(), operativa = pasarela.operativa(), "participante liquidador SPEI");
        Self::con_pasarela(pool, config, pasarela)
    }

    pub fn con_pasarela(pool: PgPool, config: Config, pasarela: Arc<dyn Pasarela>) -> Self {
        let jwt = ClavesJwt::nuevas(&config.jwt_secret, config.jwt_ttl_minutos, config.jwt_ttl_personal_minutos);
        let clave = config.mfa.clave.as_ref().expect("Config::desde_entorno exige MFA_CLAVE_CIFRADO para el servidor");
        let mfa = Arc::new(Cifrador::nuevo(clave, config.mfa.clave_anterior.as_ref()));
        let correo = match &config.correo {
            Some(c) => Correo::con_proveedor(Arc::new(
                CorreoHttp::nuevo(c).expect("el cliente HTTPS del correo se arma con los límites por omisión"),
            )),
            None if config.modo_demo => Correo::simulado(),
            None => Correo::con_proveedor(Arc::new(CorreoNoConfigurado)),
        };
        tracing::info!(correo = correo.nombre(), operativo = correo.operativo(), "proveedor de correo");
        tracing::info!(modulos_prototipo = config.modulos_prototipo, "módulos fuera de la Ruta A");
        let biometria: Arc<dyn ProveedorBiometrico> = if config.modo_demo {
            Arc::new(ProveedorSimulado::nuevo(config.kyc.webhook_secretos[0].as_bytes()))
        } else {
            Arc::new(ProveedorNoConfigurado)
        };
        let config = Arc::new(config);
        let boveda = CentralBoveda::nueva(pool.clone(), Arc::clone(&config));
        Self {
            pool,
            config,
            jwt: Arc::new(jwt),
            mfa,
            correo,
            cortes: Arc::default(),
            pasarela,
            biometria,
            boveda,
            totales: Arc::default(),
        }
    }

    /// Sustituye el proveedor biométrico (pruebas).
    pub fn con_biometria(mut self, biometria: Arc<dyn ProveedorBiometrico>) -> Self {
        self.biometria = biometria;
        self
    }

    /// Sustituye el correo saliente (pruebas).
    pub fn con_correo(mut self, correo: Correo) -> Self {
        self.correo = correo;
        self
    }
}
