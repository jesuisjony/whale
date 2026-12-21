import type { Wallet } from "./api.js";

export function connectionWallets<T extends Pick<Wallet, "status">>(all: T[]) {
  const usable = all.filter(({ status }) => status === "active" || status === "pending");
  return {
    usable,
    first: usable.find(({ status }) => status === "active") ?? usable[0],
    frozen: all.some(({ status }) => status === "frozen"),
  };
}

export function connectionStep(wallet: Pick<Wallet, "status" | "level" | "addresses">) {
  return wallet.status === "pending" && wallet.level === "enclave" && !wallet.addresses.length ? "Passkey" : "Permissions";
}
