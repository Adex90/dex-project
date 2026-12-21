//! Lo que el relay copia del backend es igual a lo del backend.

use stp_relay::{
    contrato::{self, Ruta},
    firma::{Firmante, CABECERA},
};

use crate::comun::{ejemplos, firma_backend, SECRETO};

const STP_DEL_BACKEND: &str = include_str!("../../../backend/src/spei/stp.rs");
const RUTAS_DEL_BACKEND: &str = include_str!("../../../backend/src/routes/spei.rs");

#[test]
fn la_firma_es_identica_byte_por_byte() {
    assert_eq!(CABECERA, firma_backend::CABECERA);
    let todos_los_bytes: Vec<u8> = (0..=255).collect();
    let cuerpos: [&[u8]; 7] = [
        b"",
        b"{}",
        b"{\"monto\":1500.10}",
        " {\"nombreOrdenante\" : \"JOS\u{c9} PE\u{d1}A\"}\r\n".as_bytes(),
        b"\xff\xfe no es UTF-8",
        &todos_los_bytes,
        &[b'x'; 64 * 1024],
    ];
    // Claves más cortas y más largas que el bloque de SHA-256 (64 bytes).
    let secretos = [SECRETO.to_owned(), "k".repeat(64), "Ñ3".repeat(40), "z9".repeat(100)];
    for secreto in &secretos {
        let firmante = Firmante::nuevo(secreto.as_bytes());
        for cuerpo in cuerpos {
            for marca in [0, 1, 1_766_275_200, i64::MAX, -1] {
                let del_relay = firmante.firmar(marca, cuerpo);
                assert_eq!(del_relay, firma_backend::firmar(secreto.as_bytes(), marca, cuerpo));
                let verificada = firma_backend::verificar(&[secreto.as_bytes()], Some(&del_relay), cuerpo, marca, 300);
                assert_eq!(verificada, Ok(()));
            }
        }
    }
}

#[test]
fn una_firma_del_relay_no_sirve_para_otro_cuerpo_ni_despues() {
    let cabecera = Firmante::nuevo(SECRETO.as_bytes()).firmar(1_000, b"{\"monto\":100}");
    let verifica =
        |cuerpo: &[u8], ahora| firma_backend::verificar(&[SECRETO.as_bytes()], Some(&cabecera), cuerpo, ahora, 300);
    assert_eq!(verifica(b"{\"monto\":100}", 1_300), Ok(()));
    assert_eq!(verifica(b"{\"monto\":100}", 1_301), Err(firma_backend::ErrorFirma::Vencida));
    assert_eq!(verifica(b"{\"monto\":900}", 1_000), Err(firma_backend::ErrorFirma::Invalida));
}

/// Los textos entre comillas de un trozo de código.
fn textos(codigo: &str) -> Vec<&str> {
    codigo.split('"').skip(1).step_by(2).collect()
}

#[test]
fn el_catalogo_de_estados_es_el_del_backend() {
    let (_, resto) = STP_DEL_BACKEND.split_once("pub const ESTADOS: [&str; 34] = [").expect("ESTADOS en stp.rs");
    let (codigos, _) = resto.split_once("];").unwrap();
    assert_eq!(textos(codigos), contrato::ESTADOS);

    let (_, resto) = RUTAS_DEL_BACKEND.split_once("fn estado_notificado(").expect("estado_notificado en spei.rs");
    let (palabras, _) = resto.split_once("codigo => match").unwrap();
    assert_eq!(textos(palabras), contrato::PALABRAS);
}

#[test]
fn las_rutas_son_las_del_backend() {
    for ruta in Ruta::TODAS {
        let declarada = format!("post(webhook_{})", ruta.nombre());
        let linea = RUTAS_DEL_BACKEND.lines().find(|l| l.contains(&declarada)).expect("la ruta en spei.rs");
        assert_eq!(ruta.del_backend(), format!("/api/v1{}", textos(linea)[0]));
    }
}

#[test]
fn cada_ejemplo_cumple_el_contrato_o_dice_que_campo_no() {
    let ejemplos = ejemplos();
    for ruta in Ruta::TODAS {
        let de_la_ruta = || ejemplos.iter().filter(|e| e.ruta == ruta.nombre());
        assert!(de_la_ruta().any(|e| e.discrepancia.is_empty()) && de_la_ruta().any(|e| !e.discrepancia.is_empty()));
        for e in de_la_ruta() {
            let campo = contrato::revisar(ruta, e.cuerpo.as_bytes()).err().map_or("", |d| d.campo);
            assert_eq!(campo, e.discrepancia, "{}", e.nombre);
        }
    }
}
