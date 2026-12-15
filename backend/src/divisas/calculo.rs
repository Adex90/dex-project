//! La aritmética de una conversión, exacta y en enteros, igual que la base de
//! datos (migración 0030):
//!
//! - tasas a 4 decimales (la convención del USD/MXN): venta (ask) =
//!   ⌈media·(1 + d)⌉ y compra (bid) = ⌊media·(1 − d)⌋, d en puntos base: el
//!   redondeo siempre a favor de la institución y nunca más de 0.0001 MXN por dólar;
//! - importes en centavos: el cliente da lo que vende y recibe lo que compra
//!   redondeado hacia abajo al centavo, sin residuos que no se puedan mover:
//!   de pesos a dólares, `usd = ⌊mxn / venta⌋`; de dólares a pesos,
//!   `mxn = ⌊usd · compra⌋`, ambos al centavo;
//! - el costo del diferencial: lo que paga frente a la media, en pesos y
//!   exacto (6 decimales), el redondeo incluido.
//!
//! El frontend repite estas mismas cuentas (frontend/src/lib/fx.ts) para
//! mostrar el importe exacto antes de confirmar; la conversión exige que el
//! cliente haya visto ese mismo importe.

use rust_decimal::{prelude::ToPrimitive, Decimal};

use super::Sentido;

/// Las tasas de una cotización, en MXN por dólar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tasas {
    pub media: Decimal,
    /// Bid: lo que recibe el cliente por cada dólar que vende.
    pub compra: Decimal,
    /// Ask: lo que paga el cliente por cada dólar que compra.
    pub venta: Decimal,
    pub diferencial_pb: i32,
}

/// Lo que se mueve en una conversión: centavos exactos de cada lado y el
/// costo del diferencial frente a la media.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Importes {
    pub mxn: Decimal,
    pub usd: Decimal,
    /// La tasa aplicada: la venta (pesos -> dólares) o la compra.
    pub tasa: Decimal,
    pub costo_diferencial: Decimal,
}

impl Importes {
    /// Lo que el cliente vende: pesos o dólares.
    pub fn cargo(&self, sentido: Sentido) -> Decimal {
        match sentido {
            Sentido::MxnAUsd => self.mxn,
            Sentido::UsdAMxn => self.usd,
        }
    }

    /// Lo que el cliente recibe.
    pub fn abono(&self, sentido: Sentido) -> Decimal {
        match sentido {
            Sentido::MxnAUsd => self.usd,
            Sentido::UsdAMxn => self.mxn,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rechazo {
    /// Un importe con más de dos decimales, cero o negativo.
    ImporteInvalido,
    /// Lo que se recibiría es menos de un centavo.
    MontoInsuficiente,
    /// Una tasa sin representación exacta a 4 decimales, o un diferencial fuera de 1..=500.
    TasaInvalida,
}

/// `valor · 10^escala` como entero, si es exacto.
fn entero(valor: Decimal, escala: u32) -> Option<i128> {
    let x = valor.checked_mul(Decimal::from(10_i64.pow(escala)))?;
    if !x.fract().is_zero() {
        return None;
    }
    x.to_i128()
}

fn decimal(unidades: i128, escala: u32) -> Option<Decimal> {
    Decimal::try_from_i128_with_scale(unidades, escala).ok()
}

/// Las tasas de una media (a 4 decimales) con su diferencial por lado.
pub fn tasas(media: Decimal, diferencial_pb: i32) -> Result<Tasas, Rechazo> {
    if !(1..=500).contains(&diferencial_pb) {
        return Err(Rechazo::TasaInvalida);
    }
    let m = entero(media, 4).filter(|m| *m > 0).ok_or(Rechazo::TasaInvalida)?;
    let d = i128::from(diferencial_pb);
    // ⌈m·(10000 + d) / 10000⌉ y ⌊m·(10000 − d) / 10000⌋, en diezmilésimos.
    let venta = (m * (10_000 + d) + 9_999) / 10_000;
    let compra = (m * (10_000 - d)) / 10_000;
    if compra <= 0 {
        return Err(Rechazo::TasaInvalida);
    }
    Ok(Tasas {
        media: decimal(m, 4).ok_or(Rechazo::TasaInvalida)?,
        compra: decimal(compra, 4).ok_or(Rechazo::TasaInvalida)?,
        venta: decimal(venta, 4).ok_or(Rechazo::TasaInvalida)?,
        diferencial_pb,
    })
}

/// Los importes de vender `monto` (pesos o dólares, con centavos) a las tasas dadas.
pub fn importes(sentido: Sentido, monto: Decimal, t: &Tasas) -> Result<Importes, Rechazo> {
    let centavos = entero(monto, 2).filter(|c| *c > 0).ok_or(Rechazo::ImporteInvalido)?;
    let media = entero(t.media, 4).ok_or(Rechazo::TasaInvalida)?;
    let (mxn, usd, tasa, costo) = match sentido {
        Sentido::MxnAUsd => {
            let venta = entero(t.venta, 4).filter(|v| *v > 0).ok_or(Rechazo::TasaInvalida)?;
            // usd (centavos) = ⌊centavos de peso · 10^4 / venta⌋
            let usd = centavos * 10_000 / venta;
            // costo (10^-6 MXN) = mxn·10^4 − usd·media
            (centavos, usd, t.venta, centavos * 10_000 - usd * media)
        }
        Sentido::UsdAMxn => {
            let compra = entero(t.compra, 4).filter(|c| *c > 0).ok_or(Rechazo::TasaInvalida)?;
            // mxn (centavos) = ⌊centavos de dólar · compra / 10^4⌋
            let mxn = centavos * compra / 10_000;
            (mxn, centavos, t.compra, centavos * media - mxn * 10_000)
        }
    };
    if mxn <= 0 || usd <= 0 {
        return Err(Rechazo::MontoInsuficiente);
    }
    Ok(Importes {
        mxn: decimal(mxn, 2).ok_or(Rechazo::ImporteInvalido)?,
        usd: decimal(usd, 2).ok_or(Rechazo::ImporteInvalido)?,
        tasa,
        costo_diferencial: decimal(costo, 6).ok_or(Rechazo::ImporteInvalido)?,
    })
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn usd_mxn() -> Tasas {
        tasas(d("18.4500"), 30).unwrap()
    }

    #[test]
    fn tasas_al_cuarto_decimal_a_favor_de_la_institucion() {
        // Los mismos casos que tests/db/0030_divisas_usd.sql.
        assert_eq!(
            usd_mxn(),
            Tasas { media: d("18.45"), compra: d("18.3946"), venta: d("18.5054"), diferencial_pb: 30 }
        );
        let t = tasas(d("17.3333"), 25).unwrap();
        assert_eq!((t.venta, t.compra), (d("17.3767"), d("17.2899")));
        // Exactas: sin redondeo que hacer.
        let t = tasas(d("20"), 50).unwrap();
        assert_eq!((t.venta, t.compra), (d("20.1"), d("19.9")));
        // La venta siempre por arriba y la compra por abajo de la media, aun en el límite.
        for pb in [1, 30, 500] {
            let t = tasas(d("0.0001"), pb);
            assert!(t.is_err() || t.unwrap().compra < d("0.0001"));
            let t = tasas(d("18.4501"), pb).unwrap();
            assert!(t.compra < t.media && t.media < t.venta);
        }
    }

    #[test]
    fn tasas_invalidas() {
        assert_eq!(tasas(d("18.45001"), 30), Err(Rechazo::TasaInvalida));
        assert_eq!(tasas(d("0"), 30), Err(Rechazo::TasaInvalida));
        assert_eq!(tasas(d("-1"), 30), Err(Rechazo::TasaInvalida));
        assert_eq!(tasas(d("18.45"), 0), Err(Rechazo::TasaInvalida));
        assert_eq!(tasas(d("18.45"), 501), Err(Rechazo::TasaInvalida));
    }

    #[test]
    fn pesos_a_dolares_hacia_abajo_al_centavo() {
        let i = importes(Sentido::MxnAUsd, d("1000.00"), &usd_mxn()).unwrap();
        // 100 000 / 18.5054 = 5 403.83 -> 5 403 centavos; 1 000 − 54.03 × 18.45 = 3.1465.
        assert_eq!((i.mxn, i.usd, i.tasa, i.costo_diferencial), (d("1000"), d("54.03"), d("18.5054"), d("3.1465")));
        assert_eq!((i.cargo(Sentido::MxnAUsd), i.abono(Sentido::MxnAUsd)), (d("1000"), d("54.03")));
        let i = importes(Sentido::MxnAUsd, d("100"), &usd_mxn()).unwrap();
        assert_eq!((i.usd, i.costo_diferencial), (d("5.40"), d("0.37")));
        let i = importes(Sentido::MxnAUsd, d("2000"), &usd_mxn()).unwrap();
        assert_eq!(i.usd, d("108.07"));
    }

    #[test]
    fn dolares_a_pesos_hacia_abajo_al_centavo() {
        let i = importes(Sentido::UsdAMxn, d("20.00"), &usd_mxn()).unwrap();
        // 20 × 18.3946 = 367.892 -> 367.89; 20 × 18.45 − 367.89 = 1.11.
        assert_eq!((i.mxn, i.usd, i.tasa, i.costo_diferencial), (d("367.89"), d("20"), d("18.3946"), d("1.11")));
        assert_eq!((i.cargo(Sentido::UsdAMxn), i.abono(Sentido::UsdAMxn)), (d("20"), d("367.89")));
    }

    #[test]
    fn el_costo_nunca_es_negativo_y_el_cliente_nunca_recibe_mas_que_a_la_media() {
        let t = usd_mxn();
        for centavos in (1..5_000_i64).step_by(7).chain([99_999_999_999]) {
            let monto = Decimal::new(centavos, 2);
            for sentido in [Sentido::MxnAUsd, Sentido::UsdAMxn] {
                match importes(sentido, monto, &t) {
                    Ok(i) => {
                        assert!(i.costo_diferencial >= Decimal::ZERO, "{sentido:?} {monto}");
                        let a_la_media = match sentido {
                            Sentido::MxnAUsd => monto / t.media,
                            Sentido::UsdAMxn => monto * t.media,
                        };
                        assert!(i.abono(sentido) <= a_la_media);
                        assert_eq!(i.abono(sentido), i.abono(sentido).trunc_with_scale(2));
                    }
                    Err(r) => assert_eq!(r, Rechazo::MontoInsuficiente, "{sentido:?} {monto}"),
                }
            }
        }
    }

    #[test]
    fn importes_invalidos_o_insuficientes() {
        let t = usd_mxn();
        assert_eq!(importes(Sentido::MxnAUsd, d("10.005"), &t), Err(Rechazo::ImporteInvalido));
        assert_eq!(importes(Sentido::MxnAUsd, d("0"), &t), Err(Rechazo::ImporteInvalido));
        assert_eq!(importes(Sentido::UsdAMxn, d("-1"), &t), Err(Rechazo::ImporteInvalido));
        // 0.18 MXN no compran un centavo de dólar a 18.5054.
        assert_eq!(importes(Sentido::MxnAUsd, d("0.18"), &t), Err(Rechazo::MontoInsuficiente));
        assert_eq!(importes(Sentido::MxnAUsd, d("0.19"), &t).unwrap().usd, d("0.01"));
        assert_eq!(importes(Sentido::UsdAMxn, d("0.01"), &t).unwrap().mxn, d("0.18"));
    }
}
