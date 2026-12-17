import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { toFunctionSelector } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { QUOTE_ASSETS } from "../dist/src/chains.js";

const allowed = new Set(["eth_chainId", "eth_getCode", "eth_getBlockByNumber", "eth_call", "eth_accounts",
  "getGenesisHash", "getLatestBlockhash", "getSlotLeader", "simulateTransaction", "getAccountInfo", "getHealth"]);
const networks = {
  sepolia: ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"],
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"],
  devnet: ["https://api.devnet.solana.com"],
  solana: ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"],
};

function requireMatch(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function rpc(url, request = fetch) {
  return async (method, params = []) => {
    requireMatch(allowed.has(method), "method denied");
    const response = await request(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(12000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    requireMatch(response.ok, "RPC unavailable " + method + " " + response.status);
    const body = await response.json();
    const code = Number.isSafeInteger(body?.error?.code) ? " " + body.error.code : "";
    requireMatch(body?.id === 1 && body.jsonrpc === "2.0" && !body.error && body.result != null, "invalid RPC response " + method + code);
    return body.result;
  };
}

export async function readEvm(call, chain, tag) {
  requireMatch(BigInt(await call("eth_chainId")) === BigInt(chain.id), "wrong EVM chain");
  const block = await call("eth_getBlockByNumber", [tag, false]);
  requireMatch(/^0x[0-9a-f]{64}$/i.test(block.hash) && /^0x[0-9a-f]+$/i.test(block.number), "invalid block");
  const to = chain.contracts.multicall3.address;
  const code = await call("eth_getCode", [to, block.number]);
  requireMatch(/^0x([0-9a-f]{2})+$/i.test(code), "missing code");
  const result = await call("eth_call", [{ to, data: toFunctionSelector("getChainId()") }, block.number]);
  requireMatch(/^0x[0-9a-f]{64}$/i.test(result) && BigInt(result) === BigInt(chain.id), "simulation mismatch");
  return { code, number: block.number, hash: block.hash };
}

async function local(bin, args, dir, port, probe, check) {
  const child = spawn(bin, args, { cwd: dir, stdio: "ignore", env: { HOME: dir, PATH: process.env.PATH } });
  const ended = once(child, "close");
  let failed = false;
  ended.catch(() => { failed = true; });
  try {
    const call = rpc("http://127.0.0.1:" + port);
    for (let attempt = 0; attempt < 60; attempt++) {
      await pause(500);
      requireMatch(!failed && child.exitCode === null && !child.signalCode, "replica exited");
      if (await call(probe).catch(() => null)) return await check(call);
    }
    throw new Error("replica timeout");
  } finally {
    if (child.exitCode === null && child.pid) child.kill("SIGKILL");
    await ended.catch(() => {});
  }
}

export function matchFork(source, replica) {
  requireMatch(source.hash === replica.hash && source.number === replica.number && source.code === replica.code, "fork mismatch");
}

async function ethereum(call, url, dir) {
  const source = await readEvm(call, mainnet, "finalized");
  await local("anvil", ["--host", "127.0.0.1", "--port", "18545", "--accounts", "0", "--no-mining",
    "--fork-url", url, "--fork-block-number", BigInt(source.number).toString()], dir, 18545, "eth_chainId", async fork => {
    const accounts = await fork("eth_accounts");
    requireMatch(Array.isArray(accounts) && accounts.length === 0, "unexpected account");
    matchFork(source, await readEvm(fork, mainnet, source.number));
  });
}

export async function devnet(call) {
  requireMatch(await call("getGenesisHash") === "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", "wrong devnet");
  const recent = await call("getLatestBlockhash", [{ commitment: "finalized" }]);
  const payer = await call("getSlotLeader", [{ commitment: "finalized" }]);
  const info = await call("getAccountInfo", [payer, { encoding: "base64", commitment: "finalized" }]);
  requireMatch(info.value?.owner === "11111111111111111111111111111111" && info.value.executable === false &&
    info.value.data?.[0] === "" && info.value.data[1] === "base64", "invalid public payer");
  const tx = new Transaction({ feePayer: new PublicKey(payer), recentBlockhash: recent.value.blockhash });
  tx.add(new TransactionInstruction({ keys: [], programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), data: Buffer.from("readiness") }));
  const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const result = await call("simulateTransaction", [bytes.toString("base64"), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }]);
  requireMatch(result.value.err === null && result.value.unitsConsumed > 0, "memo simulation failed");
}

export function checkMint(account) {
  const mint = Buffer.from(account.data[0], "base64");
  requireMatch(account.data[1] === "base64" && account.executable === false && mint.length === 82 &&
    account.owner === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" && mint[45] === 1 &&
    mint[44] === QUOTE_ASSETS.solana[0].decimals, "invalid mint");
  return mint;
}

async function solana(call, url, dir) {
  requireMatch(await call("getGenesisHash") === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "wrong Solana cluster");
  const pubkey = QUOTE_ASSETS.solana[0].address;
  const params = [pubkey, { encoding: "base64", commitment: "finalized" }];
  const account = (await call("getAccountInfo", params)).value;
  const expected = checkMint(account);
  const path = join(dir, "mint.json");
  await writeFile(path, JSON.stringify({ pubkey, account: { ...account, rentEpoch: 0 } }), { mode: 0o600 });
  await local("solana-test-validator", ["--quiet", "--ledger", join(dir, "ledger"), "--bind-address", "127.0.0.1",
    "--rpc-port", "18899", "--faucet-sol", "0", "--account", pubkey, path], dir, 18899, "getHealth", async replica => {
    const clone = (await replica("getAccountInfo", params)).value;
    requireMatch(expected.equals(checkMint(clone)), "cloned mint mismatch");
  });
}

const checks = { ethereum, solana, devnet, sepolia: call => readEvm(call, sepolia, "finalized") };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  requireMatch(!process.env.WHALE_BROADCAST || process.env.WHALE_BROADCAST === "false", "broadcast must be disabled");
  const name = process.argv[2];
  requireMatch(Object.hasOwn(checks, name), "unknown check");
  let passed = false;
  for (const url of networks[name]) {
    const dir = await mkdtemp(join(tmpdir(), "whale-readiness-"));
    try {
      await checks[name](rpc(url), url, dir);
      passed = true;
      break;
    } catch (error) {
      const safe = /^(?:invalid RPC response|RPC unavailable) [a-zA-Z_]+(?: -?\d+)?$|^[a-zA-Z ]{1,48}$/.test(error.message) ? error.message : "unavailable";
      console.error(name, safe);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  console.log(name, passed ? "passed" : "blocked");
  if (!passed) process.exitCode = 1;
}
