//! De dónde puede venir una notificación.
//!
//! STP no firma: la dirección de origen es lo que distingue una notificación
//! suya de una inventada. Por eso la lista es explícita y estricta:
//!
//! - sin lista no hay servicio (salvo `MODO_DEMO`, que solo admite el loopback
//!   y las redes privadas);
//! - un comodín (`0.0.0.0/0`, `::/0`) o una red tan grande que equivale a uno
//!   se rechaza al arrancar;
//! - `X-Forwarded-For` lo puede escribir cualquiera: solo se lee si la conexión
//!   llega de un proxy de confianza configurado, y de derecha a izquierda, es
//!   decir, empezando por lo que escribió ese proxy.

use std::{fmt, net::IpAddr, str::FromStr};

use hyper::HeaderMap;

/// La red permitida más grande que se acepta. Con un prefijo menor, la lista
/// cubre buena parte de Internet y deja de decir quién es STP.
pub const PREFIJO_MINIMO_V4: u8 = 8;
pub const PREFIJO_MINIMO_V6: u8 = 16;

const REENVIADA: &str = "x-forwarded-for";

/// Una red (`203.0.113.0/24`, `2001:db8::/32`) o una sola dirección.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Red {
    base: IpAddr,
    prefijo: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ErrorRed {
    #[error("no es una dirección IP ni una red CIDR")]
    Invalida,
    #[error("es un comodín: aceptaría a cualquiera")]
    Comodin,
    #[error("es demasiado grande (mínimo /{PREFIJO_MINIMO_V4} en IPv4 y /{PREFIJO_MINIMO_V6} en IPv6)")]
    DemasiadoGrande,
    #[error("tiene bits fuera de la máscara: escribe la dirección de la red")]
    BitsFueraDeMascara,
    #[error("es una dirección IPv4 escrita como IPv6: escríbela como IPv4")]
    Mapeada,
}

/// La dirección como entero y cuántos bits tiene su familia.
fn entero(ip: IpAddr) -> (u128, u8) {
    match ip {
        IpAddr::V4(v4) => (u128::from(u32::from(v4)), 32),
        IpAddr::V6(v6) => (u128::from(v6), 128),
    }
}

impl FromStr for Red {
    type Err = ErrorRed;

    fn from_str(texto: &str) -> Result<Self, ErrorRed> {
        let (ip, prefijo) = match texto.split_once('/') {
            Some((ip, prefijo)) => (ip, Some(prefijo)),
            None => (texto, None),
        };
        let base: IpAddr = ip.parse().map_err(|_| ErrorRed::Invalida)?;
        let (valor, bits) = entero(base);
        let prefijo = match prefijo {
            None => bits,
            // Solo dígitos: `parse` también acepta "+24".
            Some(p) if p.bytes().all(|b| b.is_ascii_digit()) => {
                p.parse::<u8>().ok().filter(|p| *p <= bits).ok_or(ErrorRed::Invalida)?
            }
            Some(_) => return Err(ErrorRed::Invalida),
        };
        if prefijo == 0 || base.is_unspecified() {
            return Err(ErrorRed::Comodin);
        }
        if matches!(base, IpAddr::V6(v6) if v6.to_ipv4_mapped().is_some()) {
            return Err(ErrorRed::Mapeada);
        }
        if prefijo < if base.is_ipv4() { PREFIJO_MINIMO_V4 } else { PREFIJO_MINIMO_V6 } {
            return Err(ErrorRed::DemasiadoGrande);
        }
        if valor.trailing_zeros() < u32::from(bits - prefijo) {
            return Err(ErrorRed::BitsFueraDeMascara);
        }
        Ok(Self { base, prefijo })
    }
}

impl fmt::Display for Red {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.base, self.prefijo)
    }
}

impl Red {
    pub fn contiene(&self, ip: IpAddr) -> bool {
        let ((base, bits), (ip, bits_ip)) = (entero(self.base), entero(ip));
        // El prefijo nunca es 0 (`from_str`), así que el corrimiento cabe.
        let resto = bits - self.prefijo;
        bits == bits_ip && base >> resto == ip >> resto
    }

    /// Dos redes tienen direcciones en común solo si una contiene a la otra.
    pub fn se_traslapa(&self, otra: &Red) -> bool {
        self.contiene(otra.base) || otra.contiene(self.base)
    }
}

/// Lee una lista separada por comas, espacios o saltos de línea. Un error dice
/// qué entrada falla: son redes, no secretos.
pub fn leer_lista(texto: &str) -> Result<Vec<Red>, (String, ErrorRed)> {
    texto
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|entrada| !entrada.is_empty())
        .map(|entrada| entrada.parse().map_err(|e| (entrada.to_owned(), e)))
        .collect()
}

/// El loopback o una red privada (RFC 1918 o IPv6 `fc00::/7`).
pub fn es_privada(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
        IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// De dónde se aceptan notificaciones.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Permitidas {
    /// `STP_RELAY_ALLOWED_CIDRS`.
    Redes(Vec<Red>),
    /// `MODO_DEMO` sin lista: solo el loopback y las redes privadas.
    SoloPrivadas,
}

impl Permitidas {
    fn contiene(&self, ip: IpAddr) -> bool {
        match self {
            Permitidas::Redes(redes) => redes.iter().any(|r| r.contiene(ip)),
            Permitidas::SoloPrivadas => es_privada(ip),
        }
    }
}

/// Por qué no se acepta el origen de una petición.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Rechazo {
    #[error("el origen {0} no está permitido")]
    NoPermitido(IpAddr),
    /// El proxy de confianza no dijo de quién es la petición.
    #[error("el proxy no informó el origen (X-Forwarded-For)")]
    SinOrigen,
    #[error("X-Forwarded-For ilegible")]
    Ilegible,
}

/// Las redes permitidas y los proxies cuya `X-Forwarded-For` se cree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Origenes {
    pub permitidas: Permitidas,
    /// `STP_RELAY_TRUSTED_PROXY_CIDRS`. Vacía: `X-Forwarded-For` no se lee.
    pub proxies: Vec<Red>,
}

impl Origenes {
    fn es_proxy(&self, ip: IpAddr) -> bool {
        self.proxies.iter().any(|r| r.contiene(ip))
    }

    /// ¿Se atiende la conexión? Si no es de un proxy de confianza ni de un
    /// origen permitido se cierra sin leer nada.
    pub fn atiende(&self, par: IpAddr) -> bool {
        let par = par.to_canonical();
        self.es_proxy(par) || self.permitidas.contiene(par)
    }

    /// El origen de una petición, si está permitido: el de la conexión o,
    /// detrás de un proxy de confianza, el que ese proxy informa.
    pub fn resolver(&self, par: IpAddr, cabeceras: &HeaderMap) -> Result<IpAddr, Rechazo> {
        let par = par.to_canonical();
        let origen = if self.es_proxy(par) { self.reenviada(cabeceras)? } else { par };
        if self.permitidas.contiene(origen) {
            Ok(origen)
        } else {
            Err(Rechazo::NoPermitido(origen))
        }
    }

    /// La última dirección de `X-Forwarded-For` que no es de un proxy de
    /// confianza. Cada proxy agrega la suya al final, así que lo que queda a la
    /// izquierda de esa dirección lo pudo escribir el cliente y no se lee.
    fn reenviada(&self, cabeceras: &HeaderMap) -> Result<IpAddr, Rechazo> {
        for valor in cabeceras.get_all(REENVIADA).iter().rev() {
            for segmento in valor.as_bytes().rsplit(|b| *b == b',') {
                let ip = std::str::from_utf8(segmento)
                    .ok()
                    .and_then(|s| s.trim().parse::<IpAddr>().ok())
                    .ok_or(Rechazo::Ilegible)?
                    .to_canonical();
                if !self.es_proxy(ip) {
                    return Ok(ip);
                }
            }
        }
        Err(Rechazo::SinOrigen)
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn ip(texto: &str) -> IpAddr {
        texto.parse().unwrap()
    }

    fn red(texto: &str) -> Red {
        texto.parse().unwrap()
    }

    fn cabeceras(valores: &[&str]) -> HeaderMap {
        let mut c = HeaderMap::new();
        for v in valores {
            c.append(REENVIADA, v.parse().unwrap());
        }
        c
    }

    fn origenes(permitidas: &str, proxies: &str) -> Origenes {
        Origenes {
            permitidas: Permitidas::Redes(leer_lista(permitidas).unwrap()),
            proxies: leer_lista(proxies).unwrap(),
        }
    }

    #[test]
    fn contiene_solo_su_red() {
        let r = red("203.0.113.0/24");
        assert!(r.contiene(ip("203.0.113.0")) && r.contiene(ip("203.0.113.255")));
        assert!(!r.contiene(ip("203.0.112.255")) && !r.contiene(ip("203.0.114.0")));
        assert!(!r.contiene(ip("2001:db8::1")), "otra familia");
        let una = red("198.51.100.7");
        assert_eq!(una, red("198.51.100.7/32"));
        assert!(una.contiene(ip("198.51.100.7")) && !una.contiene(ip("198.51.100.6")));
        let v6 = red("2001:db8:1::/48");
        assert!(v6.contiene(ip("2001:db8:1:ffff::1")) && !v6.contiene(ip("2001:db8:2::1")));
        assert!(red("10.0.0.0/8").contiene(ip("10.255.0.1")));
    }

    #[test]
    fn rechaza_comodines_y_redes_que_equivalen_a_uno() {
        for comodin in ["0.0.0.0/0", "::/0", "0.0.0.0", "::", "0.0.0.0/8", "203.0.113.7/0", "::/16"] {
            assert_eq!(comodin.parse::<Red>(), Err(ErrorRed::Comodin), "{comodin}");
        }
        for enorme in ["128.0.0.0/1", "64.0.0.0/2", "8.0.0.0/7", "2000::/3", "2000::/15"] {
            assert_eq!(enorme.parse::<Red>(), Err(ErrorRed::DemasiadoGrande), "{enorme}");
        }
        assert!("8.0.0.0/8".parse::<Red>().is_ok() && "2001::/16".parse::<Red>().is_ok());
    }

    #[test]
    fn rechaza_entradas_ambiguas() {
        for invalida in [
            "",
            "/24",
            "203.0.113.0/",
            "203.0.113.0/33",
            "203.0.113.0/+24",
            "203.0.113.0/024 ",
            "203.0.113.0/a",
            "203.0.113",
            "203.0.113.0/24/8",
            "2001:db8::/129",
            "stp.mx",
            "*",
            "all",
            "010.0.0.1",
        ] {
            assert_eq!(invalida.parse::<Red>(), Err(ErrorRed::Invalida), "{invalida:?}");
        }
        assert_eq!("203.0.113.7/24".parse::<Red>(), Err(ErrorRed::BitsFueraDeMascara));
        assert_eq!("2001:db8::1/64".parse::<Red>(), Err(ErrorRed::BitsFueraDeMascara));
        assert_eq!("::ffff:203.0.113.7".parse::<Red>(), Err(ErrorRed::Mapeada));
        assert_eq!("::ffff:0:0/96".parse::<Red>(), Err(ErrorRed::Mapeada));
    }

    #[test]
    fn lee_listas_y_senala_la_entrada_invalida() {
        let lista = leer_lista(" 203.0.113.0/24, 198.51.100.7\n2001:db8::/32,\n").unwrap();
        assert_eq!(
            lista.iter().map(Red::to_string).collect::<Vec<_>>(),
            ["203.0.113.0/24", "198.51.100.7/32", "2001:db8::/32"]
        );
        assert_eq!(leer_lista(" ,\n"), Ok(vec![]));
        assert_eq!(leer_lista("203.0.113.0/24,0.0.0.0/0"), Err(("0.0.0.0/0".into(), ErrorRed::Comodin)));
    }

    #[test]
    fn detecta_redes_que_se_traslapan() {
        assert!(red("10.0.0.0/8").se_traslapa(&red("10.1.2.0/24")));
        assert!(red("10.1.2.0/24").se_traslapa(&red("10.0.0.0/8")));
        assert!(!red("10.1.2.0/24").se_traslapa(&red("10.1.3.0/24")));
        assert!(!red("10.0.0.0/8").se_traslapa(&red("2001:db8::/32")));
    }

    #[test]
    fn sin_proxy_de_confianza_no_se_lee_x_forwarded_for() {
        let o = origenes("203.0.113.0/24", "");
        // Un origen permitido que dice ser otro: cuenta la conexión.
        assert_eq!(o.resolver(ip("203.0.113.5"), &cabeceras(&["198.51.100.1"])), Ok(ip("203.0.113.5")));
        // Un extraño que dice ser STP.
        assert!(!o.atiende(ip("198.51.100.1")));
        assert_eq!(
            o.resolver(ip("198.51.100.1"), &cabeceras(&["203.0.113.5"])),
            Err(Rechazo::NoPermitido(ip("198.51.100.1")))
        );
    }

    #[test]
    fn detras_de_un_proxy_cuenta_lo_ultimo_que_no_es_proxy() {
        let o = origenes("203.0.113.0/24", "10.0.0.0/24");
        let proxy = ip("10.0.0.2");
        assert!(o.atiende(proxy) && o.atiende(ip("203.0.113.5")) && !o.atiende(ip("10.0.1.2")));
        assert_eq!(o.resolver(proxy, &cabeceras(&["203.0.113.5"])), Ok(ip("203.0.113.5")));
        // Dos proxies propios en la cadena.
        assert_eq!(o.resolver(proxy, &cabeceras(&["203.0.113.5, 10.0.0.9"])), Ok(ip("203.0.113.5")));
        assert_eq!(o.resolver(proxy, &cabeceras(&["203.0.113.5", "10.0.0.9"])), Ok(ip("203.0.113.5")));
        // El cliente escribió la dirección de STP; el proxy agregó la real.
        for falsa in [&["203.0.113.5, 198.51.100.1"][..], &["203.0.113.5", "198.51.100.1"]] {
            assert_eq!(
                o.resolver(proxy, &cabeceras(falsa)),
                Err(Rechazo::NoPermitido(ip("198.51.100.1"))),
                "{falsa:?}"
            );
        }
        // Un proxy que no dice de quién es la petición, o que solo nombra proxies.
        assert_eq!(o.resolver(proxy, &cabeceras(&[])), Err(Rechazo::SinOrigen));
        assert_eq!(o.resolver(proxy, &cabeceras(&["10.0.0.9"])), Err(Rechazo::SinOrigen));
        for ilegible in ["", "unknown", "203.0.113.5:443", "203.0.113.5,", "203.0.113.5, [2001:db8::1]"] {
            assert_eq!(o.resolver(proxy, &cabeceras(&[ilegible])), Err(Rechazo::Ilegible), "{ilegible:?}");
        }
    }

    #[test]
    fn una_ipv4_que_llega_por_un_socket_ipv6_es_la_misma() {
        let o = origenes("203.0.113.0/24", "10.0.0.0/24");
        assert_eq!(o.resolver(ip("::ffff:203.0.113.5"), &cabeceras(&[])), Ok(ip("203.0.113.5")));
        assert_eq!(o.resolver(ip("::ffff:10.0.0.2"), &cabeceras(&["::ffff:203.0.113.5"])), Ok(ip("203.0.113.5")));
    }

    #[test]
    fn sin_lista_en_demo_solo_lo_privado() {
        let o = Origenes { permitidas: Permitidas::SoloPrivadas, proxies: vec![] };
        for privada in ["127.0.0.1", "::1", "10.1.2.3", "172.18.0.1", "192.168.1.1", "fd00::1", "::ffff:10.0.0.1"] {
            assert!(o.atiende(ip(privada)), "{privada}");
        }
        for publica in ["203.0.113.5", "8.8.8.8", "172.32.0.1", "2001:db8::1", "fe80::1", "0.0.0.0"] {
            assert!(!o.atiende(ip(publica)), "{publica}");
        }
    }
}
