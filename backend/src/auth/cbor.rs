//! Lector CBOR (RFC 8949) mínimo y estricto para WebAuthn: el objeto de
//! atestación, la clave pública COSE y las extensiones de los datos del
//! autenticador ([`super::webauthn`]).
//!
//! Solo lo que esos formatos usan: enteros, cadenas de bytes y de texto,
//! arreglos, mapas, booleanos y nulo, todos de largo definido. Se rechazan las
//! etiquetas, los números de punto flotante, los demás valores simples, los
//! largos indefinidos o reservados, las llaves repetidas en un mapa, más de
//! [`PROFUNDIDAD_MAXIMA`] niveles de anidamiento, más de [`ELEMENTOS_MAXIMOS`]
//! valores y cualquier largo que no quepa en lo que queda de la entrada (así
//! nada reserva memoria por un largo que la entrada no trae).

/// Un valor CBOR ya leído.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Valor {
    /// De -2^64 a 2^64 - 1.
    Entero(i128),
    Bytes(Vec<u8>),
    Texto(String),
    Arreglo(Vec<Valor>),
    /// En el orden en que llegaron, sin llaves repetidas.
    Mapa(Vec<(Valor, Valor)>),
    Booleano(bool),
    Nulo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ErrorCbor {
    #[error("la entrada terminó antes de tiempo")]
    Truncado,
    #[error("tipo no admitido (etiqueta, punto flotante u otro valor simple)")]
    NoAdmitido,
    #[error("largo indefinido o reservado")]
    LargoInvalido,
    #[error("anidamiento excesivo")]
    Profundo,
    #[error("demasiados valores")]
    Demasiados,
    #[error("texto que no es UTF-8")]
    TextoInvalido,
    #[error("llave repetida en un mapa")]
    LlaveRepetida,
    #[error("sobran bytes después del valor")]
    Sobrante,
}

/// Niveles de anidamiento: el objeto de atestación más hondo (mapa, `attStmt`,
/// `x5c`, certificado) tiene cuatro.
pub const PROFUNDIDAD_MAXIMA: usize = 8;
/// Valores por lectura: una clave COSE tiene 10; un objeto de atestación con
/// su cadena de certificados, unas decenas.
pub const ELEMENTOS_MAXIMOS: usize = 1024;

impl Valor {
    pub fn como_entero(&self) -> Option<i128> {
        match self {
            Self::Entero(n) => Some(*n),
            _ => None,
        }
    }

    pub fn como_bytes(&self) -> Option<&[u8]> {
        match self {
            Self::Bytes(b) => Some(b),
            _ => None,
        }
    }

    pub fn como_texto(&self) -> Option<&str> {
        match self {
            Self::Texto(t) => Some(t),
            _ => None,
        }
    }

    pub fn como_arreglo(&self) -> Option<&[Valor]> {
        match self {
            Self::Arreglo(a) => Some(a),
            _ => None,
        }
    }

    pub fn como_mapa(&self) -> Option<&[(Valor, Valor)]> {
        match self {
            Self::Mapa(m) => Some(m),
            _ => None,
        }
    }

    /// El valor de la llave de texto `nombre`, si esto es un mapa que la tiene.
    pub fn campo(&self, nombre: &str) -> Option<&Valor> {
        self.como_mapa()?.iter().find(|(k, _)| k.como_texto() == Some(nombre)).map(|(_, v)| v)
    }

    /// El valor de la llave entera `n` (las de COSE), si esto es un mapa que la tiene.
    pub fn campo_entero(&self, n: i128) -> Option<&Valor> {
        self.como_mapa()?.iter().find(|(k, _)| k.como_entero() == Some(n)).map(|(_, v)| v)
    }
}

/// Lee el valor con que empieza `datos`; devuelve también cuántos bytes ocupó
/// (en los datos del autenticador, a la clave COSE le siguen las extensiones).
pub fn leer(datos: &[u8]) -> Result<(Valor, usize), ErrorCbor> {
    let mut lector = Lector { datos, pos: 0, valores: 0 };
    let valor = lector.valor(0)?;
    Ok((valor, lector.pos))
}

/// Lee un valor que ocupa exactamente `datos`.
pub fn leer_todo(datos: &[u8]) -> Result<Valor, ErrorCbor> {
    let (valor, usados) = leer(datos)?;
    if usados != datos.len() {
        return Err(ErrorCbor::Sobrante);
    }
    Ok(valor)
}

struct Lector<'a> {
    datos: &'a [u8],
    pos: usize,
    valores: usize,
}

impl<'a> Lector<'a> {
    fn restantes(&self) -> usize {
        self.datos.len() - self.pos
    }

    fn tomar(&mut self, n: usize) -> Result<&'a [u8], ErrorCbor> {
        if n > self.restantes() {
            return Err(ErrorCbor::Truncado);
        }
        let trozo = &self.datos[self.pos..self.pos + n];
        self.pos += n;
        Ok(trozo)
    }

    /// El argumento de la cabecera: en ella misma (0 a 23) o en los 1, 2, 4
    /// u 8 bytes que siguen.
    fn argumento(&mut self, info: u8) -> Result<u64, ErrorCbor> {
        let n = match info {
            0..=23 => return Ok(u64::from(info)),
            24 => 1,
            25 => 2,
            26 => 4,
            27 => 8,
            _ => return Err(ErrorCbor::LargoInvalido),
        };
        Ok(self.tomar(n)?.iter().fold(0u64, |acc, &b| (acc << 8) | u64::from(b)))
    }

    /// Un largo que cabe en lo que queda, contando `minimo` bytes por elemento.
    fn largo(&mut self, info: u8, minimo: usize) -> Result<usize, ErrorCbor> {
        let n = usize::try_from(self.argumento(info)?).map_err(|_| ErrorCbor::Truncado)?;
        if n.checked_mul(minimo).map_or(true, |bytes| bytes > self.restantes()) {
            return Err(ErrorCbor::Truncado);
        }
        Ok(n)
    }

    fn valor(&mut self, profundidad: usize) -> Result<Valor, ErrorCbor> {
        if profundidad > PROFUNDIDAD_MAXIMA {
            return Err(ErrorCbor::Profundo);
        }
        self.valores += 1;
        if self.valores > ELEMENTOS_MAXIMOS {
            return Err(ErrorCbor::Demasiados);
        }
        let cabecera = self.tomar(1)?[0];
        let (mayor, info) = (cabecera >> 5, cabecera & 0x1f);
        match mayor {
            0 => Ok(Valor::Entero(i128::from(self.argumento(info)?))),
            1 => Ok(Valor::Entero(-1 - i128::from(self.argumento(info)?))),
            2 => {
                let n = self.largo(info, 1)?;
                Ok(Valor::Bytes(self.tomar(n)?.to_vec()))
            }
            3 => {
                let n = self.largo(info, 1)?;
                let texto = std::str::from_utf8(self.tomar(n)?).map_err(|_| ErrorCbor::TextoInvalido)?;
                Ok(Valor::Texto(texto.to_owned()))
            }
            4 => {
                let n = self.largo(info, 1)?;
                let mut elementos = Vec::with_capacity(n.min(64));
                for _ in 0..n {
                    elementos.push(self.valor(profundidad + 1)?);
                }
                Ok(Valor::Arreglo(elementos))
            }
            5 => {
                let n = self.largo(info, 2)?;
                let mut pares: Vec<(Valor, Valor)> = Vec::with_capacity(n.min(64));
                for _ in 0..n {
                    let llave = self.valor(profundidad + 1)?;
                    if pares.iter().any(|(k, _)| *k == llave) {
                        return Err(ErrorCbor::LlaveRepetida);
                    }
                    let valor = self.valor(profundidad + 1)?;
                    pares.push((llave, valor));
                }
                Ok(Valor::Mapa(pares))
            }
            // Etiquetas (6) y, de los simples (7), todo salvo false, true y null.
            7 => match info {
                20 => Ok(Valor::Booleano(false)),
                21 => Ok(Valor::Booleano(true)),
                22 => Ok(Valor::Nulo),
                31 => Err(ErrorCbor::LargoInvalido),
                _ => Err(ErrorCbor::NoAdmitido),
            },
            _ => Err(ErrorCbor::NoAdmitido),
        }
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn h(texto: &str) -> Vec<u8> {
        hex::decode(texto.replace(' ', "")).unwrap()
    }

    #[test]
    fn lee_los_ejemplos_del_rfc_8949() {
        // Apéndice A.
        for (cbor, esperado) in [
            ("00", Valor::Entero(0)),
            ("17", Valor::Entero(23)),
            ("1818", Valor::Entero(24)),
            ("1903e8", Valor::Entero(1000)),
            ("1bffffffffffffffff", Valor::Entero(18_446_744_073_709_551_615)),
            ("20", Valor::Entero(-1)),
            ("3863", Valor::Entero(-100)),
            ("3bffffffffffffffff", Valor::Entero(-18_446_744_073_709_551_616)),
            ("40", Valor::Bytes(vec![])),
            ("4401020304", Valor::Bytes(vec![1, 2, 3, 4])),
            ("60", Valor::Texto(String::new())),
            ("6449455446", Valor::Texto("IETF".into())),
            ("62c3bc", Valor::Texto("\u{fc}".into())),
            ("f4", Valor::Booleano(false)),
            ("f5", Valor::Booleano(true)),
            ("f6", Valor::Nulo),
            ("83010203", Valor::Arreglo(vec![Valor::Entero(1), Valor::Entero(2), Valor::Entero(3)])),
            (
                "a201020304",
                Valor::Mapa(vec![(Valor::Entero(1), Valor::Entero(2)), (Valor::Entero(3), Valor::Entero(4))]),
            ),
        ] {
            assert_eq!(leer_todo(&h(cbor)).unwrap(), esperado, "{cbor}");
        }
    }

    #[test]
    fn una_clave_cose_y_sus_campos() {
        // {1: 2, 3: -7, -1: 1, -2: h'01', -3: h'02'}
        let v = leer_todo(&h("a5 0102 0326 2001 2141 01 2241 02")).unwrap();
        assert_eq!(v.campo_entero(1).and_then(Valor::como_entero), Some(2));
        assert_eq!(v.campo_entero(3).and_then(Valor::como_entero), Some(-7));
        assert_eq!(v.campo_entero(-2).and_then(Valor::como_bytes), Some(&[1u8][..]));
        assert_eq!(v.campo_entero(9), None);
        // {"fmt": "none"}
        let v = leer_todo(&h("a1 63666d74 646e6f6e65")).unwrap();
        assert_eq!(v.campo("fmt").and_then(Valor::como_texto), Some("none"));
    }

    #[test]
    fn dice_cuanto_ocupo_el_valor() {
        let datos = h("a1 0102 ff ff");
        let (valor, usados) = leer(&datos).unwrap();
        assert_eq!(valor, Valor::Mapa(vec![(Valor::Entero(1), Valor::Entero(2))]));
        assert_eq!(usados, 3);
        assert_eq!(leer_todo(&datos), Err(ErrorCbor::Sobrante));
    }

    #[test]
    fn rechaza_lo_que_webauthn_no_usa() {
        for (cbor, error) in [
            ("c11a514b67b0", ErrorCbor::NoAdmitido),          // etiqueta (fecha)
            ("f93c00", ErrorCbor::NoAdmitido),                // punto flotante (1.0, media precisión)
            ("fb3ff199999999999a", ErrorCbor::NoAdmitido),    // punto flotante (1.1)
            ("f7", ErrorCbor::NoAdmitido),                    // undefined
            ("f0", ErrorCbor::NoAdmitido),                    // valor simple sin asignar
            ("5f42010243030405ff", ErrorCbor::LargoInvalido), // cadena de bytes indefinida
            ("9fff", ErrorCbor::LargoInvalido),               // arreglo indefinido
            ("ff", ErrorCbor::LargoInvalido),                 // "break" suelto
            ("1c", ErrorCbor::LargoInvalido),                 // argumento reservado
            ("a2 0102 0103", ErrorCbor::LlaveRepetida),
            ("62 c328", ErrorCbor::TextoInvalido),
        ] {
            assert_eq!(leer_todo(&h(cbor)), Err(error), "{cbor}");
        }
    }

    #[test]
    fn un_largo_que_la_entrada_no_trae_no_reserva_memoria() {
        for cbor in [
            "5bffffffffffffffff", // 2^64 - 1 bytes
            "5a00010000",         // 65 536 bytes en una entrada de 5
            "9bffffffffffffffff", // un arreglo de 2^64 - 1 elementos
            "bb7fffffffffffffff", // un mapa enorme
            "44010203",           // 4 bytes anunciados, 3 presentes
            "19 03",              // argumento de 2 bytes cortado
            "",
        ] {
            assert_eq!(leer_todo(&h(cbor)), Err(ErrorCbor::Truncado), "{cbor}");
        }
    }

    #[test]
    fn el_anidamiento_y_el_numero_de_valores_tienen_tope() {
        let profundo = [vec![0x81u8; PROFUNDIDAD_MAXIMA + 1], vec![0x00]].concat();
        assert_eq!(leer_todo(&profundo), Err(ErrorCbor::Profundo));
        let justo = [vec![0x81u8; PROFUNDIDAD_MAXIMA], vec![0x00]].concat();
        assert!(leer_todo(&justo).is_ok());

        let mut muchos = vec![0x99, 0x04, 0x00]; // arreglo de 1024 enteros: 1025 valores
        muchos.extend(std::iter::repeat(0x00).take(1024));
        assert_eq!(leer_todo(&muchos), Err(ErrorCbor::Demasiados));
    }
}
