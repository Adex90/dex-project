//! La atestación `packed` con certificados (WebAuthn §8.2, riesgos 2 y 47): quién
//! hizo el autenticador. Solo la usa el personal, que registra llaves únicamente de
//! los modelos de `kyc.autenticadores_permitidos` (0040).
//!
//! La cadena se verifica con `rustls-webpki` (la misma biblioteca que verifica TLS)
//! contra las raíces de `WEBAUTHN_RAICES_ATESTACION_FILE`: un archivo PEM con las que
//! publican los fabricantes. El archivo no autoriza nada por sí solo: la base de datos
//! dice qué modelo (AAGUID) vale y con qué raíz (su SHA-256). Sin archivo o sin
//! modelos, el personal no registra llaves y sigue con su TOTP.

use rustls::pki_types::{pem::PemObject, CertificateDer, SignatureVerificationAlgorithm, UnixTime};
use sha2::{Digest, Sha256};
use webpki::{anchor_from_trusted_cert, ring as algoritmos, EndEntityCert, KeyUsage};

use super::{
    cbor::Valor,
    webauthn::{ErrorWebauthn, ALG_EDDSA, ALG_ES256, ALG_RS256},
};

/// Los algoritmos con que un fabricante firma sus certificados.
const FIRMAS: &[&dyn SignatureVerificationAlgorithm] = &[
    algoritmos::ECDSA_P256_SHA256,
    algoritmos::ECDSA_P256_SHA384,
    algoritmos::ECDSA_P384_SHA256,
    algoritmos::ECDSA_P384_SHA384,
    algoritmos::ED25519,
    algoritmos::RSA_PKCS1_2048_8192_SHA256,
    algoritmos::RSA_PKCS1_2048_8192_SHA384,
    algoritmos::RSA_PKCS1_2048_8192_SHA512,
];
const MAX_CERTIFICADOS: usize = 4;
const MAX_CERTIFICADO: usize = 8 * 1024;
/// id-fido-gen-ce-aaguid (1.3.6.1.4.1.45724.1.1.4), en DER.
const OID_AAGUID: &[u8] = &[0x2b, 0x06, 0x01, 0x04, 0x01, 0x82, 0xe5, 0x1c, 0x01, 0x01, 0x04];
/// organizationalUnitName (2.5.4.11).
const OID_OU: &[u8] = &[0x55, 0x04, 0x0b];
/// Lo que la especificación pide en el OU de un certificado de atestación.
const OU_ATESTACION: &[u8] = b"Authenticator Attestation";

/// Un certificado raíz de un fabricante.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Raiz {
    der: Vec<u8>,
    /// Con qué se compara `kyc.autenticadores_permitidos.raiz_sha256`.
    pub sha256: [u8; 32],
}

/// Las raíces de un archivo PEM; un certificado ilegible detiene el arranque.
pub fn leer_raices(pem: &[u8]) -> anyhow::Result<Vec<Raiz>> {
    let mut raices = Vec::new();
    for certificado in CertificateDer::pem_slice_iter(pem) {
        let certificado = certificado.map_err(|e| anyhow::anyhow!("un certificado no es PEM: {e}"))?;
        anchor_from_trusted_cert(&certificado).map_err(|e| anyhow::anyhow!("un certificado no es X.509: {e}"))?;
        let sha256 = Sha256::digest(&certificado).into();
        raices.push(Raiz { der: certificado.to_vec(), sha256 });
    }
    anyhow::ensure!(!raices.is_empty(), "no tiene ningún certificado");
    Ok(raices)
}

const fn error(que: &'static str) -> ErrorWebauthn {
    ErrorWebauthn::Atestacion(que)
}

/// Verifica la declaración y devuelve el SHA-256 de la raíz que la respalda: la
/// cadena, la firma del autenticador y que el certificado sea de atestación y de ese
/// modelo (`aaguid`).
pub(super) fn verificar_x5c(
    declaracion: &Valor,
    aaguid: &[u8; 16],
    firmados: &[u8],
    hash: &[u8; 32],
    raices: &[Raiz],
    ahora: UnixTime,
) -> Result<[u8; 32], ErrorWebauthn> {
    let certificados: Vec<CertificateDer<'_>> = declaracion
        .campo("x5c")
        .and_then(Valor::como_arreglo)
        .filter(|c| (1..=MAX_CERTIFICADOS).contains(&c.len()))
        .and_then(|c| c.iter().map(|v| v.como_bytes().filter(|b| b.len() <= MAX_CERTIFICADO)).collect())
        .map(|c: Vec<&[u8]>| c.into_iter().map(CertificateDer::from).collect())
        .ok_or(error("sin certificados del fabricante"))?;
    let (hoja, intermedios) = (&certificados[0], &certificados[1..]);
    let certificado = EndEntityCert::try_from(hoja).map_err(|_| error("certificado ilegible"))?;

    let raiz = raices
        .iter()
        .find(|r| {
            let der = CertificateDer::from(&r.der[..]);
            anchor_from_trusted_cert(&der).is_ok_and(|ancla| {
                certificado
                    .verify_for_usage(FIRMAS, &[ancla], intermedios, ahora, KeyUsage::client_auth(), None, None)
                    .is_ok()
            })
        })
        .ok_or(error("la cadena no llega a una raíz conocida"))?;

    let algoritmo: &dyn SignatureVerificationAlgorithm =
        match declaracion.campo("alg").and_then(Valor::como_entero).and_then(|a| i64::try_from(a).ok()) {
            Some(ALG_ES256) => algoritmos::ECDSA_P256_SHA256,
            Some(ALG_RS256) => algoritmos::RSA_PKCS1_2048_8192_SHA256,
            Some(ALG_EDDSA) => algoritmos::ED25519,
            _ => return Err(error("algoritmo no admitido")),
        };
    let firma = declaracion.campo("sig").and_then(Valor::como_bytes).ok_or(error("sin firma"))?;
    certificado.verify_signature(algoritmo, &[firmados, hash].concat(), firma).map_err(|_| error("firma inválida"))?;

    // §8.2.1: es un certificado de atestación y, si dice el modelo, es este.
    if !dice_ser_de_atestacion(certificado.subject()) {
        return Err(error("el certificado no es de atestación"));
    }
    match modelo(hoja) {
        Ok(None) => {}
        Ok(Some(m)) if m == aaguid => {}
        _ => return Err(error("el certificado es de otro modelo")),
    }
    Ok(raiz.sha256)
}

// -----------------------------------------------------------------------------
// Lo justo de DER: webpki ya leyó y verificó el certificado, y no entrega estos campos
// -----------------------------------------------------------------------------

/// Un elemento: su etiqueta, su contenido y lo que sigue.
fn elemento(datos: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&etiqueta, resto) = datos.split_first()?;
    let (&corto, resto) = resto.split_first()?;
    let (largo, resto) = if corto < 0x80 {
        (usize::from(corto), resto)
    } else {
        let n = usize::from(corto & 0x7f);
        if !(1..=3).contains(&n) || resto.len() < n {
            return None;
        }
        (resto[..n].iter().fold(0usize, |l, &b| (l << 8) | usize::from(b)), &resto[n..])
    };
    (resto.len() >= largo).then(|| (etiqueta, &resto[..largo], &resto[largo..]))
}

/// Los elementos de un contenido, en orden; se detiene en uno ilegible.
fn elementos(mut datos: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    std::iter::from_fn(move || {
        let (etiqueta, contenido, resto) = elemento(datos)?;
        datos = resto;
        Some((etiqueta, contenido))
    })
}

/// ¿El sujeto (el contenido de su SEQUENCE) tiene el OU de la especificación?
fn dice_ser_de_atestacion(sujeto: &[u8]) -> bool {
    elementos(sujeto).flat_map(|(_, conjunto)| elementos(conjunto)).any(|(_, atributo)| {
        let mut partes = elementos(atributo);
        partes.next() == Some((0x06, OID_OU)) && partes.next().is_some_and(|(_, valor)| valor == OU_ATESTACION)
    })
}

/// El AAGUID que declara el certificado, si trae la extensión.
fn modelo(certificado: &[u8]) -> Result<Option<&[u8]>, ()> {
    let (_, cuerpo, _) = elemento(certificado).ok_or(())?;
    let (_, tbs, _) = elemento(cuerpo).ok_or(())?;
    let Some((_, envoltura)) = elementos(tbs).find(|(etiqueta, _)| *etiqueta == 0xa3) else { return Ok(None) };
    let (_, extensiones, _) = elemento(envoltura).ok_or(())?;
    let Some((_, extension)) = elementos(extensiones).find(|(_, e)| elementos(e).next() == Some((0x06, OID_AAGUID)))
    else {
        return Ok(None);
    };
    // OID, (crítica) y OCTET STRING que envuelve otro de 16 bytes. La especificación prohíbe que sea crítica.
    let (_, valor) = elementos(extension).last().ok_or(())?;
    match elemento(valor) {
        Some((0x04, aaguid, [])) if aaguid.len() == 16 => Ok(Some(aaguid)),
        _ => Err(()),
    }
}

/// Un fabricante de mentira: también lo usan las pruebas de integración.
#[cfg(test)]
#[path = "../../tests/comun/fabricante.rs"]
mod fabricante;

#[cfg(test)]
mod pruebas {
    use super::*;

    use super::fabricante::{firmar, llave, Fabricante};
    use ring::signature::EcdsaKeyPair;

    const MODELO: [u8; 16] = [7; 16];

    fn declarar(certificados: Vec<Vec<u8>>, llave: &EcdsaKeyPair, firmado: &[u8]) -> Valor {
        Valor::Mapa(vec![
            (Valor::Texto("alg".into()), Valor::Entero(-7)),
            (Valor::Texto("sig".into()), Valor::Bytes(firmar(llave, firmado))),
            (Valor::Texto("x5c".into()), Valor::Arreglo(certificados.into_iter().map(Valor::Bytes).collect())),
        ])
    }

    fn verificar(d: &Valor, f: &Fabricante) -> Result<[u8; 32], ErrorWebauthn> {
        let raices = leer_raices(f.pem().as_bytes()).unwrap();
        verificar_x5c(d, &MODELO, b"datos", &[9; 32], &raices, UnixTime::now())
    }

    #[test]
    fn una_cadena_del_fabricante_vale_y_dice_con_que_raiz() {
        let (f, l) = (Fabricante::nuevo(), llave());
        let firmado = [&b"datos"[..], &[9; 32]].concat();
        for aaguid in [Some(MODELO), None] {
            let hoja = f.atestar(&l, "Authenticator Attestation", aaguid);
            assert_eq!(verificar(&declarar(vec![hoja], &l, &firmado), &f).unwrap(), f.sha256());
        }
        assert_eq!(leer_raices(f.pem().as_bytes()).unwrap()[0].sha256, f.sha256());
        assert!(leer_raices(b"nada").is_err());
    }

    #[test]
    fn lo_que_no_es_del_fabricante_o_del_modelo_se_rechaza() {
        let (f, otro, l) = (Fabricante::nuevo(), Fabricante::nuevo(), llave());
        let firmado = [&b"datos"[..], &[9; 32]].concat();
        let ou = "Authenticator Attestation";
        let rechazo = |d: Valor| match verificar(&d, &f).unwrap_err() {
            ErrorWebauthn::Atestacion(que) => que,
            e => panic!("{e}"),
        };
        let bueno = f.atestar(&l, ou, Some(MODELO));
        assert_eq!(
            rechazo(declarar(vec![otro.atestar(&l, ou, Some(MODELO))], &l, &firmado)),
            "la cadena no llega a una raíz conocida"
        );
        assert_eq!(rechazo(declarar(vec![bueno.clone()], &llave(), &firmado)), "firma inválida");
        assert_eq!(rechazo(declarar(vec![bueno.clone()], &l, b"otros datos")), "firma inválida");
        assert_eq!(
            rechazo(declarar(vec![f.atestar(&l, ou, Some([8; 16]))], &l, &firmado)),
            "el certificado es de otro modelo"
        );
        assert_eq!(
            rechazo(declarar(vec![f.atestar(&l, "Otro", Some(MODELO))], &l, &firmado)),
            "el certificado no es de atestación"
        );
        assert_eq!(rechazo(declarar(vec![], &l, &firmado)), "sin certificados del fabricante");
        assert_eq!(rechazo(declarar(vec![bueno; 5], &l, &firmado)), "sin certificados del fabricante");
        assert_eq!(rechazo(declarar(vec![vec![0x30, 0x82]], &l, &firmado)), "certificado ilegible");
    }
}
