//! El cotejo de un CEP (Comprobante Electrónico de Pago de Banxico) con la
//! operación SPEI que tenemos guardada, y la frontera para consultarlo.
//!
//! - [`OperacionEsperada::cotejar`]: cada dato que trae el CEP debe ser el de la
//!   operación. Lo usan los webhooks que traen el titular de una cuenta
//!   (`/spei/webhook/cep` y `/spei/webhook/estado`) **antes** de que verifique
//!   nada: uno de otra cuenta, otro monto, otra clave u otra fecha no se aplica.
//!   Un dato que el CEP no trae no se puede cotejar y no se inventa: el relevo
//!   puede omitir la cuenta y el monto (DEPLOYMENT.md §10.9), así que
//!   [`OperacionEsperada::cotejar_completo`], que sí los exige, queda para un
//!   comprobante consultado en Banxico.
//! - [`FuenteCep`]: de dónde sale el CEP de una orden liquidada. Hoy, de ninguna
//!   parte ([`FuenteDeshabilitada`]): falta que STP aclare si lo entrega y cómo,
//!   y Banxico no publica una API para consultarlo. Nadie la llama todavía: el
//!   resultado necesita dónde guardarse (una migración). [`verificar`] es la
//!   única puerta: no hay forma de dar por bueno un CEP sin cotejarlo.

use std::{future::Future, pin::Pin};

use chrono::NaiveDate;
use rust_decimal::Decimal;

/// Lo que sabemos de la operación.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OperacionEsperada<'a> {
    pub clave_rastreo: &'a str,
    /// CLABE completa del beneficiario.
    pub cuenta_beneficiario: &'a str,
    pub monto: Decimal,
    /// Primera y última fecha de operación posibles.
    pub desde: NaiveDate,
    pub hasta: NaiveDate,
}

/// Lo que dice el CEP. `None`: no lo trae. `Some(None)` en el monto o la fecha:
/// lo trae, pero no se puede leer (no cuadra con nada).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CepInformado<'a> {
    pub clave_rastreo: Option<&'a str>,
    pub cuenta_beneficiario: Option<&'a str>,
    pub monto: Option<Option<Decimal>>,
    pub fecha_operacion: Option<Option<NaiveDate>>,
}

/// Un dato que no cuadra: solo su nombre, para la bitácora.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Campo {
    ClaveRastreo,
    CuentaBeneficiario,
    Monto,
    FechaOperacion,
}

impl OperacionEsperada<'_> {
    /// Los datos del CEP que no son los de la operación; vacío si cuadran.
    pub fn cotejar(&self, cep: &CepInformado<'_>) -> Vec<Campo> {
        let mut distintos = Vec::new();
        if cep.clave_rastreo.is_some_and(|c| !c.trim().eq_ignore_ascii_case(self.clave_rastreo.trim())) {
            distintos.push(Campo::ClaveRastreo);
        }
        if cep.cuenta_beneficiario.is_some_and(|c| c.trim() != self.cuenta_beneficiario.trim()) {
            distintos.push(Campo::CuentaBeneficiario);
        }
        if cep.monto.is_some_and(|m| m != Some(self.monto)) {
            distintos.push(Campo::Monto);
        }
        if cep.fecha_operacion.is_some_and(|f| !f.is_some_and(|f| (self.desde..=self.hasta).contains(&f))) {
            distintos.push(Campo::FechaOperacion);
        }
        distintos
    }

    /// Como [`Self::cotejar`], y además un dato ausente tampoco cuadra.
    pub fn cotejar_completo(&self, cep: &CepInformado<'_>) -> Vec<Campo> {
        let mut distintos = self.cotejar(cep);
        for (falta, campo) in [
            (cep.clave_rastreo.is_none(), Campo::ClaveRastreo),
            (cep.cuenta_beneficiario.is_none(), Campo::CuentaBeneficiario),
            (cep.monto.is_none(), Campo::Monto),
            (cep.fecha_operacion.is_none(), Campo::FechaOperacion),
        ] {
            if falta {
                distintos.push(campo);
            }
        }
        distintos
    }
}

/// Un CEP consultado.
#[derive(Clone, PartialEq, Eq)]
pub struct Cep {
    pub clave_rastreo: String,
    pub cuenta_beneficiario: String,
    pub monto: Decimal,
    pub fecha_operacion: NaiveDate,
}

/// Sin la cuenta: un `{:?}` en un log no la expone.
impl std::fmt::Debug for Cep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cep").field("clave_rastreo", &self.clave_rastreo).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("no se pudo consultar el CEP: {0}")]
pub struct ErrorCep(pub String);

type FuturoCep<'a> = Pin<Box<dyn Future<Output = Result<Option<Cep>, ErrorCep>> + Send + 'a>>;

/// Quién entrega el CEP de una operación liquidada.
pub trait FuenteCep: Send + Sync {
    /// `false`: no hay a quién preguntarle, y no se le pregunta.
    fn operativa(&self) -> bool;
    /// `Ok(None)`: todavía no hay CEP.
    fn consultar<'a>(&'a self, operacion: &'a OperacionEsperada<'a>) -> FuturoCep<'a>;
}

/// Hasta que STP aclare la entrega del CEP: no consulta nada.
#[derive(Debug, Clone, Copy, Default)]
pub struct FuenteDeshabilitada;

impl FuenteCep for FuenteDeshabilitada {
    fn operativa(&self) -> bool {
        false
    }

    fn consultar<'a>(&'a self, _: &'a OperacionEsperada<'a>) -> FuturoCep<'a> {
        Box::pin(async { Ok(None) })
    }
}

/// Qué se sabe del CEP de una operación.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verificacion {
    /// Banxico tiene el comprobante y todo cuadra.
    Verificada(Cep),
    /// Hay comprobante, pero de otra operación.
    Inconsistente(Vec<Campo>),
    /// Todavía no hay, o no se pudo consultar: se vuelve a preguntar.
    Pendiente,
    NoDisponible,
}

/// Consulta el CEP y lo coteja completo. Nunca [`Verificacion::Verificada`] sin
/// cotejarlo.
pub async fn verificar(fuente: &dyn FuenteCep, operacion: &OperacionEsperada<'_>) -> Verificacion {
    if !fuente.operativa() {
        return Verificacion::NoDisponible;
    }
    let cep = match fuente.consultar(operacion).await {
        Ok(Some(cep)) => cep,
        Ok(None) => return Verificacion::Pendiente,
        Err(e) => {
            tracing::warn!(rastreo = %operacion.clave_rastreo, error = %e, "CEP sin consultar");
            return Verificacion::Pendiente;
        }
    };
    let distintos = operacion.cotejar_completo(&CepInformado {
        clave_rastreo: Some(&cep.clave_rastreo),
        cuenta_beneficiario: Some(&cep.cuenta_beneficiario),
        monto: Some(Some(cep.monto)),
        fecha_operacion: Some(Some(cep.fecha_operacion)),
    });
    if distintos.is_empty() {
        Verificacion::Verificada(cep)
    } else {
        tracing::warn!(rastreo = %operacion.clave_rastreo, ?distintos, "el CEP no es de esta operación");
        Verificacion::Inconsistente(distintos)
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    fn dia(d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, d).unwrap()
    }

    fn esperada() -> OperacionEsperada<'static> {
        OperacionEsperada {
            clave_rastreo: "SCV123",
            cuenta_beneficiario: "072180000000000045",
            monto: Decimal::new(1, 2),
            desde: dia(10),
            hasta: dia(14),
        }
    }

    fn cuadra() -> CepInformado<'static> {
        CepInformado {
            clave_rastreo: Some("scv123 "),
            cuenta_beneficiario: Some("072180000000000045"),
            monto: Some(Some(Decimal::new(10, 3))),
            fecha_operacion: Some(Some(dia(14))),
        }
    }

    #[test]
    fn cada_dato_que_trae_debe_ser_el_de_la_operacion() {
        assert_eq!(esperada().cotejar(&cuadra()), []);
        assert_eq!(esperada().cotejar_completo(&cuadra()), []);
        for (cep, campo) in [
            (CepInformado { clave_rastreo: Some("SCV124"), ..cuadra() }, Campo::ClaveRastreo),
            (CepInformado { cuenta_beneficiario: Some("072180000000000046"), ..cuadra() }, Campo::CuentaBeneficiario),
            (CepInformado { cuenta_beneficiario: Some("0045"), ..cuadra() }, Campo::CuentaBeneficiario),
            (CepInformado { monto: Some(Some(Decimal::ONE)), ..cuadra() }, Campo::Monto),
            (CepInformado { monto: Some(None), ..cuadra() }, Campo::Monto),
            (CepInformado { fecha_operacion: Some(Some(dia(9))), ..cuadra() }, Campo::FechaOperacion),
            (CepInformado { fecha_operacion: Some(Some(dia(15))), ..cuadra() }, Campo::FechaOperacion),
            (CepInformado { fecha_operacion: Some(None), ..cuadra() }, Campo::FechaOperacion),
        ] {
            assert_eq!(esperada().cotejar(&cep), [campo], "{cep:?}");
        }
    }

    #[test]
    fn un_dato_ausente_solo_pasa_en_el_cotejo_del_relevo() {
        let vacio = CepInformado::default();
        assert_eq!(esperada().cotejar(&vacio), []);
        assert_eq!(esperada().cotejar_completo(&vacio).len(), 4);
    }

    struct Fija(Result<Option<Cep>, ErrorCep>);

    impl FuenteCep for Fija {
        fn operativa(&self) -> bool {
            true
        }

        fn consultar<'a>(&'a self, _: &'a OperacionEsperada<'a>) -> FuturoCep<'a> {
            Box::pin(async { self.0.clone() })
        }
    }

    #[tokio::test]
    async fn nada_se_verifica_sin_un_cep_que_cuadre() {
        let cep = Cep {
            clave_rastreo: "SCV123".into(),
            cuenta_beneficiario: "072180000000000045".into(),
            monto: Decimal::new(1, 2),
            fecha_operacion: dia(11),
        };
        let v = |f: Fija| async move { verificar(&f, &esperada()).await };
        assert_eq!(verificar(&FuenteDeshabilitada, &esperada()).await, Verificacion::NoDisponible);
        assert_eq!(FuenteDeshabilitada.consultar(&esperada()).await, Ok(None));
        assert_eq!(v(Fija(Ok(None))).await, Verificacion::Pendiente);
        assert_eq!(v(Fija(Err(ErrorCep("caído".into())))).await, Verificacion::Pendiente);
        assert_eq!(v(Fija(Ok(Some(cep.clone())))).await, Verificacion::Verificada(cep.clone()));
        let otra = Cep { cuenta_beneficiario: "012180001234567899".into(), ..cep.clone() };
        assert_eq!(v(Fija(Ok(Some(otra)))).await, Verificacion::Inconsistente(vec![Campo::CuentaBeneficiario]));
        assert!(!format!("{cep:?}").contains("0721800"), "la cuenta no sale en un log");
    }
}
