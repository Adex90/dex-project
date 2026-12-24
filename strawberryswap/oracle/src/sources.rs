//! The endpoint's upstream prices, all in dollars, and the rules that turn them into the pool's price, or into no price at
//! all.
//!
//! **Each market** (ETH-USD, DAI-USD) has three public sources. The rule fails closed: it takes the median of the fresh
//! quotes, drops any quote farther than `max_spread_bps` from that median, and requires `min_sources` quotes to remain.
//! With fewer there is no price, so the notary attests nothing and the feed goes stale, which DarkPool treats as "no
//! trading". A wrong price would be worse.
//!
//! **The pool's price is in its quote asset**, not in dollars. For one quoted in DAI it is ETH-USD divided by DAI-USD. And
//! when DAI is more than 2 % away from a dollar there is none, however well its sources agree: that is the founder's
//! decision of 24 December 2026 (docs/FAIRLAUNCH_SPEC.md, 4.1).

use std::fmt;

use alloy::primitives::{Address, U256, address, hex};
use serde_json::{Value, json};

use crate::body::Price;

/// How far from a dollar the quote asset may be, in basis points.
pub const BAND_BPS: u128 = 200;

/// Chainlink's DAI / USD on Arbitrum One. [`Source::check`] reads its description before the endpoint uses it.
pub const CHAINLINK_DAI_USD: Address = address!("0xc5C8E77B397E531B8EC06BFb0048328B30E9eCfB");
/// Pyth's DAI/USD.
pub const PYTH_DAI_USD: &str = "b0948a5e5313200c632b51bb5ca32f6de0d36e9950a942d19751e833f70dabfd";
/// Chainlink updates when the price moves 0.1 %, and once a day if it does not: older than that, it has stopped.
const CHAINLINK_MAX_AGE_SECS: u64 = 25 * 3_600;
/// Pyth publishes several times a second.
const PYTH_MAX_AGE_SECS: u64 = 60;

/// What the endpoint watches, in dollars.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Market {
    EthUsd,
    DaiUsd,
}

impl Market {
    pub fn name(self) -> &'static str {
        match self {
            Self::EthUsd => "ETH-USD",
            Self::DaiUsd => "DAI-USD",
        }
    }
}

/// What the endpoint serves: the price of ETH in the pool's quote asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Instrument {
    /// In dollars: for the testnet, whose test token is a dollar by definition.
    EthUsd,
    /// In DAI, and only while DAI is worth a dollar.
    EthDai,
}

impl Instrument {
    pub fn from_symbol(symbol: &str) -> Option<Self> {
        match symbol {
            "ETHUSD" => Some(Self::EthUsd),
            "ETHDAI" => Some(Self::EthDai),
            _ => None,
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::EthUsd => "ETHUSD",
            Self::EthDai => "ETHDAI",
        }
    }

    /// The markets that its price comes from.
    pub fn markets(self) -> &'static [Market] {
        match self {
            Self::EthUsd => &[Market::EthUsd],
            Self::EthDai => &[Market::EthUsd, Market::DaiUsd],
        }
    }

    /// The price to serve at `now`, or why there is none.
    pub fn price(self, quotes: &[Quote], now: u64, rules: &Rules) -> Result<Price, NoPrice> {
        let of = |market| {
            let quotes: Vec<Quote> = quotes.iter().filter(|q| q.market == market).copied().collect();
            aggregate(&quotes, now, rules).map_err(|why| NoPrice::Market(market, why))
        };
        let eth = of(Market::EthUsd)?;
        match self {
            Self::EthUsd => Ok(eth),
            Self::EthDai => {
                let dai = of(Market::DaiUsd)?;
                if dai.units().abs_diff(Price::ONE) * 10_000 > Price::ONE * BAND_BPS {
                    return Err(NoPrice::OffTheDollar(dai));
                }
                Ok(Price::from_units(eth.units() * Price::ONE / dai.units()))
            }
        }
    }
}

/// A public source of prices in dollars (no API key).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Source {
    Coinbase,
    Kraken,
    Bitstamp,
    Pyth,
    /// Read from the chain, at the address of its feed: its base URL is the chain's JSON-RPC.
    Chainlink,
}

impl Source {
    pub const ALL: [Self; 5] = [Self::Coinbase, Self::Kraken, Self::Bitstamp, Self::Pyth, Self::Chainlink];

    pub fn name(self) -> &'static str {
        match self {
            Self::Coinbase => "coinbase",
            Self::Kraken => "kraken",
            Self::Bitstamp => "bitstamp",
            Self::Pyth => "pyth",
            Self::Chainlink => "chainlink",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.name() == name)
    }

    /// The public API's base URL. Chainlink's is the operator's own RPC, so it has no default.
    pub fn default_base(self) -> Option<&'static str> {
        match self {
            Self::Coinbase => Some("https://api.exchange.coinbase.com"),
            Self::Kraken => Some("https://api.kraken.com"),
            Self::Bitstamp => Some("https://www.bitstamp.net"),
            Self::Pyth => Some("https://hermes.pyth.network"),
            Self::Chainlink => None,
        }
    }

    /// Whether it has a price for this market. Coinbase turned DAI into USDS in May 2026 and Bitstamp stopped trading it in
    /// August, so DAI's third and second source are Pyth and Chainlink, which gather it from many places.
    pub fn quotes(self, market: Market) -> bool {
        match market {
            Market::EthUsd => matches!(self, Self::Coinbase | Self::Kraken | Self::Bitstamp),
            Market::DaiUsd => matches!(self, Self::Kraken | Self::Pyth | Self::Chainlink),
        }
    }

    /// The request for its price of `market`, one that it quotes.
    pub fn request(self, http: &reqwest::Client, base: &str, market: Market) -> reqwest::RequestBuilder {
        let base = base.trim_end_matches('/');
        let path = match (self, market) {
            (Self::Chainlink, _) => return call(http, base, "0xfeaf968c"), // latestRoundData()
            (Self::Pyth, _) => format!("/v2/updates/price/latest?ids[]={PYTH_DAI_USD}&parsed=true"),
            (Self::Coinbase, _) => "/products/ETH-USD/ticker".to_string(),
            (Self::Kraken, Market::EthUsd) => "/0/public/Ticker?pair=ETHUSD".to_string(),
            (Self::Kraken, Market::DaiUsd) => "/0/public/Ticker?pair=DAIUSD".to_string(),
            (Self::Bitstamp, _) => "/api/v2/ticker/ethusd/".to_string(),
        };
        http.get(format!("{base}{path}"))
    }

    /// The price in its answer. Every source writes it as a string, so it is parsed exactly: no floating point anywhere.
    pub fn parse(self, answer: &Value, now: u64) -> Result<Price, SourceError> {
        let format = |m: String| SourceError::Format(format!("{}: {m}", self.name()));
        let text = match self {
            // {"price":"3456.78","time":"…",…}: the last trade
            Self::Coinbase => answer["price"].as_str(),
            // {"error":[],"result":{"XETHZUSD":{"c":["3456.78000","0.010"],…}}}: the last trade
            Self::Kraken => {
                if answer["error"].as_array().is_some_and(|e| !e.is_empty()) {
                    return Err(SourceError::Upstream(format!("kraken: {}", answer["error"])));
                }
                answer["result"].as_object().and_then(|r| r.values().next()).and_then(|pair| pair["c"][0].as_str())
            }
            // {"last":"3456.78","timestamp":"…",…}
            Self::Bitstamp => answer["last"].as_str(),
            // {"parsed":[{"id":"…","price":{"price":"99987654","conf":"…","expo":-8,"publish_time":1767225600},…}]}
            Self::Pyth => {
                let feed = &answer["parsed"][0];
                if feed["id"].as_str().map(|id| id.trim_start_matches("0x")) != Some(PYTH_DAI_USD) {
                    return Err(format("another feed".into()));
                }
                if feed["price"]["expo"].as_i64() != Some(-8) {
                    return Err(format(format!("an exponent of {}, not -8", feed["price"]["expo"])));
                }
                let price = feed["price"]["price"].as_str().and_then(|p| p.parse().ok());
                let at = feed["price"]["publish_time"].as_u64().unwrap_or(0);
                return eight_decimals(price, at, now, PYTH_MAX_AGE_SECS).map_err(format);
            }
            // {"result":"0x…"}: roundId, answer, startedAt, updatedAt, answeredInRound
            Self::Chainlink => {
                let words = words(answer).map_err(format)?;
                let [_, price, _, at, _] = words[..] else { return Err(format("not a round".into())) };
                return eight_decimals(price.try_into().ok(), at.saturating_to(), now, CHAINLINK_MAX_AGE_SECS)
                    .map_err(format);
            }
        };
        let text = text.ok_or_else(|| format("no price in the ticker".into()))?;
        Price::parse_quote(text).map_err(|e| format(format!("{text:?}: {e}")))
    }

    /// Before the endpoint relies on a feed that it finds by address: that this is the one, on this chain. The other
    /// sources name what they answer about.
    pub async fn check(self, http: &reqwest::Client, base: &str) -> Result<(), String> {
        if self != Self::Chainlink {
            return Ok(());
        }
        let read = async |selector: &str| -> Result<Vec<U256>, String> {
            // Never the URL: it may hold an API key.
            let failed = |e: reqwest::Error| crate::error_chain(&e.without_url());
            words(&call(http, base, selector).send().await.map_err(failed)?.json::<Value>().await.map_err(failed)?)
        };
        // A string in the ABI: an offset, its length and its bytes.
        let described = read("0x7284e416").await.map_err(|e| format!("chainlink: {e}"))?; // description()
        let name: [U256; 3] = [U256::from(32), U256::from(9), U256::from_be_slice(&padded(b"DAI / USD"))];
        let decimals = read("0x313ce567").await.map_err(|e| format!("chainlink: {e}"))?; // decimals()
        if described != name || decimals != [U256::from(8)] {
            return Err(format!("chainlink: {CHAINLINK_DAI_USD} on this chain is not the DAI / USD feed"));
        }
        Ok(())
    }
}

fn padded(text: &[u8]) -> [u8; 32] {
    let mut word = [0; 32];
    word[..text.len()].copy_from_slice(text);
    word
}

/// An `eth_call` to Chainlink's feed.
fn call(http: &reqwest::Client, rpc: &str, selector: &str) -> reqwest::RequestBuilder {
    let call = json!([{ "to": CHAINLINK_DAI_USD, "data": selector }, "latest"]);
    http.post(rpc).json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": call }))
}

/// The words that an `eth_call` returned.
fn words(answer: &Value) -> Result<Vec<U256>, String> {
    if !answer["error"].is_null() {
        return Err(format!("the RPC refused: {}", answer["error"]["message"]));
    }
    let bytes = answer["result"].as_str().and_then(|r| hex::decode(r).ok()).ok_or("no result")?;
    if bytes.is_empty() || bytes.len() % 32 != 0 {
        return Err("no contract there answers that".into());
    }
    Ok(bytes.chunks(32).map(U256::from_be_slice).collect())
}

/// An integer with eight decimals, of an observation that must not be older than `max_age`.
fn eight_decimals(price: Option<u64>, at: u64, now: u64, max_age: u64) -> Result<Price, String> {
    let price = price.filter(|&p| p > 0).ok_or("no price")?;
    if at.saturating_add(max_age) < now {
        return Err(format!("its last price is {} s old", now - at));
    }
    Ok(Price::from_units(u128::from(price) * (Price::ONE / 100_000_000)))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SourceError {
    Upstream(String),
    Format(String),
}

impl fmt::Display for SourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Upstream(m) | Self::Format(m) => f.write_str(m),
        }
    }
}

/// One source's last price of a market and when the endpoint received it (Unix seconds).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Quote {
    pub market: Market,
    pub source: Source,
    pub price: Price,
    pub received_at: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rules {
    /// A quote older than this is ignored.
    pub max_age_secs: u64,
    /// A quote farther than this from the median is ignored (basis points).
    pub max_spread_bps: u128,
    /// Quotes that must remain for a price to be served.
    pub min_sources: usize,
}

impl Rules {
    /// Two of three sources, within 1 % of their median, received in the last 10 s.
    pub const DEFAULT: Self = Self { max_age_secs: 10, max_spread_bps: 100, min_sources: 2 };
}

/// Why a market has no price.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoMedian {
    /// Fewer fresh quotes than the rule requires.
    TooFewFresh { fresh: usize, required: usize },
    /// The fresh quotes disagree: too few lie near their median.
    Disagreement { agreeing: usize, required: usize },
}

impl fmt::Display for NoMedian {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooFewFresh { fresh, required } => write!(f, "{fresh} fresh quotes, {required} required"),
            Self::Disagreement { agreeing, required } => {
                write!(f, "the sources disagree: {agreeing} near the median, {required} required")
            }
        }
    }
}

/// Why the endpoint serves no price.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoPrice {
    Market(Market, NoMedian),
    /// The pool's quote asset is at this many dollars.
    OffTheDollar(Price),
}

impl fmt::Display for NoPrice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Market(market, why) => write!(f, "{}: {why}", market.name()),
            Self::OffTheDollar(price) => {
                write!(f, "DAI is at ${price}, more than {} % away from a dollar", BAND_BPS / 100)
            }
        }
    }
}

/// The median of the units (the lower middle's and upper middle's mean, rounded down, for an even count).
fn median(prices: &mut [u128]) -> u128 {
    prices.sort_unstable();
    let n = prices.len();
    if n % 2 == 1 {
        prices[n / 2]
    } else {
        prices[n / 2 - 1] / 2 + prices[n / 2] / 2 + (prices[n / 2 - 1] % 2 + prices[n / 2] % 2) / 2
    }
}

/// One market's price at `now`, or why there is none.
pub fn aggregate(quotes: &[Quote], now: u64, rules: &Rules) -> Result<Price, NoMedian> {
    let required = rules.min_sources.max(1);
    let mut fresh: Vec<u128> = quotes
        .iter()
        .filter(|q| q.received_at <= now && now - q.received_at <= rules.max_age_secs && q.price.units() > 0)
        .map(|q| q.price.units())
        .collect();
    if fresh.len() < required {
        return Err(NoMedian::TooFewFresh { fresh: fresh.len(), required });
    }
    let center = median(&mut fresh);
    let mut agreeing: Vec<u128> = fresh
        .into_iter()
        .filter(|&p| p.abs_diff(center) * 10_000 <= center.saturating_mul(rules.max_spread_bps))
        .collect();
    if agreeing.len() < required {
        return Err(NoMedian::Disagreement { agreeing: agreeing.len(), required });
    }
    Ok(Price::from_units(median(&mut agreeing)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: u64 = 1_767_225_600;

    fn q(source: Source, price: &str, received_at: u64) -> Quote {
        Quote { market: Market::EthUsd, source, price: Price::parse_quote(price).unwrap(), received_at }
    }

    fn dai(source: Source, price: &str) -> Quote {
        Quote { market: Market::DaiUsd, ..q(source, price, NOW) }
    }

    #[test]
    fn each_exchanges_ticker_format_parses_exactly() {
        let p = |e: Source, v: Value| e.parse(&v, NOW).map(|p| p.to_string());
        assert_eq!(
            p(Source::Coinbase, json!({"price": "3456.78", "time": "2026-01-01T00:00:00Z"})).unwrap(),
            "3456.78"
        );
        assert_eq!(
            p(Source::Kraken, json!({"error": [], "result": {"XETHZUSD": {"c": ["3456.78000", "0.010"]}}})).unwrap(),
            "3456.78"
        );
        assert_eq!(p(Source::Bitstamp, json!({"last": "3456.78", "timestamp": "1767225600"})).unwrap(), "3456.78");
        assert!(p(Source::Kraken, json!({"error": ["EService:Unavailable"], "result": {}})).is_err());
        assert!(p(Source::Coinbase, json!({"price": 3456.78})).is_err(), "a JSON number is refused: no float parsing");
        assert!(p(Source::Bitstamp, json!({"last": "-1"})).is_err());
        assert!(p(Source::Coinbase, json!({"message": "NotFound"})).is_err());
        assert_eq!(Source::from_name("kraken"), Some(Source::Kraken));
        assert_eq!(Source::from_name("binance"), None);
    }

    fn pyth(id: &str, price: &str, expo: i64, publish_time: u64) -> Value {
        let price = json!({ "price": price, "conf": "45000", "expo": expo, "publish_time": publish_time });
        json!({ "binary": { "encoding": "hex", "data": ["504e"] }, "parsed": [{ "id": id, "price": price }] })
    }

    fn round(answer: U256, updated_at: u64) -> Value {
        let words = [U256::from(7), answer, U256::from(1), U256::from(updated_at), U256::from(7)];
        json!({ "jsonrpc": "2.0", "id": 1, "result": hex::encode_prefixed(words.map(|w| w.to_be_bytes::<32>()).concat()) })
    }

    #[test]
    fn pyth_and_chainlink_answer_with_eight_decimals_and_a_time() {
        let read = |s: Source, v: Value| s.parse(&v, NOW).map(|p| p.to_string()).map_err(|e| e.to_string());
        assert_eq!(read(Source::Pyth, pyth(PYTH_DAI_USD, "99987654", -8, NOW)).unwrap(), "0.99987654");
        assert_eq!(read(Source::Chainlink, round(U256::from(99_987_654), NOW)).unwrap(), "0.99987654");
        // Chainlink writes once a day if nothing moves; Pyth, all the time.
        assert_eq!(read(Source::Chainlink, round(U256::from(100_000_000), NOW - 25 * 3_600)).unwrap(), "1.0");
        for (source, answer, want) in [
            (Source::Chainlink, round(U256::from(100_000_000), NOW - 25 * 3_600 - 1), "is 90001 s old"),
            (Source::Pyth, pyth(PYTH_DAI_USD, "100000000", -8, NOW - 61), "is 61 s old"),
            (Source::Pyth, pyth("ff61", "100000000", -8, NOW), "another feed"),
            (Source::Pyth, pyth(PYTH_DAI_USD, "100000", -5, NOW), "an exponent of -5"),
            (Source::Pyth, pyth(PYTH_DAI_USD, "-1", -8, NOW), "no price"),
            (Source::Pyth, json!({ "parsed": [] }), "another feed"),
            (Source::Chainlink, round(U256::MAX, NOW), "no price"), // −1
            (Source::Chainlink, round(U256::ZERO, NOW), "no price"),
            (Source::Chainlink, json!({ "result": "0x" }), "no contract there"),
            (Source::Chainlink, json!({ "result": format!("0x{:064x}", 1) }), "not a round"),
            (Source::Chainlink, json!({ "error": { "message": "limit exceeded" } }), "limit exceeded"),
        ] {
            let error = read(source, answer).unwrap_err();
            assert!(error.contains(want), "{want}: {error}");
        }
    }

    /// ETH at 3,456.78 dollars, and DAI at this many by all its sources.
    fn with_dai_at(price: &str) -> Result<String, NoPrice> {
        let quotes = [
            q(Source::Coinbase, "3456.78", NOW),
            q(Source::Kraken, "3456.78", NOW),
            dai(Source::Kraken, price),
            dai(Source::Pyth, price),
            dai(Source::Chainlink, price),
        ];
        Instrument::EthDai.price(&quotes, NOW, &Rules::DEFAULT).map(|p| p.to_string())
    }

    #[test]
    fn the_price_is_in_dai_and_there_is_none_when_dai_is_not_a_dollar() {
        assert_eq!(with_dai_at("1.00").unwrap(), "3456.78");
        // A cheaper DAI: more of them for one ETH. Rounded down at the tenth decimal.
        assert_eq!(with_dai_at("0.9990").unwrap(), "3460.2402402402");
        assert_eq!(with_dai_at("1.0010").unwrap(), "3453.3266733266");
        // 2 % away it still is one, on both sides; a hair more, and it is not.
        assert_eq!(with_dai_at("0.98").unwrap(), "3527.3265306122");
        assert_eq!(with_dai_at("1.02").unwrap(), "3389.0");
        for off in ["0.9799999999", "1.0200000001", "0.5", "0.0000000001", "3.0"] {
            let why = with_dai_at(off).unwrap_err();
            assert_eq!(why, NoPrice::OffTheDollar(Price::parse_quote(off).unwrap()));
        }
        let why = with_dai_at("0.9712").unwrap_err().to_string();
        assert_eq!(why, "DAI is at $0.9712, more than 2 % away from a dollar");
    }

    #[test]
    fn each_market_needs_its_own_sources() {
        let price = |quotes: &[Quote]| Instrument::EthDai.price(quotes, NOW, &Rules::DEFAULT);
        let eth = [q(Source::Coinbase, "3456.78", NOW), q(Source::Bitstamp, "3456.78", NOW)];
        // Kraken is gone, and the other two agree.
        let two = [dai(Source::Pyth, "0.9991"), dai(Source::Chainlink, "0.9989")];
        assert_eq!(price(&[&eth[..], &two].concat()).unwrap().to_string(), "3460.2402402402");
        // One for DAI is not enough, however many there are for ETH; nor the other way round.
        let few = NoMedian::TooFewFresh { fresh: 1, required: 2 };
        assert_eq!(price(&[&eth[..], &two[..1]].concat()), Err(NoPrice::Market(Market::DaiUsd, few)));
        assert_eq!(price(&[&eth[..1], &two].concat()), Err(NoPrice::Market(Market::EthUsd, few)));
        // Its sources disagree: nobody knows what DAI is worth, even if the middle looks like a dollar.
        let split = [dai(Source::Pyth, "1.012"), dai(Source::Chainlink, "0.988")];
        let apart = NoMedian::Disagreement { agreeing: 0, required: 2 };
        assert_eq!(price(&[&eth[..], &split].concat()), Err(NoPrice::Market(Market::DaiUsd, apart)));
        // Without DAI in it, the price does not look at DAI.
        let testnet = Instrument::EthUsd.price(&[&eth[..], &[dai(Source::Pyth, "0.5")]].concat(), NOW, &Rules::DEFAULT);
        assert_eq!(testnet.unwrap().to_string(), "3456.78");
    }

    #[test]
    fn every_market_of_every_instrument_has_three_sources() {
        for symbol in ["ETHUSD", "ETHDAI"] {
            let instrument = Instrument::from_symbol(symbol).unwrap();
            assert_eq!(instrument.symbol(), symbol);
            for &market in instrument.markets() {
                assert_eq!(Source::ALL.into_iter().filter(|s| s.quotes(market)).count(), 3, "{}", market.name());
            }
        }
        assert_eq!(Instrument::from_symbol("ETHLUSD"), None);
    }

    #[test]
    fn the_median_of_fresh_agreeing_quotes_is_served() {
        let now = 1_767_225_600;
        let r = Rules::DEFAULT;
        let quotes = [
            q(Source::Coinbase, "3456.78", now),
            q(Source::Kraken, "3457.10", now - 2),
            q(Source::Bitstamp, "3455.00", now - 9),
        ];
        assert_eq!(aggregate(&quotes, now, &r).unwrap().to_string(), "3456.78");
        // Two quotes: their mean.
        assert_eq!(aggregate(&quotes[..2], now, &r).unwrap().to_string(), "3456.94");
        // The mean of two prices rounds down at the tenth decimal.
        let odd = [q(Source::Coinbase, "1.0000000001", now), q(Source::Kraken, "1.0000000002", now)];
        assert_eq!(aggregate(&odd, now, &r).unwrap().to_string(), "1.0000000001");
    }

    #[test]
    fn stale_or_future_quotes_do_not_count() {
        let now = 1_767_225_600;
        let r = Rules::DEFAULT;
        let quotes = [
            q(Source::Coinbase, "3456.78", now),
            q(Source::Kraken, "3457.10", now - 11),
            q(Source::Bitstamp, "3455.00", now + 1),
        ];
        assert_eq!(aggregate(&quotes, now, &r), Err(NoMedian::TooFewFresh { fresh: 1, required: 2 }));
        assert_eq!(aggregate(&[], now, &r), Err(NoMedian::TooFewFresh { fresh: 0, required: 2 }));
    }

    /// One exchange printing a wrong price is outvoted; two disagreeing exchanges and no third mean no price.
    #[test]
    fn an_outlier_is_dropped_and_a_split_serves_nothing() {
        let now = 1_767_225_600;
        let r = Rules::DEFAULT;
        let outlier =
            [q(Source::Coinbase, "3456.78", now), q(Source::Kraken, "3457.10", now), q(Source::Bitstamp, "34.56", now)];
        assert_eq!(aggregate(&outlier, now, &r).unwrap().to_string(), "3456.94");
        let split = [q(Source::Coinbase, "3456.78", now), q(Source::Kraken, "3600.00", now)];
        assert_eq!(aggregate(&split, now, &r), Err(NoMedian::Disagreement { agreeing: 0, required: 2 }));
        // Exactly 1 % away still agrees; just past it does not.
        let edge =
            [q(Source::Coinbase, "1000.0", now), q(Source::Kraken, "1000.0", now), q(Source::Bitstamp, "1010.0", now)];
        assert_eq!(aggregate(&edge, now, &r).unwrap().to_string(), "1000.0");
        let wide = Rules { min_sources: 3, ..r };
        assert_eq!(aggregate(&edge, now, &wide).unwrap().to_string(), "1000.0");
        let past = [
            q(Source::Coinbase, "1000.0", now),
            q(Source::Kraken, "1000.0", now),
            q(Source::Bitstamp, "1010.0000000001", now),
        ];
        assert_eq!(aggregate(&past, now, &wide), Err(NoMedian::Disagreement { agreeing: 2, required: 3 }));
    }
}
