import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url));
const command = process.execPath;
const env = Object.fromEntries(["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "PNPM_HOME", "COREPACK_HOME", "XDG_CACHE_HOME"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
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
  console.error("Add the whale entry to your MCP client. Existing client environment settings apply when it launches Whale.");
  console.log(JSON.stringify({ mcpServers: { whale: { command, args: [launcher] } } }, null, 2));
  console.error("Restart the client and ask it to call wallet_status. Check the source and broadcast setting before proceeding.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  child.stdin.end();
  child.kill();
}
