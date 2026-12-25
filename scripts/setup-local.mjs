import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { connect } from "./connect-local.mjs";

const args = process.argv.slice(2);
const demo = args.length === 1 && args[0] === "--demo";
const usage = "node scripts/setup-local.mjs [--client codex|claude|cursor|muse|gemini | --demo]";
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
  console.log("--demo previews a synthetic transfer and checks sample spending limits in a temporary folder.");
  console.log("Without --client, print JSON only. With --client, register Whale in your user settings after the local check.");
  process.exit(0);
}
if (args.length && !demo && (args.length !== 2 || args[0] !== "--client" || !["codex", "claude", "cursor", "muse", "gemini"].includes(args[1]))) {
  console.error(usage);
  process.exit(2);
}
const client = args[1];
const launcher = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url));
const command = process.execPath;
const env = Object.fromEntries(["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "PNPM_HOME", "COREPACK_HOME", "XDG_CACHE_HOME"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
const scratch = mkdtempSync(join(tmpdir(), "whale-preview-"));
env.WHALE_CAPS_FILE = join(scratch, "caps.json");
const child = spawn(command, [launcher], { env, stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const timer = setTimeout(() => child.kill(), 630000);
child.stdin.on("error", () => child.kill());
let id = 0;

async function request(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
  const { value, done } = await lines.next();
  if (done) throw new Error("Whale stopped before setup finished. Check Node.js, pnpm and the build output above.");
  const message = JSON.parse(value);
  if (message.id !== id || !message.result || message.result.isError) throw new Error("Local MCP check failed at " + method);
  return message.result;
}

try {
  console.error("Starting Whale locally. The first run installs pinned dependencies and builds the server.");
  const init = await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "whale-setup", version: "1" } });
  if (init.serverInfo.name !== "whale") throw new Error("Unexpected MCP server");
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { tools } = await request("tools/list", {});
  if (!tools.some(tool => tool.name === "wallet_status")) throw new Error("Missing wallet status tool");
  const reply = await request("tools/call", { name: "wallet_status", arguments: {} });
  const status = JSON.parse(reply.content[0].text);
  if (status.source !== "local" || status.broadcastConfigured !== false || status.signerConnected !== false) throw new Error("Expected a local dry run without a signer");
  console.error(`Whale ${init.serverInfo.version} passed the isolated local check. ${tools.length} tools. No signer or hosted account used.`);
  const server = { command, args: [launcher] };
  if (demo) {
    const { rehearse } = await import("./rehearse.mjs");
    await rehearse(request);
  } else if (client) {
    const added = connect(client, server);
    console.error(added ? `Whale registered in ${client} user settings.` : `Whale is already configured in ${client}. No changes made.`);
  } else {
    console.error("Merge the whale entry into your MCP settings or rerun with --client codex, claude, cursor, muse or gemini.");
    console.log(JSON.stringify({ mcpServers: { whale: server } }, null, 2));
  }
  if (!demo) console.error("Restart your agent and ask it to call wallet_status. Its environment may differ. Confirm local mode and broadcasting off.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  child.stdin.end();
  child.kill();
  rmSync(scratch, { recursive: true, force: true });
}
