import type { Wallet } from "../web/src/api.js";
import assert from "node:assert/strict";
import test from "node:test";
import { activeRecipients, recipientError } from "../web/src/recipients.js";

const evm = { family: "evm", address: `0x${"ab".repeat(20)}`, label: "Existing" } as const;
const solana = { family: "solana", address: "So11111111111111111111111111111111111111112", label: "Active" } as const;

test("including active wallets builds a reviewable draft without replacing saved labels or duplicating addresses", () => {
  const saved = [evm];
  const other = [{ family: "evm", address: `0x${"ef".repeat(20)}` }];
  const wallets: Pick<Wallet, "status" | "label" | "addresses">[] = [
    { status: "active", label: "Active", addresses: [{ family: "evm", address: `0x${"AB".repeat(20)}` }, solana] },
    { status: "pending", label: "Pending", addresses: other },
    { status: "frozen", label: "Frozen", addresses: other },
    { status: "archived", label: "Archived", addresses: other },
  ];
  const draft = activeRecipients(wallets, saved);
  assert.deepEqual(saved, [evm]);
  assert.deepEqual(draft, [evm, solana]);
  assert.deepEqual(activeRecipients(wallets, draft), draft);
});

test("manual recipients match the selected family and only EVM ignores case", () => {
  assert.ok(recipientError({ ...evm, address: solana.address }, []));
  assert.ok(recipientError({ ...solana, address: evm.address }, []));
  assert.ok(recipientError({ ...evm, address: `0x${"AB".repeat(20)}` }, [evm]));
  assert.ok(recipientError(solana, [solana]));
  assert.equal(recipientError({ ...solana, address: solana.address.toLowerCase() }, [solana]), null);
});
