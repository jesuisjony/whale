#[path = "support/snapshot.rs"]
mod snapshot;
use serde_json::Value;
use std::path::PathBuf;
use whale_signer::{keystore, policy::Policy, run_job};

const DAY: &str = "2026-11-03";
const CAPS: [(&str, &[&str]); 4] = [
    (
        "evm",
        &["maxBridgeFeeBps", "maxValueWei", "maxFeeWei", "dailyLimits"],
    ),
    ("solana", &["maxPriorityLamports", "dailyLimits"]),
    ("hypercore", &["maxLeverage", "dailyLimits"]),
    ("bitcoin", &["maxFeeSats", "maxInputs", "dailyLimits"]),
];

fn load(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("vectors")
        .join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("vector file")).expect("vector json")
}

fn keys() -> keystore::Keys {
    let mut seed = [0u8; 64];
    seed[..32].copy_from_slice(
        &hex::decode(
            load("evm.json")["evmKey"]
                .as_str()
                .unwrap()
                .trim_start_matches("0x"),
        )
        .unwrap(),
    );
    seed[32..]
        .copy_from_slice(&hex::decode(load("solana.json")["seed"].as_str().unwrap()).unwrap());
    keystore::from_test_seed(seed).expect("test keys")
}

fn uncapped() -> Policy {
    let mut file = load("policy.json");
    for (section, caps) in CAPS {
        let section = file[section].as_object_mut().unwrap();
        for cap in caps {
            assert!(
                section.remove(*cap).is_some(),
                "the vector policy sets {cap}"
            );
        }
    }
    Policy::parse(&file).expect("a policy with no caps loads")
}

#[test]
fn with_no_caps_every_chain_family_signs_what_it_signs_with_caps() {
    let mut policy = uncapped();
    let keys = keys();
    for file in ["evm.json", "solana.json", "hypercore.json", "bitcoin.json"] {
        let signed: Vec<Value> = load(file)["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|case| case["expect"] == "signed")
            .cloned()
            .collect();
        assert!(!signed.is_empty(), "{file} has signed vectors");
        for case in signed {
            let name = case["name"].as_str().unwrap();
            let ledger = std::env::temp_dir().join(format!(
                "whale-signer-{}-no-caps-{}.json",
                std::process::id(),
                name.replace([' ', '/'], "-")
            ));
            let _ = std::fs::remove_file(&ledger);
            policy.lifi_snapshot = snapshot::fixture(&case);
            let outcome = run_job(&case["job"], &policy, &keys, &ledger, DAY);
            assert_eq!(outcome["decision"], "signed", "{file} {name}: {outcome}");
            let _ = std::fs::remove_file(ledger);
        }
    }
}

#[test]
fn with_no_caps_jobs_over_every_former_cap_sign() {
    let policy = uncapped();
    let keys = keys();
    for (file, name) in [
        ("evm.json", "a swap with native value above the cap"),
        (
            "evm.json",
            "a usdc transfer whose fee would burn the balance",
        ),
        (
            "evm.json",
            "a native transfer whose fee crosses the native day",
        ),
        (
            "hypercore.json",
            "a perp short with no size limit signs uncapped",
        ),
    ] {
        let case = load(file)["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"] == name)
            .unwrap_or_else(|| panic!("no vector named {name}"))
            .clone();
        let ledger = std::env::temp_dir().join(format!(
            "whale-signer-{}-over-{}.json",
            std::process::id(),
            name.replace(' ', "-")
        ));
        let _ = std::fs::remove_file(&ledger);
        let outcome = run_job(&case["job"], &policy, &keys, &ledger, DAY);
        assert_eq!(outcome["decision"], "signed", "{name}: {outcome}");
        let _ = std::fs::remove_file(ledger);
    }
}
