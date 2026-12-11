import assert from "node:assert/strict";
import test from "node:test";
import { formatSignInMethod } from "../web/src/agent-signin.js";

test("formatSignInMethod renders each sign-in method without exposing any secret", () => {
  assert.equal(formatSignInMethod({ signInMethod: "oauth", keyPrefixes: [] }), "OAuth");
  assert.equal(formatSignInMethod({ signInMethod: "device_code", keyPrefixes: [] }), "Device code");
  assert.equal(formatSignInMethod({ signInMethod: "api_key", keyPrefixes: ["whale_3f9a1c2e7b40_"] }), "API key · whale_3f9a…");
  assert.equal(formatSignInMethod({ signInMethod: "api_key", keyPrefixes: [] }), "API key");

  const leaked = "whale_3f9a1c2e7b40_superSecretValueShouldNeverAppear1234567890";
  const formatted = formatSignInMethod({ signInMethod: "api_key", keyPrefixes: [leaked] });
  assert.equal(formatted, "API key · whale_3f9a…");
  assert.equal(formatted.includes("superSecret"), false);
});
