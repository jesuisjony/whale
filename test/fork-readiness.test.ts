import assert from "node:assert/strict";
import test from "node:test";
import { Transaction } from "@solana/web3.js";
import { sepolia } from "viem/chains";

const path = "../../scripts/fork-readiness.mjs";
const { checkMint, devnet, matchFork, readEvm, rpc } = await import(path);

test("readiness rejects writes before transport and checks response envelopes", async () => {
  let calls = 0;
  const call = rpc("https://unused.invalid", async () => {
    calls++;
    return Response.json({ jsonrpc: "2.0", id: 2, result: "ok" });
  });
  for (const name of ["eth_sendTransaction", "eth_sendRawTransaction", "sendTransaction", "requestAirdrop"]) {
    await assert.rejects(call(name), /method denied/);
  }
  assert.equal(calls, 0);
  await assert.rejects(call("getHealth"), /invalid RPC response/);
});

test("fork proof requires chain, bytecode, exact finalized block and simulated chain ID", async () => {
  const response = {
    eth_chainId: "0xaa36a7",
    eth_getBlockByNumber: { number: "0x1", hash: "0x" + "ab".repeat(32) },
    eth_getCode: "0x60", eth_call: "0x" + sepolia.id.toString(16).padStart(64, "0"),
  };
  const source = await readEvm(async (key: keyof typeof response) => response[key], sepolia, "finalized");
  for (const key of ["eth_chainId", "eth_getCode", "eth_call"]) {
    await assert.rejects(readEvm(async (method: keyof typeof response) => method === key ? "0x" : response[method], sepolia, "finalized"));
  }
  for (const key of ["code", "hash", "number"]) assert.throws(() => matchFork(source, { ...source, [key]: "0x00" }));
  matchFork(source, { ...source });
});

test("cloned mint must have expected program, initialized layout and decimals", () => {
  const raw = Buffer.alloc(82);
  raw[44] = 6;
  raw[45] = 1;
  const account = { data: [raw.toString("base64"), "base64"], executable: false, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" };
  assert.deepEqual(checkMint(account), raw);
  for (const bad of [{ owner: "" }, { executable: true }, { data: ["", "base64"] }]) {
    assert.throws(() => checkMint({ ...account, ...bad }));
  }
});

test("devnet simulates only an unsigned memo, rejecting a wrong cluster or failed simulation", async () => {
  await assert.rejects(devnet(async () => "other"), /wrong devnet/);
  const sample = "11111111111111111111111111111111";
  for (const err of [null, "failed"]) {
    const run = devnet(async (method: string, params: [string, object]) => {
      if (method === "getGenesisHash") return "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
      if (method === "getLatestBlockhash") return { context: { slot: 1 }, value: { blockhash: sample } };
      if (method === "getSlotLeader") return sample;
      if (method === "getAccountInfo") return { value: { owner: sample, executable: false, data: ["", "base64"] } };
      assert.equal(method, "simulateTransaction");
      const tx = Transaction.from(Buffer.from(params[0], "base64"));
      assert.equal(tx.signature, null);
      assert.equal(tx.instructions.length, 1);
      assert.equal(tx.instructions[0].keys.length, 0);
      assert.equal(tx.instructions[0].programId.toBase58(), "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
      assert.deepEqual(params[1], { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true });
      return { value: { err, unitsConsumed: 1 } };
    });
    if (err) await assert.rejects(run, /memo simulation failed/);
    else await run;
  }
});

test("devnet will not use a program account or an unknown fee payer", async () => {
  for (const value of [null, { owner: "other" }, { owner: "11111111111111111111111111111111", executable: true }]) {
    await assert.rejects(devnet(async (method: string) => {
      if (method === "getGenesisHash") return "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
      if (method === "getAccountInfo") return { value };
      if (method === "getLatestBlockhash" || method === "getSlotLeader") return "fixture";
      assert.fail("unexpected simulation");
    }), /invalid public payer/);
  }
});

test("diagnostics disclose the failing method and numeric error only", async () => {
  const call = rpc("https://unused.invalid", async () =>
    Response.json({ id: 1, jsonrpc: "2.0", error: { code: -32601, message: "sensitive" } }));
  await assert.rejects(call("getSlotLeader"), { message: "invalid RPC response getSlotLeader -32601" });
});
