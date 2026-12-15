import { useEffect, useState } from "react";
import { api, describe, type Wallet } from "../api.js";
import { stepUp } from "../stepup.js";
import { Agents } from "./Agents.js";
import { EnclaveSetup } from "./EnclaveSetup.js";
import { PolicyEditor } from "./PolicyEditor.js";
import { SignerSetup } from "./SignerSetup.js";

export function WalletDetail({ walletId, chains }: { walletId: string; chains: string[] }) {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ wallets: Wallet[] }>("/api/wallets")
      .then((reply) => {
        const found = reply.wallets.find((entry) => entry.id === walletId);
        if (found) setWallet(found);
        else setError("This wallet does not exist or is not yours.");
      })
      .catch((caught: unknown) => setError(describe(caught)));
  useEffect(() => {
    void load();
  }, [walletId]);

  const freeze = async () => {
    setError(null);
    await api(`/api/wallets/${walletId}/freeze`, { method: "POST", body: {} }).catch((caught: unknown) => setError(describe(caught)));
    await load();
  };

  const unfreeze = async () => {
    setError(null);
    try {
      const assertion = await stepUp({ kind: "wallet.unfreeze", walletId });
      await api(`/api/wallets/${walletId}/unfreeze`, { method: "POST", body: { assertion } });
    } catch (caught) {
      setError(describe(caught));
    }
    await load();
  };

  if (!wallet) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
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
      <PolicyEditor wallet={wallet} chains={chains} onSaved={() => void load()} />
      <Agents wallet={wallet} />
      <div className="safety row">
        {wallet.status === "frozen" ? (
          <>
            <span>Frozen: no agent can act. Unfreezing takes your passkey.</span>
            <button className="primary" onClick={() => void unfreeze()}>
              Unfreeze
            </button>
          </>
        ) : (
          <>
            <span>Freeze stops every agent on this wallet at once. No passkey needed.</span>
            <button className="danger" onClick={() => void freeze()}>
              Freeze wallet
            </button>
          </>
        )}
      </div>
    </div>
  );
}
