import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-comments.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function withFixture(files: Record<string, string>, fn: (dir: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-comments-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCheck(cwd: string, args: string[] = []) {
  const run = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8" });
  return { status: run.status, output: run.stdout + run.stderr };
}

test("new line and block comments fail across TS, TSX, scripts, and Rust", () => {
  withFixture(
    {
      "src/a.ts": "export const a = 1;\n// stray comment\n",
      "src/types.d.ts": "export const t: number; // d.ts comment\n",
      "web/src/b.tsx": "export const B = () => <div>{/* jsx comment */}</div>;\n",
      "scripts/c.ts": "/* block comment */\nexport const c = 3;\n",
      "scripts/d.mjs": "export const d = 4; // trailing\n",
      "signer/src/e.rs": "pub fn e() -> u32 {\n    // rust comment\n    1\n}\n",
    },
    (dir) => {
      const result = runCheck(dir);
      assert.equal(result.status, 1);
      assert.match(result.output, /src\/a\.ts: 1 comments, baseline 0/);
      assert.match(result.output, /src\/types\.d\.ts: 1 comments, baseline 0/);
      assert.match(result.output, /web\/src\/b\.tsx: 1 comments, baseline 0/);
      assert.match(result.output, /scripts\/c\.ts: 1 comments, baseline 0/);
      assert.match(result.output, /scripts\/d\.mjs: 1 comments, baseline 0/);
      assert.match(result.output, /signer\/src\/e\.rs: 1 comments, baseline 0/);
    },
  );
});

test("allowed tool directives and non-comment syntax pass", () => {
  withFixture(
    {
      "src/a.ts": [
        "#!/usr/bin/env node",
        "// @ts-expect-error intentional",
        "// eslint-disable-next-line no-console",
        "/* eslint-disable @typescript-eslint/no-explicit-any */",
        'export const url = "https://example.com // not a comment";',
        "export const re = /https?:\\/\\//;",
        "export const tpl = `http://localhost /* not a comment */ ${1}`;",
        "",
      ].join("\n"),
      "web/src/b.tsx": "export const B = () => <div>// literal jsx text /* also text */</div>;\n",
      "signer/src/c.rs": [
        "#!/usr/bin/env rust-script",
        "//! inner doc",
        "//!compact inner doc",
        "/// outer doc",
        "///compact outer doc",
        "///",
        'pub const URL: &str = "https://example.com // not a comment";',
        'pub const RAW: &str = r#"/* also not a comment */ // still string"#;',
        "pub const SLASH: char = '/';",
        "pub fn lifetime<'a>(s: &'a str) -> &'a str { s }",
        "",
      ].join("\n"),
    },
    (dir) => {
      const result = runCheck(dir);
      assert.equal(result.status, 0, result.output);
    },
  );
});

test("rust four-slash, nested block, and spaced inner-attribute comments fail", () => {
  withFixture(
    {
      "signer/src/a.rs": "//// not a doc comment\npub fn a() {}\n",
      "signer/src/b.rs": "/* outer /* inner */ still outer */\npub fn b() {}\n",
      "signer/src/c.rs": "#! [allow(dead_code)] // real comment\npub fn c() {}\n",
    },
    (dir) => {
      const result = runCheck(dir);
      assert.equal(result.status, 1);
      assert.match(result.output, /signer\/src\/a\.rs: 1 comments, baseline 0/);
      assert.match(result.output, /signer\/src\/b\.rs: 1 comments, baseline 0/);
      assert.match(result.output, /signer\/src\/c\.rs: 1 comments, baseline 0/);
    },
  );
});

test("baseline can shrink but never admits a new entry or growth", () => {
  withFixture(
    {
      "src/a.ts": "// first\n// second\nexport const a = 1;\n",
      "scripts/comments-baseline.json": JSON.stringify({ why: "test", files: { "src/a.ts": 2 } }, null, 2),
    },
    (dir) => {
      assert.equal(runCheck(dir).status, 0);

      writeFileSync(path.join(dir, "src/b.ts"), "// new file comment\nexport const b = 2;\n");
      const withNewFile = runCheck(dir);
      assert.equal(withNewFile.status, 1);
      assert.match(withNewFile.output, /src\/b\.ts: 1 comments, baseline 0/);

      const updateWithNewFile = runCheck(dir, ["--update"]);
      assert.equal(updateWithNewFile.status, 0);
      const afterUpdate = JSON.parse(readFileSync(path.join(dir, "scripts/comments-baseline.json"), "utf8"));
      assert.deepEqual(afterUpdate.files, { "src/a.ts": 2 });
      assert.equal(runCheck(dir).status, 1);

      rmSync(path.join(dir, "src/b.ts"));
      writeFileSync(path.join(dir, "src/a.ts"), "// first\nexport const a = 1;\n");
      const shrunk = runCheck(dir);
      assert.equal(shrunk.status, 0);
      assert.match(shrunk.output, /1 baseline files shrank/);

      assert.equal(runCheck(dir, ["--update"]).status, 0);
      const afterShrink = JSON.parse(readFileSync(path.join(dir, "scripts/comments-baseline.json"), "utf8"));
      assert.deepEqual(afterShrink.files, { "src/a.ts": 1 });

      writeFileSync(path.join(dir, "src/a.ts"), "// first\n// regressed\nexport const a = 1;\n");
      const regressed = runCheck(dir);
      assert.equal(regressed.status, 1);
      assert.match(regressed.output, /src\/a\.ts: 2 comments, baseline 1/);
    },
  );
});

test("inside a git repo, only tracked files are checked", () => {
  withFixture(
    {
      "src/tracked.ts": "export const ok = 1;\n",
      "src/untracked.ts": "// ignored because untracked\nexport const u = 2;\n",
    },
    (dir) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["add", "src/tracked.ts"], { cwd: dir });
      assert.equal(runCheck(dir).status, 0);

      execFileSync("git", ["add", "src/untracked.ts"], { cwd: dir });
      const result = runCheck(dir);
      assert.equal(result.status, 1);
      assert.match(result.output, /src\/untracked\.ts: 1 comments, baseline 0/);
    },
  );
});

test("the repository passes the comments check", () => {
  const result = runCheck(REPO_ROOT);
  assert.equal(result.status, 0, result.output);
});
