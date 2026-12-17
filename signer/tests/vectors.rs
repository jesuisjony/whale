#[path = "support/snapshot.rs"]
mod snapshot;
use serde_json::Value;
use std::path::PathBuf;
use whale_signer::{keystore, policy::Policy, run_job};

const DAY: &str = "2026-11-03";

fn load(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("vectors")
        .join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("vector file")).expect("vector json")
}

fn keys() -> keystore::Keys {
    let evm = load("evm.json");
    let solana = load("solana.json");
    let mut seed = [0u8; 64];
    seed[..32].copy_from_slice(
        &hex::decode(evm["evmKey"].as_str().unwrap().trim_start_matches("0x")).unwrap(),
    );
    seed[32..].copy_from_slice(&hex::decode(solana["seed"].as_str().unwrap()).unwrap());
    keystore::from_test_seed(seed).expect("test keys")
}

fn fresh_ledger(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "whale-signer-{}-{}.json",
        std::process::id(),
        name.replace(' ', "-")
    ));
    let _ = std::fs::remove_file(&path);
    path
}

fn numbered(job: &Value, n: usize) -> Value {
    let mut job = job.clone();
    job["id"] = format!("{}-{n}", job["id"].as_str().unwrap_or("job")).into();
    job
}

fn run(file: &str) {
    let mut policy = Policy::parse(&load("policy.json")).expect("policy");
    let keys = keys();
    let vectors = load(file);
    for case in vectors["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let ledger = fresh_ledger(name);
        policy.lifi_snapshot = snapshot::fixture(case);
        let outcome = run_job(&case["job"], &policy, &keys, &ledger, DAY);
        assert_eq!(outcome["decision"], case["expect"], "{name}: {outcome}");
        if let Some(reason) = case.get("reason").and_then(Value::as_str) {
            assert!(
                outcome["reasons"].to_string().contains(reason),
                "{name}: expected a reason with '{reason}', got {outcome}"
            );
        }
        if let Some(expected) = case.get("signedTransaction") {
            assert_eq!(
                &outcome["result"]["signedTransaction"], expected,
                "{name}: viem signed different bytes"
            );
        }
        if let Some(expected) = case.get("signature") {
            assert_eq!(
                &outcome["result"]["signature"], expected,
                "{name}: node signed different bytes"
            );
        }
        if let Some(expected) = case.get("spent") {
            let written: Value =
                serde_json::from_str(&std::fs::read_to_string(&ledger).expect("ledger")).unwrap();
            assert_eq!(
                &written["spent"], expected,
                "{name}: the ledger charged something else"
            );
        }
        let _ = std::fs::remove_file(ledger);
    }
}

#[test]
fn keys_derive_the_addresses_the_vectors_name() {
    let keys = keys();
    assert_eq!(
        keystore::evm_address(&keys.evm),
        load("evm.json")["own"].as_str().unwrap()
    );
    assert_eq!(
        keystore::solana_address(&keys.solana),
        load("solana.json")["own"].as_str().unwrap()
    );
}

#[test]
fn evm_vectors_match_viem() {
    run("evm.json");
}

#[test]
fn solana_vectors_match_node() {
    run("solana.json");
}

#[test]
fn hypercore_vectors_match_viem_and_msgpack() {
    run("hypercore.json");
}

#[test]
fn the_daily_ledger_refuses_the_spend_that_crosses_the_limit() {
    let policy = Policy::parse(&load("policy.json")).expect("policy");
    let keys = keys();
    let evm = load("evm.json");
    let swap = evm["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "0x exec into settler for this wallet")
        .unwrap();
    let ledger = fresh_ledger("ledger-limit");
    let outcomes: Vec<Value> = (0..4)
        .map(|n| run_job(&numbered(&swap["job"], n), &policy, &keys, &ledger, DAY))
        .collect();
    let decisions: Vec<&str> = outcomes
        .iter()
        .map(|outcome| outcome["decision"].as_str().unwrap())
        .collect();
    assert_eq!(
        decisions,
        ["signed", "signed", "signed", "refused"],
        "3 USDC a time against a 10 USDC day"
    );
    assert_eq!(
        run_job(&swap["job"], &policy, &keys, &ledger, "2026-11-04")["decision"],
        "signed",
        "a new day starts at zero"
    );
    let _ = std::fs::remove_file(ledger);
}

#[test]
fn a_sealed_keystore_opens_only_with_its_passphrase() {
    let keys = keys();
    let sealed = keystore::seal(&keys, "correct horse battery").expect("seal");
    assert!(
        !sealed
            .to_string()
            .contains(&hex::encode(keys.evm.to_bytes()))
    );
    let opened = keystore::open(&sealed, "correct horse battery").expect("open");
    assert_eq!(
        keystore::evm_address(&opened.evm),
        keystore::evm_address(&keys.evm)
    );
    assert!(keystore::open(&sealed, "wrong horse battery").is_err());
    assert!(keystore::seal(&keys, "short").is_err());
}

#[test]
fn concurrent_jobs_never_sign_past_the_daily_limit() {
    let policy = Policy::parse(&load("policy.json")).expect("policy");
    let keys = keys();
    let evm = load("evm.json");
    let swap = evm["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "0x exec into settler for this wallet")
        .unwrap()["job"]
        .clone();
    for round in 0..25 {
        let ledger = fresh_ledger(&format!("ledger-concurrent-{round}"));
        let start = std::sync::Barrier::new(8);
        let signed = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|n| {
                    let job = numbered(&swap, n);
                    let (start, policy, keys, ledger) = (&start, &policy, &keys, &ledger);
                    scope.spawn(move || {
                        start.wait();
                        run_job(&job, policy, keys, ledger, DAY)["decision"] == "signed"
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .filter(|signed| *signed)
                .count()
        });
        let _ = std::fs::remove_file(&ledger);
        assert_eq!(
            signed, 3,
            "round {round}: 3 USDC a time against a 10 USDC day"
        );
    }
}

fn approve_job(nonce: u64, spender: &str, amount: u128) -> Value {
    serde_json::json!({
        "id": format!("approve-{nonce}"),
        "kind": "evm",
        "chainId": 1,
        "tx": {
            "nonce": nonce.to_string(),
            "to": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            "value": "0",
            "data": format!("0x095ea7b3{:0>64}{amount:064x}", spender.trim_start_matches("0x")),
            "gas": "100000",
            "maxFeePerGas": "1000000000",
            "maxPriorityFeePerGas": "1000000"
        }
    })
}

#[test]
fn approvals_never_name_a_settler_and_count_against_the_day() {
    let settler = "0x5555555555555555555555555555555555555555";
    let holder = "0x0000000000001fF3684f28c67538d4D072C22734";
    let mut file = load("policy.json");
    file["evm"]["routers"]["1"]
        .as_array_mut()
        .unwrap()
        .push(settler.into());
    let policy = Policy::parse(&file).expect("policy");
    let keys = keys();
    let ledger = fresh_ledger("ledger-approvals");
    let to_settler = run_job(
        &approve_job(0, settler, 1_000_000),
        &policy,
        &keys,
        &ledger,
        DAY,
    );
    assert_eq!(to_settler["decision"], "refused", "{to_settler}");
    assert!(
        to_settler["reasons"].to_string().contains("pinned Settler"),
        "{to_settler}"
    );
    let decisions: Vec<Value> = (1..=2)
        .map(|nonce| {
            run_job(
                &approve_job(nonce, holder, 6_000_000),
                &policy,
                &keys,
                &ledger,
                DAY,
            )["decision"]
                .clone()
        })
        .collect();
    assert_eq!(
        decisions,
        ["signed", "refused"],
        "two 6 USDC approvals against a 10 USDC day"
    );
    let _ = std::fs::remove_file(ledger);
}

#[test]
fn solana_fees_count_against_the_native_day() {
    let mut file = load("policy.json");
    file["solana"]["dailyLimits"]["solana:native"] = "2000000".into();
    let policy = Policy::parse(&file).expect("policy");
    let keys = keys();
    let solana = load("solana.json");
    let transfer = solana["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "sol transfer to a listed destination")
        .unwrap()["job"]
        .clone();
    let ledger = fresh_ledger("ledger-solana-fees");
    let decisions: Vec<Value> = (0..3)
        .map(|n| run_job(&numbered(&transfer, n), &policy, &keys, &ledger, DAY)["decision"].clone())
        .collect();
    assert_eq!(
        decisions,
        ["signed", "refused", "refused"],
        "a 1000000 lamport transfer plus a 5200 lamport fee against a 2000000 lamport day"
    );
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&ledger).unwrap()).unwrap();
    assert_eq!(written["spent"]["solana:native"], "1005200");
    let _ = std::fs::remove_file(ledger);
}

#[test]
fn a_token_account_created_for_a_destination_counts_its_rent_against_the_native_day() {
    let mut file = load("policy.json");
    file["solana"]["dailyLimits"]["solana:native"] = "5000000".into();
    let policy = Policy::parse(&file).expect("policy");
    let keys = keys();
    let solana = load("solana.json");
    let create = solana["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "an associated token account for a listed destination")
        .unwrap()["job"]
        .clone();
    let ledger = fresh_ledger("ledger-token-account-rent");
    let decisions: Vec<Value> = (0..2)
        .map(|n| run_job(&numbered(&create, n), &policy, &keys, &ledger, DAY)["decision"].clone())
        .collect();
    assert_eq!(
        decisions,
        ["signed", "refused"],
        "a 4454400 lamport rent bound plus a 5000 lamport fee against a 5000000 lamport day"
    );
    let _ = std::fs::remove_file(ledger);
}

#[test]
fn a_token_account_created_for_this_wallet_also_counts_its_rent_against_the_native_day() {
    let mut file = load("policy.json");
    file["solana"]["dailyLimits"]["solana:native"] = "5000000".into();
    let policy = Policy::parse(&file).expect("policy");
    let keys = keys();
    let solana = load("solana.json");
    let create = solana["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "an associated token account for this wallet")
        .unwrap()["job"]
        .clone();
    let ledger = fresh_ledger("ledger-own-token-account-rent");
    let decisions: Vec<Value> = (0..2)
        .map(|n| run_job(&numbered(&create, n), &policy, &keys, &ledger, DAY)["decision"].clone())
        .collect();
    assert_eq!(
        decisions,
        ["signed", "refused"],
        "a mint can make the account impossible to close, so its rent counts like any other"
    );
    let _ = std::fs::remove_file(ledger);
}

#[test]
fn personal_sign_matches_viem() {
    let evm = load("evm.json");
    let message = evm["personalSign"]["message"].as_str().unwrap();
    assert_eq!(
        whale_signer::evm::personal_sign(message, &keys().evm),
        evm["personalSign"]["signature"].as_str().unwrap()
    );
}

#[test]
fn a_job_signed_again_after_a_lost_answer_is_charged_once() {
    let policy = Policy::parse(&load("policy.json")).expect("policy");
    let keys = keys();
    let evm = load("evm.json");
    let swap = evm["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == "0x exec into settler for this wallet")
        .unwrap()["job"]
        .clone();
    let ledger = fresh_ledger("ledger-relet");
    let spent = || -> Value {
        serde_json::from_str::<Value>(&std::fs::read_to_string(&ledger).unwrap()).unwrap()["spent"]
            .clone()
    };
    let first = run_job(&swap, &policy, &keys, &ledger, DAY);
    assert_eq!(first["decision"], "signed", "{first}");
    let charged = spent();
    let again = run_job(&swap, &policy, &keys, &ledger, DAY);
    assert_eq!(again, first, "the same job signs to the same bytes");
    assert_eq!(spent(), charged, "a re-leased job is not charged twice");
    let mut reused = swap.clone();
    reused["tx"]["nonce"] = "8".into();
    let refused = run_job(&reused, &policy, &keys, &ledger, DAY);
    assert_eq!(refused["decision"], "refused", "{refused}");
    assert!(
        refused["reasons"].to_string().contains("different work"),
        "{refused}"
    );
    assert_eq!(spent(), charged);
    let _ = std::fs::remove_file(ledger);
}

fn signed_solana_cases() -> Vec<(String, Vec<u8>, [u8; 64])> {
    use base64::Engine;
    load("solana.json")["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|case| {
            let signature = case.get("signature")?.as_str().unwrap();
            let message = base64::engine::general_purpose::STANDARD
                .decode(case["job"]["message"].as_str().unwrap())
                .unwrap();
            let signature: [u8; 64] = bs58::decode(signature)
                .into_vec()
                .unwrap()
                .try_into()
                .unwrap();
            Some((
                case["name"].as_str().unwrap().to_owned(),
                message,
                signature,
            ))
        })
        .collect()
}

fn solana_public_key() -> [u8; 32] {
    whale_signer::solana::key(load("solana.json")["own"].as_str().unwrap()).unwrap()
}

#[test]
fn every_solana_vector_signature_verifies_against_its_public_key() {
    let cases = signed_solana_cases();
    assert_eq!(cases.len(), 5, "the signed Solana vectors");
    for (name, message, signature) in cases {
        assert_eq!(
            whale_signer::solana::verify(&message, &solana_public_key(), &signature),
            Ok(()),
            "{name}"
        );
    }
}

#[test]
fn a_corrupted_solana_signature_or_key_is_refused() {
    let (name, message, signature) = signed_solana_cases().remove(0);
    let mut bad_signature = signature;
    bad_signature[0] ^= 1;
    let mut bad_key = solana_public_key();
    bad_key[0] ^= 1;
    for (label, key, signature) in [
        ("corrupted signature", solana_public_key(), bad_signature),
        ("corrupted key", bad_key, signature),
    ] {
        let error = whale_signer::solana::verify(&message, &key, &signature)
            .expect_err(&format!("{name}: {label} must be refused"));
        assert!(
            error.contains("solana") && error.contains("verify_strict"),
            "{label}: {error}"
        );
    }
}

#[test]
fn a_solana_signature_over_other_bytes_is_refused() {
    let (name, mut message, signature) = signed_solana_cases().remove(0);
    message[0] ^= 1;
    assert!(
        whale_signer::solana::verify(&message, &solana_public_key(), &signature).is_err(),
        "{name}"
    );
}

#[test]
fn a_policy_without_a_bridge_fee_cap_signs_every_real_bridge() {
    let mut file = load("policy.json");
    file["evm"]
        .as_object_mut()
        .unwrap()
        .remove("maxBridgeFeeBps");
    let policy = Policy::parse(&file).expect("policy");
    let keys = keys();
    let vectors = load("evm.json");
    let bridges: Vec<&Value> = vectors["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| {
            case["name"].as_str().unwrap().starts_with("a real ")
                && case["name"].as_str().unwrap().contains(" bridge")
                && case["expect"] == "signed"
        })
        .collect();
    assert!(
        bridges.len() >= 3,
        "the vectors hold the real signed bridges"
    );
    for case in bridges {
        let name = case["name"].as_str().unwrap();
        let ledger = fresh_ledger(&format!("no-fee-cap-{name}"));
        let outcome = run_job(&case["job"], &policy, &keys, &ledger, DAY);
        assert_eq!(outcome["decision"], "signed", "{name}: {outcome}");
        let _ = std::fs::remove_file(ledger);
    }
}

#[test]
fn direct_lifi_jobs_without_a_snapshot_cannot_sign_or_charge() {
    let mut policy = Policy::parse(&load("policy.json")).unwrap();
    policy.lifi_snapshot = Default::default();
    let vectors = load("evm.json");
    let case = vectors["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| !snapshot::fixture(c).feeds.is_empty())
        .unwrap();
    let ledger = fresh_ledger("missing-independent-snapshot");
    let refused = run_job(&case["job"], &policy, &keys(), &ledger, DAY);
    assert_eq!(refused["decision"], "refused");
    assert!(refused["reasons"].to_string().contains("independent LI.FI"));
    assert!(refused.get("result").is_none());
    assert!(!ledger.exists());

    policy.lifi_snapshot = snapshot::fixture(case);
    let binding = policy.lifi_snapshot.atomic_delivery.take().unwrap();
    let mut mismatch = binding;
    mismatch[0] ^= 1;
    for review in [None, Some(mismatch)] {
        policy.lifi_snapshot.atomic_delivery = review;
        let missing = run_job(&case["job"], &policy, &keys(), &ledger, DAY);
        assert_eq!(missing["decision"], "refused");
        assert!(missing.get("result").is_none());
        assert!(!ledger.exists());
    }
    policy.lifi_snapshot.atomic_delivery = Some(binding);
    let mut rounds: Value = serde_json::from_str(&policy.lifi_snapshot.rounds).unwrap();
    let sold = rounds[0]["answer"].take();
    rounds[0]["answer"] = rounds[1]["answer"].take();
    rounds[1]["answer"] = sold;
    policy.lifi_snapshot.rounds = rounds.to_string();
    let below = run_job(&case["job"], &policy, &keys(), &ledger, DAY);
    assert_eq!(below["decision"], "refused");
    assert!(below["reasons"].to_string().contains("independent LI.FI"));
    assert!(!ledger.exists());
}
