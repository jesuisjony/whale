pub mod abi;
pub mod bridge_tokens;
pub mod btc;
pub mod evm;
pub mod hypercore;
pub mod hypercore_batch;
pub mod jupiter;
mod jupiter_swaps;
pub mod keystore;
pub mod ledger;
pub mod lifi;
mod lifi_targets;
pub mod net;
pub mod output_review;
pub mod pda;
pub mod policy;
pub mod rlp;
pub mod solana;

use base64::Engine;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;

type Sign<'a> = Box<dyn Fn() -> Result<Value, String> + 'a>;

pub fn run_job(
    job: &Value,
    policy: &policy::Policy,
    keys: &keystore::Keys,
    ledger_path: &Path,
    day: &str,
) -> Value {
    let id = job.get("id").cloned().unwrap_or(Value::Null);
    let refused =
        |reasons: Vec<String>| json!({ "id": id, "decision": "refused", "reasons": reasons });
    let mut ledger = match ledger::Ledger::load(ledger_path, day) {
        Ok(ledger) => ledger,
        Err(error) => return refused(vec![error]),
    };
    let (chain, decision, work, sign): (String, policy::Decision, Vec<u8>, Sign<'_>) = match job
        .get("kind")
        .and_then(Value::as_str)
    {
        Some("evm") => {
            match evm::parse(job) {
                Ok(tx) => {
                    let decision = policy.check_evm(&tx, keystore::evm_address_bytes(&keys.evm));
                    if decision.allowed() && !policy.lifi_snapshot.permits(&tx) {
                        return refused(vec!["independent LI.FI output check failed".into()]);
                    }
                    let work = evm::signing_hash(&tx).to_vec();
                    (
                        evm::chain_label(tx.chain_id),
                        decision,
                        work,
                        Box::new(move || {
                            evm::sign(&tx, &keys.evm).map(|raw| json!({ "signedTransaction": format!("0x{}", hex::encode(raw)) }))
                        }),
                    )
                }
                Err(error) => return refused(vec![error]),
            }
        }
        Some("solana") => {
            let bytes = match job
                .get("message")
                .and_then(Value::as_str)
                .map(|text| base64::engine::general_purpose::STANDARD.decode(text))
            {
                Some(Ok(bytes)) => bytes,
                _ => return refused(vec!["message must be base64".into()]),
            };
            let buy_mint = match job.get("buyMint") {
                None => None,
                Some(value) => match value.as_str().map(solana::key) {
                    Some(Ok(mint)) => Some(mint),
                    _ => return refused(vec!["buyMint must be a base58 Solana address".into()]),
                },
            };
            match solana::parse(&bytes) {
                Ok(message) => {
                    let decision = policy.check_solana(
                        &message,
                        keys.solana.verifying_key().to_bytes(),
                        buy_mint,
                    );
                    (
                        "solana".into(),
                        decision,
                        bytes.clone(),
                        Box::new(move || {
                            solana::sign(&bytes, &keys.solana).map(|signature| json!({ "signature": bs58::encode(signature).into_string() }))
                        }),
                    )
                }
                Err(error) => return refused(vec![error]),
            }
        }
        Some("hypercore") => match hypercore::parse(job) {
            Ok(action) => {
                let decision =
                    policy.check_hypercore(&action, keystore::evm_address_bytes(&keys.evm));
                let work = hypercore::signing_hash(&action).to_vec();
                (
                    "hypercore".into(),
                    decision,
                    work,
                    Box::new(move || {
                        Ok(json!({ "signature": hypercore::sign(&action, &keys.evm) }))
                    }),
                )
            }
            Err(error) => return refused(vec![format!("hypercore: {error}")]),
        },
        Some("bitcoin") => match btc::parse(job) {
            Ok(parsed) => {
                let decision = policy.check_bitcoin(&parsed, &btc::own_script(&keys.evm));
                let work = btc::work(&parsed);
                (
                    "bitcoin".into(),
                    decision,
                    work,
                    Box::new(move || {
                        btc::sign(&parsed, &keys.evm)
                            .map(|raw| json!({ "signedTransaction": hex::encode(raw) }))
                    }),
                )
            }
            Err(error) => return refused(vec![format!("bitcoin: {error}")]),
        },
        _ => {
            return refused(vec![
                "kind must be evm, solana, hypercore or bitcoin".into(),
            ]);
        }
    };
    let refused = |reasons: Vec<String>| {
        refused(
            reasons
                .into_iter()
                .map(|reason| format!("{chain}: {reason}"))
                .collect(),
        )
    };
    if !decision.allowed() {
        return refused(decision.reasons);
    }
    let work = hex::encode(Sha256::digest(&work));
    let job_id = id.as_str();
    match job_id.and_then(|job| ledger.charged_work(job)) {
        Some(charged) if charged == work => {
            return match sign() {
                Ok(signed) => json!({ "id": id, "decision": "signed", "result": signed }),
                Err(error) => refused(vec![error]),
            };
        }
        Some(_) => {
            return refused(vec![format!(
                "job {} was already signed today for different work",
                job_id.unwrap_or_default()
            )]);
        }
        None => {}
    }
    let over = ledger.over_limit(&decision.spend, &policy.daily_limits);
    if !over.is_empty() {
        return refused(over);
    }
    match sign() {
        Ok(signed) => match ledger.commit(
            ledger_path,
            &decision.spend,
            job_id.map(|job| (job, work.as_str())),
        ) {
            Ok(()) => json!({ "id": id, "decision": "signed", "result": signed }),
            Err(error) => refused(vec![error]),
        },
        Err(error) => refused(vec![error]),
    }
}
