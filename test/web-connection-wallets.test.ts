import assert from "node:assert/strict";
import test from "node:test";
import { connectionStep, connectionWallets } from "../web/src/connection-wallets.js";

test("pairing prefers active wallets and preserves pending setup", () => {
  const active = { status: "active" } as const;
  const pending = { status: "pending" } as const;
  const result = connectionWallets([pending, { status: "archived" }, active, { status: "frozen" }]);
  assert.deepEqual(result.usable, [pending, active]);
  assert.equal(result.first, active);
  assert.equal(connectionWallets([pending]).first, pending);
});

test("a frozen wallet is distinct from first use", () => {
  assert.deepEqual(connectionWallets([]), { usable: [], first: undefined, frozen: false });
  assert.deepEqual(connectionWallets([{ status: "frozen" }]), { usable: [], first: undefined, frozen: true });
});

test("only a pending enclave without a root passkey offers setup before permissions", () => {
  assert.equal(connectionStep({ status: "pending", level: "enclave", addresses: [] }), "Passkey");
  assert.equal(connectionStep({ status: "pending", level: "enclave", addresses: [{ family: "evm", address: "fixture" }] }), "Permissions");
  assert.equal(connectionStep({ status: "active", level: "enclave", addresses: [] }), "Permissions");
  assert.equal(connectionStep({ status: "pending", level: "self_hosted", addresses: [] }), "Permissions");
});
