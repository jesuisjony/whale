import type { Wallet } from "../api.js";
import "./icons.css";

export function Icon({ name }: { name: string }) {
  return <svg className="icon" aria-hidden="true"><use href={`/assets/icons.svg#${name}`} /></svg>;
}

const statusIcons = { active: "check", pending: "plus-circle", frozen: "lock", archived: "book-open" };

export function WalletStatus({ wallet }: { wallet: Wallet }) {
  return <span className={`badge ${wallet.status}`}><Icon name={statusIcons[wallet.status]} />{wallet.status === "pending" ? "Setup incomplete" : wallet.status}</span>;
}
