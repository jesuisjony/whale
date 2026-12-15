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
