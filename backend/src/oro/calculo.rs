//! La aritmética del oro, exacta y en enteros, igual que la base de datos
//! (migración 0036, `ck_cotizacion_oro_precios`, `ck_ifpe_conversiones_oro_importes`,
//! `ck_ifpe_transferencias_oro_valor` y `ifpe.fn_validar_pago_oro`):
//!
//! - precios en MXN por gramo de oro fino, a 4 decimales: venta (ask) =
//!   ⌈media·(1 + d)⌉ y compra (bid) = ⌊media·(1 − d)⌋, d en puntos base por
//!   lado; el redondeo, a favor de la casa y de a lo más 0.0001 MXN por gramo;
//! - el oro en miligramos al µg (3 decimales) y los pesos al centavo. Lo que el
//!   cliente recibe se redondea hacia abajo: de pesos a oro,
//!   `mg = ⌊mxn·10^6 / venta⌋ / 1000`; de oro a pesos, `mxn = ⌊mg·compra / 1000⌋`
//!   al centavo;
//! - el costo del diferencial: lo que paga frente a la media, en pesos y
//!   exacto (10 decimales), el redondeo incluido;
//! - pagar M pesos con oro vende lo mínimo que alcanza:
//!   `mg = ⌈M·10^6 / compra⌉ / 1000` (con el oro a menos de 10 000 MXN por
//!   gramo, exactamente M; si no, a lo más un centavo de más, que se queda en
//!   la bóveda);
//! - una transferencia se valúa a la media, al centavo hacia abajo, para PLD.
//!
//! El frontend repite estas cuentas (frontend/src/lib/gold.ts) para mostrar el
//! importe exacto antes de confirmar; la conversión exige que el cliente haya
//! visto ese mismo importe.

use rust_decimal::{prelude::ToPrimitive, Decimal};

/// Precios de una cotización, en MXN por gramo de oro fino.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Precios {
    pub media: Decimal,
    /// Bid: lo que recibe el cliente por cada gramo que vende.
    pub compra: Decimal,
    /// Ask: lo que paga el cliente por cada gramo que compra.
    pub venta: Decimal,
    pub diferencial_pb: i32,
}

/// Lo que mueve una compra o una venta de oro: pesos al centavo, oro al µg y
/// el costo del diferencial frente a la media.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Importes {
    pub mxn: Decimal,
    pub mg: Decimal,
    /// El precio aplicado: la venta (pesos -> oro) o la compra (oro -> pesos).
    pub precio: Decimal,
    pub costo_diferencial: Decimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rechazo {
    /// Pesos con más de dos decimales, cero, negativos o sobre el máximo.
    ImporteInvalido,
    /// Oro con más de tres decimales (µg), cero, negativo o sobre el máximo.
    PesoInvalido,
    /// Lo que se recibiría es menos de un µg o de un centavo.
    MontoInsuficiente,
    /// Un precio sin representación exacta a 4 decimales, o un diferencial fuera de 1..=500.
    PrecioInvalido,
}

/// El máximo de una operación en pesos: 999 999 999.99 (como una conversión de divisas).
pub const MAXIMO_CENTAVOS: i128 = 99_999_999_999;
/// El máximo de una operación en oro: 999 999 999.999 mg (casi una tonelada).
pub const MAXIMO_UG: i128 = 999_999_999_999;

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

/// Pesos al centavo, positivos y hasta el máximo.
pub fn centavos(mxn: Decimal) -> Result<i128, Rechazo> {
    entero(mxn, 2).filter(|c| (1..=MAXIMO_CENTAVOS).contains(c)).ok_or(Rechazo::ImporteInvalido)
}

/// Oro al µg, positivo y hasta el máximo.
pub fn microgramos(mg: Decimal) -> Result<i128, Rechazo> {
    entero(mg, 3).filter(|u| (1..=MAXIMO_UG).contains(u)).ok_or(Rechazo::PesoInvalido)
}

fn precio(p: Decimal) -> Result<i128, Rechazo> {
    entero(p, 4).filter(|p| *p > 0).ok_or(Rechazo::PrecioInvalido)
}

/// Los precios de una media (a 4 decimales) con su diferencial por lado.
pub fn precios(media: Decimal, diferencial_pb: i32) -> Result<Precios, Rechazo> {
    if !(1..=500).contains(&diferencial_pb) {
        return Err(Rechazo::PrecioInvalido);
    }
    let m = precio(media)?;
    let d = i128::from(diferencial_pb);
    // ⌈m·(10000 + d) / 10000⌉ y ⌊m·(10000 − d) / 10000⌋, en diezmilésimos de peso.
    let venta = (m * (10_000 + d) + 9_999) / 10_000;
    let compra = (m * (10_000 - d)) / 10_000;
    // Como la base de datos (ck_cotizacion_oro_precios): compra < media < venta.
    if compra <= 0 || compra >= m {
        return Err(Rechazo::PrecioInvalido);
    }
    Ok(Precios {
        media: decimal(m, 4).ok_or(Rechazo::PrecioInvalido)?,
        compra: decimal(compra, 4).ok_or(Rechazo::PrecioInvalido)?,
        venta: decimal(venta, 4).ok_or(Rechazo::PrecioInvalido)?,
        diferencial_pb,
    })
}

/// Lo que compra `mxn` pesos de oro a la venta de `p`.
pub fn compra(mxn: Decimal, p: &Precios) -> Result<Importes, Rechazo> {
    let c = centavos(mxn)?;
    let venta = precio(p.venta)?;
    let media = precio(p.media)?;
    // µg = ⌊(c/100)·10^6 / (venta/10^4)⌋ = ⌊c·10^8 / venta⌋
    let ug = c * 100_000_000 / venta;
    if ug <= 0 {
        return Err(Rechazo::MontoInsuficiente);
    }
    // costo (10^-10 MXN) = mxn − mg·media/1000 = c·10^8 − µg·media
    let costo = c * 100_000_000 - ug * media;
    importes(c, ug, p.venta, costo)
}

/// Lo que recibe por vender `mg` miligramos a la compra de `p`.
pub fn venta(mg: Decimal, p: &Precios) -> Result<Importes, Rechazo> {
    let ug = microgramos(mg)?;
    let compra = precio(p.compra)?;
    let media = precio(p.media)?;
    // centavos = ⌊(µg/10^6)·(compra/10^4)·100⌋ = ⌊µg·compra / 10^8⌋
    let c = ug * compra / 100_000_000;
    if c <= 0 {
        return Err(Rechazo::MontoInsuficiente);
    }
    // costo (10^-10 MXN) = mg·media/1000 − mxn = µg·media − c·10^8
    let costo = ug * media - c * 100_000_000;
    importes(c, ug, p.compra, costo)
}

/// La venta mínima de oro que da al menos `mxn` pesos a la compra de `p`: el
/// pago SPEI con oro. `mxn` del resultado puede exceder lo pedido por a lo más
/// un centavo (el excedente se queda en la bóveda MXN).
pub fn para_pagar(mxn: Decimal, p: &Precios) -> Result<Importes, Rechazo> {
    let c = centavos(mxn)?;
    let compra = precio(p.compra)?;
    // µg = ⌈c·10^8 / compra⌉: el menor peso cuya venta alcanza.
    let ug = (c * 100_000_000 + compra - 1) / compra;
    let mg = decimal(ug, 3).ok_or(Rechazo::PesoInvalido)?;
    let i = venta(mg, p)?;
    debug_assert!(entero(i.mxn, 2).is_some_and(|v| v >= c));
    Ok(i)
}

/// El valor de `mg` miligramos a la media, al centavo hacia abajo: con él PLD
/// evalúa una transferencia de oro (y la bóveda lo muestra en pesos).
pub fn valor_a_la_media(mg: Decimal, media: Decimal) -> Result<Decimal, Rechazo> {
    let ug = entero(mg, 3).filter(|u| *u >= 0).ok_or(Rechazo::PesoInvalido)?;
    let m = precio(media)?;
    decimal(ug * m / 100_000_000, 2).ok_or(Rechazo::PesoInvalido)
}

fn importes(c: i128, ug: i128, precio: Decimal, costo: i128) -> Result<Importes, Rechazo> {
    if costo < 0 {
        // La venta está sobre la media y la compra bajo ella: nunca sucede.
        return Err(Rechazo::PrecioInvalido);
    }
    Ok(Importes {
        mxn: decimal(c, 2).ok_or(Rechazo::ImporteInvalido)?,
        mg: decimal(ug, 3).ok_or(Rechazo::PesoInvalido)?,
        precio,
        costo_diferencial: decimal(costo, 10).ok_or(Rechazo::ImporteInvalido)?,
    })
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn xau() -> Precios {
        precios(d("2350.0000"), 50).unwrap()
    }

    #[test]
    fn precios_al_cuarto_decimal_a_favor_de_la_casa() {
        // Los mismos casos que tests/db/0036_fideicomiso_oro_y_b2b.sql.
        assert_eq!(xau(), Precios { media: d("2350"), compra: d("2338.25"), venta: d("2361.75"), diferencial_pb: 50 });
        let p = precios(d("2333.3333"), 25).unwrap();
        assert_eq!((p.venta, p.compra), (d("2339.1667"), d("2327.4999")));
        for pb in [1, 50, 500] {
            let p = precios(d("2350.0001"), pb).unwrap();
            assert!(p.compra < p.media && p.media < p.venta);
        }
    }

    #[test]
    fn precios_invalidos() {
        assert_eq!(precios(d("2350.00001"), 50), Err(Rechazo::PrecioInvalido));
        assert_eq!(precios(d("0"), 50), Err(Rechazo::PrecioInvalido));
        assert_eq!(precios(d("-1"), 50), Err(Rechazo::PrecioInvalido));
        assert_eq!(precios(d("2350"), 0), Err(Rechazo::PrecioInvalido));
        assert_eq!(precios(d("2350"), 501), Err(Rechazo::PrecioInvalido));
        // Sin un diezmilésimo por debajo de la media no hay compra.
        assert_eq!(precios(d("0.0001"), 1), Err(Rechazo::PrecioInvalido));
    }

    #[test]
    fn pesos_a_oro_hacia_abajo_al_microgramo() {
        let i = compra(d("23617.50"), &xau()).unwrap();
        // 23 617.50 / 2 361.75 = 10 g exactos; 23 617.50 − 10 000 × 2 350 / 1000 = 117.50.
        assert_eq!((i.mxn, i.mg, i.precio, i.costo_diferencial), (d("23617.5"), d("10000"), d("2361.75"), d("117.5")));
        let i = compra(d("1000"), &xau()).unwrap();
        // 1000 / 2361.75 g = 423.414... mg -> 423.414; 1000 − 423.414 × 2.35 = 4.9771.
        assert_eq!((i.mg, i.costo_diferencial), (d("423.414"), d("4.9771")));
        // Un centavo compra 4 µg.
        assert_eq!(compra(d("0.01"), &xau()).unwrap().mg, d("0.004"));
    }

    #[test]
    fn oro_a_pesos_hacia_abajo_al_centavo() {
        let i = venta(d("2500.000"), &xau()).unwrap();
        // 2 500 mg × 2 338.25 / 1000 = 5 845.625 -> 5 845.62; 2 500 × 2.35 − 5 845.62 = 29.38.
        assert_eq!((i.mxn, i.mg, i.precio, i.costo_diferencial), (d("5845.62"), d("2500"), d("2338.25"), d("29.38")));
        // 4 µg valen 0.0093 MXN: menos de un centavo.
        assert_eq!(venta(d("0.004"), &xau()), Err(Rechazo::MontoInsuficiente));
        assert_eq!(venta(d("0.005"), &xau()).unwrap().mxn, d("0.01"));
    }

    #[test]
    fn pagar_vende_lo_minimo_que_alcanza() {
        let i = para_pagar(d("1000.00"), &xau()).unwrap();
        // ⌈100 000 · 10^8 / 23 382 500⌉ = 427 671 µg, que dan 1 000.00 exactos.
        assert_eq!((i.mg, i.mxn), (d("427.671"), d("1000")));
        assert_eq!(i.costo_diferencial, d("5.02685"));
        // Un µg menos no alcanza.
        assert_eq!(venta(d("427.670"), &xau()).unwrap().mxn, d("999.99"));
        for c in (1..20_000_i64).step_by(13) {
            let m = Decimal::new(c, 2);
            let i = para_pagar(m, &xau()).unwrap();
            assert_eq!(i.mxn, m, "pagar {m}");
            let menos = i.mg - d("0.001");
            assert!(menos.is_zero() || venta(menos, &xau()).map_or(true, |v| v.mxn < m), "pagar {m}");
        }
        // Con el oro sobre 10 000 MXN por gramo, a lo más un centavo de más.
        let caro = precios(d("15000"), 50).unwrap();
        for c in 1..500_i64 {
            let m = Decimal::new(c, 2);
            let i = para_pagar(m, &caro).unwrap();
            assert!(i.mxn >= m && i.mxn - m <= d("0.01"), "pagar {m}: {}", i.mxn);
        }
    }

    #[test]
    fn el_costo_nunca_es_negativo_y_nadie_recibe_mas_que_a_la_media() {
        let p = xau();
        for c in (1..5_000_i64).step_by(7).chain([99_999_999_999]) {
            let mxn = Decimal::new(c, 2);
            let i = compra(mxn, &p).unwrap();
            assert!(i.costo_diferencial >= Decimal::ZERO);
            assert!(i.mg <= mxn * d("1000") / p.media);
            assert_eq!(i.mg, i.mg.trunc_with_scale(3));
            let mg = Decimal::new(c, 3);
            match venta(mg, &p) {
                Ok(i) => {
                    assert!(i.costo_diferencial >= Decimal::ZERO);
                    assert!(i.mxn <= mg * p.media / d("1000"));
                    assert_eq!(i.mxn, i.mxn.trunc_with_scale(2));
                }
                Err(r) => assert_eq!(r, Rechazo::MontoInsuficiente, "{mg}"),
            }
        }
    }

    #[test]
    fn importes_invalidos() {
        let p = xau();
        assert_eq!(compra(d("10.005"), &p), Err(Rechazo::ImporteInvalido));
        assert_eq!(compra(d("0"), &p), Err(Rechazo::ImporteInvalido));
        assert_eq!(compra(d("1000000000"), &p), Err(Rechazo::ImporteInvalido));
        assert_eq!(venta(d("1.0001"), &p), Err(Rechazo::PesoInvalido));
        assert_eq!(venta(d("-1"), &p), Err(Rechazo::PesoInvalido));
        assert_eq!(venta(d("1000000000"), &p), Err(Rechazo::PesoInvalido));
        assert_eq!(para_pagar(d("0.001"), &p), Err(Rechazo::ImporteInvalido));
    }

    #[test]
    fn valor_a_la_media_al_centavo() {
        // 1 g a 2 350 por gramo.
        assert_eq!(valor_a_la_media(d("1000"), d("2350")), Ok(d("2350")));
        // 0.004 mg valen 0.0094 MXN: cero centavos.
        assert_eq!(valor_a_la_media(d("0.004"), d("2350")), Ok(d("0")));
        assert_eq!(valor_a_la_media(d("0"), d("2350")), Ok(d("0")));
        assert_eq!(valor_a_la_media(d("427.671"), d("2350")), Ok(d("1005.02")));
        assert_eq!(valor_a_la_media(d("0.0001"), d("2350")), Err(Rechazo::PesoInvalido));
    }
}
