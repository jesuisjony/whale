use super::{
    BRIDGE_DATA, BridgeRecipient, BridgeTerms, LIFI_SWAP, address, boolean, bridge_deposit,
    bytes_at, has_bytes, lifi_swap_list, offset, selector, uint, word,
};
use crate::bridge_tokens::{self, SOLANA};

const MAYAN_DATA: &str = "(bytes32,address,bytes,address,bytes,address,uint256,address)";
const MAYAN_DATA_BOUND: &str =
    "(bytes32,address,bytes,address,bytes,address,uint256,address,uint256)";
const SWIFT_V2: &str = "40ffe85a28dc9993541449464d7529a922142960";
const SWIFT_V1: &str = "c38e4e6a15593f908255214653d3d947ca1c2338";
const NON_EVM: &str = "11f111f111f111f111f111f111f111f111f111f1";

fn entry(head: &[u8]) -> Option<(bool, bool)> {
    for data in [MAYAN_DATA, MAYAN_DATA_BOUND] {
        if head == selector(&format!("startBridgeTokensViaMayan({BRIDGE_DATA},{data})")) {
            return Some((false, data == MAYAN_DATA_BOUND));
        }
        if head
            == selector(&format!(
                "swapAndStartBridgeTokensViaMayan({BRIDGE_DATA},{LIFI_SWAP}[],{data})"
            ))
        {
            return Some((true, data == MAYAN_DATA_BOUND));
        }
    }
    None
}

fn wormhole(chain: u64) -> Option<u128> {
    Some(match chain {
        SOLANA => 1,
        1 => 2,
        56 => 4,
        137 => 5,
        42161 => 23,
        10 => 24,
        8453 => 30,
        59144 => 38,
        143 => 48,
        4663 => 72,
        _ => return None,
    })
}

struct Swift {
    trader: [u8; 20],
    recipient: [u8; 32],
    chain: u128,
    token: [u8; 32],
    minimum: u64,
    fees: super::SwiftFees,
}

fn swift(protocol: [u8; 20], data: &[u8], sending: [u8; 20], amount: u128) -> Option<Swift> {
    let args = data.get(4..)?;
    let native = sending == [0; 20];
    let amount = if native {
        amount - amount % 10_000_000_000
    } else {
        amount
    };
    if amount == 0 {
        return None;
    }
    let (order, target, output) = match (hex::encode(protocol).as_str(), &data[..4]) {
        (SWIFT_V2, [0xa3, 0xa3, 0x08, 0x34]) => {
            if args.len() != 18 * 32
                || uint(args, 2 * 32)? != 1
                || uint(args, 16 * 32)? != 17 * 32
                || has_bytes(args, 16 * 32, 0)?
            {
                return None;
            }
            (3, 4, 7)
        }
        (SWIFT_V1, [0x8e, 0x8d, 0x14, 0x2b]) if !native && args.len() == 15 * 32 => (2, 9, 3),
        (SWIFT_V1, [0xb8, 0x66, 0xe1, 0x73]) if native && args.len() == 13 * 32 => (0, 7, 1),
        _ => return None,
    };
    if order != 0 && (address(args, 0)? != sending || uint(args, 32)? != amount) {
        return None;
    }
    let normalized_input = if native {
        amount / 10_000_000_000
    } else {
        amount
    };
    let cancel = u64::try_from(uint(args, (output + 3) * 32)?).ok()?;
    let refund = u64::try_from(uint(args, (output + 4) * 32)?).ok()?;
    let cancellation = u128::from(cancel) + u128::from(refund);
    if cancellation >= normalized_input {
        return None;
    }
    Some(Swift {
        fees: super::SwiftFees {
            normalized_input,
            cancellation,
        },
        trader: address(args, order * 32)?,
        recipient: word(args, target * 32)?.try_into().ok()?,
        chain: uint(args, (target + 1) * 32)?,
        token: word(args, output * 32)?.try_into().ok()?,
        minimum: uint(args, (output + 1) * 32)?.try_into().ok()?,
    })
}

pub(super) fn decode(head: &[u8], args: &[u8]) -> Option<BridgeTerms> {
    let (swap, bound) = entry(head)?;
    let bridge = offset(args, 0, 0)?;
    let mayan = offset(args, if swap { 64 } else { 32 }, 0)?;
    if boolean(args, bridge + 8 * 32)? != swap
        || address(args, mayan + 3 * 32)? != [0; 20]
        || has_bytes(args, mayan + 4 * 32, mayan)?
        || address(args, mayan + 5 * 32)? != [0; 20]
        || uint(args, mayan + 6 * 32)? != 0
    {
        return None;
    }
    let sending = address(args, bridge + 4 * 32)?;
    let minimum = uint(args, bridge + 6 * 32)?;
    let (charge, steps) = if swap {
        let swaps = lifi_swap_list(args, offset(args, 32, 0)?)?;
        if swaps.last()?.receiving != sending {
            return None;
        }
        (
            bridge_deposit(&swaps)?,
            swaps.into_iter().map(|item| item.step).collect(),
        )
    } else {
        ((sending, minimum), Vec::new())
    };
    let amount = if swap && bound {
        uint(args, mayan + 8 * 32)?
    } else {
        minimum
    };
    if (charge.0 != sending && charge.0 != [0; 20])
        || (charge.0 == sending && amount > charge.1)
        || minimum == 0
    {
        return None;
    }
    let protocol = address(args, mayan + 32)?;
    let data = bytes_at(args, offset(args, mayan + 2 * 32, mayan)?)?;
    let order = swift(protocol, data, sending, amount)?;
    let refund = address(args, mayan + 7 * 32)?;
    let chain = u64::try_from(uint(args, bridge + 7 * 32)?).ok()?;
    if order.trader != refund || order.chain != wormhole(chain)? || order.minimum == 0 {
        return None;
    }
    let receiver = address(args, bridge + 5 * 32)?;
    let non_evm = word(args, mayan)?;
    let (recipient, output_token) = if chain == SOLANA {
        if hex::encode(receiver) != NON_EVM
            || non_evm != order.recipient
            || order.recipient == [0; 32]
        {
            return None;
        }
        let output = if order.token == [0; 32] {
            bridge_tokens::symbol(SOLANA, "SOL")?
        } else {
            let usdc = bridge_tokens::symbol(SOLANA, "USDC")?;
            if bs58::encode(order.token).into_string() != usdc.address {
                return None;
            }
            usdc
        };
        (
            BridgeRecipient::Solana(order.recipient),
            output.address.to_owned(),
        )
    } else {
        if hex::encode(receiver) == NON_EVM
            || address(&order.recipient, 0)? != receiver
            || (non_evm != [0; 32] && non_evm != order.recipient)
            || order.token != [0; 32]
        {
            return None;
        }
        (
            BridgeRecipient::Evm(receiver),
            hex::encode(address(&order.token, 0)?),
        )
    };
    let decimals = bridge_tokens::find(chain, &output_token)?.decimals;
    let scale = 10u128.checked_pow(decimals.saturating_sub(8))?;
    Some(BridgeTerms {
        provider: "lifi",
        destination_chain: chain.into(),
        recipient,
        refund,
        charge,
        input_token: sending,
        output_token,
        swift: Some(order.fees),
        min_output: u128::from(order.minimum).checked_mul(scale)?,
        output_multiplier: None,
        exclusive: false,
        destination_call: boolean(args, bridge + 9 * 32)?,
        steps,
    })
}
