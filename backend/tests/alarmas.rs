//! Las alarmas de `terraform/alarms.tf` cuentan frases de la bitácora. Si
//! alguien cambia un mensaje, la alarma se queda muda sin que nada falle: aquí
//! falla. Y lo que se escribe en la bitácora no lleva datos personales.

use std::{fs, path::Path};

fn fuentes(dir: &Path, extension: &str, salida: &mut String) {
    for entrada in fs::read_dir(dir).unwrap() {
        let ruta = entrada.unwrap().path();
        if ruta.is_dir() {
            fuentes(&ruta, extension, salida);
        } else if ruta.extension().is_some_and(|e| e == extension) {
            salida.push_str(&fs::read_to_string(&ruta).unwrap());
        }
    }
}

fn codigo() -> String {
    let raiz = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut todo = String::new();
    fuentes(&raiz.join("src"), "rs", &mut todo);
    fuentes(&raiz.join("../migrations"), "sql", &mut todo);
    todo
}

#[test]
fn cada_frase_de_las_alarmas_sigue_en_el_codigo() {
    let raiz = Path::new(env!("CARGO_MANIFEST_DIR"));
    let terraform = fs::read_to_string(raiz.join("../terraform/alarms.tf")).unwrap();
    let codigo = codigo();
    let mut frases = 0;
    for linea in terraform.lines().filter(|l| l.trim_start().starts_with("phrases ")) {
        // phrases = ["una", "otra"]
        for frase in linea.split('"').skip(1).step_by(2) {
            assert!(codigo.contains(frase), "la alarma espera «{frase}», que ya no está en el código");
            frases += 1;
        }
    }
    assert!(frases >= 12, "la prueba ya no lee el archivo: {frases} frases");
}

/// Los campos de `tracing` con nombres de datos personales. Las bitácoras van
/// con ids, claves de rastreo y códigos; nunca con quién es el cliente.
#[test]
fn la_bitacora_no_lleva_datos_personales() {
    let codigo = codigo();
    let mut llamadas = 0;
    for macro_ in ["tracing::info!(", "tracing::warn!(", "tracing::error!(", "tracing::debug!("] {
        for (inicio, _) in codigo.match_indices(macro_) {
            let argumentos: String = codigo[inicio..].chars().take(400).collect();
            let argumentos = argumentos.split_once(");").map_or(argumentos.as_str(), |(a, _)| a);
            llamadas += 1;
            for campo in ["email", "nombre", "rfc", "curp", "clabe", "telefono", "password", "token"] {
                for forma in [format!("%{campo},"), format!("?{campo},"), format!("{campo} ="), format!(" {campo},")] {
                    assert!(!argumentos.contains(&forma), "«{forma}» en la bitácora: {argumentos}");
                }
            }
        }
    }
    assert!(llamadas > 100, "la prueba ya no lee el fuente: {llamadas}");
}
