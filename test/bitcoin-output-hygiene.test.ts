import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { OutScript } from "@scure/btc-signer";

function check(input: unknown) {
  return spawnSync(process.execPath, ["scripts/bitcoin-output-hygiene.mjs"], { input: JSON.stringify(input), encoding: "utf8" });
}

const generator = secp256k1.ProjectivePoint.BASE;
const bare = Buffer.from(OutScript.encode({ type: "pk", pubkey: generator.toRawBytes(true) })).toString("hex");
const taproot = Buffer.from(OutScript.encode({ type: "tr", pubkey: generator.toRawBytes(true).slice(1) })).toString("hex");
const hashed = Buffer.from(OutScript.encode({ type: "wpkh", hash: new Uint8Array(20) })).toString("hex");

test("public script warnings disclose no scripts and detect reuse independent of hex case", () => {
  const result = check([taproot, bare, bare.toUpperCase(), hashed]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    scope: "supplied-outputs-only", warnings: ["bare-public-key", "reused-output-script", "taproot-key-exposure"],
  });
  assert.deepEqual(JSON.parse(check([hashed]).stdout).warnings, []);
  assert.deepEqual(JSON.parse(check([hashed, hashed]).stdout).warnings, ["reused-output-script"]);
});

test("invalid or unsupported scripts suppress partial output and private input", () => {
  for (const input of [null, [], [bare, "private-marker"], [hashed, "6a"], [taproot, "abc"], [null]]) {
    const result = check(input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private-marker|reused-output-script|bare-public-key/);
  }
});
