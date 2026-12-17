import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "./readiness.mjs";

const units = String("sample".length);
const observed = [];
async function fixture(url, options) {
  assert.equal(options.redirect, "error");
  assert.equal(options.headers?.authorization, undefined);
  const { pathname, searchParams: params } = new URL(url);
  observed.push(pathname);
  if (options.method) {
    assert.equal(pathname, "/info");
    assert.deepEqual(JSON.parse(options.body), { type: "meta" });
    return Response.json({ universe: [{ name: "fixture" }] });
  }
  if (pathname === "/health") return Response.json({ ok: true });
  if (pathname === "/") return new Response('<div id="root"></div><script></script>');
  if (pathname === "/api/meta") return Response.json({ passkeyWalletsConfigured: true, hostedChains: ["base", "arbitrum", "solana"] });
  if (pathname === "/v1/chains") return Response.json({ chains: [{ key: "eth" }] });
  if (pathname.endsWith("/routes")) return Response.json({ code: 0, data: {
    routeSummary: { ...Object.fromEntries(params), amountOut: units, route: [[{}]] },
  } });
  assert.equal(pathname, "/swap/v1/quote");
  return Response.json({ ...Object.fromEntries(params), inAmount: units, outAmount: units,
    routePlan: [{ swapInfo: { ...Object.fromEntries(params), ammKey: "fixture" } }] });
}

test("only metadata and quote reads are allowed and no provider details escape", async () => {
  const result = await inspect(fixture, units);
  assert.equal(Object.keys(result).length, 13);
  assert.ok(Object.values(result).every(value => value === "passed"));
  assert.equal(observed.filter(path => path.endsWith("/quote")).length, 2);
});

test("stale networks, wrong assets, missing routes and provider errors remain visible", async () => {
  const result = await inspect(async (url, options) => {
    if (url.endsWith("/meta")) return Response.json({ hostedChains: ["base", "arbitrum", "solana", "blast"] });
    if (url.includes("/quote?")) {
      const quote = await (await fixture(url, options)).json();
      if (url.endsWith("true")) quote.routePlan = [];
      else quote.inputMint = "wrong";
      return Response.json(quote);
    }
    if (url.includes("/routes?")) return new Response("private", { status: 403 });
    throw new Error("private");
  }, units);
  assert.ok(Object.values(result).every(value => value !== "passed"));
  assert.equal(result["staging-setup"], "mismatch");
  assert.equal(result.kyber, "http-403");
  assert.equal(result["public-networks"], "mismatch");
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("absent configuration makes no quote calls", async () => {
  observed.length = 0;
  const result = await inspect(fixture);
  assert.match(result.quotes, /missing/);
  assert.ok(!observed.some(path => /quote|routes/.test(path)));
});
