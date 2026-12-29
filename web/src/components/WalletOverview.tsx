import { useEffect, useState } from "react";
import { api, type Wallet } from "../api.js";
import { assetRows, type NetworkBalance } from "../assets.js";
import { Icon } from "./Icon.js";
import { Network } from "./Network.js";
import "./overview.css";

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
  const [result, setResult] = useState<NetworkBalance[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    api<{ networks: NetworkBalance[] }>(`/api/wallets/${walletId}/balance`)
      .then(({ networks }) => { if (current) setResult(networks); })
      .catch(() => { if (current) setResult([]); });
    return () => { current = false; };
  }, [walletId, attempt]);

  if (!result) return <p role="status">Loading balances…</p>;
  const retry = <button onClick={() => {
    setResult(null);
    setAttempt(count => count + 1);
  }}>Retry</button>;
  const rows = assetRows(result);
  if (!rows) return <p role="status">Balances unavailable. {retry}</p>;
  const { assets, unavailable } = rows;
  return <>
    <strong>{assets.length ? `${assets.length} ${assets.length === 1 ? "asset" : "assets"}` : "Balance: 0"}</strong>
    {assets.length > 0 && <table className="assets">
      <thead><tr><th>Network</th><th>Token</th><th>Balance</th></tr></thead>
      <tbody>{assets.map(({ chain, symbol, amount }, index) =>
        <tr key={index}><td><Network chain={chain} /></td><td>{symbol}</td><td>{amount}</td></tr>)}</tbody>
    </table>}
    {unavailable.length > 0 && <p className="muted" role="status">Balances unavailable for {unavailable.join(", ")}. {retry}</p>}
  </>;
}

export function WalletOverview({ wallet }: { wallet: Wallet }) {
  return <>
    <section className="card stack">
      <h2>Assets</h2>
      {wallet.addresses.length ? <>
        <span className="muted">Native assets, supported ERC-20 tokens and Solana SPL tokens.</span>
        <Assets key={wallet.id} walletId={wallet.id} />
      </> : <p>Finish setup to see balances. Funding is optional during the hosted beta.</p>}
    </section>
    {wallet.addresses.length > 0 && <section className="card stack" id="addresses" tabIndex={-1}>
      <h2>Deposit addresses</h2>
      {wallet.addresses.map(entry => <Address key={entry.address} {...entry} />)}
    </section>}
  </>;
}
