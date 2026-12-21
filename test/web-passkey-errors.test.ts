import assert from "node:assert/strict";
import test from "node:test";
import { describe } from "../web/src/api.js";

test("duplicate registration explains how to create a separate passkey", () => {
  const message = describe(new DOMException("Browser detail", "InvalidStateError"));
  assert.match(message, /already has a passkey/i);
  assert.match(message, /another device or security key/i);
  assert.doesNotMatch(message, /Browser detail/);
});

test("passkey failures offer recovery without exposing browser details", () => {
  for (const [name, guidance] of [
    ["NotAllowedError", /dismissed|timed out/i],
    ["SecurityError", /open Whale/i],
    ["NotSupportedError", /another browser/i],
    ["AbortError", /canceled/i],
    ["FutureError", /try again/i],
  ] as const) {
    const message = describe(new DOMException("Browser detail", name));
    assert.doesNotMatch(message, /Browser detail/, name);
    assert.match(message, guidance, name);
  }
});
