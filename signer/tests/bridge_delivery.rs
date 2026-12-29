use serde_json::{Value, json};
use whale_signer::{
    abi,
    bridge_tokens::{self, SOLANA},
    evm::{self, Tx},
    policy::Policy,
};

const DIAMOND: &str = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
const OWNER: [u8; 20] = [0x33; 20];
const RECIPIENT: [u8; 32] = [0x55; 32];
type Word = [u8; 32];

fn config() -> Value {
    json!({"version":1,"evm":{"chains":[8453,10],"bridges":{"8453":{"lifi":DIAMOND}},
       "maxBridgeFeeBps":100,"bridgePrices":{"USDC":"1","SOL":"1","ETH":"1"},"bridgePricesExpireAt":u64::MAX},
       "solana":{"destinations":[bs58::encode(RECIPIENT).into_string()]}})
}

fn padded(bytes: &[u8]) -> Word {
    let mut word = [0; 32];
    word[32 - bytes.len()..].copy_from_slice(bytes);
    word
}
fn num(n: u128) -> Word {
    padded(&n.to_be_bytes())
}
fn addr(text: &str) -> Word {
    padded(&hex::decode(text).unwrap())
}

fn tx(selector: &str, words: &[Word], value: u128) -> Tx {
    let mut data = hex::decode(selector).unwrap();
    data.extend(words.concat());
    Tx {
        chain_id: 8453,
        nonce: 0,
        max_priority_fee: 0,
        max_fee: 1,
        gas: 1,
        to: evm::parse_address(DIAMOND).unwrap(),
        value,
        data,
    }
}

fn bridge(token: Word, receiver: Word, amount: u128, chain: u64) -> Vec<Word> {
    vec![
        num(64),
        num(14 * 32),
        num(1),
        num(320),
        num(352),
        num(0),
        token,
        receiver,
        num(amount),
        num(chain.into()),
        num(0),
        num(0),
        num(0),
        num(0),
    ]
}

fn mayan(solana: bool, usdc: bool, minimum: u128) -> Tx {
    let sender = addr(bridge_tokens::symbol(8453, "USDC").unwrap().address);
    let receiver = if solana {
        addr("11f111f111f111f111f111f111f111f111f111f1")
    } else {
        padded(&OWNER)
    };
    let destination = if solana { RECIPIENT } else { receiver };
    let output = if usdc {
        padded(
            &bs58::decode(bridge_tokens::symbol(SOLANA, "USDC").unwrap().address)
                .into_vec()
                .unwrap(),
        )
    } else {
        num(0)
    };
    let mut words = bridge(sender, receiver, 100, if solana { SOLANA } else { 10 });
    let order = [
        sender,
        num(100),
        num(1),
        padded(&OWNER),
        destination,
        num(if solana { 1 } else { 24 }),
        num(0),
        output,
        num(minimum),
        num(0),
        num(0),
        num(0),
        num(u64::MAX.into()),
        num(0),
        num(1),
        num(1),
        num(544),
        num(0),
    ];
    words.extend([
        destination,
        addr("40ffe85a28dc9993541449464d7529a922142960"),
        num(288),
        num(0),
        num(928),
        num(0),
        num(0),
        padded(&OWNER),
        num(100),
        num(580),
    ]);
    let mut call = tx("b4875292", &words, 0);
    call.data.extend([0xa3, 0xa3, 0x08, 0x34]);
    call.data.extend(order.concat());
    call.data.extend([0; 60]);
    call
}

#[test]
fn swift_binds_both_recipients_the_chain_and_the_refund() {
    let policy = Policy::parse(&config()).unwrap();
    for (solana, usdc, minimum) in [(true, true, 99), (true, false, 9900), (false, false, 9900)] {
        let call = mayan(solana, usdc, minimum);
        let decision = policy.check_evm(&call, OWNER);
        assert!(decision.allowed(), "{:?}", decision.reasons);
        assert!(
            !policy
                .check_evm(&mayan(solana, usdc, minimum - 1), OWNER)
                .allowed()
        );
        for offset in [
            4 + 6 * 32,
            4 + 7 * 32,
            4 + 9 * 32,
            4 + 14 * 32,
            4 + 15 * 32,
            4 + 21 * 32,
            4 + 24 * 32,
            8 + 24 * 32,
            8 + 27 * 32,
            8 + 28 * 32,
            8 + 29 * 32,
            8 + 31 * 32,
        ] {
            let mut tampered = mayan(solana, usdc, minimum);
            tampered.data[offset + 31] ^= 1;
            assert!(
                !policy.check_evm(&tampered, OWNER).allowed(),
                "offset {offset}"
            );
        }
    }
}

#[test]
fn swift_refuses_missing_or_stale_prices_and_an_unlisted_solana_key() {
    let call = mayan(true, false, 10_000);
    let mut file = config();
    file["evm"]["bridgePricesExpireAt"] = json!(0);
    assert!(
        !Policy::parse(&file)
            .unwrap()
            .check_evm(&call, OWNER)
            .allowed()
    );
    let mut file = config();
    file["evm"]["bridgePrices"] = json!({});
    assert!(
        !Policy::parse(&file)
            .unwrap()
            .check_evm(&call, OWNER)
            .allowed()
    );
    let mut file = config();
    file["solana"]["destinations"] = json!([]);
    assert!(
        !Policy::parse(&file)
            .unwrap()
            .check_evm(&call, OWNER)
            .allowed()
    );
}

#[test]
fn across_v4_requires_wrapped_eth_and_charges_native_value() {
    let policy = Policy::parse(&config()).unwrap();
    let mut words = bridge(num(0), padded(&OWNER), 100, 10);
    let weth = addr(bridge_tokens::symbol(10, "WETH").unwrap().address);
    words.extend([
        padded(&OWNER),
        padded(&OWNER),
        weth,
        weth,
        num(99),
        num(0),
        num(0),
        num(1),
        num(2),
        num(0),
        num(352),
        num(0),
    ]);
    let mut call = tx("a1f1ce43", &words, 100);
    assert!(abi::bridge_terms(&call.data).is_some());
    let decision = policy.check_evm(&call, OWNER);
    assert!(decision.allowed(), "{:?}", decision.reasons);
    assert!(decision.spend.contains(&("8453:native".into(), 100)));
    let mut file = config();
    file["evm"]["maxValueWei"] = json!("99");
    assert!(
        !Policy::parse(&file)
            .unwrap()
            .check_evm(&call, OWNER)
            .allowed()
    );
    call.value = 99;
    assert!(!policy.check_evm(&call, OWNER).allowed());
    words[17] = num(0);
    assert!(
        !policy
            .check_evm(&tx("a1f1ce43", &words, 100), OWNER)
            .allowed()
    );
}

#[test]
fn mayan_swap_checks_the_deposit_and_the_committed_swift_amount() {
    let policy = Policy::parse(&config()).unwrap();
    let direct = mayan(true, true, 100);
    let token = addr(bridge_tokens::symbol(8453, "USDC").unwrap().address);
    let fee = addr(
        whale_signer::lifi::STEP_TARGETS
            .iter()
            .find(|table| table.chain == 8453)
            .unwrap()
            .fee_forwarder,
    );
    let mut call = tx("80c65808", &[num(96), num(15 * 32), num(29 * 32)], 0);
    call.data.extend(&direct.data[4 + 2 * 32..4 + 14 * 32]);
    call.data[4 + 11 * 32 + 31] = 1;
    call.data.extend(
        [
            num(1),
            num(32),
            fee,
            fee,
            token,
            token,
            num(100),
            num(224),
            num(1),
            num(100),
        ]
        .concat(),
    );
    call.data.extend([0x33, 0x2d, 0x74, 0x6b]);
    call.data.extend([token, num(64), num(0)].concat());
    call.data.extend([0; 28]);
    call.data.extend(&direct.data[4 + 14 * 32..]);
    let decision = policy.check_evm(&call, OWNER);
    assert!(decision.allowed(), "{:?}", decision.reasons);
    call.data[4 + (29 + 8) * 32 + 31] -= 1;
    assert!(!policy.check_evm(&call, OWNER).allowed());
}

#[test]
fn swift_combines_the_cancel_and_refund_fees() {
    let policy = Policy::parse(&config()).unwrap();
    let mut call = mayan(true, true, 100);
    call.data[8 + (24 + 10) * 32 + 31] = 1;
    assert!(policy.check_evm(&call, OWNER).allowed());
    call.data[8 + (24 + 11) * 32 + 31] = 1;
    assert!(!policy.check_evm(&call, OWNER).allowed());
    let mut file = config();
    file["evm"]
        .as_object_mut()
        .unwrap()
        .remove("maxBridgeFeeBps");
    let uncapped = Policy::parse(&file).unwrap();
    assert!(uncapped.check_evm(&call, OWNER).allowed());
    call.data[8 + (24 + 11) * 32 + 31] = 99;
    assert!(!uncapped.check_evm(&call, OWNER).allowed());
}

#[test]
fn swift_prices_the_minimum_in_the_source_assets_units() {
    let mut file = config();
    file["evm"]["bridgePrices"]["SOL"] = json!("2");
    let policy = Policy::parse(&file).unwrap();
    assert!(policy.check_evm(&mayan(true, false, 4950), OWNER).allowed());
    assert!(!policy.check_evm(&mayan(true, false, 4949), OWNER).allowed());
}

#[test]
fn relay_and_malformed_bridges_cannot_use_the_undecoded_router_exception() {
    let mut file = config();
    file["evm"]["routers"] = json!({"8453":[DIAMOND]});
    file["evm"]["allowUndecodedRouterCalls"] = json!(true);
    let policy = Policy::parse(&file).unwrap();
    assert!(!policy.check_evm(&tx("80c65808", &[], 0), OWNER).allowed());
    let mut relay = tx("e8017952", &[num(0); 4], 0);
    relay.to = [0x88; 20];
    file["evm"]["routers"] = json!({"8453":[format!("0x{}",hex::encode(relay.to))]});
    file["evm"]["bridges"] = json!({});
    let policy = Policy::parse(&file).unwrap();
    assert!(!policy.check_evm(&relay, OWNER).allowed());
}
