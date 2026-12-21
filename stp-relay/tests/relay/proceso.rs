//! El binario: cuándo se niega a arrancar, qué escribe en la bitácora y cómo
//! termina.

use std::{
    io::{BufRead, BufReader, Read},
    net::SocketAddr,
    process::{Child, Command, Output, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use crate::comun::*;

const BINARIO: &str = env!("CARGO_BIN_EXE_stp-relay");

fn comando(argumentos: &[&str], variables: &[(&str, &str)]) -> Command {
    let mut c = Command::new(BINARIO);
    c.args(argumentos).env_clear().envs(variables.iter().copied()).stdin(Stdio::null());
    c
}

/// Lo que escribió un arranque que debe fallar.
fn arranque_fallido(variables: &[(&str, &str)]) -> String {
    let mut proceso = comando(&[], variables).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let inicio = Instant::now();
    let estado = loop {
        if let Some(estado) = proceso.try_wait().unwrap() {
            break estado;
        }
        if inicio.elapsed() > Duration::from_secs(10) {
            proceso.kill().unwrap();
            panic!("arrancó con {variables:?}");
        }
        thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(estado.code(), Some(1), "{variables:?}");
    let mut texto = String::new();
    proceso.stdout.take().unwrap().read_to_string(&mut texto).unwrap();
    proceso.stderr.take().unwrap().read_to_string(&mut texto).unwrap();
    texto
}

#[test]
fn no_arranca_sin_lista_de_origenes_ni_con_un_comodin() {
    let con = |cidrs: &str, demo: &str| {
        arranque_fallido(&[
            ("STP_RELAY_ALLOWED_CIDRS", cidrs),
            ("MODO_DEMO", demo),
            ("STP_RELAY_BACKEND_URL", "http://127.0.0.1:9"),
            ("SPEI_WEBHOOK_SECRETO", SECRETO),
        ])
    };
    assert!(con("", "false").contains("falta STP_RELAY_ALLOWED_CIDRS"));
    for comodin in ["0.0.0.0/0", "::/0", "203.0.113.0/24,0.0.0.0/0"] {
        for demo in ["false", "true"] {
            let salida = con(comodin, demo);
            assert!(salida.contains("comodín") && !salida.contains(SECRETO), "{salida}");
        }
    }
}

#[test]
fn no_arranca_sin_secreto_ni_con_uno_debil_y_no_lo_repite() {
    let base = [("STP_RELAY_ALLOWED_CIDRS", STP), ("STP_RELAY_BACKEND_URL", "http://127.0.0.1:9")];
    assert!(arranque_fallido(&base).contains("falta SPEI_WEBHOOK_SECRETO_FILE"));
    let debil = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab";
    let salida = arranque_fallido(&[base[0], base[1], ("SPEI_WEBHOOK_SECRETO", debil)]);
    assert!(salida.contains("poca variedad") && !salida.contains(debil), "{salida}");
}

#[test]
fn comandos() {
    let ejecutar = |argumentos: &[&str]| -> Output { comando(argumentos, &[]).output().unwrap() };
    let version = ejecutar(&["--version"]);
    assert_eq!(String::from_utf8(version.stdout).unwrap().trim(), concat!("stp-relay ", env!("CARGO_PKG_VERSION")));
    assert!(String::from_utf8(ejecutar(&["--help"]).stdout).unwrap().contains("STP_RELAY_ALLOWED_CIDRS"));
    assert_eq!(ejecutar(&["migrar"]).status.code(), Some(2));
    // Sin un relay que conteste.
    let sonda = comando(&["salud", "vivo"], &[("STP_RELAY_HEALTH_ADDR", "127.0.0.1:9")]).output().unwrap();
    assert_eq!(sonda.status.code(), Some(1));
}

/// El binario en marcha y todo lo que escribe.
struct Proceso {
    hijo: Child,
    bitacora: Arc<Mutex<String>>,
    direccion: SocketAddr,
    salud: SocketAddr,
}

impl Proceso {
    fn iniciar(variables: &[(&str, &str)]) -> Self {
        let mut c = comando(
            &["servir"],
            &[
                ("STP_RELAY_ALLOWED_CIDRS", STP),
                ("STP_RELAY_TRUSTED_PROXY_CIDRS", PROXY),
                ("STP_RELAY_BIND_ADDR", "127.0.0.1:0"),
                ("STP_RELAY_HEALTH_ADDR", "127.0.0.1:0"),
                ("STP_RELAY_LOG_LEVEL", "debug"),
                ("SPEI_WEBHOOK_SECRETO", SECRETO),
            ],
        );
        c.envs(variables.iter().copied()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut hijo = c.spawn().unwrap();
        let bitacora = Arc::new(Mutex::new(String::new()));
        let copiar = |fuente: Box<dyn Read + Send>| {
            let bitacora = Arc::clone(&bitacora);
            thread::spawn(move || {
                for linea in BufReader::new(fuente).lines().map_while(Result::ok) {
                    let mut b = bitacora.lock().unwrap();
                    b.push_str(&linea);
                    b.push('\n');
                }
            })
        };
        copiar(Box::new(hijo.stdout.take().unwrap()));
        copiar(Box::new(hijo.stderr.take().unwrap()));
        let mut p = Self { hijo, bitacora, direccion: ([0, 0, 0, 0], 0).into(), salud: ([0, 0, 0, 0], 0).into() };
        let listo = p.esperar("relay de STP listo");
        let campo = |nombre: &str| {
            listo.split(' ').find_map(|c| c.strip_prefix(nombre)).unwrap_or_else(|| panic!("{listo}")).parse().unwrap()
        };
        (p.direccion, p.salud) = (campo("escucha="), campo("salud="));
        p
    }

    fn bitacora(&self) -> String {
        self.bitacora.lock().unwrap().clone()
    }

    /// La primera línea que contiene `texto`.
    fn esperar(&self, texto: &str) -> String {
        for _ in 0..500 {
            if let Some(linea) = self.bitacora().lines().find(|l| l.contains(texto)) {
                return linea.to_owned();
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!("no aparece {texto:?} en:\n{}", self.bitacora());
    }

    /// SIGTERM y el código de salida.
    fn terminar(&mut self) -> Option<i32> {
        assert!(Command::new("kill").arg(self.hijo.id().to_string()).status().unwrap().success());
        self.hijo.wait().unwrap().code()
    }
}

impl Drop for Proceso {
    fn drop(&mut self) {
        let _ = self.hijo.kill();
        let _ = self.hijo.wait();
    }
}

async fn enviar_a(p: &Proceso, desde: &str, bytes: &[u8]) -> Option<Contestacion> {
    conversar(conectar(desde, p.direccion).await.unwrap(), bytes).await
}

/// Con el nivel más detallado y por cada camino (entregada, rechazada, fuera
/// de contrato, sin backend...), la bitácora no repite nada de una
/// notificación, del secreto, de la firma ni de las cabeceras.
#[tokio::test(flavor = "multi_thread")]
async fn la_bitacora_no_lleva_datos_personales_ni_secretos() {
    // El backend repite datos en su mensaje de error, como hace el real.
    let eco = r#"{"error":{"codigo":"VALIDACION","mensaje":"estado SPEI desconocido: JOSE PEÑA LOPEZ PELJ800101AB1"}}"#;
    let normal = Backend::iniciar(Modo::Normal).await;
    let rechaza = Backend::iniciar(Modo::Fijo(400, vec![], eco.to_owned())).await;
    let otro = Backend::iniciar(Modo::Fijo(200, vec![], "<html>999180000000000014</html>".to_owned())).await;
    let callado = Backend::iniciar(Modo::Callado).await;
    let nadie = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();

    let abono = ABONO.as_bytes();
    let raro = ABONO.replace("20261221", "\"PELJ800101AB1\"").replace("1500.10", "\"ALGO PRIVADO\"");
    let estado = r#"{"claveRastreo":"MBAN01002612210000000001","estado":"JOSE PEÑA LOPEZ","causaDevolucion":"X"}"#;
    let cabeceras = [
        ("Content-Type", "application/json"),
        ("Authorization", "Bearer ficha-privada-123"),
        ("X-Spei-Firma", "t=1,v1=firma-privada-456"),
        ("Cookie", "sesion=galleta-privada-789"),
    ];
    let peticiones = [
        peticion("POST", "/stp/webhook/inbound?token=parametro-privado", &cabeceras, abono),
        peticion("POST", "/stp/webhook/inbound", &cabeceras, raro.as_bytes()),
        peticion("POST", "/stp/webhook/estado", &cabeceras, estado.as_bytes()),
        peticion("POST", "/stp/webhook/cep", &cabeceras, b"JOSE PE\xc3\x91A LOPEZ no es JSON"),
        peticion("GET", "/stp/webhook/inbound?token=parametro-privado", &cabeceras, abono),
        peticion("POST", "/PELJ800101AB1/parametro-privado", &cabeceras, abono),
        peticion("POST", "/stp/webhook/inbound", &cabeceras[1..], abono),
        // HTTP inválido.
        b"JOSE PELJ800101AB1 parametro-privado\r\n\r\n".to_vec(),
    ];
    let mut todas = String::new();
    for (url, secreto) in [
        (normal.url(), SECRETO),
        (normal.url(), "otra-llave-9Zb7rLw2XnYc8Hs5MdPf4JgAe6U-distinta"),
        (rechaza.url(), SECRETO),
        (otro.url(), SECRETO),
        (callado.url(), SECRETO),
        (format!("http://{nadie}"), SECRETO),
    ] {
        let mut p = Proceso::iniciar(&[
            ("STP_RELAY_BACKEND_URL", &url),
            ("STP_RELAY_BACKEND_TIMEOUT_SECONDS", "1"),
            ("SPEI_WEBHOOK_SECRETO", secreto),
        ]);
        for bytes in &peticiones {
            enviar_a(&p, STP, bytes).await;
            enviar_a(&p, PROXY, bytes).await;
        }
        // A medias, y de un extraño.
        enviar_a(&p, EXTRANO, &peticiones[0]).await;
        drop(conectar(STP, p.direccion).await.unwrap());
        assert_eq!(p.terminar(), Some(0));
        p.esperar("apagado: no queda ninguna notificación en camino");
        todas.push_str(&p.bitacora());
    }
    for privado in [
        SECRETO,
        "otra-llave",
        "MBAN01002612210000000001",
        "999180000000000014",
        "012180001234567895",
        "PELJ800101AB1",
        "JOSE",
        "LOPEZ",
        "Renta",
        "1500.10",
        "1234567",
        "ALGO PRIVADO",
        "privad",
        "v1=",
        "Bearer",
        "html",
        "mensaje",
    ] {
        assert!(!todas.contains(privado), "{privado:?} en la bitácora:\n{todas}");
    }
    // Y sí dice lo que hace falta para operar.
    for util in [
        "notificación entregada ruta=\"inbound\"",
        "campo=\"fechaOperacion\"",
        "campo=\"estado\"",
        "no es un objeto JSON",
        "el backend rechazó la notificación",
        "resultado=\"VALIDACION\"",
        "¿STP_RELAY_BACKEND_URL es el backend?",
        "el backend rechazó la firma: revisa que los dos usen el mismo SPEI_WEBHOOK_SECRETO",
        "el backend no respondió a tiempo",
        "sin conexión con el backend",
        "conexión rechazada: no es de STP ni de un proxy propio origen=127.0.0.3",
    ] {
        assert!(todas.contains(util), "falta {util:?} en la bitácora:\n{todas}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn arranca_contesta_las_sondas_y_termina_con_sigterm() {
    let backend = Backend::iniciar(Modo::Lento(Duration::from_millis(500))).await;
    let mut p = Proceso::iniciar(&[("STP_RELAY_BACKEND_URL", &backend.url())]);
    let salud = p.salud.to_string();
    for sonda in ["vivo", "listo"] {
        let r = comando(&["salud", sonda], &[("STP_RELAY_HEALTH_ADDR", &salud)]).output().unwrap();
        assert!(r.status.success(), "{sonda}: {}", String::from_utf8_lossy(&r.stderr));
    }
    // SIGTERM con una notificación en camino: se contesta antes de salir.
    let direccion = p.direccion;
    let en_camino = tokio::spawn(async move {
        conversar(conectar(STP, direccion).await.unwrap(), &notificacion("inbound", ABONO.as_bytes())).await
    });
    backend.esperar(2).await;
    assert_eq!(p.terminar(), Some(0));
    assert_eq!(en_camino.await.unwrap().unwrap().estado, 200);
}
