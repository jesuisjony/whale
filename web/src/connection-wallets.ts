import type { Wallet } from "./api.js";

export function connectionWallets<T extends Pick<Wallet, "status">>(all: T[]) {
  const usable = all.filter(({ status }) => status === "active" || status === "pending");
  return {
    usable,
    first: usable.find(({ status }) => status === "active") ?? usable[0],
    frozen: all.some(({ status }) => status === "frozen"),
  };
}
