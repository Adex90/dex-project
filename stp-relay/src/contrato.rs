//! El contrato de `/api/v1/spei/webhook/{inbound,estado,cep}`.
//!
//! El relay no usa este módulo para decidir: reenvía cada notificación tal
//! como llegó y el backend la aplica, la rechaza o la guarda en cuarentena.
//! Sirve para que la bitácora diga **qué campo** de una notificación de STP no
//! coincide con lo que el backend espera, sin repetir su valor. STP no publica
//! el formato de sus notificaciones (`DEPLOYMENT.md` §10.9), así que la primera
//! diferencia se verá aquí.
//!
//! Las reglas copian las de `backend/src/routes/spei.rs` (`NotificacionEstado`,
//! `NotificacionCep`) y `backend/src/spei/inbound.rs` (`NotificacionAbono`).
//! `backend/tests/relay_stp.rs` manda los mismos ejemplos
//! (`tests/fixtures/notificaciones.json`) al backend real. Los campos que no
//! están en estas tablas se ignoran: pueden ser de STP o no existir.
//!
//! El monto se revisa como texto JSON ([`RawValue`]), nunca como número de
//! punto flotante.

use std::{borrow::Cow, collections::HashMap};

use serde_json::value::RawValue;

/// Una notificación de STP y la ruta del backend que la atiende.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ruta {
    /// SPEI recibido.
    Inbound,
    /// Cambio de estado de una orden enviada.
    Estado,
    /// El titular de la cuenta según el banco receptor (CEP).
    Cep,
}

impl Ruta {
    pub const TODAS: [Ruta; 3] = [Ruta::Inbound, Ruta::Estado, Ruta::Cep];

    pub const fn nombre(self) -> &'static str {
        match self {
            Ruta::Inbound => "inbound",
            Ruta::Estado => "estado",
            Ruta::Cep => "cep",
        }
    }

    /// La ruta que STP llama en el relay.
    pub const fn publica(self) -> &'static str {
        match self {
            Ruta::Inbound => "/stp/webhook/inbound",
            Ruta::Estado => "/stp/webhook/estado",
            Ruta::Cep => "/stp/webhook/cep",
        }
    }

    /// La ruta del backend, que exige la firma.
    pub const fn del_backend(self) -> &'static str {
        match self {
            Ruta::Inbound => "/api/v1/spei/webhook/inbound",
            Ruta::Estado => "/api/v1/spei/webhook/estado",
            Ruta::Cep => "/api/v1/spei/webhook/cep",
        }
    }

    pub fn de(ruta: &str) -> Option<Self> {
        Self::TODAS.into_iter().find(|r| r.publica() == ruta)
    }

    /// ¿Es `mensaje` la confirmación del backend para esta notificación?
    pub fn confirma(self, mensaje: &str) -> bool {
        match self {
            Ruta::Inbound => matches!(mensaje, "confirmar" | "devolver"),
            Ruta::Estado | Ruta::Cep => mensaje == "recibido",
        }
    }
}

/// Los 34 códigos de estado de una orden en STP, los mismos de
/// `backend/src/spei/stp.rs`. El relay los reenvía tal cual: qué significan
/// para el dinero lo decide el backend, donde `XD` (como todo estado
/// intermedio) sigue en proceso y no mueve nada.
pub const ESTADOS: [&str; 34] = [
    "C", "PL", "L", "PA", "A", "E", "LQ", "CN", "TL", "TC", "TA", "TLQ", "TCL", "TD", "R", "XD", "D", "CXO", "CCE",
    "CCO", "CCR", "XC", "CL", "CR", "RL", "CA", "RA", "EA", "RB", "EL", "XR", "RE", "EP", "EC",
];

/// Las palabras que el backend también entiende como estado.
pub const PALABRAS: [&str; 9] =
    ["LIQUIDADA", "LIQUIDADO", "EXITO", "ÉXITO", "CANCELADA", "CANCELADO", "RECHAZADA", "DEVUELTA", "DEVUELTO"];

/// El estado del catálogo que corresponde a un texto, sin distinguir
/// mayúsculas. `None`: no se conoce, y no se repite en la bitácora porque
/// podría ser cualquier cosa.
pub fn estado_conocido(texto: &str) -> Option<&'static str> {
    let texto = texto.trim().to_uppercase();
    ESTADOS.into_iter().chain(PALABRAS).find(|e| *e == texto)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Motivo {
    #[error("falta")]
    Falta,
    #[error("valor inválido")]
    Invalido,
    #[error("no es un objeto JSON")]
    Ilegible,
}

/// Lo primero que no cumple el contrato. `campo` es el nombre del campo en el
/// contrato, nunca un texto de la notificación.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Discrepancia {
    pub campo: &'static str,
    pub motivo: Motivo,
}

/// Un campo del contrato: su nombre, si es obligatorio y qué valores admite.
struct Campo {
    nombre: &'static str,
    obligatorio: bool,
    admite: fn(&RawValue) -> bool,
}

const fn obligatorio(nombre: &'static str, admite: fn(&RawValue) -> bool) -> Campo {
    Campo { nombre, obligatorio: true, admite }
}

const fn opcional(nombre: &'static str, admite: fn(&RawValue) -> bool) -> Campo {
    Campo { nombre, obligatorio: false, admite }
}

const INBOUND: &[Campo] = &[
    obligatorio("fechaOperacion", es_fecha),
    obligatorio("institucionOrdenante", es_participante),
    obligatorio("claveRastreo", es_rastreo),
    obligatorio("monto", es_monto),
    obligatorio("cuentaBeneficiario", es_cuenta),
    opcional("nombreOrdenante", es_cadena),
    opcional("rfcCurpOrdenante", es_cadena),
    opcional("conceptoPago", es_cadena),
    opcional("claveRastreoDevolucion", es_cadena),
];

const ESTADO: &[Campo] = &[
    obligatorio("estado", es_estado),
    opcional("claveRastreo", es_cadena),
    opcional("id", es_cadena_o_numero),
    opcional("fechaOperacion", es_cadena_o_numero),
    opcional("causaDevolucion", es_causa),
    opcional("nombreBeneficiario", es_cadena),
    opcional("rfcCurpBeneficiario", es_cadena),
];

const CEP: &[Campo] = &[
    obligatorio("claveRastreo", es_cadena),
    obligatorio("nombreBeneficiario", es_cadena),
    opcional("rfcCurpBeneficiario", es_cadena),
    opcional("cuentaBeneficiario", es_cadena),
    opcional("fechaOperacion", es_cadena_o_numero),
    opcional("monto", es_cadena_o_numero),
];

/// Compara una notificación con el contrato de su ruta. Si lo cumple, devuelve
/// el estado del catálogo que trae (solo en [`Ruta::Estado`]).
pub fn revisar(ruta: Ruta, cuerpo: &[u8]) -> Result<Option<&'static str>, Discrepancia> {
    // Los valores quedan como texto JSON sin interpretar.
    let campos: HashMap<Cow<'_, str>, &RawValue> =
        serde_json::from_slice(cuerpo).map_err(|_| Discrepancia { campo: "(cuerpo)", motivo: Motivo::Ilegible })?;
    let valor = |nombre: &str| campos.get(nombre).copied().filter(|v| v.get() != "null");
    let tabla = match ruta {
        Ruta::Inbound => INBOUND,
        Ruta::Estado => ESTADO,
        Ruta::Cep => CEP,
    };
    for campo in tabla {
        let motivo = match valor(campo.nombre) {
            Some(v) if (campo.admite)(v) => continue,
            Some(_) => Motivo::Invalido,
            None if campo.obligatorio => Motivo::Falta,
            None => continue,
        };
        return Err(Discrepancia { campo: campo.nombre, motivo });
    }
    if ruta != Ruta::Estado {
        return Ok(None);
    }
    // La orden se identifica por su clave de rastreo o por el id de STP.
    if valor("claveRastreo").is_none() && valor("id").is_none() {
        return Err(Discrepancia { campo: "claveRastreo", motivo: Motivo::Falta });
    }
    Ok(valor("estado").and_then(cadena).and_then(|e| estado_conocido(&e)))
}

/// El texto de una cadena JSON.
fn cadena(v: &RawValue) -> Option<String> {
    serde_json::from_str(v.get()).ok()
}

/// El texto de una cadena o los dígitos de un entero sin signo: STP puede
/// mandar un mismo campo de las dos formas.
fn cadena_o_entero(v: &RawValue) -> Option<String> {
    match cadena(v) {
        Some(texto) => Some(texto.trim().to_owned()),
        None => v.get().parse::<u64>().ok().map(|n| n.to_string()),
    }
}

fn son_digitos(texto: &str) -> bool {
    texto.bytes().all(|b| b.is_ascii_digit())
}

fn es_cadena(v: &RawValue) -> bool {
    cadena(v).is_some()
}

fn es_cadena_o_numero(v: &RawValue) -> bool {
    es_cadena(v) || v.get().starts_with(|c: char| c == '-' || c.is_ascii_digit())
}

/// `AAAAMMDD` (texto o número) o `AAAA-MM-DD`.
fn es_fecha(v: &RawValue) -> bool {
    let Some(texto) = cadena_o_entero(v) else {
        return false;
    };
    let digitos = match texto.as_bytes() {
        [_, _, _, _, b'-', _, _, b'-', _, _] => texto.replace('-', ""),
        _ => texto,
    };
    digitos.len() == 8
        && son_digitos(&digitos)
        && matches!(digitos[4..6].parse(), Ok(1u8..=12))
        && matches!(digitos[6..].parse(), Ok(1u8..=31))
}

/// La clave de participante SPEI: 5 dígitos.
fn es_participante(v: &RawValue) -> bool {
    cadena_o_entero(v).is_some_and(|t| t.len() == 5 && son_digitos(&t))
}

fn es_rastreo(v: &RawValue) -> bool {
    cadena(v).is_some_and(|t| {
        let t = t.trim();
        (1..=30).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

fn es_cuenta(v: &RawValue) -> bool {
    cadena_o_entero(v).is_some_and(|t| (1..=20).contains(&t.len()) && son_digitos(&t))
}

/// Un monto en centavos, revisado sobre su texto: `1500.25` o `"1500.25"`,
/// positivo, sin notación científica y con 2 decimales como máximo.
fn es_monto(v: &RawValue) -> bool {
    let texto = cadena(v).unwrap_or_else(|| v.get().to_owned());
    let (entero, decimales) = texto.split_once('.').unwrap_or((&texto, "0"));
    !entero.is_empty()
        && !decimales.is_empty()
        && son_digitos(entero)
        && son_digitos(decimales)
        && entero.trim_start_matches('0').len() <= 10
        && decimales.trim_end_matches('0').len() <= 2
        && texto.bytes().any(|b| (b'1'..=b'9').contains(&b))
}

fn es_estado(v: &RawValue) -> bool {
    cadena(v).is_some_and(|t| estado_conocido(&t).is_some())
}

/// Un número o un texto numérico de 0 a 32767; en blanco, sin causa.
fn es_causa(v: &RawValue) -> bool {
    let texto = cadena(v).unwrap_or_else(|| v.get().to_owned());
    let texto = texto.trim();
    texto.is_empty() || texto.parse::<i16>().is_ok_and(|c| c >= 0)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    const ABONO: &str = r#"{"fechaOperacion":20261221,"institucionOrdenante":40012,"claveRastreo":"MBAN01","monto":1500.25,"cuentaBeneficiario":"999180000000000014"}"#;

    fn revisa(ruta: Ruta, cuerpo: &str) -> Result<Option<&'static str>, (&'static str, Motivo)> {
        revisar(ruta, cuerpo.as_bytes()).map_err(|d| (d.campo, d.motivo))
    }

    /// `ABONO` con un campo cambiado por otro valor JSON.
    fn abono_con(campo: &str, valor: &str) -> String {
        let campos: HashMap<String, &RawValue> = serde_json::from_str(ABONO).unwrap();
        assert!(campos.contains_key(campo), "{campo}");
        let actual = campos[campo].get();
        ABONO.replacen(&format!("\"{campo}\":{actual}"), &format!("\"{campo}\":{valor}"), 1)
    }

    #[test]
    fn rutas() {
        for ruta in Ruta::TODAS {
            assert_eq!(Ruta::de(ruta.publica()), Some(ruta));
            assert!(ruta.publica().ends_with(ruta.nombre()) && ruta.del_backend().ends_with(ruta.nombre()));
        }
        for otra in ["/stp/webhook", "/stp/webhook/", "/stp/webhook/inbound/", "/stp/webhook/Inbound", "/"] {
            assert_eq!(Ruta::de(otra), None, "{otra}");
        }
        assert!(Ruta::Inbound.confirma("confirmar") && Ruta::Inbound.confirma("devolver"));
        assert!(!Ruta::Inbound.confirma("recibido") && !Ruta::Estado.confirma("confirmar"));
        assert!(Ruta::Estado.confirma("recibido") && Ruta::Cep.confirma("recibido"));
    }

    #[test]
    fn abono_completo_y_cada_obligatorio() {
        assert_eq!(revisa(Ruta::Inbound, ABONO), Ok(None));
        for campo in ["fechaOperacion", "institucionOrdenante", "claveRastreo", "monto", "cuentaBeneficiario"] {
            assert_eq!(revisa(Ruta::Inbound, &abono_con(campo, "null")), Err((campo, Motivo::Falta)), "{campo}");
            let sin = ABONO.replacen(&format!("\"{campo}\""), "\"otro\"", 1);
            assert_eq!(revisa(Ruta::Inbound, &sin), Err((campo, Motivo::Falta)), "{campo}");
            assert_eq!(revisa(Ruta::Inbound, &abono_con(campo, "[]")), Err((campo, Motivo::Invalido)), "{campo}");
        }
    }

    #[test]
    fn el_monto_se_revisa_como_texto() {
        for bueno in ["1500.25", "\"1500.25\"", "0.01", "1500.250000", "9999999999.99", "10", "\"007.10\""] {
            assert_eq!(revisa(Ruta::Inbound, &abono_con("monto", bueno)), Ok(None), "{bueno}");
        }
        // Con f64, 1.005 se redondearía y 1e3 valdría 1000.
        for malo in ["0", "0.00", "-1", "1.005", "1e3", "1E3", "\"1e3\"", "\"\"", "\"1,500.25\"", "\"$1\"", "true"] {
            let esperado = Err(("monto", Motivo::Invalido));
            assert_eq!(revisa(Ruta::Inbound, &abono_con("monto", malo)), esperado, "{malo}");
        }
        assert_eq!(revisa(Ruta::Inbound, &abono_con("monto", "10000000000.00")), Err(("monto", Motivo::Invalido)));
    }

    #[test]
    fn campos_del_abono() {
        let casos = [
            (
                "fechaOperacion",
                &["\"20261221\"", "\"2026-12-21\"", "\" 20261221 \""][..],
                &["20261321", "20260100", "\"21/12/2026\"", "2026", "20261221.0"][..],
            ),
            ("institucionOrdenante", &["\"40012\"", "\" 90646 \""], &["12", "\"BANAMEX\"", "-40012"]),
            (
                "claveRastreo",
                &["\" ab12 \""],
                &["12345", "\"\"", "\"CON-GUION\"", "\"A234567890B234567890C234567890D\""],
            ),
            ("cuentaBeneficiario", &["646180157000000004"], &["\"\"", "\"64618015700000000X\"", "1.5"]),
        ];
        for (campo, buenos, malos) in casos {
            for v in buenos {
                assert_eq!(revisa(Ruta::Inbound, &abono_con(campo, v)), Ok(None), "{campo} {v}");
            }
            for v in malos {
                let esperado = Err((campo, Motivo::Invalido));
                assert_eq!(revisa(Ruta::Inbound, &abono_con(campo, v)), esperado, "{campo} {v}");
            }
        }
    }

    #[test]
    fn estados_de_stp_y_palabras() {
        assert_eq!(ESTADOS.iter().collect::<std::collections::HashSet<_>>().len(), 34);
        for estado in ESTADOS.into_iter().chain(PALABRAS) {
            for texto in [estado.to_owned(), format!(" {} ", estado.to_lowercase())] {
                let cuerpo = format!(r#"{{"claveRastreo":"SC1","estado":"{texto}"}}"#);
                assert_eq!(revisa(Ruta::Estado, &cuerpo), Ok(Some(estado)), "{texto}");
            }
        }
        for cuerpo in [r#"{"id":1,"estado":"LIQ"}"#, r#"{"id":1,"estado":7}"#, r#"{"id":1,"estado":""}"#] {
            assert_eq!(revisa(Ruta::Estado, cuerpo), Err(("estado", Motivo::Invalido)), "{cuerpo}");
        }
        assert_eq!(revisa(Ruta::Estado, r#"{"id":1}"#), Err(("estado", Motivo::Falta)));
    }

    #[test]
    fn identificacion_causa_y_titular_del_estado() {
        let estado = |resto: &str| revisa(Ruta::Estado, &format!(r#"{{"estado":"LQ"{resto}}}"#));
        assert_eq!(estado(""), Err(("claveRastreo", Motivo::Falta)));
        assert_eq!(estado(r#","id":null,"claveRastreo":null"#), Err(("claveRastreo", Motivo::Falta)));
        assert_eq!(estado(r#","id":5623859"#), Ok(Some("LQ")));
        assert_eq!(estado(r#","id":"5623859""#), Ok(Some("LQ")));
        assert_eq!(estado(r#","id":true"#), Err(("id", Motivo::Invalido)));
        for causa in ["0", "14", "\"14\"", "\"\"", "\" \"", "null"] {
            assert_eq!(estado(&format!(r#","id":1,"causaDevolucion":{causa}"#)), Ok(Some("LQ")), "{causa}");
        }
        for causa in ["-1", "40000", "1.5", "\"X\"", "{}"] {
            let esperado = Err(("causaDevolucion", Motivo::Invalido));
            assert_eq!(estado(&format!(r#","id":1,"causaDevolucion":{causa}"#)), esperado, "{causa}");
        }
        assert_eq!(
            estado(r#","id":1,"nombreBeneficiario":"PRUEBA","rfcCurpBeneficiario":"ND","tsLiquidacion":1"#),
            Ok(Some("LQ"))
        );
        assert_eq!(estado(r#","id":1,"rfcCurpBeneficiario":7"#), Err(("rfcCurpBeneficiario", Motivo::Invalido)));
    }

    #[test]
    fn cep() {
        let cep = |cuerpo: &str| revisa(Ruta::Cep, cuerpo);
        assert_eq!(cep(r#"{"claveRastreo":"SC1","nombreBeneficiario":"PRUEBA"}"#), Ok(None));
        assert_eq!(
            cep(r#"{"claveRastreo":"SC1","nombreBeneficiario":"P","rfcCurpBeneficiario":"ND","monto":0.01}"#),
            Ok(None)
        );
        assert_eq!(cep(r#"{"claveRastreo":"SC1"}"#), Err(("nombreBeneficiario", Motivo::Falta)));
        assert_eq!(cep(r#"{"nombreBeneficiario":"PRUEBA"}"#), Err(("claveRastreo", Motivo::Falta)));
        assert_eq!(
            cep(r#"{"claveRastreo":"SC1","nombreBeneficiario":"P","cuentaBeneficiario":1}"#),
            Err(("cuentaBeneficiario", Motivo::Invalido))
        );
    }

    #[test]
    fn lo_que_no_es_un_objeto_json() {
        for cuerpo in [&b""[..], b"x", b"[]", b"\"LQ\"", b"{", b"{}x", b"<xml/>", b"{\"estado\":\"\xff\"}"] {
            for ruta in Ruta::TODAS {
                let d = revisar(ruta, cuerpo).unwrap_err();
                assert_eq!((d.campo, d.motivo), ("(cuerpo)", Motivo::Ilegible), "{cuerpo:?}");
            }
        }
    }
}
