import { useEffect, useState } from "react";
import { api, type Wallet } from "../api.js";
import { assetRows, type NetworkBalance } from "../assets.js";
import { Icon } from "./Icon.js";
import "./overview.css";

const logos: Record<string, string> = {
  ethereum: "ethereum.png", solana: "solana.png", bnb: "binance.png",
  robinhood: "robinhood-chain.webp",
};

function Network({ chain, label = chain }: { chain: string; label?: string }) {
  return <span className="network-label">
    <img src={`/assets/c-${logos[chain] ?? chain + ".webp"}`} width="22" height="22" alt="" />
    {label}
  </span>;
}

function Address({ family, address }: Wallet["addresses"][number]) {
  const [feedback, setFeedback] = useState<"Copy" | "Copied" | "Failed">("Copy");
  const label = family === "evm" ? "EVM chains" : "Solana";
  useEffect(() => {
    if (feedback === "Copy") return;
    const timer = setTimeout(() => setFeedback("Copy"), 3000);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setFeedback("Copied");
    } catch {
      setFeedback("Failed");
    }
  }

  return <div className="deposit">
    <div>
      <Network chain={family === "evm" ? "ethereum" : "solana"} label={label} />
      <div className="mono">{address}</div>
    </div>
    <button onClick={copy} aria-label={`${feedback === "Copied" ? "Copied" : "Copy"} ${label} address`}>
      <Icon name={feedback === "Copied" ? "check" : "copy"} />
      <span aria-live="polite">{feedback === "Failed" ? "Copy" : feedback}</span>
    </button>
    {feedback === "Failed" && <span role="alert">Copy failed. Select the address and copy it manually.</span>}
  </div>;
}

function Assets({ walletId }: { walletId: string }) {
  const [result, setResult] = useState<"loading" | "unavailable" | NetworkBalance[]>("loading");
  useEffect(() => {
    let current = true;
    api<{ networks: NetworkBalance[] }>(`/api/wallets/${walletId}/balance`)
      .then(({ networks }) => { if (current) setResult(networks.length ? networks : "unavailable"); })
      .catch(() => { if (current) setResult("unavailable"); });
    return () => { current = false; };
  }, [walletId]);

  if (result === "loading") return <p role="status">Loading balances…</p>;
  if (result === "unavailable") return <p role="status">Balances unavailable. Try again later.</p>;
  const { assets, unavailable } = assetRows(result);
  return <>
    {unavailable.length > 0 && <p role="status">Balances unavailable for {unavailable.join(", ")}.</p>}
    {!assets.length && !unavailable.length && <p>No assets yet. Funding is optional during the hosted beta.</p>}
    {assets.length > 0 && <table className="assets">
      <thead><tr><th>Network</th><th>Token</th><th>Balance</th></tr></thead>
      <tbody>{assets.map(({ chain, symbol, amount }, index) =>
        <tr key={index}><td><Network chain={chain} /></td><td>{symbol}</td><td>{amount}</td></tr>)}</tbody>
    </table>}
  </>;
}

export function WalletOverview({ wallet }: { wallet: Wallet }) {
  return <>
    {wallet.addresses.length > 0 && <section className="card stack" id="addresses" tabIndex={-1}>
      <h2>Deposit addresses</h2>
      {wallet.addresses.map(entry => <Address key={entry.address} {...entry} />)}
    </section>}
    <section className="card stack">
      <h2>Assets</h2>
      {wallet.addresses.length ? <>
        <span className="muted">Native assets on EVM networks and Solana, plus Solana SPL tokens.</span>
        <Assets key={wallet.id} walletId={wallet.id} />
      </> : <p>Finish setup to see balances. Funding is optional during the hosted beta.</p>}
    </section>
  </>;
}
