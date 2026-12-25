import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const binary = join(root, "signer/target/release/whale-signer");
const [action, directory, backup, ...extra] = process.argv.slice(2);
const usage = "node scripts/local-wallet.mjs init /new/private/folder\nnode scripts/local-wallet.mjs check-backup /private/folder /backup/wallet.keystore.json";

function privateFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > 65536) {
    throw new Error("Use a small regular file owned by the current user with owner-only permissions.");
  }
  return stat;
}

function signer(operation, file, unlock) {
  const result = spawnSync(binary, [operation, "--keystore", file], {
    env: { WHALE_SIGNER_PASSPHRASE_FILE: unlock },
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
  });
  if (result.status !== 0) throw new Error("Signer check failed. Check the unlock file and the encrypted wallet. Keep the original files.");
  return JSON.parse(result.stdout);
}

function run() {
  if (action === "--help") return console.log(usage);
  if (!directory || !isAbsolute(directory) || resolve(directory) !== directory || extra.length ||
      !(action === "init" && !backup || action === "check-backup" && backup && isAbsolute(backup))) throw new Error(usage);
  if (!process.getuid) throw new Error("This owner setup requires Unix file permissions.");
  const unlock = process.env.WHALE_SIGNER_PASSPHRASE_FILE;
  if (!unlock || !isAbsolute(unlock)) throw new Error("Set WHALE_SIGNER_PASSPHRASE_FILE to an absolute path in your private signer environment.");
  privateFile(unlock);
  if (!lstatSync(binary, { throwIfNoEntry: false })?.isFile()) throw new Error("First run cargo build --release --locked --manifest-path signer/Cargo.toml");
  const parent = realpathSync(dirname(directory));
  const outside = relative(root, parent);
  if (outside !== ".." && !outside.startsWith("../")) throw new Error("Choose a private directory outside this checkout.");
  if (action === "init") {
    if (lstatSync(directory, { throwIfNoEntry: false })) throw new Error("Choose a new wallet directory. Existing files are unchanged.");
    mkdirSync(directory, { mode: 0o700 });
  }
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error("Wallet directory must be private and owned by this user.");
  const wallet = join(directory, "wallet.keystore.json");
  if (action === "init") {
    signer("init", wallet, unlock);
    privateFile(wallet);
    const { evmAddress, solanaAddress, bitcoinPublicKey } = signer("address", wallet, unlock);
    writeFileSync(join(directory, "public.json"), JSON.stringify({ evmAddress, solanaAddress, bitcoinPublicKey }) + "\n", { mode: 0o600, flag: "wx" });
    console.log("Created wallet.keystore.json and public.json. Keep the encrypted wallet private. Back it up separately from the unlock file.");
    return;
  }
  const source = privateFile(wallet);
  const copy = privateFile(backup);
  if (source.dev === copy.dev && source.ino === copy.ino) throw new Error("Select an independent backup copy.");
  const sealed = readFileSync(backup);
  if (!sealed.equals(readFileSync(wallet))) throw new Error("Backup differs from the current wallet. Neither file was changed.");
  const scratch = mkdtempSync(join(directory, ".restore-"));
  try {
    const restored = join(scratch, "copy.json");
    writeFileSync(restored, sealed, { flag: "wx", mode: 0o600 });
    signer("upgrade", restored, unlock);
    console.log("The backup matches the original and the signer unlocked a temporary copy. Neither input file was changed.");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  run();
} catch (error) {
  console.error(error.code || error instanceof SyntaxError ? "Wallet operation failed. Check file paths, permissions and signer installation." : error.message);
  process.exitCode = 1;
}
