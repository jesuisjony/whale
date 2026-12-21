import type { Wallet } from "./api.js";

export function nextStep(wallet: Pick<Wallet, "level" | "status" | "addresses"> | undefined, pending: boolean, connected?: boolean) {
  if (pending) return { icon: "shield-check", label: "Review pending approvals", target: "approvals" };
  if (!wallet) return { icon: "plus-circle", label: "Name your wallet", target: "create" };
  if (wallet.status === "pending") return { icon: "lock", label: wallet.level === "self_hosted" ? "Set up your signer" : "Finish passkey setup", target: "setup" };
  if (wallet.status === "frozen") return { icon: "lock", label: "Review frozen wallet", target: "freeze" };
  if (connected === false) return { icon: "plug", label: "Connect an agent", target: "agents" };
  if (connected && wallet.addresses.length) return { icon: "copy", label: "View addresses to copy", target: "addresses" };
  return { icon: "plug", label: "Review agents", target: "agents" };
}
