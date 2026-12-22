import assert from "node:assert/strict";
import test from "node:test";
import { avatarSrc, hideFailedAvatar } from "../web/src/avatar.js";

test("stable identifiers keep their avatar and can reach every supplied image", () => {
  assert.equal(avatarSrc("a"), "/assets/avatars/whale-02-v3.webp");
  const images = new Set(Array.from({ length: 100 }, (_, i) => avatarSrc(String(i))));
  for (let i = 1; i <= 12; i++) {
    assert.ok(images.has(`/assets/avatars/whale-${String(i).padStart(2, "0")}-v3.webp`));
  }
  assert.equal(images.size, 12);
  assert.equal(avatarSrc("a"), "/assets/avatars/whale-02-v3.webp");
});

test("a failed avatar hides the broken image to expose the fallback circle", () => {
  const image = { hidden: false };
  hideFailedAvatar(image);
  assert.equal(image.hidden, true);
});

test("a saved avatar replaces the identifier fallback across accounts and wallets", () => {
  assert.equal(avatarSrc("a", 12), "/assets/avatars/whale-12-v3.webp");
  assert.equal(avatarSrc("b", 12), avatarSrc("a", 12));
  assert.equal(avatarSrc("a", undefined), "/assets/avatars/whale-02-v3.webp");
});
