import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function run(client, args) {
  const result = spawnSync(client, args, { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error?.code === "ENOENT") throw new Error(`Install the ${client} CLI or run setup without --client for manual configuration.`);
  if (result.status !== 0) throw new Error(`The ${client} CLI could not complete setup. Review its MCP settings before retrying.`);
  return result.stdout;
}

function parse(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Could not read ${label} as JSON. Use setup without --client for manual configuration.`);
  }
}

function existing(entry, server) {
  if (entry === undefined) return false;
  if (entry?.command === server.command && entry.args?.length === 1 && entry.args[0] === server.args[0] &&
      (!entry.type || entry.type === "stdio") && !entry.url && !Object.keys(entry.env ?? {}).length && !entry.env_vars?.length &&
      !entry.disabled && entry.enabled !== false) return true;
  throw new Error("A different or disabled whale entry already exists. Review it in your MCP settings. Setup will not replace it.");
}

function read(file) {
  try {
    if (!lstatSync(file).isFile()) throw new Error();
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Error("Cannot safely read the client settings. Use manual setup.");
  }
}

function settings(file, original) {
  const config = original === undefined ? {} : parse(original, file);
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(config) || (config.mcpServers !== undefined && !record(config.mcpServers))) {
    throw new Error("Unexpected client settings format. Use manual setup.");
  }
  return config;
}

function cursor(file, original, config, server) {
  const output = JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, whale: server } }, null, 2) + "\n";
  const options = { mode: 0o600, flag: "wx" };
  if (original === undefined) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, output, options);
    return;
  }
  const temporary = file + "." + randomUUID();
  writeFileSync(temporary, output, options);
  try {
    if (read(file) !== original) throw new Error("Cursor settings changed. Run setup again.");
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function serverEntry(client) {
  if (client === "muse") {
    const { servers } = parse(run("muse", ["mcp", "list", "--user", "--json"]), "Muse server list");
    if (!Array.isArray(servers)) throw new Error("Unexpected Muse server list. Use manual setup.");
    return servers.find(row => row.name === "whale");
  }
  const servers = parse(run("codex", ["mcp", "list", "--json"]), "Codex server list");
  if (!Array.isArray(servers)) throw new Error("Unexpected Codex server list. Use manual setup.");
  const item = servers.find(row => row.name === "whale");
  return item && { ...item.transport, enabled: item.enabled };
}

export function connect(client, server) {
  if (client === "codex" || client === "muse") {
    if (existing(serverEntry(client), server)) return false;
    const scope = client === "muse" ? ["--user"] : [];
    run(client, ["mcp", "add", "whale", ...scope, "--", server.command, ...server.args]);
    if (!existing(serverEntry(client), server)) throw new Error(`${client} did not report the new server.`);
  } else {
    const files = {
      cursor: join(homedir(), ".cursor", "mcp.json"),
      claude: join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json"),
      gemini: join(process.env.GEMINI_CLI_HOME || homedir(), ".gemini", "settings.json"),
    };
    if (!Object.hasOwn(files, client)) throw new Error("Unsupported client");
    const file = files[client];
    const original = read(file);
    const config = settings(file, original);
    if (existing(config.mcpServers?.whale, server)) return false;
    if (client === "cursor") cursor(file, original, config, server);
    else if (client === "claude") run("claude", ["mcp", "add", "--scope", "user", "whale", "--", server.command, ...server.args]);
    else run("gemini", ["mcp", "add", "--scope", "user", "whale", server.command, ...server.args]);
    if (!existing(settings(file, read(file)).mcpServers?.whale, server)) throw new Error("Could not verify the saved server entry.");
  }
  return true;
}
