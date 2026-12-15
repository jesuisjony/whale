use whale_signer::output_review::{Market, Observation, terms, verified};

#[test]
fn captured_routes_require_independent_output() {
    let fixtures: serde_json::Value =
        serde_json::from_str(include_str!("../vectors/lifi-quotes.json")).unwrap();
    let rows = fixtures["quotes"].as_array().unwrap();
    assert!(!rows.is_empty());
    let observed = rows.len() as u64;
    for row in rows {
        let data = hex::decode(row["data"].as_str().unwrap().trim_start_matches("0x")).unwrap();
        let raw = row["value"].as_str().unwrap();
        let value = if let Some(hex) = raw.strip_prefix("0x") {
            u128::from_str_radix(hex, 16).unwrap()
        } else {
            raw.parse().unwrap()
        };
        let (market, minimum) =
            terms(row["chainId"].as_u64().unwrap(), value, &data).expect("captured swap");
        let quote = Observation {
            market,
            observed,
            required: minimum,
        };
        assert!(verified(market, minimum, &quote, observed, observed));
        assert!(!verified(
            market,
            minimum,
            &Observation {
                required: minimum + 1,
                ..quote
            },
            observed,
            observed
        ));
        assert!(!verified(
            Market {
                debit: market.debit + 1,
                ..market
            },
            minimum,
            &quote,
            observed,
            observed
        ));
        assert!(!verified(
            Market {
                chain: market.chain + 1,
                ..market
            },
            minimum,
            &quote,
            observed,
            observed
        ));
        assert!(!verified(market, minimum, &quote, observed - 1, observed));
        assert!(!verified(market, minimum, &quote, observed * 3, observed));
    }
}
