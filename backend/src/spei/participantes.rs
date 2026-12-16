//! Catálogo de participantes SPEI: la clave de 3 dígitos del banco en la
//! CLABE y su clave de participante de 5 dígitos ante Banxico (la que STP pide
//! en `institucionContraparte`).
//!
//! Tomado tal cual del paquete `clabe` 2.1.11 de PyPI (`clabe/banks.py`,
//! `BANKS` y `BANK_NAMES`), el que usa el SDK oficial de STP para validar el
//! banco de una orden, sin Banxico (001, clave 2001: no recibe pagos de
//! terceros). Al actualizarlo, regenerarlo de esa fuente y no a mano.

/// STP (Sistema de Transferencias y Pagos), el participante liquidador: sus
/// CLABE empiezan con 646.
pub const STP: &str = "90646";

/// `(banco en la CLABE, clave de participante, nombre)`, ordenado por banco.
pub const PARTICIPANTES: [(&str, &str, &str); 97] = [
    ("002", "40002", "Banamex"),
    ("006", "37006", "Bancomext"),
    ("009", "37009", "Banobras"),
    ("012", "40012", "BBVA Mexico"),
    ("014", "40014", "Santander"),
    ("019", "37019", "Banjercito"),
    ("021", "40021", "HSBC"),
    ("030", "40030", "Bajio"),
    ("036", "40036", "Inbursa"),
    ("042", "40042", "Mifel"),
    ("044", "40044", "Scotiabank"),
    ("058", "40058", "Banregio"),
    ("059", "40059", "Invex"),
    ("060", "40060", "Bansi"),
    ("062", "40062", "Afirme"),
    ("072", "40072", "Banorte"),
    ("106", "40106", "Bank Of America"),
    ("108", "40108", "Mufg"),
    ("110", "40110", "JP Morgan"),
    ("112", "40112", "Bmonex"),
    ("113", "40113", "Ve Por Mas"),
    ("124", "40124", "Citi Mexico"),
    ("127", "40127", "Azteca"),
    ("128", "40128", "Autofin"),
    ("129", "40129", "Barclays"),
    ("130", "40130", "Compartamos"),
    ("132", "40132", "Multiva Banco"),
    ("133", "40133", "Actinver"),
    ("135", "37135", "Nafin"),
    ("136", "40136", "Intercam Banco"),
    ("137", "40137", "Bancoppel"),
    ("138", "40138", "Uala"),
    ("140", "40140", "Consubanco"),
    ("141", "40141", "Volkswagen"),
    ("143", "40143", "CIBanco"),
    ("145", "40145", "BBase"),
    ("147", "40147", "Bankaool"),
    ("148", "40148", "Pagatodo"),
    ("150", "40150", "Inmobiliario"),
    ("151", "40151", "Donde"),
    ("152", "40152", "Bancrea"),
    ("154", "40154", "Banco Covalto"),
    ("155", "40155", "Icbc"),
    ("156", "40156", "Sabadell"),
    ("157", "40157", "Shinhan"),
    ("158", "40158", "Mizuho Bank"),
    ("159", "40159", "Bank Of China"),
    ("160", "40160", "Banco S3"),
    ("166", "37166", "BaBien"),
    ("167", "40167", "Hey Banco"),
    ("168", "37168", "Hipotecaria Fed"),
    ("600", "90600", "Monexcb"),
    ("601", "90601", "Gbm"),
    ("602", "90602", "Masari"),
    ("605", "90605", "Value"),
    ("616", "90616", "Finamex"),
    ("617", "90617", "Valmex"),
    ("620", "90620", "Profuturo"),
    ("630", "90630", "CB Intercam"),
    ("631", "90631", "CI Bolsa"),
    ("634", "90634", "Fincomun"),
    ("638", "40638", "NUBANK"),
    ("646", "90646", "STP"),
    ("652", "90652", "Credicapital"),
    ("653", "90653", "Kuspit"),
    ("656", "90656", "Unagra"),
    ("659", "90659", "Asp Integra Opc"),
    ("661", "90661", "KLAR"),
    ("670", "90670", "Libertad"),
    ("677", "90677", "Caja Pop Mexica"),
    ("680", "90680", "Cristobal Colon"),
    ("683", "90683", "Caja Telefonist"),
    ("684", "90684", "Transfer"),
    ("685", "90685", "Fondo (Fira)"),
    ("688", "90688", "Crediclub"),
    ("689", "90689", "Fomped"),
    ("699", "90699", "Fondeadora"),
    ("703", "90703", "Tesored"),
    ("706", "90706", "Arcus Fi"),
    ("710", "90710", "NVIO"),
    ("714", "90714", "PPBALANCEMX"),
    ("715", "90715", "Cashi Cuenta"),
    ("720", "90720", "MexPago"),
    ("721", "90721", "Albo"),
    ("722", "90722", "Mercado Pago W"),
    ("723", "90723", "Cuenca"),
    ("725", "90725", "COOPDESARROLLO"),
    ("727", "90727", "Transfer directo"),
    ("728", "90728", "Spin by OXXO"),
    ("729", "90729", "Dep y Pag Dig"),
    ("730", "90730", "Swap"),
    ("732", "90732", "Peibo"),
    ("734", "90734", "Finco Pay"),
    ("738", "90738", "Fintoc"),
    ("901", "90901", "Cls"),
    ("902", "90902", "Indeval"),
    ("903", "90903", "CoDi Valida"),
];

/// La clave de participante de 5 dígitos del banco de una CLABE (sus primeros
/// 3 dígitos). `None` si el banco no está en el catálogo.
pub fn participante(banco: &str) -> Option<&'static str> {
    PARTICIPANTES.binary_search_by(|(b, _, _)| (*b).cmp(banco)).ok().map(|i| PARTICIPANTES[i].1)
}

/// El nombre de un participante por su clave de 5 dígitos.
pub fn nombre(participante: &str) -> Option<&'static str> {
    PARTICIPANTES.iter().find(|(_, p, _)| *p == participante).map(|(_, _, n)| *n)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_catalogo_esta_ordenado_y_cada_clave_termina_con_su_banco() {
        assert!(PARTICIPANTES.windows(2).all(|w| w[0].0 < w[1].0), "ordenado y sin repetidos");
        for (banco, participante, nombre) in PARTICIPANTES {
            assert!(banco.len() == 3 && banco.bytes().all(|b| b.is_ascii_digit()), "{banco}");
            assert!(participante.len() == 5 && participante.ends_with(banco), "{participante}");
            assert!(!nombre.is_empty());
        }
    }

    #[test]
    fn el_banco_de_la_clabe_da_su_participante() {
        assert_eq!(participante("646"), Some(STP));
        assert_eq!(nombre(STP), Some("STP"));
        assert_eq!(participante("012"), Some("40012"));
        assert_eq!(participante("072"), Some("40072"));
        assert_eq!(participante("006"), Some("37006"));
        assert_eq!(participante("001"), None, "Banxico no recibe pagos de terceros");
        assert_eq!(participante("999"), None);
        assert_eq!(participante("12"), None);
    }
}
