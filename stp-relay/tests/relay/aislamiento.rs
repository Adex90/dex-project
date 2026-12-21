//! El relay no puede tocar la base de datos: ni el código, ni las dependencias.

use std::{collections::BTreeSet, fs, path::Path};

const DEL_RELAY: &str = include_str!("../../Cargo.lock");
const DEL_BACKEND: &str = include_str!("../../../backend/Cargo.lock");

/// Los nombres de los paquetes de un `Cargo.lock`.
fn paquetes(lock: &str) -> BTreeSet<&str> {
    lock.lines().filter_map(|l| l.strip_prefix("name = \"")?.strip_suffix('"')).collect()
}

#[test]
fn ninguna_dependencia_habla_con_una_base_de_datos() {
    let relay = paquetes(DEL_RELAY);
    for prohibida in [
        "sqlx",
        "postgres",
        "tokio-postgres",
        "diesel",
        "sea-orm",
        "rusqlite",
        "libsqlite3-sys",
        "mysql",
        "redis",
        "mongodb",
        "synthetic-capital-backend",
    ] {
        let encontrada = relay.iter().find(|p| p.starts_with(prohibida));
        assert_eq!(encontrada, None, "{prohibida} no puede entrar al relay");
    }
    // Un solo proveedor criptográfico, y nunca el crate `rsa` (RUSTSEC-2023-0071).
    for prohibida in ["openssl-sys", "aws-lc-sys", "rsa"] {
        assert!(!relay.contains(prohibida), "{prohibida}");
    }
}

/// Cada dependencia ya estaba aprobada y auditada en el backend. Se comparan
/// los nombres: las versiones de los dos se actualizan por separado.
#[test]
fn todas_las_dependencias_ya_estaban_en_el_backend() {
    let backend = paquetes(DEL_BACKEND);
    let nuevas: Vec<&str> = paquetes(DEL_RELAY)
        .into_iter()
        .filter(|p| *p != "synthetic-capital-stp-relay" && !backend.contains(p))
        .collect();
    assert!(nuevas.is_empty(), "dependencias que el backend no tiene: {nuevas:?}");
}

/// Los archivos de `src/`.
fn fuentes() -> Vec<(String, String)> {
    let directorio = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let fuentes: Vec<_> = fs::read_dir(directorio)
        .unwrap()
        .map(|e| e.unwrap().path())
        .map(|p| (p.file_name().unwrap().to_string_lossy().into_owned(), fs::read_to_string(p).unwrap()))
        .collect();
    assert!(fuentes.len() >= 9);
    fuentes
}

#[test]
fn el_codigo_no_usa_punto_flotante_ni_credenciales_de_la_base() {
    for (archivo, texto) in fuentes() {
        // Los comentarios explican por qué no: solo cuenta el código.
        let codigo: String =
            texto.lines().filter(|l| !l.trim_start().starts_with("//")).flat_map(|l| [l, "\n"]).collect();
        for prohibido in ["f64", "f32", "DATABASE_URL", "PGPASSWORD", "5432", "serde_json::Value", "println!(\"{:?}"] {
            assert!(!codigo.contains(prohibido), "{prohibido} en src/{archivo}");
        }
    }
}
