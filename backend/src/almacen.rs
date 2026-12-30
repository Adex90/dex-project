//! Almacén de objetos para los documentos de las empresas (riesgo 68): la
//! escritura, el poder y las identificaciones, que hoy son referencias escritas
//! a mano. **Todavía no lo usa ninguna ruta**: es la frontera y sus
//! validaciones. Por omisión, [`Apagado`], que responde 503.
//!
//! - **Lo que entra.** PDF, JPEG o PNG, de hasta [`MAX_DOCUMENTO`], cuyo
//!   contenido empieza como dice su tipo y cuyo SHA-256 es el que declaró quien
//!   lo sube: así una subida cortada o cambiada en el camino no se guarda.
//! - **La clave** la forma el servidor (`kyb/<cliente>/<sha256>`), nunca quien
//!   sube: no lleva nombres ni datos de nadie, y el mismo documento no se
//!   duplica.
//! - **Lo que falta** (a propósito): el adaptador de S3 (el depósito y su
//!   permiso están en `terraform/documents.tf`), el antivirus, dónde queda la
//!   referencia (necesita una migración) y cuánto se conserva (riesgo 26, por
//!   decidir): por eso no hay forma de borrar.

use std::{future::Future, pin::Pin};

use axum::http::StatusCode;
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::{ledger::hash::sha256_hex, AppError, AppResult};

/// 10 MiB.
pub const MAX_DOCUMENTO: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TipoDocumento {
    Pdf,
    Jpeg,
    Png,
}

impl TipoDocumento {
    pub fn desde_mime(mime: &str) -> Option<Self> {
        match mime {
            "application/pdf" => Some(Self::Pdf),
            "image/jpeg" => Some(Self::Jpeg),
            "image/png" => Some(Self::Png),
            _ => None,
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            Self::Pdf => "application/pdf",
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
        }
    }

    /// Los primeros bytes de un archivo de este tipo.
    fn firma(self) -> &'static [u8] {
        match self {
            Self::Pdf => b"%PDF-",
            Self::Jpeg => b"\xFF\xD8\xFF",
            Self::Png => b"\x89PNG\r\n\x1a\n",
        }
    }
}

/// Un documento que ya pasó las validaciones: no se construye de otra forma.
#[derive(Clone, PartialEq, Eq)]
pub struct Documento {
    tipo: TipoDocumento,
    sha256: String,
    bytes: Vec<u8>,
}

impl std::fmt::Debug for Documento {
    /// Nunca el contenido.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Documento({}, {} bytes, {})", self.tipo.mime(), self.bytes.len(), self.sha256)
    }
}

impl Documento {
    pub fn nuevo(mime: &str, sha256: &str, bytes: Vec<u8>) -> AppResult<Self> {
        let tipo = TipoDocumento::desde_mime(mime)
            .ok_or_else(|| AppError::validacion("el documento debe ser PDF, JPEG o PNG"))?;
        if bytes.is_empty() || bytes.len() > MAX_DOCUMENTO {
            return Err(AppError::validacion("el documento debe pesar de 1 byte a 10 MB"));
        }
        if !bytes.starts_with(tipo.firma()) {
            return Err(AppError::validacion("el contenido del documento no es del tipo que dice"));
        }
        let calculado = sha256_hex(&bytes);
        if !bool::from(calculado.as_bytes().ct_eq(sha256.as_bytes())) {
            return Err(AppError::validacion("el SHA-256 no corresponde al documento: vuelve a subirlo"));
        }
        Ok(Self { tipo, sha256: calculado, bytes })
    }

    pub fn tipo(&self) -> TipoDocumento {
        self.tipo
    }

    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Dónde va el documento de ese cliente.
    pub fn clave(&self, cliente_id: Uuid) -> String {
        clave(cliente_id, &self.sha256)
    }
}

fn clave(cliente_id: Uuid, sha256: &str) -> String {
    format!("kyb/{cliente_id}/{sha256}")
}

pub type Futuro<'a, T> = Pin<Box<dyn Future<Output = AppResult<T>> + Send + 'a>>;

/// Dónde se guardan. Lo que debe cumplir un adaptador: cifrar en reposo, no
/// publicar nada, y devolver un documento solo si pasa otra vez por
/// [`Documento::nuevo`] (lo que se lee es lo que se guardó).
pub trait AlmacenObjetos: Send + Sync {
    /// Guarda el documento y devuelve su clave. Repetirlo no cambia nada.
    fn guardar<'a>(&'a self, cliente_id: Uuid, documento: &'a Documento) -> Futuro<'a, String>;
    /// El documento de ese cliente con ese hash: nunca el de otro.
    fn leer<'a>(&'a self, cliente_id: Uuid, tipo: TipoDocumento, sha256: &'a str) -> Futuro<'a, Documento>;
}

/// El almacén por omisión: no hay.
pub struct Apagado;

fn sin_almacen<T>() -> AppResult<T> {
    Err(AppError::peticion(
        StatusCode::SERVICE_UNAVAILABLE,
        "DOCUMENTOS_NO_DISPONIBLES",
        "la carga de documentos no está disponible",
    ))
}

impl AlmacenObjetos for Apagado {
    fn guardar<'a>(&'a self, _: Uuid, _: &'a Documento) -> Futuro<'a, String> {
        Box::pin(std::future::ready(sin_almacen()))
    }

    fn leer<'a>(&'a self, _: Uuid, _: TipoDocumento, _: &'a str) -> Futuro<'a, Documento> {
        Box::pin(std::future::ready(sin_almacen()))
    }
}

#[cfg(test)]
mod pruebas {
    use std::{collections::HashMap, sync::Mutex};

    use super::*;

    const PDF: &[u8] = b"%PDF-1.7\n...";

    /// El adaptador más simple que cumple el trait.
    #[derive(Default)]
    struct EnMemoria(Mutex<HashMap<String, Vec<u8>>>);

    impl AlmacenObjetos for EnMemoria {
        fn guardar<'a>(&'a self, cliente_id: Uuid, d: &'a Documento) -> Futuro<'a, String> {
            Box::pin(async move {
                let clave = d.clave(cliente_id);
                self.0.lock().unwrap().insert(clave.clone(), d.bytes().to_vec());
                Ok(clave)
            })
        }

        fn leer<'a>(&'a self, cliente_id: Uuid, tipo: TipoDocumento, sha256: &'a str) -> Futuro<'a, Documento> {
            Box::pin(async move {
                let bytes = self.0.lock().unwrap().get(&clave(cliente_id, sha256)).cloned();
                let bytes = bytes.ok_or_else(|| AppError::no_encontrado("documento no encontrado"))?;
                Documento::nuevo(tipo.mime(), sha256, bytes)
            })
        }
    }

    #[test]
    fn solo_entra_lo_que_es_lo_que_dice_ser() {
        let hash = sha256_hex(PDF);
        assert!(Documento::nuevo("application/pdf", &hash, PDF.to_vec()).is_ok());
        for (mime, hash, bytes) in [
            ("text/html", hash.as_str(), PDF.to_vec()),
            ("image/png", hash.as_str(), PDF.to_vec()),
            ("application/pdf", &sha256_hex(b"otro"), PDF.to_vec()),
            ("application/pdf", "", PDF.to_vec()),
            ("application/pdf", &sha256_hex(b""), Vec::new()),
        ] {
            assert!(Documento::nuevo(mime, hash, bytes).is_err(), "{mime} {hash}");
        }
        let mut grande = PDF.to_vec();
        grande.resize(MAX_DOCUMENTO, b' ');
        assert!(Documento::nuevo("application/pdf", &sha256_hex(&grande), grande.clone()).is_ok());
        grande.push(b' ');
        assert!(Documento::nuevo("application/pdf", &sha256_hex(&grande), grande).is_err());
    }

    #[tokio::test]
    async fn se_guarda_por_cliente_y_se_revisa_al_leer() {
        let almacen = EnMemoria::default();
        let (ana, beto) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let d = Documento::nuevo("application/pdf", &sha256_hex(PDF), PDF.to_vec()).unwrap();
        let clave = almacen.guardar(ana, &d).await.unwrap();
        assert_eq!(clave, format!("kyb/{ana}/{}", d.sha256()));
        assert_eq!(almacen.leer(ana, TipoDocumento::Pdf, d.sha256()).await.unwrap(), d);
        assert!(almacen.leer(beto, TipoDocumento::Pdf, d.sha256()).await.is_err(), "el de otro cliente");
        almacen.0.lock().unwrap().insert(clave, b"%PDF-1.7 cambiado".to_vec());
        assert!(almacen.leer(ana, TipoDocumento::Pdf, d.sha256()).await.is_err(), "cambiado en reposo");
        assert!(!format!("{d:?}").contains("1.7"), "el contenido no se imprime");
    }

    #[tokio::test]
    async fn por_omision_no_hay_almacen() {
        let d = Documento::nuevo("application/pdf", &sha256_hex(PDF), PDF.to_vec()).unwrap();
        assert_eq!(Apagado.guardar(Uuid::nil(), &d).await.unwrap_err().codigo(), "DOCUMENTOS_NO_DISPONIBLES");
        assert!(Apagado.leer(Uuid::nil(), TipoDocumento::Pdf, d.sha256()).await.is_err());
    }
}
