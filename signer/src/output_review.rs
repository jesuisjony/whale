use crate::{
    abi, evm,
    policy::{Decision, Policy},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Market {
    pub chain: u64,
    pub sold: [u8; 20],
    pub bought: [u8; 20],
    pub debit: u128,
}

pub struct Observation {
    pub market: Market,
    pub observed: u64,
    pub required: u128,
}

pub fn verified(
    market: Market,
    minimum: u128,
    observation: &Observation,
    now: u64,
    max_age: u64,
) -> bool {
    market == observation.market
        && market.sold != market.bought
        && market.debit != 0
        && observation.required != 0
        && minimum >= observation.required
        && now
            .checked_sub(observation.observed)
            .is_some_and(|age| age <= max_age)
}

pub fn terms(chain: u64, value: u128, data: &[u8]) -> Option<(Market, u128)> {
    let swap = abi::swap_terms(data)?;
    let abi::Route::Lifi {
        output, minimum, ..
    } = swap.route
    else {
        return None;
    };
    let (sold, amount) = swap.sell?;
    let debit = if sold == [0; 20] {
        value
    } else if value == 0 {
        amount
    } else {
        return None;
    };
    Some((
        Market {
            chain,
            sold,
            bought: output,
            debit,
        },
        minimum,
    ))
}

pub fn review(
    policy: &Policy,
    tx: &evm::Tx,
    own: [u8; 20],
    now: u64,
    max_age: u64,
    independent: impl FnOnce(Market) -> Option<Observation>,
) -> Decision {
    let mut decision = policy.check_evm(tx, own);
    if decision.reasons.is_empty()
        && !terms(tx.chain_id, tx.value, &tx.data).is_some_and(|(market, minimum)| {
            independent(market).is_some_and(|quote| verified(market, minimum, &quote, now, max_age))
        })
    {
        decision
            .reasons
            .push("independent LI.FI output check failed".into());
    }
    decision
}

use crypto_bigint::U768;
use serde_json::Value;

fn positive(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|x| (1..=9_007_199_254_740_991).contains(x))
}

fn unsigned(value: &Value, bits: u32) -> Option<U768> {
    let text = value.as_str()?;
    if text.len() > 77 || text.starts_with('0') || !text.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let n = U768::from_str_radix_vartime(text, 10).ok()?;
    (n != U768::ZERO && n.bit_width() <= bits).then_some(n)
}

fn unique<'a>(rows: &'a Value, chain: u64, key: &str, value: &str) -> Option<&'a Value> {
    let mut matches = rows
        .as_array()?
        .iter()
        .filter(|r| r["chain"] == chain && r[key] == value);
    let row = matches.next()?;
    matches.next().is_none().then_some(row)
}

pub fn independent_floor(
    market: Market,
    minimum: u128,
    now: u64,
    feeds: &str,
    rounds: &str,
) -> bool {
    let check = || -> Option<bool> {
        let feeds: Value = serde_json::from_str(feeds).ok()?;
        let rounds: Value = serde_json::from_str(rounds).ok()?;
        if market.chain == 0 || market.sold == market.bought || market.debit == 0 {
            return None;
        }
        let leg = |token| {
            let asset = format!("0x{}", hex::encode(token));
            let feed = unique(&feeds, market.chain, "token", &asset)?;
            let proxy = feed["proxy"].as_str()?;
            let address = proxy.strip_prefix("0x")?;
            if address.len() != 40
                || !address
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                || address.bytes().all(|b| b == b'0')
            {
                return None;
            }
            let round = unique(&rounds, market.chain, "proxy", proxy)?;
            let decimals = feed["decimals"].as_u64()?;
            let units = feed["units"].as_u64()?;
            if decimals > 36
                || units > 36
                || round["provider"] != "chainlink-usd"
                || round["decimals"] != decimals
                || unsigned(&round["roundId"], 80)? != unsigned(&round["answeredInRound"], 80)?
                || now.checked_sub(positive(&round["updatedAt"])?)? > positive(&feed["heartbeat"])?
            {
                return None;
            }
            let scale =
                (0..units + decimals).fold(U768::ONE, |n, _| n.wrapping_mul(&U768::from(10u64)));
            Some((proxy, unsigned(&round["answer"], 255)?, scale))
        };
        let (a, sold, sold_scale) = leg(market.sold)?;
        let (b, bought, bought_scale) = leg(market.bought)?;
        let left = U768::from(minimum)
            .wrapping_mul(&bought)
            .wrapping_mul(&sold_scale);
        let right = U768::from(market.debit)
            .wrapping_mul(&sold)
            .wrapping_mul(&bought_scale);
        Some(a != b && left >= right)
    };
    check().unwrap_or(false)
}

#[derive(Default)]
pub struct Snapshot {
    pub feeds: String,
    pub rounds: String,
    pub atomic_delivery: Option<[u8; 32]>,
}

impl Snapshot {
    pub fn from_environment() -> Self {
        Self {
            feeds: std::env::var("WHALE_LIFI_FEEDS").unwrap_or_default(),
            rounds: std::env::var("WHALE_LIFI_ROUNDS").unwrap_or_default(),
            atomic_delivery: None,
        }
    }

    pub fn permits(&self, tx: &evm::Tx) -> bool {
        if !matches!(
            abi::swap_terms(&tx.data).map(|s| s.route),
            Some(abi::Route::Lifi { .. })
        ) {
            return true;
        }
        let Some((market, minimum)) = terms(tx.chain_id, tx.value, &tx.data) else {
            return false;
        };
        let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
            return false;
        };
        independent_floor(market, minimum, now.as_secs(), &self.feeds, &self.rounds)
            && self.atomic_delivery == Some(evm::signing_hash(tx))
    }
}

pub fn permits(tx: &evm::Tx) -> bool {
    Snapshot::from_environment().permits(tx)
}
