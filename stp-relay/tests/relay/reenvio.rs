//! STP → relay → backend: qué se reenvía y qué se contesta.

use std::time::{Duration, Instant};

use tokio::io::AsyncWriteExt;

use crate::comun::{firma_backend, *};

fn error_del_backend(codigo: &str) -> String {
    format!(r#"{{"error":{{"codigo":"{codigo}","mensaje":"del backend"}}}}"#)
}

#[tokio::test]
async fn reenvia_los_bytes_exactos_con_una_firma_que_el_backend_acepta() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    for (i, (ruta, cuerpo)) in [
        ("inbound", ABONO.to_owned()),
        // Espacios, orden, escapes y un campo repetido: nada se normaliza.
        ("inbound", " {\n \"monto\" : 0.10 ,\"claveRastreo\":\"A\\u0042\", \"monto\":0.10}\r\n".to_owned()),
        ("estado", r#"{"claveRastreo":"SC1","estado":"XD"}"#.to_owned()),
        ("cep", r#"{"claveRastreo":"SC1","nombreBeneficiario":"JOSÉ","rfcCurpBeneficiario":"ND"}"#.to_owned()),
    ]
    .into_iter()
    .enumerate()
    {
        let antes = ahora();
        let r = notificar(&relay, ruta, cuerpo.as_bytes()).await;
        assert_eq!(r.estado, 200, "{r:?}");
        let recibida = backend.recibidas().remove(i);
        assert_eq!((recibida.metodo.as_str(), recibida.ruta), ("POST", format!("/api/v1/spei/webhook/{ruta}")));
        assert_eq!(recibida.cuerpo, cuerpo.as_bytes());
        let firma = recibida.cabeceras[firma_backend::CABECERA].to_str().unwrap();
        let marca: i64 = firma.strip_prefix("t=").unwrap().split_once(',').unwrap().0.parse().unwrap();
        assert!((antes..=ahora()).contains(&marca), "{firma}");
        assert_eq!(firma, firma_backend::firmar(SECRETO.as_bytes(), marca, cuerpo.as_bytes()));
    }
}

#[tokio::test]
async fn cada_ejemplo_llega_intacto_y_su_respuesta_vuelve_igual() {
    for e in ejemplos() {
        let respuesta = e.respuesta.to_string();
        let backend = Backend::iniciar(Modo::Fijo(e.http, vec![], respuesta.clone())).await;
        let relay = Relay::iniciar(&backend.url(), &[]).await;
        let r = notificar(&relay, &e.ruta, e.cuerpo.as_bytes()).await;
        assert_eq!((r.estado, r.cuerpo), (e.http, respuesta), "{}", e.nombre);
        assert_eq!(backend.recibidas()[0].cuerpo, e.cuerpo.as_bytes(), "{}", e.nombre);
    }
}

/// Un monto que f64 no puede representar llega con todos sus dígitos.
#[tokio::test]
async fn los_montos_no_pasan_por_punto_flotante() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    for (i, monto) in ["1500.10", "9007199254740993.01", "0.1000000000000000055511151231257827", "1E2", "\"100.00\""]
        .iter()
        .enumerate()
    {
        let cuerpo = ABONO.replace("1500.10", monto);
        notificar(&relay, "inbound", cuerpo.as_bytes()).await;
        assert_eq!(backend.recibidas()[i].cuerpo, cuerpo.as_bytes(), "{monto}");
    }
}

#[tokio::test]
async fn nada_de_la_peticion_original_pasa_al_backend_salvo_el_cuerpo() {
    let backend = Backend::iniciar(Modo::Normal).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let falsa = firma_backend::firmar(b"otro secreto", ahora(), b"{}");
    let cabeceras = [
        ("Content-Type", "application/json; charset=utf-8"),
        ("X-Spei-Firma", falsa.as_str()),
        ("Authorization", "Bearer abc"),
        ("Cookie", "sesion=1"),
        ("X-Forwarded-For", "198.51.100.1"),
        ("X-Forwarded-Host", "otro"),
        ("X-Empresa-Id", "1"),
        ("User-Agent", "STP"),
    ];
    let r = enviar(STP, &relay, &peticion("POST", "/stp/webhook/estado?token=abc", &cabeceras, b"{\"id\":1}")).await;
    assert_eq!(r.estado, 200, "{r:?}");
    let recibida = &backend.recibidas()[0];
    assert_eq!(recibida.ruta, "/api/v1/spei/webhook/estado");
    let mut nombres: Vec<&str> = recibida.cabeceras.keys().map(|n| n.as_str()).collect();
    nombres.sort_unstable();
    assert_eq!(
        nombres,
        ["accept", "connection", "content-length", "content-type", "host", "user-agent", "x-spei-firma"]
    );
    assert_eq!(recibida.cabeceras.get_all("x-spei-firma").iter().count(), 1);
    assert_ne!(recibida.cabecera("x-spei-firma"), falsa);
    assert_eq!(recibida.cabecera("content-type"), "application/json");
    assert_eq!(recibida.cabecera("host"), backend.direccion.to_string());
    assert!(recibida.cabecera("user-agent").starts_with("synthetic-capital-stp-relay/"));
}

#[tokio::test]
async fn las_fallas_del_backend_llegan_a_stp_como_fallas() {
    for estado in [500, 502, 503, 504] {
        let cuerpo = error_del_backend("REINTENTAR");
        let backend = Backend::iniciar(Modo::Fijo(estado, vec![("retry-after", "3")], cuerpo.clone())).await;
        let relay = Relay::iniciar(&backend.url(), &[]).await;
        let r = notificar(&relay, "inbound", ABONO.as_bytes()).await;
        assert_eq!((r.estado, r.cabecera("retry-after"), &r.cuerpo), (estado, Some("3"), &cuerpo));
        assert_eq!(backend.recibidas().len(), 1, "el relay no reintenta: lo hace STP");
    }
    let backend = Backend::iniciar(Modo::Fijo(429, vec![("retry-after", "7")], error_del_backend("REINTENTAR"))).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let r = notificar(&relay, "inbound", ABONO.as_bytes()).await;
    assert_eq!((r.estado, r.cabecera("retry-after")), (429, Some("7")));
}

#[tokio::test]
async fn sin_respuesta_del_backend_nunca_hay_un_200() {
    // Un puerto en el que nadie escucha.
    let libre = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let relay = Relay::iniciar(&format!("http://{libre}"), &[]).await;
    let r = notificar(&relay, "inbound", ABONO.as_bytes()).await;
    assert_eq!((r.estado, r.codigo().as_str()), (502, "SERVICIO_NO_DISPONIBLE"));

    for (modo, estado, codigo) in [
        (Modo::Callado, 504, "TIEMPO_AGOTADO"),
        (Modo::Corta, 502, "SERVICIO_NO_DISPONIBLE"),
        (Modo::Enorme, 502, "SERVICIO_NO_DISPONIBLE"),
    ] {
        let backend = Backend::iniciar(modo.clone()).await;
        let relay = Relay::iniciar(&backend.url(), &[("STP_RELAY_BACKEND_TIMEOUT_SECONDS", "1")]).await;
        let r = notificar(&relay, "inbound", ABONO.as_bytes()).await;
        assert_eq!((r.estado, r.codigo().as_str()), (estado, codigo), "{modo:?}");
        assert_eq!(backend.recibidas().len(), 1, "{modo:?}");
    }
}

/// Otro servidor en lugar del backend, o un secreto distinto, es un error
/// nuestro: STP recibe un 502 y vuelve a mandar la notificación.
#[tokio::test]
async fn los_errores_de_configuracion_no_se_disfrazan() {
    for (estado, cuerpo) in [
        (200, "<html>Bienvenido</html>".to_owned()),
        (200, "{}".to_owned()),
        (204, String::new()),
        (302, String::new()),
        (404, "<html>404</html>".to_owned()),
        (404, error_del_backend("RUTA_INEXISTENTE")),
        (403, error_del_backend("PROHIBIDO")),
    ] {
        let backend = Backend::iniciar(Modo::Fijo(estado, vec![("location", "http://otro/")], cuerpo)).await;
        let relay = Relay::iniciar(&backend.url(), &[]).await;
        let r = notificar(&relay, "estado", br#"{"id":1,"estado":"LQ"}"#).await;
        assert_eq!((r.estado, r.codigo().as_str()), (502, "SERVICIO_NO_DISPONIBLE"), "{estado}");
        assert_eq!(r.cabecera("location"), None);
    }
    let backend = Backend::iniciar(Modo::Normal).await;
    let otro = "otra-llave-9Zb7rLw2XnYc8Hs5MdPf4JgAe6U-distinta";
    let relay = Relay::iniciar(&backend.url(), &[("SPEI_WEBHOOK_SECRETO", otro)]).await;
    let r = notificar(&relay, "estado", br#"{"id":1,"estado":"LQ"}"#).await;
    assert_eq!((r.estado, r.codigo().as_str()), (502, "SERVICIO_NO_DISPONIBLE"));
}

/// STP corta antes de la respuesta: el relay no corta con el backend, que
/// termina de aplicar la notificación (abandonarla revertiría su transacción).
#[tokio::test]
async fn si_stp_se_desconecta_el_backend_termina_igual() {
    let backend = Backend::iniciar(Modo::Lento(Duration::from_millis(300))).await;
    let relay = Relay::iniciar(&backend.url(), &[]).await;
    let mut socket = conectar(STP, relay.direccion).await.unwrap();
    socket.write_all(&notificacion("inbound", ABONO.as_bytes())).await.unwrap();
    backend.esperar(1).await;
    drop(socket);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(backend.terminadas(), 0, "STP ya cortó y el backend sigue");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(backend.terminadas(), 1);
}

#[tokio::test]
async fn al_apagar_espera_las_notificaciones_en_camino() {
    let backend = Backend::iniciar(Modo::Lento(Duration::from_millis(600))).await;
    let mut relay = Relay::iniciar(&backend.url(), &[]).await;
    let (direccion, salud) = (relay.direccion, relay.salud);
    let atendida = tokio::spawn(async move {
        conversar(conectar(STP, direccion).await.unwrap(), &notificacion("inbound", ABONO.as_bytes())).await
    });
    backend.esperar(1).await;
    // Otra que STP abandona, y que el backend termina después: también se espera.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut abandonada = conectar(STP, direccion).await.unwrap();
    abandonada.write_all(&notificacion("estado", br#"{"id":1,"estado":"LQ"}"#)).await.unwrap();
    backend.esperar(2).await;
    drop(abandonada);
    let inicio = Instant::now();
    relay.apagar();
    relay.terminado().await;
    assert!(inicio.elapsed() < Duration::from_secs(5), "{:?}", inicio.elapsed());
    assert_eq!(backend.terminadas(), 2);
    assert_eq!(atendida.await.unwrap().unwrap().estado, 200);
    assert!(conectar(STP, direccion).await.is_err() && conectar(STP, salud).await.is_err(), "ya no escucha");
}
