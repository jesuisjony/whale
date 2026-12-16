import type { Policy, Wallet } from "./api.js";

type Recipient = Policy["destinations"][number];

export function recipientKey({ family, address }: Recipient): string {
  return `${family}:${family === "evm" ? address.toLowerCase() : address}`;
}

export function recipientError(candidate: Recipient, saved: Recipient[]): string | null {
  const { family, address } = candidate;
  const valid = family === "evm" ? /^0x[0-9a-fA-F]{40}$/.test(address) : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  if (!valid) return "Enter an address for the selected network family.";
  if (saved.some((entry) => recipientKey(entry) === recipientKey(candidate))) return "This address is already on the list.";
  if (saved.length >= 100) return "Remove a recipient before adding another.";
  return null;
}

export function activeRecipients(wallets: Pick<Wallet, "status" | "label" | "addresses">[], saved: Recipient[]): Recipient[] {
  const result = [...saved];
  for (const wallet of wallets) {
    if (wallet.status !== "active") continue;
    for (const { family, address } of wallet.addresses) {
      if (family !== "evm" && family !== "solana") continue;
      const candidate: Recipient = { family, address, label: wallet.label };
      if (!recipientError(candidate, result)) result.push(candidate);
    }
  }
  return result;
}
