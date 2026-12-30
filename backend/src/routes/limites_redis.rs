//! Los límites por IP contados en un Redis (o Valkey) que comparten todas las
//! tareas (riesgo 20): con `HTTP_LIMITE_REDIS_URL`, una IP tiene una sola cuota
//! detrás del balanceador, y reiniciar una tarea no borra sus cuentas.
//!
//! - **Atómico.** Un script de Lua cuenta y decide (GCRA, como `governor`) con
//!   el reloj del servidor: los relojes de las tareas no importan.
//! - **Con plazo.** [`PLAZO`] por petición. Si se vence o falla, decide la
//!   cuenta de este proceso ([`EnMemoria`]), que es el comportamiento sin Redis;
//!   durante [`DESCANSO`] ya no se le pregunta, para no sumarle la espera a cada
//!   petición. Nunca se deja pasar sin contar.
//! - **Sin guardar IP de más.** Cada cuenta caduca cuando la IP recupera su
//!   ráfaga completa.

use std::{
    future::Future,
    net::IpAddr,
    pin::Pin,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use anyhow::Context;
use redis::{
    aio::{ConnectionManager, ConnectionManagerConfig},
    Script,
};
use tokio::sync::OnceCell;

use super::limites::{periodo, AlmacenLimites, Decision, EnMemoria, Grupo};
use crate::config::{Cuota, LimitesPorIp, UrlRedis};

/// Lo que se espera a Redis por petición.
const PLAZO: Duration = Duration::from_millis(100);
/// Lo que se deja de preguntarle tras un fallo.
const DESCANSO: Duration = Duration::from_secs(5);

/// Devuelve los microsegundos que faltan; 0: pasa. `tat` es la hora a la que la
/// IP habría recuperado su ráfaga completa.
const GCRA: &str = r"
local periodo = tonumber(ARGV[1])
local rafaga = tonumber(ARGV[2])
local t = redis.call('TIME')
local ahora = t[1] * 1000000 + t[2]
local tat = tonumber(redis.call('GET', KEYS[1])) or ahora
if tat < ahora then tat = ahora end
tat = tat + periodo
local falta = tat - rafaga * periodo - ahora
if falta > 0 then return falta end
redis.call('SET', KEYS[1], string.format('%.0f', tat), 'PX', math.ceil((tat - ahora) / 1000))
return 0
";

pub struct EnRedis {
    cliente: redis::Client,
    conexion: OnceCell<ConnectionManager>,
    script: Script,
    cuotas: LimitesPorIp,
    respaldo: Arc<EnMemoria>,
    /// Hasta cuándo no se le pregunta, tras un fallo.
    descanso: Mutex<Option<Instant>>,
}

fn nombre(grupo: Grupo) -> &'static str {
    match grupo {
        Grupo::Auth => "auth",
        Grupo::Kyc => "kyc",
        Grupo::Api => "api",
        Grupo::Webhook => "webhook",
    }
}

impl EnRedis {
    /// No conecta todavía: sin Redis, el servicio arranca y cuenta en memoria.
    pub fn nuevo(url: &UrlRedis, cuotas: &LimitesPorIp) -> anyhow::Result<Arc<Self>> {
        Ok(Arc::new(Self {
            // El error de la biblioteca no se muestra: podría citar la URL, que trae la contraseña.
            cliente: redis::Client::open(url.expuesta()).ok().context("HTTP_LIMITE_REDIS_URL inválida")?,
            conexion: OnceCell::new(),
            script: Script::new(GCRA),
            cuotas: cuotas.clone(),
            respaldo: EnMemoria::nuevo(cuotas),
            descanso: Mutex::new(None),
        }))
    }

    fn cuota(&self, grupo: Grupo) -> Cuota {
        match grupo {
            Grupo::Auth => self.cuotas.auth,
            Grupo::Kyc => self.cuotas.kyc,
            Grupo::Api => self.cuotas.api,
            Grupo::Webhook => self.cuotas.webhook,
        }
    }

    async fn preguntar(&self, grupo: Grupo, clave: IpAddr) -> redis::RedisResult<Decision> {
        let conexion = self
            .conexion
            .get_or_try_init(|| {
                let config = ConnectionManagerConfig::new()
                    .set_connection_timeout(Some(PLAZO))
                    .set_response_timeout(Some(PLAZO))
                    .set_number_of_retries(0);
                self.cliente.get_connection_manager_with_config(config)
            })
            .await?;
        let cuota = self.cuota(grupo);
        let falta: u64 = self
            .script
            .key(format!("sc:limite:{}:{clave}", nombre(grupo)))
            .arg(u64::try_from(periodo(cuota).as_micros()).unwrap_or(u64::MAX))
            .arg(cuota.rafaga)
            .invoke_async(&mut conexion.clone())
            .await?;
        Ok(match falta {
            0 => Decision::Permitida,
            micros => Decision::Rechazada { espera: Duration::from_micros(micros) },
        })
    }

    fn descansa(&self) -> bool {
        let descanso = self.descanso.lock().unwrap_or_else(PoisonError::into_inner);
        descanso.is_some_and(|hasta| Instant::now() < hasta)
    }

    async fn decidir(&self, grupo: Grupo, clave: IpAddr) -> Decision {
        if !self.descansa() {
            match tokio::time::timeout(PLAZO, self.preguntar(grupo, clave)).await {
                Ok(Ok(decision)) => return decision,
                fallo => {
                    // Solo la clase del error: nunca la dirección ni la IP del cliente.
                    let causa = match &fallo {
                        Ok(Err(e)) => format!("{:?}", e.kind()),
                        _ => "sin respuesta a tiempo".to_owned(),
                    };
                    *self.descanso.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now() + DESCANSO);
                    tracing::warn!(causa, "límites por IP: Redis no contesta; cada tarea cuenta por su lado");
                }
            }
        }
        self.respaldo.contar(grupo, clave).await
    }
}

impl AlmacenLimites for EnRedis {
    fn contar(&self, grupo: Grupo, clave: IpAddr) -> Pin<Box<dyn Future<Output = Decision> + Send + '_>> {
        Box::pin(self.decidir(grupo, clave))
    }
}
