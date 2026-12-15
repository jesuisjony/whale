use crate::{
    hypercore::{self, Action, Job},
    ledger::{self, Ledger},
    policy::Policy,
};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(PartialEq, Eq, Debug)]
pub enum Outcome {
    Refused,
    AlreadyReviewed,
    Rejected,
    Indeterminate,
    OrderAuthorized,
}

pub enum Receipt {
    Accepted([u8; 32]),
    Rejected,
    Unknown,
}

pub struct Batch<'a> {
    pub leverage: &'a Job,
    pub order: &'a Job,
}

impl Batch<'_> {
    fn matches(&self) -> bool {
        let Action::UpdateLeverage {
            asset,
            is_cross: false,
            ..
        } = self.leverage.action
        else {
            return false;
        };
        let Action::Order { ref orders, .. } = self.order.action else {
            return false;
        };
        self.leverage.network == self.order.network
            && self.leverage.nonce < self.order.nonce
            && !orders.is_empty()
            && orders.iter().all(|leg| leg.asset == asset)
    }

    pub fn review(
        &self,
        policy: &Policy,
        ledger_path: &Path,
        trusted_leverage: impl FnOnce(&Job) -> Receipt,
    ) -> Result<Outcome, String> {
        if !self.matches() {
            return Ok(Outcome::Refused);
        }
        let day = ledger::today();
        let mut book = Ledger::load(ledger_path, &day)?;
        let leverage = policy.check_hypercore(self.leverage, Default::default());
        let order = policy.check_hypercore(self.order, Default::default());
        if !leverage.allowed()
            || !order.allowed()
            || !leverage.spend.is_empty()
            || !book
                .over_limit(&order.spend, &policy.daily_limits)
                .is_empty()
        {
            return Ok(Outcome::Refused);
        }
        let first = hypercore::signing_hash(self.leverage);
        let second = hypercore::signing_hash(self.order);
        let id = format!("batch:{}", hex::encode(Sha256::digest(second)));
        if book.charged_work(&id).is_some() {
            return Ok(Outcome::AlreadyReviewed);
        }
        let binding = hex::encode(
            Sha256::new()
                .chain_update(first)
                .chain_update(second)
                .finalize(),
        );
        book.commit(ledger_path, &[], Some((&id, &binding)))?;
        match trusted_leverage(self.leverage) {
            Receipt::Rejected => return Ok(Outcome::Rejected),
            Receipt::Accepted(hash) if hash == first && ledger::today() == day => (),
            _ => return Ok(Outcome::Indeterminate),
        }
        book.commit(ledger_path, &order.spend, Some((&id, &binding)))?;
        Ok(Outcome::OrderAuthorized)
    }
}
