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
}
