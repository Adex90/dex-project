//! Dos o más proveedores que se comparan entre sí (riesgo 71): uno solo que se
//! equivoque de forma coherente, y dentro del salto permitido, no se publica.

use std::{sync::Arc, time::Duration};

use chrono::Utc;
use rust_decimal::Decimal;

use crate::{
    quote::CLOCK_SKEW_SECONDS,
    upstream::{PriceUpstream, Reading, UpstreamError, UpstreamFuture},
};

/// Lo que se espera a cada proveedor: por debajo de lo que espera el servidor.
const SOURCE_TIMEOUT: Duration = Duration::from_secs(3);

/// El precio del primero, solo si los demás lo confirman. Falla cerrado: basta
/// uno que difiera, o que ninguno más conteste con un precio fresco.
pub struct CrossChecked {
    primary: Arc<dyn PriceUpstream>,
    witnesses: Vec<Arc<dyn PriceUpstream>>,
    /// Lo que puede diferir cada par, como fracción del precio del primero.
    max_deviation: Decimal,
    max_age_seconds: u32,
}

async fn ask(source: &Arc<dyn PriceUpstream>) -> Result<Reading, UpstreamError> {
    match tokio::time::timeout(SOURCE_TIMEOUT, source.read()).await {
        Ok(answer) => answer,
        Err(_) => Err(UpstreamError("no contestó a tiempo".into())),
    }
}

fn deviates(reference: Decimal, other: Decimal, max: Decimal) -> bool {
    (reference - other).abs() > reference.abs() * max
}

impl CrossChecked {
    /// Al menos un testigo, y una tolerancia mayor que cero y de hasta 10 %.
    pub fn new(
        primary: Arc<dyn PriceUpstream>,
        witnesses: Vec<Arc<dyn PriceUpstream>>,
        max_deviation: Decimal,
        max_age_seconds: u32,
    ) -> anyhow::Result<Self> {
        if witnesses.is_empty() {
            anyhow::bail!("para comparar precios hace falta al menos un segundo proveedor");
        }
        if max_deviation <= Decimal::ZERO || max_deviation > Decimal::new(1, 1) {
            anyhow::bail!("la diferencia máxima entre proveedores va de más de 0 a 0.1");
        }
        Ok(Self { primary, witnesses, max_deviation, max_age_seconds })
    }

    fn fresh(&self, reading: &Reading) -> bool {
        let age = Utc::now().signed_duration_since(reading.observed_at);
        age >= chrono::Duration::seconds(-CLOCK_SKEW_SECONDS)
            && age <= chrono::Duration::seconds(i64::from(self.max_age_seconds))
    }

    async fn checked(&self) -> Result<Reading, UpstreamError> {
        // A la vez: lo que se espera es lo del más lento.
        let mut pending = tokio::task::JoinSet::new();
        for (n, source) in self.witnesses.iter().enumerate() {
            let source = Arc::clone(source);
            pending.spawn(async move { (n + 2, ask(&source).await) });
        }
        let primary = ask(&self.primary).await?;
        let mut confirmed = false;
        while let Some(done) = pending.join_next().await {
            let (n, answer) = done.map_err(|_| UpstreamError("un proveedor falló sin contestar".into()))?;
            let reading = match answer {
                Ok(reading) if self.fresh(&reading) => reading,
                Ok(_) => {
                    tracing::warn!(proveedor = n, "precio de comparación viejo o del futuro: no cuenta");
                    continue;
                }
                Err(error) => {
                    tracing::warn!(proveedor = n, %error, "el proveedor de comparación falló: no cuenta");
                    continue;
                }
            };
            for (pair, ours, theirs) in
                [("XAU/USD", primary.xau_usd, reading.xau_usd), ("USD/MXN", primary.usd_mxn, reading.usd_mxn)]
            {
                if deviates(ours, theirs, self.max_deviation) {
                    return Err(UpstreamError(format!("los proveedores 1 y {n} no coinciden en {pair}")));
                }
            }
            confirmed = true;
        }
        if !confirmed {
            return Err(UpstreamError("ningún otro proveedor confirma el precio".into()));
        }
        Ok(primary)
    }
}

impl PriceUpstream for CrossChecked {
    fn read(&self) -> UpstreamFuture<'_> {
        Box::pin(self.checked())
    }
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    /// `None`: nunca contesta.
    struct Fixed(Option<Result<Reading, UpstreamError>>);

    impl PriceUpstream for Fixed {
        fn read(&self) -> UpstreamFuture<'_> {
            Box::pin(async move {
                match &self.0 {
                    Some(Ok(reading)) => Ok(reading.clone()),
                    Some(Err(error)) => Err(UpstreamError(error.0.clone())),
                    None => std::future::pending().await,
                }
            })
        }
    }

    fn says(xau_usd: &str, usd_mxn: &str, seconds_ago: i64) -> Arc<dyn PriceUpstream> {
        Arc::new(Fixed(Some(Ok(Reading {
            xau_usd: d(xau_usd),
            usd_mxn: d(usd_mxn),
            xau_mxn_reference: None,
            observed_at: Utc::now() - chrono::Duration::seconds(seconds_ago),
            source: xau_usd.into(),
        }))))
    }

    fn down() -> Arc<dyn PriceUpstream> {
        Arc::new(Fixed(Some(Err(UpstreamError("caído".into())))))
    }

    async fn read(primary: Arc<dyn PriceUpstream>, others: Vec<Arc<dyn PriceUpstream>>) -> Result<Reading, String> {
        CrossChecked::new(primary, others, d("0.005"), 120).unwrap().read().await.map_err(|e| e.0)
    }

    #[tokio::test]
    async fn the_first_price_is_published_only_when_another_confirms_it() {
        let ok = read(says("2000", "20", 1), vec![says("2010", "20.1", 5)]).await.unwrap();
        assert_eq!((ok.xau_usd, ok.usd_mxn), (d("2000"), d("20")), "exactly 0.5 %, and never an average");
        assert!(read(says("2000", "20", 1), vec![says("2010.01", "20", 1)]).await.unwrap_err().contains("XAU/USD"));
        assert!(read(says("2000", "20", 1), vec![says("2000", "19.89", 1)]).await.unwrap_err().contains("USD/MXN"));
        // Con dos testigos, basta que uno difiera.
        assert!(read(says("2000", "20", 1), vec![says("2000", "20", 1), says("2100", "20", 1)]).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_witness_that_is_down_silent_or_stale_confirms_nothing() {
        let silent: Arc<dyn PriceUpstream> = Arc::new(Fixed(None));
        for witness in [down(), Arc::clone(&silent), says("2000", "20", 121), says("2000", "20", -60)] {
            assert!(read(says("2000", "20", 1), vec![witness]).await.unwrap_err().contains("ningún otro"));
        }
        // Otro que sí contesta alcanza.
        assert!(read(says("2000", "20", 1), vec![down(), says("2001", "20", 1)]).await.is_ok());
        // Sin el primero no hay precio, aunque los demás coincidan.
        assert!(read(down(), vec![says("2000", "20", 1), says("2000", "20", 1)]).await.is_err());
        assert!(read(silent, vec![says("2000", "20", 1)]).await.is_err());
    }

    #[test]
    fn it_needs_a_second_source_and_a_sane_tolerance() {
        let one = || says("2000", "20", 1);
        assert!(CrossChecked::new(one(), Vec::new(), d("0.005"), 120).is_err());
        for wrong in ["0", "-0.01", "0.11"] {
            assert!(CrossChecked::new(one(), vec![one()], d(wrong), 120).is_err(), "{wrong}");
        }
    }
}
