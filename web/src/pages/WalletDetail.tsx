import { useEffect, useState } from "react";
import { api, describe, type Wallet } from "../api.js";
import { FreezeControl } from "../components/FreezeControl.js";
import { Agents } from "./Agents.js";
import { EnclaveSetup } from "./EnclaveSetup.js";
import { PolicyEditor } from "./PolicyEditor.js";
import { SignerSetup } from "./SignerSetup.js";

export function WalletDetail({ walletId, chains }: { walletId: string; chains: string[] }) {
  const [wallets, setWallets] = useState<Wallet[] | null>(null);
  const wallet = wallets?.find((entry) => entry.id === walletId);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ wallets: Wallet[] }>("/api/wallets")
      .then((reply) => setWallets(reply.wallets))
      .catch((caught: unknown) => setError(describe(caught)));
  useEffect(() => {
    void load();
  }, [walletId]);

  if (!wallets) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  if (!wallet) return <p className="error">This wallet does not exist or is not yours.</p>;
  const settingUp = wallet.level === "enclave" && wallet.status === "pending";

  return (
    <div className="stack">
      <div className="heading">
        <div><span className="kicker">{wallet.level === "enclave" ? "Passkey wallet" : "Self-hosted wallet"}</span>
        <h1>{wallet.label}</h1></div>
        <span className={"badge " + wallet.status}>{wallet.status === "pending" ? "Setup incomplete" : wallet.status}</span>
      </div>
      <p className="muted">{wallet.live ? "Live wallet · Transactions can move funds." : "Preview mode · Transactions won’t move funds."}</p>
      {error ? <p className="error">{error}</p> : null}
      <FreezeControl key={wallet.id} wallet={wallet} reload={load} />
      {settingUp && <div className="setup-grid">
        <EnclaveSetup wallet={wallet} onDone={() => void load()} />
        <aside className="card stack">
          <span className="kicker">Wallet overview</span>
          <h2>Saved limits</h2>
          <div className="networks">{wallet.policy.chains.map((chain) => <span key={chain}>{chain}</span>)}</div>
          <dl>{[["Actions", wallet.policy.actions.join(", ") || "None"], ["Per transaction", "$" + wallet.policy.maxTxUsd], ["Daily limit", "$" + wallet.policy.dailyUsd]].map(([label, value]) =>
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          <a href="#limits" onClick={() => { const panel = document.querySelector<HTMLDetailsElement>("#permission-editor"); if (panel) panel.open = true; }}>Review limits ↓</a>
        </aside>
      </div>}
      {wallet.level === "self_hosted" && wallet.status === "pending" ? <SignerSetup wallet={wallet} /> : null}
      {wallet.addresses.length > 0 ? (
        <div className="card stack">
          <h2>Deposit addresses</h2>
          {wallet.addresses.map((entry) => (
            <div key={entry.family}>
              <span className="muted">{entry.family === "evm" ? "EVM chains" : "Solana"}</span>
              <div className="mono">{entry.address}</div>
            </div>
          ))}
        </div>
      ) : null}
      <PolicyEditor wallet={wallet} wallets={wallets} chains={chains} onSaved={() => void load()} />
      <Agents wallet={wallet} />
    </div>
  );
}
