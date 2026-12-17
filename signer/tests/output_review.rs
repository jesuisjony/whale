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

#[test]
fn mixed_decimal_market_floors_match_the_offline_reader() {
    let market = Market {
        chain: 1,
        sold: [0x11; 20],
        bought: [0x22; 20],
        debit: 100_000_000,
    };
    for (sold_price, bought_price, expected) in [
        (100_000_000u128, 3_000_000u128, 333_333_333_333_333_334u128),
        (6_183_100_000_000, 1_749_940_000, 35_333_211_424_391_693_430),
    ] {
        let numerator = market
            .debit
            .checked_mul(sold_price)
            .unwrap()
            .checked_mul(10u128.pow(8))
            .unwrap();
        let required = numerator.div_ceil(bought_price);
        assert_eq!(required, expected);
        let observation = Observation {
            market,
            observed: 40,
            required,
        };
        assert!(verified(market, expected, &observation, 100, 60));
        assert!(!verified(market, expected - 1, &observation, 100, 60));
        assert!(!verified(market, expected, &observation, 101, 60));
        assert!(!verified(
            Market {
                bought: [0x33; 20],
                ..market
            },
            expected,
            &observation,
            100,
            60
        ));
    }
}

#[test]
fn independent_snapshot_requires_unique_fresh_feeds_and_full_output() {
    use serde_json::json;
    use whale_signer::output_review::independent_floor;
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../vectors/lifi-quotes.json")).unwrap();
    let rows = fixture["quotes"].as_array().unwrap();
    let now = rows.len() as u64;
    let cohort: serde_json::Value =
        serde_json::from_str(include_str!("../vectors/lifi-review.json")).unwrap();
    assert_eq!(cohort.as_array().unwrap().len(), rows.len());
    for (index, row) in rows.iter().enumerate() {
        assert_eq!(cohort[index], json!([row["tool"], row["chainId"]]));
        let data = hex::decode(row["data"].as_str().unwrap().trim_start_matches("0x")).unwrap();
        let (market, _) = terms(
            row["chainId"].as_u64().unwrap(),
            row["value"].as_str().unwrap().parse().unwrap(),
            &data,
        )
        .unwrap();
        let leg = |token: [u8; 20], proxy: [u8; 20]| {
            let proxy = format!("0x{}", hex::encode(proxy));
            (
                json!({"chain":market.chain,"token":format!("0x{}",hex::encode(token)),"proxy":proxy,"units":0,"decimals":0,"heartbeat":now}),
                json!({"chain":market.chain,"proxy":proxy,"provider":"chainlink-usd","decimals":0,"roundId":now.to_string(),"answeredInRound":now.to_string(),"updatedAt":now,"answer":now.to_string()}),
            )
        };
        let (a, x) = leg(market.sold, [1; 20]);
        let (b, y) = leg(market.bought, [2; 20]);
        let feeds = json!([a, b]).to_string();
        let rounds = json!([x, y]).to_string();
        let check = |floor, at, f: &str, r: &str| independent_floor(market, floor, at, f, r);
        assert!(check(market.debit, now, &feeds, &rounds));
        assert!(!check(0, now, &feeds, &rounds));
        assert!(!check(market.debit - 1, now, &feeds, &rounds));
        assert!(!check(market.debit, now * 2 + 1, &feeds, &rounds));
        assert!(!check(market.debit, now, "", &rounds));
        assert!(!check(
            market.debit,
            now,
            &json!([a, b, a]).to_string(),
            &rounds
        ));
        assert!(!check(
            market.debit,
            now,
            &feeds,
            &json!([x, y, x]).to_string()
        ));
    }
}
