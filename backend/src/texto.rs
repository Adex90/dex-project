//! Texto libre que alguien más lee: notas, motivos y descripciones.
//!
//! Además de los caracteres de control, se cuidan los **invisibles** (ancho
//! cero, marcas de dirección, etiquetas Unicode): `char::is_control` no los
//! incluye, y con uno en medio de una palabra un texto se lee igual pero esquiva
//! la regla de la nota neutral (`ifpe.nota_neutral`, 0033), o se muestra en otro
//! orden que el que se revisó.
//!
//! - Lo que escribe el personal para el cliente ([`nota_para_cliente`]): se
//!   rechaza con un invisible o con letras fuera del alfabeto latino (una «а»
//!   cirílica parece una «a»), y la regla neutral se aplica también al texto
//!   [`plegar`]ado, sin acentos ni formas de ancho completo.
//! - Lo que escribe el cliente ([`sin_invisibles`]): se limpia (un emoji compuesto
//!   lleva un invisible y no es un error).

use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

/// Un carácter que no se ve, o que cambia cómo se ven los demás.
pub fn es_invisible(c: char) -> bool {
    matches!(c,
        '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
        | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
        | '\u{2060}'..='\u{206F}' | '\u{3164}' | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF9}'..='\u{FFFB}'
        | '\u{E0000}'..='\u{E0FFF}')
}

/// Sin caracteres de control ni invisibles; los saltos de línea, si se admiten.
pub fn es_legible(texto: &str, con_saltos: bool) -> bool {
    !texto.chars().any(|c| (c.is_control() && !(con_saltos && c == '\n')) || es_invisible(c))
}

/// El texto sin caracteres invisibles y con saltos de línea `\n`.
pub fn sin_invisibles(texto: &str) -> String {
    texto.replace("\r\n", "\n").chars().filter(|c| !es_invisible(*c)).collect()
}

/// En minúsculas, sin acentos y con las letras de compatibilidad (ancho
/// completo, negritas matemáticas) como las normales: para buscar palabras, nunca
/// para guardar.
pub fn plegar(texto: &str) -> String {
    texto.nfkd().filter(|c| !is_combining_mark(*c)).flat_map(char::to_lowercase).collect()
}

/// Una nota del personal que el cliente va a leer: recortada, de `min` a `max`
/// caracteres, legible y en letras latinas. El error dice qué falla.
pub fn nota_para_cliente(que: &str, valor: &str, min: usize, max: usize) -> Result<String, String> {
    let nota = valor.replace("\r\n", "\n").trim().nfc().collect::<String>();
    if !(min..=max).contains(&nota.chars().count()) {
        return Err(format!("{que} lleva de {min} a {max} caracteres"));
    }
    if !es_legible(&nota, true) {
        return Err(format!("{que} no admite caracteres de control ni invisibles"));
    }
    // Hasta el latín extendido-B; lo de compatibilidad ya va plegado.
    if nota.nfkd().any(|c| c.is_alphabetic() && !is_combining_mark(c) && c > '\u{024F}') {
        return Err(format!("{que} solo admite letras latinas"));
    }
    Ok(nota)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn los_invisibles_no_son_de_control_y_se_detectan() {
        for c in ['\u{200B}', '\u{200D}', '\u{202E}', '\u{2066}', '\u{FEFF}', '\u{00AD}', '\u{E0041}'] {
            assert!(!c.is_control(), "{c:?}");
            assert!(es_invisible(c) && !es_legible(&format!("aler{c}ta"), true), "{c:?}");
        }
        for c in ['a', 'ñ', 'é', '$', '—', '\u{FE0F}', '👍', ' '] {
            assert!(!es_invisible(c), "{c:?}");
        }
        assert!(es_legible("dos\nrenglones", true) && !es_legible("dos\nrenglones", false));
        assert!(!es_legible("campana\u{7}", true));
    }

    #[test]
    fn el_texto_del_cliente_se_limpia() {
        assert_eq!(sin_invisibles("no\u{200B} llegó\r\nayer\u{202E}"), "no llegó\nayer");
    }

    #[test]
    fn la_nota_del_personal_se_rechaza_no_se_arregla() {
        let nota = |v: &str| nota_para_cliente("la nota", v, 10, 500);
        assert_eq!(
            nota("  El banco confirmó el abono.\r\nGracias. ").unwrap(),
            "El banco confirmó el abono.\nGracias."
        );
        // La «é» descompuesta se guarda compuesta.
        assert_eq!(nota("confirmo\u{301} el abono").unwrap(), "confirmó el abono");
        assert!(nota("corta").is_err() && nota(&"a".repeat(501)).is_err());
        for mala in [
            "una aler\u{200B}ta en su cuenta",
            "texto al rev\u{202E}és",
            "una \u{430}lerta en su cuenta",
            "a\u{0}bcdefghijk",
        ] {
            assert!(nota(mala).is_err(), "{mala:?}");
        }
    }

    #[test]
    fn plegar_descubre_las_formas_disfrazadas() {
        assert_eq!(plegar("ＡＬＥＲＴＡ"), "alerta");
        assert_eq!(plegar("álértá"), "alerta");
        assert_eq!(plegar("𝐚𝐥𝐞𝐫𝐭𝐚"), "alerta");
        assert_eq!(plegar("Revisión"), "revision");
    }
}
