//! Lo que no pasa: origen, método, tipo, tamaño, tiempos y límites.

use std::time::{Duration, Instant};

use tokio::io::AsyncWriteExt;

use crate::comun::*;

/// `X-Forwarded-For` y los datos de una notificación.
fn reenviada(xff: &str) -> Vec<(&'static str, &str)> {
    vec![("Content-Type", "application/json"), ("X-Forwarded-For", xff)]
}

#[tokio::test]
async fn un_extrano_no_llega_a_hablar() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    // Ni con la dirección de STP en X-Forwarded-For.
    for bytes in [
        notificacion("inbound", ABONO.as_bytes()),
        peticion("POST", "/stp/webhook/inbound", &reenviada(STP), ABONO.as_bytes()),
        peticion("GET", "/vivo", &[], b""),
    ] {
        let respuesta = match conectar(EXTRANO, relay.direccion).await {
            Ok(socket) => conversar(socket, &bytes).await,
            Err(_) => None,
        };
        assert_eq!(respuesta, None, "se cierra sin contestar");
    }
    assert!(backend.recibidas().is_empty());
}

#[tokio::test]
async fn x_forwarded_for_solo_cuenta_si_lo_escribe_un_proxy_propio() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let envia = |desde, xff| {
        let bytes = peticion("POST", "/stp/webhook/inbound", &reenviada(xff), ABONO.as_bytes());
        let relay = &relay;
        async move { enviar(desde, relay, &bytes).await }
    };
    // Por el proxy: cuenta lo último que no es un proxy propio.
    assert_eq!(envia(PROXY, "127.0.0.1").await.estado, 200);
    assert_eq!(envia(PROXY, "198.51.100.9, 127.0.0.1, 127.0.0.2").await.estado, 200);
    for xff in ["198.51.100.9", "127.0.0.1, 198.51.100.9", "127.0.0.1:4433", "unknown", "127.0.0.2", ""] {
        let r = envia(PROXY, xff).await;
        assert_eq!((r.estado, r.codigo().as_str()), (403, "ORIGEN_NO_PERMITIDO"), "{xff:?}");
    }
    // El proxy sin la cabecera: no se sabe de quién es.
    assert_eq!(enviar(PROXY, &relay, &notificacion("inbound", ABONO.as_bytes())).await.estado, 403);
    // Directo de STP: la cabecera se ignora.
    assert_eq!(envia(STP, "198.51.100.9").await.estado, 200);
    assert_eq!(backend.recibidas().len(), 3);
}

#[tokio::test]
async fn solo_post_solo_json_y_solo_sus_rutas() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let json = [("Content-Type", "application/json")];
    for metodo in ["GET", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"] {
        let r = enviar(STP, &relay, &peticion(metodo, "/stp/webhook/inbound", &json, b"{}")).await;
        assert_eq!((r.estado, r.cabecera("allow")), (405, Some("POST")), "{metodo}");
    }
    for ruta in [
        "/",
        "/salud",
        "/stp/webhook",
        "/stp/webhook/otra",
        "/stp/webhook/inbound/",
        "//stp/webhook/inbound",
        "/stp/webhook/../webhook/inbound",
        "/stp/webhook/%69nbound",
        "/api/v1/spei/webhook/inbound",
    ] {
        let r = enviar(STP, &relay, &peticion("POST", ruta, &json, b"{}")).await;
        assert_eq!((r.estado, r.codigo().as_str()), (404, "RUTA_INEXISTENTE"), "{ruta}");
    }
    for cabeceras in [
        vec![],
        vec![("Content-Type", "text/plain")],
        vec![("Content-Type", "text/json")],
        vec![("Content-Type", "application/json-seq")],
        vec![("Content-Type", "application/x-www-form-urlencoded")],
        vec![("Content-Type", "application/json"), ("Content-Type", "text/plain")],
        vec![("Content-Type", "application/json"), ("Content-Encoding", "gzip")],
    ] {
        let r = enviar(STP, &relay, &peticion("POST", "/stp/webhook/inbound", &cabeceras, b"{}")).await;
        assert_eq!((r.estado, r.codigo().as_str()), (415, "TIPO_NO_SOPORTADO"), "{cabeceras:?}");
    }
    let r = enviar(STP, &relay, &peticion("POST", "/stp/webhook/inbound", &json, b"")).await;
    assert_eq!((r.estado, r.codigo().as_str()), (400, "CUERPO_VACIO"));
    assert!(backend.recibidas().is_empty(), "nada de eso se firma ni se reenvía");
    // Mayúsculas y parámetros no cambian el tipo.
    let mayusculas = [("Content-Type", "Application/JSON ; charset=UTF-8")];
    assert_eq!(enviar(STP, &relay, &peticion("POST", "/stp/webhook/inbound", &mayusculas, b"{}")).await.estado, 200);
}

#[tokio::test]
async fn el_cuerpo_tiene_un_tope_de_64_kib() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let de = |tamano: usize| format!(r#"{{"id":1,"relleno":"{}"}}"#, "x".repeat(tamano - 21)).into_bytes();
    assert_eq!(de(64 * 1024).len(), 64 * 1024);
    assert_eq!(notificar(&relay, "estado", &de(64 * 1024)).await.estado, 200);
    let r = notificar(&relay, "estado", &de(64 * 1024 + 1)).await;
    assert_eq!((r.estado, r.codigo().as_str()), (413, "CUERPO_DEMASIADO_GRANDE"));

    // Por partes, sin decir el tamaño: se corta al pasarse.
    let mut bytes = b"POST /stp/webhook/estado HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\
        Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
        .to_vec();
    for _ in 0..9 {
        bytes.extend_from_slice(format!("2000\r\n{}\r\n", "x".repeat(0x2000)).as_bytes());
    }
    bytes.extend_from_slice(b"0\r\n\r\n");
    let r = enviar(STP, &relay, &bytes).await;
    assert_eq!((r.estado, r.codigo().as_str()), (413, "CUERPO_DEMASIADO_GRANDE"));
    assert_eq!(backend.recibidas().len(), 1);

    // Cabeceras enormes.
    let enorme = "x".repeat(20_000);
    let r = enviar(STP, &relay, &peticion("GET", "/vivo", &[("X-Relleno", &enorme)], b"")).await;
    assert_eq!(r.estado, 431);
}

#[tokio::test]
async fn una_peticion_lenta_no_ocupa_la_conexion() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::con_config(&backend.url(), &[], |c| {
        c.limites.cabeceras = Duration::from_millis(300);
        c.limites.cuerpo = Duration::from_millis(300);
    })
    .await;
    // El cuerpo no llega completo.
    let mut a_medias = notificacion("inbound", ABONO.as_bytes());
    a_medias.truncate(a_medias.len() - 10);
    let r = enviar(STP, &relay, &a_medias).await;
    assert_eq!((r.estado, r.codigo().as_str()), (408, "TIEMPO_AGOTADO"));
    // Ni las cabeceras, ni un solo byte.
    for bytes in [&b"POST /stp/webhook/inbound HTTP/1.1\r\nHost: re"[..], b""] {
        let inicio = Instant::now();
        let socket = conectar(STP, relay.direccion).await.unwrap();
        conversar(socket, bytes).await;
        assert!(inicio.elapsed() < Duration::from_secs(3), "{:?}", inicio.elapsed());
    }
    assert!(backend.recibidas().is_empty());
}

#[tokio::test]
async fn el_limite_de_peticiones_dice_cuando_volver() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let limites = [("STP_RELAY_RATE_PER_MINUTE", "2"), ("STP_RELAY_RATE_BURST", "3")];
    let relay = Relay::iniciar(&backend.url(), &limites).await;
    // Un origen no permitido no gasta el límite de STP.
    for _ in 0..5 {
        let ajena = peticion("POST", "/stp/webhook/inbound", &reenviada("198.51.100.9"), b"{}");
        assert_eq!(enviar(PROXY, &relay, &ajena).await.estado, 403);
    }
    for _ in 0..3 {
        assert_eq!(notificar(&relay, "inbound", ABONO.as_bytes()).await.estado, 200);
    }
    let r = notificar(&relay, "inbound", ABONO.as_bytes()).await;
    assert_eq!((r.estado, r.codigo().as_str()), (429, "REINTENTAR"));
    let espera: u64 = r.cabecera("retry-after").unwrap().parse().unwrap();
    assert!((1..=31).contains(&espera), "{espera}");
    assert_eq!(backend.recibidas().len(), 3);
}

#[tokio::test]
async fn las_conexiones_y_los_reenvios_a_la_vez_estan_acotados() {
    let backend = Backend::iniciar(Modo::Lento(Duration::from_millis(500))).await;
    let relay = Relay::iniciar(&backend.url(), &[("STP_RELAY_MAX_CONNECTIONS", "1")]).await;
    // Una conexión a la vez: la segunda espera su turno.
    let inicio = Instant::now();
    let (a, b) =
        tokio::join!(notificar(&relay, "inbound", ABONO.as_bytes()), notificar(&relay, "inbound", ABONO.as_bytes()));
    assert_eq!((a.estado, b.estado), (200, 200));
    assert!(inicio.elapsed() >= Duration::from_millis(950), "{:?}", inicio.elapsed());
    // STP corta: la conexión se libera, pero el reenvío sigue contando.
    let mut socket = conectar(STP, relay.direccion).await.unwrap();
    socket.write_all(&notificacion("inbound", ABONO.as_bytes())).await.unwrap();
    backend.esperar(3).await;
    drop(socket);
    let r = notificar(&relay, "inbound", ABONO.as_bytes()).await;
    assert_eq!((r.estado, r.codigo().as_str(), r.cabecera("retry-after")), (503, "REINTENTAR", Some("1")));
}

#[tokio::test]
async fn la_salud() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let vivo = |metodo| peticion(metodo, "/vivo", &[], b"");
    // El balanceador no dice de quién es la sonda.
    let r = enviar(PROXY, &relay, &vivo("GET")).await;
    assert_eq!((r.estado, r.cuerpo.as_str()), (200, r#"{"estado":"ok"}"#));
    assert_eq!(enviar(PROXY, &relay, &vivo("POST")).await.estado, 405);
    let sonda = |ruta: &'static str, salud| async move {
        conversar(conectar(STP, salud).await.unwrap(), &peticion("GET", ruta, &[], b"")).await.unwrap()
    };
    assert_eq!(sonda("/vivo", relay.salud).await.estado, 200);
    let r = sonda("/salud", relay.salud).await;
    assert_eq!((r.estado, r.cuerpo.as_str()), (200, r#"{"estado":"ok","backend":"ok"}"#));
    assert_eq!(sonda("/stp/webhook/inbound", relay.salud).await.estado, 404, "las notificaciones, por su puerto");
    // Sin backend: el proceso vive, pero no está listo.
    let libre = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = Relay::iniciar(&format!("http://{libre}"), &[]).await;
    assert_eq!(sonda("/vivo", relay.salud).await.estado, 200);
    assert_eq!(sonda("/salud", relay.salud).await.estado, 503);
}
