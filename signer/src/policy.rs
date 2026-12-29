use crate::abi;
use crate::bridge_tokens;
use crate::evm::{self, Call};
use crate::hypercore::{self, Action, Grouping, Network, OrderType, Tif, Tpsl};
use crate::jupiter;
use crate::solana::{self, Message};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

mod btc;

pub struct Policy {
    pub lifi_snapshot: crate::output_review::Snapshot,
    evm_chains: HashSet<u64>,
    routers: BTreeMap<u64, HashSet<[u8; 20]>>,
    settlers: BTreeMap<u64, HashSet<[u8; 20]>>,
    kyber_executors: BTreeMap<u64, HashSet<[u8; 20]>>,
    bridges: BTreeMap<u64, BTreeMap<String, [u8; 20]>>,
    max_bridge_fee_bps: Option<u128>,
    bridge_prices: BTreeMap<String, u128>,
    bridge_prices_expire_at: Option<u64>,
    evm_destinations: HashSet<[u8; 20]>,
    max_value_wei: Option<u128>,
    max_fee_wei: Option<u128>,
    allow_undecoded_router_calls: bool,
    solana_programs: HashSet<[u8; 32]>,
    solana_destinations: HashSet<[u8; 32]>,
    token_account_destinations: HashSet<[u8; 32]>,
    max_priority_lamports: Option<u128>,
    hypercore: Option<(Network, Option<u64>)>,
    bitcoin: Option<btc::BitcoinPolicy>,
    pub daily_limits: BTreeMap<String, u128>,
}

pub struct Decision {
    pub reasons: Vec<String>,
    pub spend: Vec<(String, u128)>,
}

impl Decision {
    pub fn allowed(&self) -> bool {
        self.reasons.is_empty()
    }
}

const LIFI_DIAMOND: &str = "1231deb6f5749ef6ce6943a275a1d3e7486f4eae";
const LAMPORTS_PER_SIGNATURE: u128 = 5_000;
const MAX_TOKEN_ACCOUNT_RENT_LAMPORTS: u128 = (128 + 512) * 6_960;
const SYSTEM: &str = "11111111111111111111111111111111";
const COMPUTE_BUDGET: &str = "ComputeBudget111111111111111111111111111111";
const TOKEN: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOCIATED_TOKEN: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const WSOL_MINT: &str = "So11111111111111111111111111111111111111112";
const JITO_TIPS: [&str; 8] = [
    "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
    "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
    "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
    "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
    "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
    "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
    "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
    "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];

fn text_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn amount(value: Option<&Value>, name: &str) -> Result<u128, String> {
    value
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{name} must be a decimal string"))?
        .parse()
        .map_err(|_| format!("{name} is not a whole number"))
}

fn optional_amount(value: Option<&Value>, name: &str) -> Result<Option<u128>, String> {
    value.map(|value| amount(Some(value), name)).transpose()
}

fn addresses_by_chain(
    value: Option<&Value>,
    name: &str,
) -> Result<BTreeMap<u64, HashSet<[u8; 20]>>, String> {
    let mut out = BTreeMap::new();
    if let Some(map) = value.and_then(Value::as_object) {
        for (chain, list) in map {
            let id: u64 = chain
                .parse()
                .map_err(|_| format!("{name} chain {chain} is not a number"))?;
            let set = text_list(Some(list))
                .iter()
                .map(|item| evm::parse_address(item))
                .collect::<Result<HashSet<_>, _>>()?;
            out.insert(id, set);
        }
    }
    Ok(out)
}

fn bridges_by_chain(
    value: Option<&Value>,
) -> Result<BTreeMap<u64, BTreeMap<String, [u8; 20]>>, String> {
    let mut out = BTreeMap::new();
    if let Some(map) = value.and_then(Value::as_object) {
        for (chain, providers) in map {
            let id: u64 = chain
                .parse()
                .map_err(|_| format!("bridge chain {chain} is not a number"))?;
            let mut listed = BTreeMap::new();
            for (provider, address) in providers
                .as_object()
                .ok_or("evm.bridges maps a chain to provider addresses")?
            {
                let text = address
                    .as_str()
                    .ok_or_else(|| format!("bridge {provider} on {chain} must be an address"))?;
                listed.insert(provider.clone(), evm::parse_address(text)?);
            }
            out.insert(id, listed);
        }
    }
    Ok(out)
}

impl Policy {
    pub fn parse(file: &Value) -> Result<Policy, String> {
        if file.get("version").and_then(Value::as_u64) != Some(1) {
            return Err("policy version must be 1".into());
        }
        let evm = file.get("evm").cloned().unwrap_or(Value::Null);
        let sol = file.get("solana").cloned().unwrap_or(Value::Null);
        let hyper = file.get("hypercore").cloned().unwrap_or(Value::Null);
        let coin = file.get("bitcoin").cloned().unwrap_or(Value::Null);
        let routers = addresses_by_chain(evm.get("routers"), "router")?;
        let settlers = addresses_by_chain(evm.get("settlers"), "settler")?;
        let kyber_executors = addresses_by_chain(evm.get("kyberExecutors"), "kyber executor")?;
        let bridges = bridges_by_chain(evm.get("bridges"))?;
        let mut daily_limits = BTreeMap::new();
        for section in [&evm, &sol, &hyper, &coin] {
            if let Some(map) = section.get("dailyLimits").and_then(Value::as_object) {
                for (key, limit) in map {
                    let normalized = if key.contains(":0x") {
                        key.to_lowercase()
                    } else {
                        key.clone()
                    };
                    daily_limits.insert(
                        normalized,
                        amount(Some(limit), &format!("dailyLimits.{key}"))?,
                    );
                }
            }
        }
        let base = [SYSTEM, COMPUTE_BUDGET, TOKEN, TOKEN_2022, ASSOCIATED_TOKEN];
        Ok(Policy {
            lifi_snapshot: crate::output_review::Snapshot::from_environment(),
            evm_chains: evm
                .get("chains")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(Value::as_u64).collect())
                .unwrap_or_default(),
            routers,
            settlers,
            kyber_executors,
            bridges,
            bridge_prices: evm
                .get("bridgePrices")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .map(|(symbol, value)| {
                    Ok::<_, String>((symbol.clone(), amount(Some(value), "bridgePrices")?))
                })
                .collect::<Result<_, _>>()?,
            bridge_prices_expire_at: evm.get("bridgePricesExpireAt").and_then(Value::as_u64),
            max_bridge_fee_bps: evm
                .get("maxBridgeFeeBps")
                .map(|value| {
                    value
                        .as_u64()
                        .filter(|bps| *bps <= 10_000)
                        .map(u128::from)
                        .ok_or("evm.maxBridgeFeeBps must be a whole number from 0 to 10000")
                })
                .transpose()?,
            evm_destinations: text_list(evm.get("destinations"))
                .iter()
                .map(|item| evm::parse_address(item))
                .collect::<Result<_, _>>()?,
            max_value_wei: optional_amount(evm.get("maxValueWei"), "evm.maxValueWei")?,
            max_fee_wei: optional_amount(evm.get("maxFeeWei"), "evm.maxFeeWei")?,
            allow_undecoded_router_calls: evm
                .get("allowUndecodedRouterCalls")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            solana_programs: base
                .iter()
                .map(|item| item.to_string())
                .chain(text_list(sol.get("programs")))
                .map(|item| solana::key(&item))
                .collect::<Result<_, _>>()?,
            solana_destinations: text_list(sol.get("destinations"))
                .iter()
                .map(|item| solana::key(item))
                .collect::<Result<_, _>>()?,
            token_account_destinations: text_list(sol.get("tokenAccountDestinations"))
                .iter()
                .map(|item| solana::key(item))
                .collect::<Result<_, _>>()?,
            max_priority_lamports: optional_amount(
                sol.get("maxPriorityLamports"),
                "solana.maxPriorityLamports",
            )?,
            hypercore: if hyper.is_null() {
                None
            } else {
                Some((
                    Network::parse(hyper.get("network").and_then(Value::as_str))
                        .map_err(|error| format!("hypercore.{error}"))?,
                    hyper
                        .get("maxLeverage")
                        .map(|value| {
                            value
                                .as_u64()
                                .filter(|leverage| (1..=50).contains(leverage))
                                .ok_or("hypercore.maxLeverage must be a whole number from 1 to 50")
                        })
                        .transpose()?,
                ))
            },
            bitcoin: btc::BitcoinPolicy::parse(&coin)?,
            daily_limits,
        })
    }

    fn spend(&self, decision: &mut Decision, key: String, value: u128) {
        if value == 0 {
            return;
        }
        if let Some(limit) = self.daily_limits.get(&key)
            && value > *limit
        {
            decision.reasons.push(format!(
                "{value} of {key} is above its whole {limit} daily limit"
            ));
        }
        decision.spend.push((key, value));
    }

    pub fn check_evm(&self, tx: &evm::Tx, own: [u8; 20]) -> Decision {
        let mut decision = Decision {
            reasons: vec![],
            spend: vec![],
        };
        let chain = tx.chain_id;
        if !self.evm_chains.contains(&chain) {
            decision
                .reasons
                .push(format!("chain {chain} is not in the policy"));
            return decision;
        }
        let l1_budget = match evm::l1_data_fee(chain) {
            evm::L1DataFee::None | evm::L1DataFee::Unbounded => 0,
            evm::L1DataFee::Budget {
                max_data_bytes,
                max_fee_wei,
            } => {
                if tx.data.len() > max_data_bytes {
                    decision.reasons.push(format!(
                        "calldata of {} bytes is above the {max_data_bytes}-byte cap the L1 fee budget covers",
                        tx.data.len()
                    ));
                }
                max_fee_wei
            }
        };
        let routers = self.routers.get(&chain).cloned().unwrap_or_default();
        let bridges = self.bridges.get(&chain).cloned().unwrap_or_default();
        let key = |token: [u8; 20]| format!("{chain}:0x{}", hex::encode(token));
        let native = format!("{chain}:native");
        if tx.max_priority_fee > tx.max_fee {
            decision
                .reasons
                .push("maxPriorityFeePerGas is above maxFeePerGas".into());
        }
        match u128::from(tx.gas)
            .checked_mul(tx.max_fee)
            .and_then(|fee| fee.checked_add(l1_budget))
        {
            Some(fee) if self.max_fee_wei.is_none_or(|cap| fee <= cap) => {
                self.spend(&mut decision, native.clone(), fee)
            }
            Some(fee) => decision.reasons.push(format!(
                "gas times maxFeePerGas plus the L1 fee budget, {fee}, is above the {} wei fee cap",
                self.max_fee_wei.unwrap_or_default()
            )),
            None => decision
                .reasons
                .push("gas times maxFeePerGas plus the L1 fee budget is more than 2^128".into()),
        }
        let contract_value = |decision: &mut Decision| {
            if let Some(cap) = self.max_value_wei
                && tx.value > cap
            {
                decision.reasons.push(format!(
                    "native value {} is above the {cap} wei cap",
                    tx.value
                ));
            }
        };
        match evm::classify(tx) {
            Call::Native => {
                if !self.evm_destinations.contains(&tx.to) {
                    decision
                        .reasons
                        .push("a native transfer may only pay a listed destination".into());
                }
                self.spend(&mut decision, native, tx.value);
            }
            Call::Erc20Transfer { token, to, amount } => {
                if tx.value != 0 {
                    decision
                        .reasons
                        .push("a token transfer must send no native value".into());
                }
                if !self.evm_destinations.contains(&to) {
                    decision
                        .reasons
                        .push("a token transfer may only pay a listed destination".into());
                }
                self.spend(&mut decision, key(token), amount);
            }
            Call::Erc20Approve {
                token,
                spender,
                amount,
            } => {
                if tx.value != 0
                    || !(routers.contains(&spender)
                        || bridges.values().any(|item| *item == spender))
                {
                    decision
                        .reasons
                        .push("an approval may only name a listed router and send no value".into());
                }
                if self.settlers.values().any(|set| set.contains(&spender)) {
                    decision.reasons.push(format!(
                        "an approval may not name 0x{}, a pinned Settler, whose actions can spend it",
                        hex::encode(spender)
                    ));
                }
                self.spend(&mut decision, key(token), amount);
            }
            Call::Swap { router, terms } => {
                if !routers.contains(&router) {
                    decision
                        .reasons
                        .push("the swap router is not listed for this chain".into());
                }
                let listed = |table: &BTreeMap<u64, HashSet<[u8; 20]>>, address: &[u8; 20]| {
                    table.get(&chain).is_some_and(|set| set.contains(address))
                };
                match &terms.route {
                    abi::Route::ZeroEx { exec } => {
                        let target = exec.as_ref().map_or(router, |exec| exec.target);
                        if exec
                            .as_ref()
                            .is_some_and(|exec| exec.operator != exec.target)
                        {
                            decision
                                .reasons
                                .push("the 0x exec operator is not its target".into());
                        }
                        if !listed(&self.settlers, &target) {
                            decision.reasons.push(format!(
                                "the 0x target 0x{} is not a pinned Settler",
                                hex::encode(target)
                            ));
                        }
                    }
                    abi::Route::Lifi { steps, .. } => {
                        let charge = match terms.sell {
                            Some((token, amount)) if token != [0u8; 20] => (token, amount),
                            _ => ([0u8; 20], tx.value),
                        };
                        decision
                            .reasons
                            .extend(crate::lifi::step_refusal(chain, steps, charge))
                    }
                    abi::Route::Kyber { parties } => {
                        for party in parties {
                            if !listed(&self.kyber_executors, party) {
                                decision.reasons.push(format!(
                                    "the kyberswap swap hands the sold tokens or the call to 0x{}, which is not a listed Kyber executor",
                                    hex::encode(party)
                                ));
                            }
                        }
                    }
                }
                if terms.recipient != own {
                    decision.reasons.push(format!(
                        "the {} swap pays 0x{}, not this wallet",
                        terms.route.provider(),
                        hex::encode(terms.recipient)
                    ));
                }
                contract_value(&mut decision);
                match terms.sell {
                    Some((token, amount)) if token != [0u8; 20] && token != [0xee; 20] => {
                        self.spend(&mut decision, key(token), amount)
                    }
                    Some(_) => {}
                    None => decision
                        .reasons
                        .push("the sold amount is not readable from this call".into()),
                }
                self.spend(&mut decision, native, tx.value);
            }
            Call::Bridge { contract, terms } => {
                self.check_bridge(&mut decision, tx, own, contract, &terms, &bridges);
                if tx.value > 0 {
                    contract_value(&mut decision);
                    self.spend(&mut decision, native, tx.value);
                } else {
                    self.spend(&mut decision, key(terms.charge.0), terms.charge.1);
                }
            }
            Call::Unknown { to, selector } => {
                if !self.allow_undecoded_router_calls
                    || !routers.contains(&to)
                    || bridges.values().any(|bridge| *bridge == to)
                    || hex::encode(to) == LIFI_DIAMOND
                    || selector == abi::selector("depositErc20(address,address,uint256,bytes32)")
                    || selector == abi::selector("depositNative(address,bytes32)")
                {
                    decision.reasons.push(format!(
                        "call 0x{} to 0x{} is not one the signer can read",
                        hex::encode(selector),
                        hex::encode(to)
                    ));
                }
                contract_value(&mut decision);
                self.spend(&mut decision, native, tx.value);
            }
        }
        decision
    }

    fn check_bridge(
        &self,
        decision: &mut Decision,
        tx: &evm::Tx,
        own: [u8; 20],
        contract: [u8; 20],
        terms: &abi::BridgeTerms,
        bridges: &BTreeMap<String, [u8; 20]>,
    ) {
        let provider = terms.provider;
        let mut refuse = |reason: String| decision.reasons.push(reason);
        if bridges.get(provider) != Some(&contract)
            || (terms.swift.is_some() && hex::encode(contract) != LIFI_DIAMOND)
        {
            refuse(format!(
                "the {provider} bridge call goes to 0x{}, not the listed {provider} bridge contract for this chain",
                hex::encode(contract)
            ));
        }
        let native = terms.charge.0 == [0; 20]
            || (provider == "across"
                && tx.value > 0
                && bridge_tokens::symbol(tx.chain_id, "WETH")
                    .is_some_and(|wrapped| wrapped.address == hex::encode(terms.input_token)));
        if native {
            if tx.value == 0 || tx.value != terms.charge.1 {
                refuse("a native bridge must send exactly the input amount".into());
            }
        } else if tx.value != 0 {
            refuse("a token bridge call must send no native value".into());
        }
        let destination = terms.destination_chain;
        match terms.recipient {
            abi::BridgeRecipient::Solana(key) => {
                if !self.solana_destinations.contains(&key) {
                    refuse("the bridge pays an unlisted Solana destination".into());
                }
            }
            abi::BridgeRecipient::Evm(recipient) => {
                let listed_chain = u64::try_from(destination)
                    .is_ok_and(|id| id != tx.chain_id && self.evm_chains.contains(&id));
                if !listed_chain {
                    refuse(format!(
                        "the {provider} bridge lands on chain {destination}, which is not another chain in the policy"
                    ));
                }
                if recipient != own && !self.evm_destinations.contains(&recipient) {
                    refuse(format!(
                        "the {provider} bridge pays 0x{} on chain {destination}, not this wallet or a listed destination",
                        hex::encode(recipient)
                    ));
                }
            }
        }
        if terms.refund != own {
            refuse(format!(
                "the {provider} bridge refunds 0x{}, not this wallet",
                hex::encode(terms.refund)
            ));
        }
        if terms.destination_call {
            refuse(format!(
                "the {provider} bridge runs a destination call, which the signer cannot check"
            ));
        }
        if terms.exclusive {
            refuse(format!("the {provider} bridge names an exclusive relayer"));
        }
        if !terms.steps.is_empty()
            && let Some(reason) = crate::lifi::step_refusal(tx.chain_id, &terms.steps, terms.charge)
        {
            refuse(reason);
        }
        let pair = bridge_tokens::pair(tx.chain_id, terms, native);
        let Some((sent, delivered)) = pair else {
            refuse(format!(
                "the {provider} bridge sends 0x{} and delivers 0x{} on chain {destination}, a pair the bridge token table does not list",
                hex::encode(terms.input_token),
                terms.output_token
            ));
            return;
        };
        if let Some(multiplier) = terms.output_multiplier
            && bridge_tokens::within_par(sent, delivered, multiplier) != Some(true)
        {
            refuse(format!(
                "the {provider} bridge output multiplier {multiplier} is above par for {}",
                delivered.symbol
            ));
        }
        let prices = if sent.symbol == delivered.symbol {
            (1, 1)
        } else {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok();
            let fresh = now
                .zip(self.bridge_prices_expire_at)
                .is_some_and(|(time, end)| time.as_secs() < end);
            let price = |symbol: &str| {
                self.bridge_prices
                    .get(symbol)
                    .copied()
                    .filter(|value| *value > 0 && fresh)
            };
            let Some(prices) = price(sent.symbol).zip(price(delivered.symbol)) else {
                refuse(
                    "a cross-asset bridge requires current policy prices for both assets".into(),
                );
                return;
            };
            prices
        };
        let Some(bps) = self.max_bridge_fee_bps else {
            return;
        };
        if let Some(fees) = &terms.swift
            && fees
                .normalized_input
                .checked_mul(bps)
                .is_none_or(|limit| fees.cancellation * 10_000 > limit)
        {
            refuse("the Swift cancellation and refund fees exceed the bridge fee cap".into());
        }
        let floor = terms
            .charge
            .1
            .checked_mul(prices.0)
            .zip(terms.min_output.checked_mul(prices.1))
            .and_then(|(input, output)| {
                bridge_tokens::meets_floor(sent, delivered, input, output, bps)
            });
        match floor {
            Some(true) => {}
            Some(false) => refuse(format!(
                "the {provider} bridge delivers at least {} {} for {}, under the {bps} bps bridge fee cap",
                terms.min_output, delivered.symbol, terms.charge.1
            )),
            None => refuse(format!(
                "the {provider} bridge amounts overflow the bridge fee check"
            )),
        }
    }

    pub fn check_solana(
        &self,
        message: &Message,
        own: [u8; 32],
        buy_mint: Option<[u8; 32]>,
    ) -> Decision {
        let mut decision = Decision {
            reasons: vec![],
            spend: vec![],
        };
        if message.required_signatures != 1 || message.keys.first() != Some(&own) {
            decision
                .reasons
                .push("this wallet must be the only signer and the fee payer".into());
            return decision;
        }
        let tips: HashSet<[u8; 32]> = JITO_TIPS
            .iter()
            .filter_map(|item| solana::key(item).ok())
            .collect();
        let known = |text: &str| solana::key(text).expect("a built-in key is valid base58");
        let wrapped_sol = crate::pda::associated_token_address(
            &own,
            &known(WSOL_MINT),
            &known(TOKEN),
            &known(ASSOCIATED_TOKEN),
        );
        let static_key = |index: usize| message.keys.get(index).copied();
        let limited_mints: Vec<[u8; 32]> = self
            .daily_limits
            .keys()
            .filter_map(|key| key.strip_prefix("solana:"))
            .filter_map(|mint| solana::key(mint).ok())
            .collect();
        let (mut unit_limit, mut unit_price, mut tipped) = (1_400_000u128, 0u128, 0u128);
        for (position, instruction) in message.instructions.iter().enumerate() {
            let Some(program) = static_key(instruction.program) else {
                decision.reasons.push(format!(
                    "instruction {position} names its program through a lookup table"
                ));
                continue;
            };
            if !self.solana_programs.contains(&program) {
                decision.reasons.push(format!(
                    "instruction {position} calls {}, which the policy does not list",
                    bs58::encode(program).into_string()
                ));
                continue;
            }
            let account = |slot: usize| {
                instruction
                    .accounts
                    .get(slot)
                    .and_then(|index| static_key(*index))
            };
            let data = &instruction.data;
            let refuse = |decision: &mut Decision, what: &str| {
                decision
                    .reasons
                    .push(format!("instruction {position}: {what}"))
            };
            let program_name = bs58::encode(program).into_string();
            if program_name == SYSTEM {
                let lamports = data.get(4..12).map(|bytes| {
                    u128::from(u64::from_le_bytes(bytes.try_into().expect("8 bytes")))
                });
                match (data.get(..4), account(0), account(1), lamports) {
                    (Some([2, 0, 0, 0]), Some(from), Some(to), Some(value))
                        if from == own && data.len() == 12 =>
                    {
                        if tips.contains(&to) {
                            tipped = tipped.saturating_add(value);
                        } else if to == own || Some(to) == wrapped_sol {
                        } else if self.solana_destinations.contains(&to) {
                            self.spend(&mut decision, "solana:native".into(), value);
                        } else {
                            refuse(
                                &mut decision,
                                "a SOL transfer may only pay a listed destination or a Jito tip account",
                            );
                        }
                    }
                    (Some([2, 0, 0, 0]), Some(_), None, _) => refuse(
                        &mut decision,
                        "the transfer destination comes from a lookup table, so it cannot be checked",
                    ),
                    _ => refuse(
                        &mut decision,
                        "only a SOL transfer from this wallet is allowed on the System program",
                    ),
                }
            } else if program_name == COMPUTE_BUDGET {
                match data.first() {
                    Some(2) if data.len() == 5 => {
                        unit_limit =
                            u128::from(u32::from_le_bytes(data[1..5].try_into().expect("4 bytes")))
                    }
                    Some(3) if data.len() == 9 => {
                        unit_price =
                            u128::from(u64::from_le_bytes(data[1..9].try_into().expect("8 bytes")))
                    }
                    Some(1) | Some(4) => {}
                    _ => refuse(&mut decision, "unknown compute budget instruction"),
                }
            } else if program_name == TOKEN || program_name == TOKEN_2022 {
                match (data.first(), data.len()) {
                    (Some(17), 1) => {}
                    (Some(9), 1) if account(1) == Some(own) => {}
                    (Some(18), 33) if data[1..33] == own => {}
                    (Some(12), 10) => match (account(1), account(2)) {
                        (Some(mint), Some(destination))
                            if self.token_account_destinations.contains(&destination) =>
                        {
                            let value = u128::from(u64::from_le_bytes(
                                data[1..9].try_into().expect("8 bytes"),
                            ));
                            self.spend(
                                &mut decision,
                                format!("solana:{}", bs58::encode(mint).into_string()),
                                value,
                            );
                        }
                        _ => refuse(
                            &mut decision,
                            "a token transfer may only pay a listed token account",
                        ),
                    },
                    _ => refuse(&mut decision, "this token instruction is not allowed"),
                }
            } else if program_name == ASSOCIATED_TOKEN {
                let owner_ok = account(2)
                    .is_some_and(|owner| owner == own || self.solana_destinations.contains(&owner));
                if !(matches!(data.as_slice(), [] | [0] | [1])
                    && account(0) == Some(own)
                    && owner_ok)
                {
                    refuse(
                        &mut decision,
                        "an associated token account must be funded by this wallet for itself or a listed destination",
                    );
                } else {
                    self.spend(
                        &mut decision,
                        "solana:native".into(),
                        MAX_TOKEN_ACCOUNT_RENT_LAMPORTS,
                    );
                }
            } else if program_name == jupiter::PROGRAM {
                match jupiter::shared_accounts_route(&jupiter::Swap {
                    data,
                    accounts: &instruction.accounts,
                    keys: &message.keys,
                    own,
                    buy_mint,
                    limited_mints: &limited_mints,
                }) {
                    Ok((key, sold)) => self.spend(&mut decision, key, sold),
                    Err(reason) => refuse(&mut decision, &reason),
                }
            } else {
                refuse(
                    &mut decision,
                    &format!(
                        "the signer has no instruction rule for {program_name}, so it cannot check it"
                    ),
                );
            }
        }
        let priority = unit_price
            .saturating_mul(unit_limit)
            .div_ceil(1_000_000)
            .saturating_add(tipped);
        if let Some(cap) = self.max_priority_lamports
            && priority > cap
        {
            decision.reasons.push(format!(
                "priority fees and tips of {priority} lamports are above the {cap} cap"
            ));
        }
        self.spend(
            &mut decision,
            "solana:native".into(),
            LAMPORTS_PER_SIGNATURE.saturating_add(priority),
        );
        decision
    }

    pub fn check_hypercore(&self, job: &hypercore::Job, own: [u8; 20]) -> Decision {
        let mut decision = Decision {
            reasons: vec![],
            spend: vec![],
        };
        let Some((network, max_leverage)) = self.hypercore else {
            decision
                .reasons
                .push("hypercore is not in the policy".into());
            return decision;
        };
        if job.network != network {
            decision.reasons.push(format!(
                "the job is for {:?} but the policy signs only for {network:?}",
                job.network
            ));
            return decision;
        }
        match &job.action {
            Action::Order { orders, grouping } => {
                match grouping {
                    Grouping::Na => {}
                    Grouping::NormalTpsl => {
                        if orders.len() < 2 || orders.len() > 3 {
                            decision.reasons.push(
                                "normalTpsl must hold an entry order and 1 or 2 trigger orders"
                                    .into(),
                            );
                        } else {
                            let entry = &orders[0];
                            if !matches!(entry.order_type, OrderType::Limit(_)) || entry.reduce_only
                            {
                                decision.reasons.push(
                                    "normalTpsl first order must be a non-reduce-only limit order"
                                        .into(),
                                );
                            }
                            let mut seen_tp = false;
                            let mut seen_sl = false;
                            for (position, child) in orders.iter().enumerate().skip(1) {
                                match &child.order_type {
                                    OrderType::Trigger { tpsl, .. } => {
                                        if child.asset != entry.asset {
                                            decision.reasons.push(format!(
                                                "order {position}: trigger asset must match entry asset"
                                            ));
                                        }
                                        if child.buy == entry.buy {
                                            decision.reasons.push(format!(
                                                "order {position}: trigger side must oppose entry side"
                                            ));
                                        }
                                        let slot = match tpsl {
                                            Tpsl::Tp => &mut seen_tp,
                                            Tpsl::Sl => &mut seen_sl,
                                        };
                                        if *slot {
                                            decision.reasons.push(format!(
                                                "order {position}: duplicate trigger tpsl in normalTpsl"
                                            ));
                                        }
                                        *slot = true;
                                    }
                                    OrderType::Limit(_) => {
                                        decision.reasons.push(format!(
                                            "order {position}: normalTpsl child order must be a trigger"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    Grouping::PositionTpsl => {
                        if orders.len() > 2 {
                            decision
                                .reasons
                                .push("positionTpsl must hold 1 or 2 trigger orders".into());
                        } else {
                            let first = &orders[0];
                            let mut seen_tp = false;
                            let mut seen_sl = false;
                            for (position, item) in orders.iter().enumerate() {
                                match &item.order_type {
                                    OrderType::Trigger { tpsl, .. } => {
                                        if item.asset != first.asset {
                                            decision.reasons.push(format!(
                                                "order {position}: positionTpsl orders must share an asset"
                                            ));
                                        }
                                        if item.buy != first.buy {
                                            decision.reasons.push(format!(
                                                "order {position}: positionTpsl orders must share a side"
                                            ));
                                        }
                                        let slot = match tpsl {
                                            Tpsl::Tp => &mut seen_tp,
                                            Tpsl::Sl => &mut seen_sl,
                                        };
                                        if *slot {
                                            decision.reasons.push(format!(
                                                "order {position}: duplicate trigger tpsl in positionTpsl"
                                            ));
                                        }
                                        *slot = true;
                                    }
                                    OrderType::Limit(_) => {
                                        decision.reasons.push(format!(
                                            "order {position}: positionTpsl orders must be triggers"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }
                let mut oco_spend: BTreeMap<String, u128> = BTreeMap::new();
                for (position, order) in orders.iter().enumerate() {
                    let refuse = |decision: &mut Decision, what: String| {
                        decision.reasons.push(format!("order {position}: {what}"))
                    };
                    let is_trigger = match &order.order_type {
                        OrderType::Limit(Tif::Ioc | Tif::Gtc) => false,
                        OrderType::Limit(Tif::Alo) => {
                            refuse(
                                &mut decision,
                                "only immediate-or-cancel or good-til-canceled limit orders are signed"
                                    .into(),
                            );
                            false
                        }
                        OrderType::Trigger { trigger_px, .. } => {
                            if !order.reduce_only {
                                refuse(&mut decision, "trigger orders must be reduce-only".into());
                            }
                            if !matches!(scaled(trigger_px, 8), Some(v) if v > 0) {
                                refuse(&mut decision, "trigger price must be positive".into());
                            }
                            true
                        }
                    };
                    let spot = match order.asset {
                        0..PERP_ASSETS => false,
                        PERP_ASSETS..BUILDER_ASSETS => true,
                        _ => {
                            refuse(
                                &mut decision,
                                format!(
                                    "asset {} is a builder-deployed perp, which the signer cannot price",
                                    order.asset
                                ),
                            );
                            continue;
                        }
                    };
                    if is_trigger && spot {
                        refuse(&mut decision, "trigger orders apply only to perps".into());
                    }
                    let charge = match (order.buy, spot) {
                        (true, false) => (
                            "hypercore:usdc".to_string(),
                            notional(&order.price, &order.size),
                        ),
                        (true, true) => (
                            format!("hypercore:spot:{}", order.asset),
                            notional(&order.price, &order.size),
                        ),
                        (false, true) => (
                            format!("hypercore:spot:{}:sold", order.asset),
                            scaled(&order.size, 8),
                        ),
                        (false, false) => (
                            format!("hypercore:perp:{}:sold", order.asset),
                            scaled(&order.size, 8),
                        ),
                    };
                    match charge {
                        (_, Some(0)) => refuse(&mut decision, "the order has no notional".into()),
                        (key, Some(value)) => {
                            let is_oco_leg = matches!(grouping, Grouping::PositionTpsl)
                                || (matches!(grouping, Grouping::NormalTpsl) && position > 0);
                            if is_oco_leg {
                                let entry = oco_spend.entry(key).or_insert(0);
                                if value > *entry {
                                    *entry = value;
                                }
                            } else {
                                self.spend(&mut decision, key, value);
                            }
                        }
                        (_, None) => {
                            refuse(&mut decision, "the order notional does not fit".into())
                        }
                    }
                }
                for (key, value) in oco_spend {
                    self.spend(&mut decision, key, value);
                }
            }
            Action::Cancel(_) => {}
            Action::UpdateLeverage {
                is_cross, leverage, ..
            } => {
                if *is_cross {
                    decision
                        .reasons
                        .push("only isolated leverage is signed".into());
                }
                match max_leverage {
                    Some(max) if *leverage < 1 || *leverage > max => decision
                        .reasons
                        .push(format!("leverage {leverage} is outside 1 to {max}")),
                    None if *leverage < 1 => decision
                        .reasons
                        .push(format!("leverage {leverage} is below 1")),
                    _ => {}
                }
            }
            Action::Withdraw {
                destination,
                amount,
                ..
            } => {
                if *destination != own && !self.evm_destinations.contains(destination) {
                    decision.reasons.push(format!(
                        "a withdrawal may only pay this wallet or a listed destination, not 0x{}",
                        hex::encode(destination)
                    ));
                }
                match scaled(amount, 6) {
                    Some(0) => decision.reasons.push("the withdrawal has no amount".into()),
                    Some(value) => self.spend(&mut decision, "hypercore:usdc".into(), value),
                    None => decision
                        .reasons
                        .push("the withdrawal amount does not fit".into()),
                }
            }
        }
        decision
    }
}

const PERP_ASSETS: u64 = 10_000;
const BUILDER_ASSETS: u64 = 100_000;

fn scaled(text: &str, places: usize) -> Option<u128> {
    let (int, frac) = text.split_once('.').unwrap_or((text, ""));
    if frac.len() > places {
        return None;
    }
    let digits = format!("{int}{frac:0<places$}");
    digits.parse().ok()
}

fn notional(price: &str, size: &str) -> Option<u128> {
    scaled(price, 8)?
        .checked_mul(scaled(size, 8)?)
        .map(|value| value.div_ceil(10_000_000_000))
}
