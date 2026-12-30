import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { registerStatic, WEB_DIST_DIR } from "../dist/src/gateway/static.js";

test("the gateway serves every connector logo from the web build", async t => {
  const server = await createServer({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true },
  });
  t.after(() => server.close());
  const { Connectors } = await server.ssrLoadModule("/src/components/Connectors.tsx");
  const html = renderToStaticMarkup(createElement(Connectors));
  const logos = [...html.matchAll(/<img [^>]*src="([^"]+)"/g)];
  assert.ok(logos.length > 0);
  assert.equal(logos.length, html.match(/<a /g)?.length);
  const app = Fastify();
  t.after(() => app.close());
  registerStatic(app, WEB_DIST_DIR);
  for (const [, url] of logos) {
    const expected = readFileSync(path.join(WEB_DIST_DIR, url));
    const reply = await app.inject(url);
    assert.equal(reply.statusCode, 200, url);
    assert.equal(reply.headers["content-type"], "image/png", url);
    assert.deepEqual(reply.rawPayload, expected, url);
  }
});
