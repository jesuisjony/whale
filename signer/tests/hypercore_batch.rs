use serde_json::Value;
use whale_signer::{
    hypercore::{self, Action, Job},
    hypercore_batch::{Batch, Outcome, Receipt},
    ledger::{self, Ledger},
    policy::Policy,
};

fn sample(kind: &str) -> Job {
    let data: Value = serde_json::from_str(include_str!("../vectors/hypercore.json")).unwrap();
    let case = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["expect"] == "signed" && case["job"]["action"]["type"] == kind)
        .unwrap();
    hypercore::parse(&case["job"]).unwrap()
}

#[test]
fn review_binds_both_actions_and_only_charges_after_trusted_confirmation() {
    let file: Value = serde_json::from_str(include_str!("../vectors/policy.json")).unwrap();
    let policy = Policy::parse(&file).unwrap();
    let mut leverage = sample("updateLeverage");
    let mut order = sample("order");
    let Action::UpdateLeverage { asset, .. } = &mut leverage.action else {
        unreachable!()
    };
    let Action::Order { orders, .. } = &order.action else {
        unreachable!()
    };
    *asset = orders.first().unwrap().asset;
    order.nonce = leverage.nonce;
    let dir = std::env::temp_dir().join(format!(
        "batch-review-{}-{:?}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("journal");
    assert_eq!(
        Batch {
            leverage: &leverage,
            order: &order
        }
        .review(&policy, &path, |_| panic!())
        .unwrap(),
        Outcome::Refused
    );
    order.nonce += 1;
    let pending = Batch {
        leverage: &leverage,
        order: &order,
    };
    assert_eq!(
        pending
            .review(&policy, &path, |_| Receipt::Unknown)
            .unwrap(),
        Outcome::Indeterminate
    );
    let persisted = || -> Value { serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap() };
    let unknown = persisted();
    assert_eq!(unknown["spent"], serde_json::json!({}));
    assert_eq!(unknown["jobs"].as_object().unwrap().len(), 1);
    assert_eq!(
        pending.review(&policy, &path, |_| panic!()).unwrap(),
        Outcome::AlreadyReviewed
    );
    assert_eq!(persisted(), unknown);

    order.nonce += 1;
    let interrupted = Batch {
        leverage: &leverage,
        order: &order,
    };
    let crash = std::panic::catch_unwind(|| {
        interrupted.review(&policy, &path, |_| panic!("simulated interruption"))
    });
    assert!(crash.is_err());
    let after = persisted();
    assert_eq!(after["spent"], unknown["spent"]);
    assert_eq!(after["jobs"].as_object().unwrap().len(), 2);
    assert_eq!(
        interrupted.review(&policy, &path, |_| panic!()).unwrap(),
        Outcome::AlreadyReviewed
    );
    assert_eq!(persisted(), after);

    for outcome in [
        Outcome::Rejected,
        Outcome::Indeterminate,
        Outcome::OrderAuthorized,
    ] {
        order.nonce += 1;
        let batch = Batch {
            leverage: &leverage,
            order: &order,
        };
        let expected = policy.check_hypercore(&order, Default::default()).spend;
        assert!(!expected.is_empty());
        let result = batch
            .review(&policy, &path, |job| match outcome {
                Outcome::Rejected => Receipt::Rejected,
                Outcome::Indeterminate => Receipt::Accepted(hypercore::signing_hash(&order)),
                _ => Receipt::Accepted(hypercore::signing_hash(job)),
            })
            .unwrap();
        assert_eq!(result, outcome);
        assert_ne!(
            batch.review(&policy, &path, |_| panic!()).unwrap(),
            Outcome::OrderAuthorized
        );
        let book = Ledger::load(&path, &ledger::today()).unwrap();
        let limits = expected.iter().cloned().collect();
        assert_eq!(
            book.over_limit(&expected, &limits).is_empty(),
            outcome != Outcome::OrderAuthorized
        );
    }

    let final_state = persisted();
    let expected = policy.check_hypercore(&order, Default::default()).spend;
    let mut totals = std::collections::BTreeMap::<String, u128>::new();
    for (key, amount) in expected {
        *totals.entry(key).or_default() += amount;
    }
    assert_eq!(
        final_state["spent"].as_object().unwrap().len(),
        totals.len()
    );
    for (key, amount) in totals {
        assert_eq!(final_state["spent"][key], amount.to_string());
    }
    let next = Ledger::load(&path, "2099-01-01").unwrap();
    for id in final_state["jobs"].as_object().unwrap().keys() {
        assert!(next.charged_work(id).is_none());
    }
    drop(next);
    assert_eq!(persisted(), final_state);
    std::fs::remove_dir_all(dir).unwrap();
}
