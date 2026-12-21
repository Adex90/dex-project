//! Línea de comandos del binario `stp-relay`.
//!
//! - Sin argumentos (o `servir`): el relay.
//! - `salud [vivo|listo]`: sonda del proceso local para una imagen sin shell ni
//!   curl (distroless). Sale con 0 solo si la ruta responde 200. Solo usa `std`.

use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    process::ExitCode,
    time::{Duration, Instant},
};

pub const USO: &str = "\
Uso: stp-relay [COMANDO]

Recibe las notificaciones de STP en POST /stp/webhook/{inbound,estado,cep},
comprueba su origen, las firma (X-Spei-Firma) y las reenvía al backend.

Comandos:
  (ninguno), servir    el relay, en STP_RELAY_BIND_ADDR (por omisión 0.0.0.0:8081)
  salud [vivo|listo]   sonda del proceso local: vivo = atiende, listo = también
                       contesta el backend (por omisión); sale con 0 solo si
                       responde 200
  -h, --help           esta ayuda
  -V, --version        versión

Variables obligatorias: STP_RELAY_ALLOWED_CIDRS, STP_RELAY_BACKEND_URL y
SPEI_WEBHOOK_SECRETO. Cada variable NOMBRE admite NOMBRE_FILE: el valor se lee de
ese archivo. Definir ambas es un error. Ver DEPLOYMENT.md, sección 10.15.";

/// Plazo total de `salud` (conexión, petición y línea de estado).
pub const PLAZO_SONDA: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Comando {
    Servir,
    /// La ruta que se sondea.
    Salud(&'static str),
    Ayuda,
    Version,
}

/// Interpreta los argumentos, sin el nombre del programa.
pub fn interpretar(args: &[String]) -> Result<Comando, String> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        [] | ["servir"] => Ok(Comando::Servir),
        ["salud"] | ["salud", "listo"] => Ok(Comando::Salud("/salud")),
        ["salud", "vivo"] => Ok(Comando::Salud("/vivo")),
        ["-h" | "--help" | "ayuda"] => Ok(Comando::Ayuda),
        ["-V" | "--version"] => Ok(Comando::Version),
        _ => Err(format!("argumentos no reconocidos: {}", args.join(" "))),
    }
}

/// `stp-relay salud`: sondea el proceso local y da el código de salida.
pub fn salud(ruta: &str) -> ExitCode {
    let direccion = match crate::config::direccion_de_salud(&crate::config::entorno) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("salud: {e:#}");
            return ExitCode::FAILURE;
        }
    };
    match sondear(direccion, ruta, PLAZO_SONDA) {
        Ok(200) => {
            println!("ok: GET {ruta} en {direccion} respondió 200");
            ExitCode::SUCCESS
        }
        Ok(codigo) => {
            eprintln!("salud: GET {ruta} en {direccion} respondió {codigo}");
            ExitCode::FAILURE
        }
        Err(e) => {
            eprintln!("salud: GET {ruta} en {direccion} falló: {e}");
            ExitCode::FAILURE
        }
    }
}

/// GET mínimo por HTTP/1.1 con un plazo total; devuelve el código de estado.
pub fn sondear(direccion: SocketAddr, ruta: &str, plazo: Duration) -> io::Result<u16> {
    let limite = Instant::now() + plazo;
    let vencido = || io::Error::new(io::ErrorKind::TimedOut, format!("sin respuesta en {plazo:?}"));
    let mut conexion = TcpStream::connect_timeout(&direccion, plazo)?;
    conexion.set_write_timeout(Some(plazo))?;
    let peticion = format!("GET {ruta} HTTP/1.1\r\nHost: {direccion}\r\nConnection: close\r\n\r\n");
    conexion.write_all(peticion.as_bytes())?;
    // Basta la línea de estado ("HTTP/1.1 200 OK").
    let mut recibido = Vec::with_capacity(128);
    let mut bloque = [0u8; 512];
    while !recibido.contains(&b'\n') && recibido.len() <= 1024 {
        let restante = limite.saturating_duration_since(Instant::now());
        if restante.is_zero() {
            return Err(vencido());
        }
        conexion.set_read_timeout(Some(restante))?;
        match conexion.read(&mut bloque) {
            Ok(0) => break,
            Ok(n) => recibido.extend_from_slice(&bloque[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => return Err(vencido()),
            Err(e) => return Err(e),
        }
    }
    let texto = String::from_utf8_lossy(&recibido);
    let mut partes = texto.lines().next().unwrap_or_default().split(' ');
    match (partes.next(), partes.next().map(str::parse::<u16>)) {
        (Some(version), Some(Ok(codigo))) if version.starts_with("HTTP/") => Ok(codigo),
        _ => Err(io::Error::new(io::ErrorKind::InvalidData, "respuesta HTTP inválida")),
    }
}

#[cfg(test)]
mod pruebas {
    use std::{net::TcpListener, thread};

    use super::*;

    #[test]
    fn interpreta_los_comandos() {
        let interpreta = |args: &[&str]| interpretar(&args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>());
        assert_eq!(interpreta(&[]), Ok(Comando::Servir));
        assert_eq!(interpreta(&["servir"]), Ok(Comando::Servir));
        assert_eq!(interpreta(&["salud"]), Ok(Comando::Salud("/salud")));
        assert_eq!(interpreta(&["salud", "listo"]), Ok(Comando::Salud("/salud")));
        assert_eq!(interpreta(&["salud", "vivo"]), Ok(Comando::Salud("/vivo")));
        assert_eq!(interpreta(&["--help"]), Ok(Comando::Ayuda));
        assert_eq!(interpreta(&["-V"]), Ok(Comando::Version));
        for args in [&["salud", "otro"][..], &["migrar"], &["servir", "ya"]] {
            assert!(interpreta(args).unwrap_err().contains(&args.join(" ")));
        }
    }

    /// Un servidor de una sola conexión que contesta `respuesta`.
    fn servidor(respuesta: &'static [u8]) -> SocketAddr {
        let escucha = TcpListener::bind("127.0.0.1:0").unwrap();
        let direccion = escucha.local_addr().unwrap();
        thread::spawn(move || {
            let (mut conexion, _) = escucha.accept().unwrap();
            let mut leido = [0u8; 1024];
            let _ = conexion.read(&mut leido);
            let _ = conexion.write_all(respuesta);
        });
        direccion
    }

    #[test]
    fn sondea_y_lee_la_linea_de_estado() {
        let sonda = |respuesta| sondear(servidor(respuesta), "/vivo", Duration::from_millis(500));
        assert_eq!(sonda(b"HTTP/1.1 200 OK\r\n\r\n").unwrap(), 200);
        assert_eq!(sonda(b"HTTP/1.1 503 Service Unavailable\r\n\r\n").unwrap(), 503);
        assert_eq!(sonda(b"hola\r\n").unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(sonda(b"").unwrap_err().kind(), io::ErrorKind::InvalidData);
        // Un puerto que acepta y nunca contesta.
        let mudo = TcpListener::bind("127.0.0.1:0").unwrap();
        let e = sondear(mudo.local_addr().unwrap(), "/vivo", Duration::from_millis(200)).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::TimedOut);
    }
}
