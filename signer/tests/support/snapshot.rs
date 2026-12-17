use serde_json::{Value, json};
use whale_signer::{
    evm,
    output_review::{Snapshot, terms},
};

pub fn fixture(case: &Value) -> Snapshot {
    if case["expect"] != "signed" || case["job"]["kind"] != "evm" {
        return Snapshot::default();
    }
    let tx = evm::parse(&case["job"]).unwrap();
    let Some((market, _)) = terms(tx.chain_id, tx.value, &tx.data) else {
        return Snapshot::default();
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let leg = |token: [u8; 20], proxy: [u8; 20], answer: u128| {
        let proxy = format!("0x{}", hex::encode(proxy));
        (
            json!({"chain":market.chain,"token":format!("0x{}",hex::encode(token)),"proxy":proxy,"units":0,"decimals":0,"heartbeat":now}),
            json!({"chain":market.chain,"proxy":proxy,"provider":"chainlink-usd","decimals":0,"roundId":now.to_string(),"answeredInRound":now.to_string(),"updatedAt":now,"answer":answer.to_string()}),
        )
    };
    let (a, x) = leg(market.sold, [1; 20], std::num::NonZeroU128::MIN.get());
    let (b, y) = leg(market.bought, [2; 20], u128::MAX);
    Snapshot {
        feeds: json!([a, b]).to_string(),
        rounds: json!([x, y]).to_string(),
        atomic_delivery: Some(evm::signing_hash(&tx)),
    }
}
