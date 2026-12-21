import assert from "node:assert/strict";
import test from "node:test";
import { assetRows } from "../web/src/assets.js";

test("an unavailable network stays visible alongside successful reads", () => {
  const holding = { symbol: "TEST", amount: Number.EPSILON };
  assert.deepEqual(assetRows([
    { chain: "solana", holdings: [holding] },
    { chain: "ethereum", holdings: null },
  ]), { assets: [{ chain: "solana", ...holding }], unavailable: ["ethereum"] });
});

test("successful empty and zero balances show the unfunded state", () => {
  assert.deepEqual(assetRows([
    { chain: "solana", holdings: [] },
    { chain: "ethereum", holdings: [{ symbol: "TEST", amount: 0 }] },
  ]), { assets: [], unavailable: [] });
});
