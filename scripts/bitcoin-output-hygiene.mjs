import { readFileSync } from "node:fs";
import { OutScript } from "@scure/btc-signer";

function assess(outputs) {
  if (!Array.isArray(outputs) || !outputs.length) throw new Error();
  const seen = new Set();
  const warnings = new Set();
  for (const output of outputs) {
    if (typeof output !== "string" || !/^(?:[a-f0-9]{2})+$/i.test(output)) throw new Error();
    const script = Buffer.from(output, "hex");
    const decoded = OutScript.decode(script);
    if (!["pk", "pkh", "wpkh", "sh", "wsh", "tr"].includes(decoded.type) || !script.equals(OutScript.encode(decoded))) throw new Error();
    if (decoded.type === "pk") warnings.add("bare-public-key");
    if (decoded.type === "tr") warnings.add("taproot-key-exposure");
    const id = output.toLowerCase();
    if (seen.has(id)) warnings.add("reused-output-script");
    seen.add(id);
  }
  return { scope: "supplied-outputs-only", warnings: [...warnings].sort() };
}

try {
  console.log(JSON.stringify(assess(JSON.parse(readFileSync(0, "utf8")))));
} catch {
  console.error("Cannot assess Bitcoin outputs. Supply a nonempty JSON array of supported public output scripts.");
  process.exitCode = 1;
}
