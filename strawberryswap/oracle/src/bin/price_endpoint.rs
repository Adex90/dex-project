//! The data provider: polls public sources and serves `GET /v1/<SYMBOL>`, the circuit's canonical body of the pool's price.
//! See zk_oracle::endpoint, zk_oracle::sources and docs/ORACLE.md.

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpListener;
use zk_oracle::cli::{self, Flags, TRUSTED_BOOTSTRAP};
use zk_oracle::endpoint::{self, EndpointConfig, Quotes};
use zk_oracle::sources::{Instrument, Rules, Source};

const USAGE: &str =
    "usage: price-endpoint [--listen ADDR] [--symbol SYMBOL] [--rpc-url URL] [--sources LIST] [--poll-ms MS]
                      [--timeout-ms MS] [--max-age-secs S] [--max-spread-bps BPS] [--min-sources N]

Serves GET /v1/<SYMBOL>: the canonical body {\"symbol\":…,\"price\":…,\"ts\":…} of ETH's price, or 503 and the reason
when there is none (fail closed). TLS is terminated in front of it.

ETHUSD is the price in dollars, for the testnet. ETHDAI is the price in DAI, ETH-USD divided by DAI-USD, and there is
none while DAI is more than 2 % away from a dollar.

  --listen ADDR          default 127.0.0.1:8080 (port 0: any free port, printed as LISTENING <addr> on stdout)
  --symbol SYMBOL        ETHUSD (default) or ETHDAI
  --rpc-url URL          the JSON-RPC of Arbitrum One, where Chainlink's DAI / USD is read (ETHDAI; never printed: it may
                         hold an API key)
  --sources LIST         comma-separated source[=base URL]. Of ETH-USD: coinbase, kraken, bitstamp. Of DAI-USD: coinbase
                         (by USDS), kraken, chainlink (default: all that the symbol needs)
  --poll-ms MS           poll interval of ETH-USD; DAI-USD, twice that (default 2000)
  --timeout-ms MS        per-request timeout (default 2000)
  --max-age-secs S       a quote older than this is ignored (default 10)
  --max-spread-bps BPS   a quote farther than this from the median is ignored (default 100)
  --min-sources N        quotes of each market that must remain for a price to be served (default 2)";

const VALUED: &[&str] = &[
    "--listen",
    "--symbol",
    "--rpc-url",
    "--sources",
    "--poll-ms",
    "--timeout-ms",
    "--max-age-secs",
    "--max-spread-bps",
    "--min-sources",
];

/// The sources that `instrument` needs, all of them or the ones in `list`, with their base URLs.
fn sources(instrument: Instrument, list: Option<&str>, rpc: Option<&str>) -> Result<Vec<(Source, String)>, String> {
    let needed = |source: &Source| instrument.markets().iter().any(|&market| source.quotes(market));
    let named: Vec<(Source, Option<&str>)> = match list {
        None => Source::ALL.into_iter().filter(needed).map(|source| (source, None)).collect(),
        Some(list) => list
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .map(|item| {
                let (name, base) = item.split_once('=').map_or((item, None), |(name, base)| (name, Some(base)));
                let source = Source::from_name(name).filter(needed);
                source.map(|s| (s, base)).ok_or(format!("--sources: {name:?} is none of {}'s", instrument.symbol()))
            })
            .collect::<Result<_, _>>()?,
    };
    let mut out: Vec<(Source, String)> = Vec::new();
    for (source, base) in named {
        if out.iter().any(|(other, _)| *other == source) {
            return Err(format!("--sources: {} given twice", source.name()));
        }
        let base = base.or(if source == Source::Chainlink { rpc } else { source.default_base() });
        let base = base.ok_or("--rpc-url is required: Chainlink's DAI / USD is read from the chain")?;
        out.push((source, base.to_string()));
    }
    Ok(out)
}

fn parse(flags: &Flags) -> Result<(SocketAddr, EndpointConfig), String> {
    let listen = flags.parsed_or("--listen", SocketAddr::from(([127, 0, 0, 1], 8080)))?;
    let symbol = flags.get("--symbol").unwrap_or("ETHUSD");
    let instrument = Instrument::from_symbol(symbol).ok_or(format!("--symbol: {symbol:?} is not ETHUSD or ETHDAI"))?;
    let sources = sources(instrument, flags.get("--sources"), flags.get("--rpc-url"))?;
    let rules = Rules {
        max_age_secs: flags.parsed_or("--max-age-secs", Rules::DEFAULT.max_age_secs)?,
        max_spread_bps: flags.parsed_or("--max-spread-bps", Rules::DEFAULT.max_spread_bps)?,
        min_sources: flags.parsed_or("--min-sources", Rules::DEFAULT.min_sources)?,
    };
    if rules.max_spread_bps > 10_000 || rules.max_age_secs == 0 || rules.max_age_secs > 60 {
        return Err("--max-spread-bps must be at most 10000 and --max-age-secs between 1 and 60".into());
    }
    for market in instrument.markets() {
        let of = sources.iter().filter(|(source, _)| source.quotes(*market)).count();
        if rules.min_sources == 0 || rules.min_sources > of {
            return Err(format!("--min-sources must be between 1 and the {of} sources of {}", market.name()));
        }
    }
    let poll_ms: u64 = flags.parsed_or("--poll-ms", 2_000)?;
    let timeout_ms: u64 = flags.parsed_or("--timeout-ms", 2_000)?;
    if poll_ms == 0 || timeout_ms == 0 {
        return Err("--poll-ms and --timeout-ms must be positive".into());
    }
    let config = EndpointConfig {
        instrument,
        sources,
        poll_interval: Duration::from_millis(poll_ms),
        request_timeout: Duration::from_millis(timeout_ms),
        rules,
    };
    Ok((listen, config))
}

#[tokio::main]
async fn main() -> ExitCode {
    let parsed = Flags::parse(std::env::args().skip(1), VALUED, &[]).and_then(|flags| parse(&flags).map_err(Some));
    let (listen, config) = match parsed {
        Ok(parsed) => parsed,
        Err(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(Some(message)) => {
            eprintln!("error: {message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let client = match reqwest::Client::builder().timeout(config.request_timeout).build() {
        Ok(client) => client,
        Err(e) => {
            eprintln!("error: HTTP client: {e}");
            return ExitCode::FAILURE;
        }
    };
    for (source, base) in &config.sources {
        if let Err(e) = source.check(&client, base).await {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    }
    let listener = match TcpListener::bind(listen).await {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("error: {listen}: {e}");
            return ExitCode::FAILURE;
        }
    };
    let address = listener.local_addr().map_or(listen, |a| a);
    eprintln!("{TRUSTED_BOOTSTRAP}");
    eprintln!("price-endpoint: GET /v1/{} on http://{address}", config.instrument.symbol());
    for &market in config.instrument.markets() {
        let of = config.sources.iter().filter(|(source, _)| source.quotes(market)).map(|(source, _)| source.name());
        eprintln!(
            "{}: median of {}, quotes within {} bps of it, at least {} no older than {} s",
            market.name(),
            of.collect::<Vec<_>>().join(", "),
            config.rules.max_spread_bps,
            config.rules.min_sources,
            config.rules.max_age_secs
        );
    }
    println!("LISTENING {address}");

    let quotes = Arc::new(Quotes::default());
    tokio::spawn(endpoint::poll_sources(Arc::clone(&quotes), client, config.clone()));
    let app = endpoint::router(quotes, &config);
    match axum::serve(listener, app).with_graceful_shutdown(cli::shutdown_signal()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(args: &[&str]) -> Result<EndpointConfig, String> {
        let args = args.iter().map(|a| a.to_string());
        parse(&Flags::parse(args, VALUED, &[]).unwrap()).map(|(_, config)| config)
    }

    fn names(config: &EndpointConfig) -> String {
        config.sources.iter().map(|(source, _)| source.name()).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn each_symbol_has_its_sources() {
        let testnet = config(&[]).unwrap();
        assert_eq!((testnet.instrument, names(&testnet).as_str()), (Instrument::EthUsd, "coinbase kraken bitstamp"));
        let mainnet = config(&["--symbol", "ETHDAI", "--rpc-url", "http://rpc"]).unwrap();
        assert_eq!(names(&mainnet), "coinbase kraken bitstamp chainlink");
        assert_eq!(mainnet.sources[3], (Source::Chainlink, "http://rpc".to_string()));
        // Without Chainlink there is no need for the chain, as long as there are two left.
        let without = config(&["--symbol", "ETHDAI", "--sources", "coinbase,kraken=http://k"]).unwrap();
        assert_eq!(without.sources[1], (Source::Kraken, "http://k".to_string()));
    }

    #[test]
    fn what_could_not_give_an_honest_price_does_not_start() {
        for (args, want) in [
            (&["--symbol", "XAUUSD"][..], "is not ETHUSD or ETHDAI"),
            (&["--symbol", "ETHDAI"], "--rpc-url is required"),
            (&["--sources", "coinbase,chainlink"], "\"chainlink\" is none of ETHUSD's"),
            (&["--sources", "coinbase,binance"], "\"binance\" is none of ETHUSD's"),
            (&["--sources", "kraken,kraken"], "given twice"),
            (&["--sources", "kraken"], "1 sources of ETH-USD"),
            (&["--symbol", "ETHDAI", "--sources", "coinbase,bitstamp"], "1 sources of DAI-USD"),
            (&["--min-sources", "0"], "between 1 and"),
        ] {
            let error = config(args).map(|_| ()).unwrap_err();
            assert!(error.contains(want), "{args:?}: {error}");
        }
    }
}
