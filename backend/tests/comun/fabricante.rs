//! Un fabricante de autenticadores de mentira: una raíz y certificados de atestación
//! (WebAuthn §8.2.1) armados a mano, con claves nuevas en cada prueba. Lo incluyen las
//! pruebas de `src/auth/atestacion.rs` y las de `tests/llaves.rs`.

#![allow(dead_code)]

use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};

use sha2::{Digest, Sha256};

const OID_AAGUID: &[u8] = &[0x2b, 0x06, 0x01, 0x04, 0x01, 0x82, 0xe5, 0x1c, 0x01, 0x01, 0x04];
const OID_OU: &[u8] = &[0x55, 0x04, 0x0b];

fn tlv(etiqueta: u8, contenido: &[u8]) -> Vec<u8> {
    let mut s = vec![etiqueta];
    match contenido.len() {
        n @ 0..=0x7f => s.push(n as u8),
        n @ 0x80..=0xff => s.extend([0x81, n as u8]),
        n => s.extend([0x82, (n >> 8) as u8, n as u8]),
    }
    s.extend(contenido);
    s
}

fn seq(partes: &[Vec<u8>]) -> Vec<u8> {
    tlv(0x30, &partes.concat())
}

fn nombre(cn: &str, ou: &str) -> Vec<u8> {
    let atributo = |oid: &[u8], v: &str| tlv(0x31, &seq(&[tlv(0x06, oid), tlv(0x0c, v.as_bytes())]));
    seq(&[atributo(OID_OU, ou), atributo(&[0x55, 0x04, 0x03], cn)])
}

pub fn llave() -> EcdsaKeyPair {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
    EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).unwrap()
}

pub fn firmar(llave: &EcdsaKeyPair, mensaje: &[u8]) -> Vec<u8> {
    llave.sign(&SystemRandom::new(), mensaje).unwrap().as_ref().to_vec()
}

pub struct Fabricante {
    llave: EcdsaKeyPair,
    raiz: Vec<u8>,
}

const ES256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];

fn certificado(
    sujeto: Vec<u8>,
    de: &EcdsaKeyPair,
    firma: &EcdsaKeyPair,
    ca: bool,
    ou_emisor: &str,
    aaguid: Option<[u8; 16]>,
) -> Vec<u8> {
    let algoritmo = seq(&[tlv(0x06, ES256)]);
    let mut punto = vec![0u8];
    punto.extend(de.public_key().as_ref());
    let llave = seq(&[
        seq(&[
            tlv(0x06, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]),
            tlv(0x06, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]),
        ]),
        tlv(0x03, &punto),
    ]);
    let restricciones = if ca { seq(&[tlv(0x01, &[0xff])]) } else { seq(&[]) };
    let mut extensiones = vec![seq(&[tlv(0x06, &[0x55, 0x1d, 0x13]), tlv(0x01, &[0xff]), tlv(0x04, &restricciones)])];
    if let Some(a) = aaguid {
        extensiones.push(seq(&[tlv(0x06, OID_AAGUID), tlv(0x04, &tlv(0x04, &a))]));
    }
    let tbs = seq(&[
        tlv(0xa0, &tlv(0x02, &[2])),
        tlv(0x02, &[if ca { 1 } else { 2 }]),
        algoritmo.clone(),
        nombre("Raiz de prueba", ou_emisor),
        seq(&[tlv(0x17, b"200101000000Z"), tlv(0x17, b"491231235959Z")]),
        sujeto,
        llave,
        tlv(0xa3, &seq(&extensiones)),
    ]);
    let mut bits = vec![0u8];
    bits.extend(firmar(firma, &tbs));
    seq(&[tbs, algoritmo, tlv(0x03, &bits)])
}

impl Fabricante {
    pub fn nuevo() -> Self {
        let llave = llave();
        let raiz = certificado(nombre("Raiz de prueba", "Raiz"), &llave, &llave, true, "Raiz", None);
        Self { llave, raiz }
    }

    /// El de su certificado raíz, como en `kyc.autenticadores_permitidos`.
    pub fn sha256(&self) -> [u8; 32] {
        Sha256::digest(&self.raiz).into()
    }

    pub fn atestar(&self, de: &EcdsaKeyPair, ou: &str, aaguid: Option<[u8; 16]>) -> Vec<u8> {
        certificado(nombre("Modelo de prueba", ou), de, &self.llave, false, "Raiz", aaguid)
    }

    pub fn pem(&self) -> String {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&self.raiz);
        format!("-----BEGIN CERTIFICATE-----\n{b64}\n-----END CERTIFICATE-----\n")
    }
}
