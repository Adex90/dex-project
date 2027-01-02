//! Límite de peticiones por IP de cliente, en el propio servicio.
//!
//! Repite los límites del borde (`nginx/snippets/rate-limits.conf` en un host,
//! el WAF en AWS) por si el borde falla, cambia o se salta, y cuida la CPU de
//! cada tarea: cada inicio de sesión cuesta un hash Argon2.
//!
//! | Grupo     | Rutas                                                 | Por omisión          |
//! |-----------|-------------------------------------------------------|----------------------|
//! | `auth`    | `/api/v1/auth/*` (registro, login, 2FA, contraseña)   | 5/min, ráfaga 10     |
//! | `kyc`     | `POST /api/v1/kyc/verificar`                          | 4/min, ráfaga 4      |
//! | `api`     | el resto de `/api/v1`; `auth` y `kyc` también cuentan | 600/min, ráfaga 50   |
//! | `webhook` | `/api/v1/spei/webhook/*`, `/api/v1/kyc/webhook`       | 3000/min, ráfaga 200 |
//!
//! `/salud` y `/vivo` no se limitan: son las sondas del balanceador.
//!
//! - **Clave.** La IP que lee [`super::extraccion::ip_cliente`]: si la conexión
//!   viene del proxy propio, la última de `X-Forwarded-For`, que escribe el
//!   proxy. Nunca la primera, que escribe el cliente: con ella cualquiera
//!   esquivaría el límite o agotaría el de otro. Una IPv6 cuenta por su /64, que
//!   un cliente suele tener entera.
//! - **Respuesta.** `429` con `{"error": {"codigo": "REINTENTAR"}}` y
//!   `Retry-After`, como el borde, así que el cliente ve lo mismo en las dos capas.
//! - **Dónde se cuenta.** [`AlmacenLimites`] es la frontera. Por omisión,
//!   [`EnMemoria`]: **cada proceso cuenta por su lado**. Con N tareas detrás del
//!   balanceador, una IP puede llegar a N veces la cuota, y reiniciar una tarea
//!   borra sus cuentas; el límite global es el del borde: el WAF cuenta por IP
//!   entre todas las tareas. Con `HTTP_LIMITE_REDIS_URL`, las tareas cuentan
//!   juntas ([`EnRedis`]) y el límite es exacto. El bloqueo de la cuenta tras
//!   cinco fallos no depende de esto: vive en la base de datos.

use std::{
    future::Future,
    net::{IpAddr, Ipv6Addr},
    num::NonZeroU32,
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderValue, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use governor::{clock::Clock, DefaultKeyedRateLimiter, Quota, RateLimiter};

use super::{extraccion::ip_cliente, limites_redis::EnRedis};
use crate::{
    config::{Cuota, LimitesHttp, LimitesPorIp},
    error::AppError,
};

/// Cada cuánto se borran las cuentas de las IP que ya no tienen nada pendiente.
const LIMPIEZA: Duration = Duration::from_secs(60);

/// Las cuotas: cada grupo de rutas lleva la suya.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Grupo {
    Auth,
    Kyc,
    Api,
    Webhook,
}

/// Lo que responde el almacén a una petición.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Permitida,
    /// Cuánto falta para la siguiente.
    Rechazada {
        espera: Duration,
    },
}

/// Dónde se cuentan las peticiones de cada IP.
///
/// Lo que debe cumplir uno compartido entre tareas:
/// - **atómico**: contar y decidir en un solo paso (un script de Redis, no leer
///   y luego escribir); dos tareas a la vez no reparten la misma petición;
/// - **con plazo**: contesta en unos milisegundos o se da por caído;
/// - **caído, no abre la puerta**: ante un error decide con un [`EnMemoria`]
///   propio, nunca [`Decision::Permitida`] sin contar;
/// - **sin guardar IP de más**: cada cuenta caduca con su ventana.
pub trait AlmacenLimites: Send + Sync {
    fn contar(&self, grupo: Grupo, clave: IpAddr) -> Pin<Box<dyn Future<Output = Decision> + Send + '_>>;
}

/// Las cuentas en la memoria de este proceso (GCRA, `governor`).
pub struct EnMemoria {
    auth: DefaultKeyedRateLimiter<IpAddr>,
    kyc: DefaultKeyedRateLimiter<IpAddr>,
    api: DefaultKeyedRateLimiter<IpAddr>,
    webhook: DefaultKeyedRateLimiter<IpAddr>,
}

impl EnMemoria {
    pub fn nuevo(cuotas: &LimitesPorIp) -> Arc<Self> {
        let almacen = Arc::new(Self {
            auth: RateLimiter::keyed(gcra(cuotas.auth)),
            kyc: RateLimiter::keyed(gcra(cuotas.kyc)),
            api: RateLimiter::keyed(gcra(cuotas.api)),
            webhook: RateLimiter::keyed(gcra(cuotas.webhook)),
        });
        // Sin limpieza, cada IP nueva deja su cuenta para siempre. La tarea
        // termina con el router (referencia débil).
        let debil = Arc::downgrade(&almacen);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let mut intervalo = tokio::time::interval(LIMPIEZA);
                intervalo.tick().await;
                loop {
                    intervalo.tick().await;
                    let Some(almacen) = debil.upgrade() else { break };
                    for l in [&almacen.auth, &almacen.kyc, &almacen.api, &almacen.webhook] {
                        l.retain_recent();
                        l.shrink_to_fit();
                    }
                }
            });
        }
        almacen
    }

    fn decidir(&self, grupo: Grupo, clave: IpAddr) -> Decision {
        let limitador = match grupo {
            Grupo::Auth => &self.auth,
            Grupo::Kyc => &self.kyc,
            Grupo::Api => &self.api,
            Grupo::Webhook => &self.webhook,
        };
        match limitador.check_key(&clave) {
            Ok(()) => Decision::Permitida,
            Err(hasta) => Decision::Rechazada { espera: hasta.wait_time_from(limitador.clock().now()) },
        }
    }
}

impl AlmacenLimites for EnMemoria {
    fn contar(&self, grupo: Grupo, clave: IpAddr) -> Pin<Box<dyn Future<Output = Decision> + Send + '_>> {
        Box::pin(std::future::ready(self.decidir(grupo, clave)))
    }
}

pub(super) fn periodo(cuota: Cuota) -> Duration {
    Duration::from_nanos(60_000_000_000 / u64::from(cuota.por_minuto.max(1)))
}

/// GCRA: una petición más cada `60 s / por_minuto`, hasta `rafaga` seguidas.
fn gcra(cuota: Cuota) -> Quota {
    let rafaga = NonZeroU32::new(cuota.rafaga).unwrap_or(NonZeroU32::MIN);
    Quota::with_period(periodo(cuota)).expect("el periodo es mayor que 0").allow_burst(rafaga)
}

/// Una IPv4 tal cual (también la escrita como IPv6, `::ffff:a.b.c.d`); una IPv6
/// por su /64.
pub fn agrupar(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => {
                let s = v6.segments();
                IpAddr::V6(Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
            }
        },
        v4 => v4,
    }
}

/// El límite de un grupo de rutas.
#[derive(Clone)]
pub struct Capa {
    almacen: Arc<dyn AlmacenLimites>,
    http: Arc<LimitesHttp>,
    grupo: Grupo,
}

/// Las capas de cada grupo; ninguna con `HTTP_LIMITE_IP=false`.
#[derive(Clone, Default)]
pub struct Limitadores {
    pub auth: Option<Capa>,
    pub kyc: Option<Capa>,
    pub api: Option<Capa>,
    pub webhook: Option<Capa>,
}

impl Limitadores {
    pub fn nuevos(http: &LimitesHttp) -> Self {
        let almacen: Arc<dyn AlmacenLimites> = match http.por_ip_redis.as_ref().map(|u| EnRedis::nuevo(u, &http.por_ip))
        {
            None => EnMemoria::nuevo(&http.por_ip),
            Some(Ok(redis)) => redis,
            // `Config` ya la revisó: aquí solo queda contar en memoria.
            Some(Err(error)) => {
                tracing::error!(%error, "límites por IP: cada tarea cuenta por su lado");
                EnMemoria::nuevo(&http.por_ip)
            }
        };
        Self::con_almacen(http, almacen)
    }

    /// Con otro almacén: uno compartido entre tareas, o el de una prueba.
    pub fn con_almacen(http: &LimitesHttp, almacen: Arc<dyn AlmacenLimites>) -> Self {
        if !http.por_ip.activo {
            return Self::default();
        }
        let http = Arc::new(http.clone());
        let capa = |grupo| Some(Capa { almacen: Arc::clone(&almacen), http: Arc::clone(&http), grupo });
        Self { auth: capa(Grupo::Auth), kyc: capa(Grupo::Kyc), api: capa(Grupo::Api), webhook: capa(Grupo::Webhook) }
    }
}

/// El router con la capa del grupo, o tal cual si los límites están apagados.
pub fn aplicar<S: Clone + Send + Sync + 'static>(router: axum::Router<S>, capa: &Option<Capa>) -> axum::Router<S> {
    match capa {
        Some(c) => router.layer(middleware::from_fn_with_state(c.clone(), limitar)),
        None => router,
    }
}

async fn limitar(State(capa): State<Capa>, peticion: Request<Body>, siguiente: Next) -> Response {
    // El servidor pone la IP de la conexión en cada petición (servidor.rs): sin
    // ella algo está mal configurado. Nunca se deja pasar sin contar.
    let Some(ip) = ip_cliente(peticion.headers(), peticion.extensions(), &capa.http) else {
        return AppError::Interno(anyhow::anyhow!("límite por IP: la petición no trae la IP del cliente"))
            .into_response();
    };
    match capa.almacen.contar(capa.grupo, agrupar(ip)).await {
        Decision::Permitida => siguiente.run(peticion).await,
        Decision::Rechazada { espera } => rechazo(espera),
    }
}

fn rechazo(espera: Duration) -> Response {
    let mut r = AppError::peticion(
        StatusCode::TOO_MANY_REQUESTS,
        "REINTENTAR",
        "demasiadas peticiones; espera unos segundos y reintenta",
    )
    .into_response();
    // Hacia arriba: volver antes sería otro 429.
    let segundos = espera.as_secs() + u64::from(espera.subsec_nanos() > 0);
    r.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(segundos.max(1)));
    r
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn ipv6_cuenta_por_su_64_e_ipv4_tal_cual() {
        let a: IpAddr = "2001:db8:1:2:aaaa::1".parse().unwrap();
        let b: IpAddr = "2001:db8:1:2:ffff:ffff:ffff:ffff".parse().unwrap();
        let otra: IpAddr = "2001:db8:1:3::1".parse().unwrap();
        assert_eq!(agrupar(a), agrupar(b));
        assert_ne!(agrupar(a), agrupar(otra));
        assert_eq!(agrupar("2001:db8:1:2::".parse().unwrap()), agrupar(a));

        let v4: IpAddr = "203.0.113.7".parse().unwrap();
        assert_eq!(agrupar(v4), v4);
        assert_eq!(agrupar("::ffff:203.0.113.7".parse().unwrap()), v4);
    }
}
