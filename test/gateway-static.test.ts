import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { buildGateway } from "../src/gateway/app.js";
import { PAGE_CSP, registerStatic } from "../src/gateway/static.js";
import { gatewayConfig } from "./gateway-fixtures.js";

const FAVICON_FILES: readonly [string, string, string][] = [
  ["favicon.ico", "image/x-icon", "ico"],
  ["favicon.svg", "image/svg+xml", "<svg/>"],
  ["apple-touch-icon.png", "image/png", "png"],
  ["icon-192.png", "image/png", "png"],
  ["icon-512.png", "image/png", "png"],
  ["site.webmanifest", "application/manifest+json; charset=utf-8", '{"name":"Whale"}'],
];

function site(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-web-"));
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=root></div>");
  writeFileSync(path.join(dir, "assets", "index-abc.js"), "console.log(1)");
  for (const [name, , body] of FAVICON_FILES) writeFileSync(path.join(dir, name), body);
  writeFileSync(path.join(dir, "secret.txt"), "nope");
  return dir;
}

test("the dashboard serves its page under a strict CSP and only hashed assets and favicon files beside it", async () => {
  const app = Fastify();
  registerStatic(app, site());
  app.get("/api/real", async () => ({ ok: true }));
  try {
    const page = await app.inject({ method: "GET", url: "/wallets/123?x=1" });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers["content-security-policy"], PAGE_CSP);
    assert.match(PAGE_CSP, /script-src 'self'/);
    assert.match(PAGE_CSP, /manifest-src 'self'/);
    assert.doesNotMatch(PAGE_CSP, /unsafe/);
    assert.equal(page.headers["cache-control"], "no-cache");
    const head = await app.inject({ method: "HEAD", url: "/" });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(head.headers["content-security-policy"], PAGE_CSP);
    const asset = await app.inject({ method: "GET", url: "/assets/index-abc.js" });
    assert.equal(asset.headers["content-type"], "text/javascript; charset=utf-8");
    assert.match(String(asset.headers["cache-control"]), /immutable/);
    for (const [name, contentType, body] of FAVICON_FILES) {
      const reply = await app.inject({ method: "GET", url: `/${name}` });
      assert.equal(reply.statusCode, 200, name);
      assert.equal(reply.headers["content-type"], contentType, name);
      assert.equal(reply.headers["cache-control"], "public, max-age=86400", name);
      assert.equal(reply.body, body, name);
      const headReply = await app.inject({ method: "HEAD", url: `/${name}` });
      assert.equal(headReply.statusCode, 200, `HEAD /${name}`);
    }
    for (const url of ["/assets/..%2Fsecret.txt", "/assets/missing.js", "/secret.txt", "/api/unknown", "/oauth/nothing", "/mcp/x"]) {
      const reply = await app.inject({ method: "GET", url });
      assert.equal(reply.statusCode, 404, url);
      assert.notEqual(reply.headers["content-type"], "text/html; charset=utf-8", url);
    }
    assert.equal((await app.inject({ method: "POST", url: "/wallets", payload: {} })).statusCode, 404);
  } finally {
    await app.close();
  }
});

test("web/index.html links the D4 favicon set and web/public ships every file from assets/brand", () => {
  const html = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
  for (const href of ["/favicon.ico", "/favicon.svg", "/apple-touch-icon.png", "/site.webmanifest"]) {
    assert.match(html, new RegExp(`href="${href.replace(".", "\\.")}"`));
  }
  for (const [name] of FAVICON_FILES) {
    const publicPath = new URL(`../../web/public/${name}`, import.meta.url);
    const brandPath = new URL(`../../assets/brand/${name}`, import.meta.url);
    assert.ok(existsSync(publicPath), `web/public/${name} exists`);
    assert.deepEqual(readFileSync(publicPath), readFileSync(brandPath), `web/public/${name} matches assets/brand/${name}`);
  }
});

test("the gateway refuses to boot when the dashboard build is missing", async () => {
  const pool = new pg.Pool({ connectionString: "postgres://unused@127.0.0.1:1/unused" });
  try {
    await assert.rejects(
      buildGateway({ config: gatewayConfig(), pool, logger: false, keys: { key: async () => null }, executor: null, turnkey: null, delegation: null, webDir: path.join(tmpdir(), "no-such-web-dir") }),
      /dashboard build missing.*pnpm --filter @whale\/web run build/,
    );
  } finally {
    await pool.end();
  }
});

test("the dashboard serves whale avatars but ignores unrelated nested files", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const dir = site();
  const avatars = path.join(dir, "assets", "avatars");
  mkdirSync(avatars);
  writeFileSync(path.join(avatars, "whale-01-v3.webp"), "avatar");
  writeFileSync(path.join(avatars, "other.webp"), "private");
  registerStatic(app, dir);
  const reply = await app.inject("/assets/avatars/whale-01-v3.webp");
  assert.equal(reply.headers["content-type"], "image/webp");
  assert.equal(reply.body, "avatar");
  assert.equal((await app.inject("/assets/avatars/other.webp")).statusCode, 404);
});

test("the dashboard ignores unsafe app names, non-images and symlinks", async (t) => {
  const dir = site();
  const apps = path.join(dir, "assets", "apps");
  mkdirSync(apps);
  writeFileSync(path.join(apps, "license.txt"), "private");
  writeFileSync(path.join(apps, "bad.name.png"), "private");
  symlinkSync(path.join(dir, "secret.txt"), path.join(apps, "link.png"));
  const app = Fastify();
  t.after(() => app.close());
  registerStatic(app, dir);
  for (const name of ["missing.png", "license.txt", "bad.name.png", "link.png"]) {
    const reply = await app.inject(`/assets/apps/${name}`);
    assert.equal(reply.statusCode, 404, name);
    assert.deepEqual(reply.json(), { error: "not_found" });
  }
});

test("the dashboard does not follow a linked apps directory", async (t) => {
  const dir = site();
  writeFileSync(path.join(dir, "private.png"), "private");
  symlinkSync(dir, path.join(dir, "assets", "apps"), "dir");
  const app = Fastify();
  t.after(() => app.close());
  registerStatic(app, dir);
  assert.equal((await app.inject("/assets/apps/private.png")).statusCode, 404);
});
