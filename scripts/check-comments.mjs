import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const BASELINE = "scripts/comments-baseline.json";
const WHY = "Comments that were already in the tree when this check landed. Each entry may shrink, never grow, and no file is added. Delete comments when touching a file, then run node scripts/check-comments.mjs --update.";

const ROOTS = [
  { dir: "src", test: (file) => /\.tsx?$/.test(file), lang: "ts" },
  { dir: "web/src", test: (file) => /\.tsx?$/.test(file), lang: "ts" },
  { dir: "scripts", test: (file) => /\.(?:tsx?|mjs)$/.test(file), lang: "ts" },
  { dir: "signer/src", test: (file) => file.endsWith(".rs"), lang: "rust" },
];

const TS_ALLOWED = [
  /^\/\/\s*@ts-expect-error\b/,
  /^\/\/\s*eslint-/,
  /^\/\*\s*eslint-/,
];

const RUST_ALLOWED = [
  /^\/\/\/(?!\/)/,
  /^\/\/!/,
];

function isGitRepoRoot(cwd) {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return realpathSync(top) === realpathSync(cwd);
  } catch {
    return false;
  }
}

function walkDir(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name === "dist" || name === "target") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkDir(full));
    else out.push(full.split(path.sep).join("/"));
  }
  return out;
}

function collectFiles(cwd) {
  if (isGitRepoRoot(cwd)) {
    const dirs = ROOTS.map((root) => root.dir).filter((dir) => existsSync(path.join(cwd, dir)));
    if (dirs.length === 0) return [];
    const raw = execFileSync("git", ["ls-files", "-z", "--", ...dirs], { cwd, encoding: "utf8" });
    const tracked = raw.split("\0").filter(Boolean).sort();
    const out = [];
    for (const file of tracked) {
      if (!existsSync(path.join(cwd, file))) continue;
      const root = ROOTS.find((entry) => file.startsWith(`${entry.dir}/`) && entry.test(file));
      if (root) out.push({ file, lang: root.lang });
    }
    return out;
  }
  const out = [];
  for (const root of ROOTS) {
    for (const file of walkDir(root.dir)) {
      if (root.test(file)) out.push({ file, lang: root.lang });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

function findTsComments(file, text) {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  const out = [];
  const scanTrivia = (start, end) => {
    if (start === 0 && text.startsWith("#!")) {
      const nl = text.indexOf("\n");
      start = nl === -1 ? end : nl + 1;
    }
    if (start >= end) return;
    scanner.setTextPos(start);
    while (scanner.getTextPos() < end) {
      const token = scanner.scan();
      if (token === ts.SyntaxKind.EndOfFileToken) break;
      const pos = scanner.getTokenPos();
      const tokenEnd = scanner.getTextPos();
      if (pos >= end) break;
      if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
        const snippet = text.slice(pos, tokenEnd);
        if (TS_ALLOWED.some((pattern) => pattern.test(snippet))) continue;
        const line = source.getLineAndCharacterOfPosition(pos).line + 1;
        out.push({ line, text: snippet });
      }
    }
  };
  const visit = (node) => {
    const children = node.getChildren(source);
    if (children.length === 0) {
      if (node.kind !== ts.SyntaxKind.SyntaxList && node.kind !== ts.SyntaxKind.JsxText) {
        scanTrivia(node.pos, node.getStart(source));
      }
      return;
    }
    for (const child of children) visit(child);
  };
  visit(source);
  return out;
}

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function findRustComments(text) {
  const out = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  if (text.startsWith("#!") && !/^#![ \t]*\[/.test(text)) {
    const nl = text.indexOf("\n");
    if (nl === -1) return out;
    i = nl + 1;
    line = 2;
  }
  while (i < len) {
    const ch = text[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    const prev = i > 0 ? text[i - 1] : undefined;
    if (!isIdentChar(prev) && (ch === "r" || ((ch === "b" || ch === "c") && text[i + 1] === "r"))) {
      let j = ch === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && text[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (text[j] === '"') {
        j += 1;
        const close = `"${"#".repeat(hashes)}`;
        while (j < len) {
          if (text.startsWith(close, j)) {
            j += close.length;
            break;
          }
          if (text[j] === "\n") line += 1;
          j += 1;
        }
        i = j;
        continue;
      }
    }
    if (ch === '"' || (!isIdentChar(prev) && (ch === "b" || ch === "c") && text[i + 1] === '"')) {
      i += ch === '"' ? 1 : 2;
      while (i < len) {
        if (text[i] === "\\") {
          if (text[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        if (text[i] === "\n") line += 1;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || (!isIdentChar(prev) && ch === "b" && text[i + 1] === "'")) {
      const start = ch === "'" ? i : i + 1;
      if (text[start + 1] === "\\") {
        let j = start + 2;
        while (j < len && text[j] !== "'" && text[j] !== "\n") {
          j += text[j] === "\\" ? 2 : 1;
        }
        if (text[j] === "'") {
          i = j + 1;
          continue;
        }
      } else if (start + 2 < len && text[start + 1] !== "\n" && text[start + 2] === "'") {
        i = start + 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      while (i < len && text[i] !== "\n") i += 1;
      const snippet = text.slice(start, i);
      if (!RUST_ALLOWED.some((pattern) => pattern.test(snippet))) {
        out.push({ line, text: snippet });
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      const startLine = line;
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (text[i] === "\n") line += 1;
          i += 1;
        }
      }
      out.push({ line: startLine, text: text.slice(start, i) });
      continue;
    }
    i += 1;
  }
  return out;
}

const cwd = process.cwd();
const targets = collectFiles(cwd);
const hitsByFile = new Map();
const counts = {};
for (const { file, lang } of targets) {
  const text = readFileSync(path.join(cwd, file), "utf8");
  const found = lang === "rust" ? findRustComments(text) : findTsComments(file, text);
  if (found.length > 0) {
    hitsByFile.set(file, found);
    counts[file] = found.length;
  }
}

let saved = null;
try {
  saved = JSON.parse(readFileSync(path.join(cwd, BASELINE), "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const baseline = saved?.files ?? {};

if (process.argv.includes("--update")) {
  const kept = saved
    ? Object.entries(baseline)
        .map(([file, count]) => [file, Math.min(count, counts[file] ?? 0)])
        .filter(([, count]) => count > 0)
    : Object.entries(counts);
  const files = Object.fromEntries(kept.sort(([x], [y]) => x.localeCompare(y)));
  writeFileSync(path.join(cwd, BASELINE), `${JSON.stringify({ why: WHY, files }, null, 2)}\n`);
  console.log(`wrote ${BASELINE} with ${Object.keys(files).length} files`);
  process.exit(0);
}

const grown = Object.entries(counts).filter(([file, count]) => count > (baseline[file] ?? 0));
if (grown.length > 0) {
  const lines = grown.flatMap(([file, count]) => [
    `${file}: ${count} comments, baseline ${baseline[file] ?? 0}`,
    ...(hitsByFile.get(file) ?? []).map((hit) => `  ${file}:${hit.line}: ${hit.text.split("\n")[0].slice(0, 120)}`),
  ]);
  console.error(`${lines.join("\n")}\nNo code comments. Delete the new comments (only required tool directives are allowed). ${BASELINE} only shrinks, so it cannot admit a new comment.`);
  process.exit(1);
}

const shrunk = Object.keys(baseline).filter((file) => (counts[file] ?? 0) < baseline[file]);
const note = shrunk.length > 0 ? ` ${shrunk.length} baseline files shrank. Run node scripts/check-comments.mjs --update to lock that in.` : "";
console.log(`comments ok: no file has more than its baseline of code comments.${note}`);
