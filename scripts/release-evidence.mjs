import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const required = ["network-coverage", "jupiter-route", "jupiter-shared-accounts", "kyber", "delegation-review",
  "live-disabled", "enclave-coverage", "router-review", "accounting-review", "onboarding-parity", "testnet", "evm-fork", "solana-clone", "atomic-settlement", "public-probes", "rollback-rehearsal"];

export function missingReviews(input, revision, deployment) {
  if (typeof revision !== "string" || typeof deployment !== "string" || !/^[a-f0-9]{40}$/.test(revision ?? "") || !deployment?.trim() || input?.revision !== revision || input?.deployment !== deployment || !Array.isArray(input?.reviews)) {
    return [...required];
  }
  const references = input.reviews.map(row => typeof row?.evidence === "string" ? row.evidence.trim() : "");
  if (input.reviews.some(row => !required.includes(row?.check))) return [...required];
  return required.filter(check => {
    const rows = input.reviews.filter(row => row?.check === check);
    if (rows.length !== 1) return true;
    const row = rows[0];
    return row.result !== "passed" || typeof row.reviewer !== "string" || !row.reviewer.trim()
      || typeof row.evidence !== "string" || !row.evidence.trim()
      || references.filter(ref => ref === row.evidence.trim()).length !== 1
      || row.revision !== revision || row.deployment !== deployment;
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [, , path, revision, deployment] = process.argv;
    const missing = missingReviews(JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8")), revision, deployment);
    if (missing.length) {
      console.error("Missing or disputed reviews", missing.join(", "));
      process.exitCode = 1;
    } else {
      console.log("Review references complete. Operator verification still required.");
    }
  } catch {
    console.error("Cannot validate review file");
    process.exitCode = 1;
  }
}
