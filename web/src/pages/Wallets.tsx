import { WalletStatus } from "../components/Icon.js";
import { NextStep } from "../components/NextStep.js";
import { SetupAvailable, SetupNotice } from "../setup.js";
import { useContext, useEffect, useRef, useState } from "react";
import { api, describe, type Wallet } from "../api.js";
import { WalletActions, walletActions } from "../components/WalletActions.js";
import { Avatar } from "../components/Avatar.js";
import { FreezeControl } from "../components/FreezeControl.js";
import { Approvals } from "./Approvals.js";
import { Link, navigate } from "../router.js";

export function Wallets() {
  const [pending, setPending] = useState<{ walletId: string }[]>([]);
  const ready = useContext(SetupAvailable);
  const [wallets, setWallets] = useState<Wallet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState("Main wallet");
  const [actions, setActions] = useState<typeof walletActions>(walletActions.filter((action) => action !== "binance_perp"));
  const [busy, setBusy] = useState(false);

  const latest = useRef(0);
  const load = async () => {
    const request = ++latest.current;
    setError(null);
    try {
      const reply = await api<{ wallets: Wallet[] }>("/api/wallets");
      if (request === latest.current) setWallets(reply.wallets);
    } catch (caught) {
      if (request === latest.current) setError(describe(caught));
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const create = async (level: "enclave" | "self_hosted") => {
    setBusy(true);
    setError(null);
    try {
      const wallet = await api<Wallet>("/api/wallets", { method: "POST", body: { label, level, actions } });
      navigate(`/wallets/${wallet.id}`);
    } catch (caught) {
      setError(describe(caught));
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <h1>Wallets</h1>
      {wallets && <NextStep wallets={wallets} pending={pending} />}
      {wallets?.length ? <Approvals preview onPending={setPending} /> : null}
      {error ? <p className="error">{error}</p> : null}
      {wallets === null && !error ? <p className="muted">Loading…</p> : null}
      {wallets?.length === 0 ? <p className="muted">Start with a passkey. You can connect your agent after setup.</p> : null}
      {wallets?.map((wallet) => (
        <div key={wallet.id} className="card stack">
          <Link to={`/wallets/${wallet.id}`} className="row link">
            <span className="wallet-name">
              <Avatar identifier={wallet.id} avatarId={wallet.avatarId} />
              <span className="agent-name">
                <strong>{wallet.label}</strong> <span className="muted">· {wallet.level === "enclave" ? "Passkey" : "Self-hosted"}</span>
              </span>
            </span>
            <span className="row">
              <WalletStatus wallet={wallet} />
              <span className="badge">{wallet.live ? "live" : "preview"}</span>
            </span>
          </Link>
          <FreezeControl wallet={wallet} reload={load} />
        </div>
      ))}
      {wallets && <details id="create" className="card stack" open={wallets.length === 0}>
        <summary>{wallets.length ? "Add another wallet" : "Create your first wallet"}</summary>
        <label>Wallet name<input value={label} maxLength={64} onChange={(event) => setLabel(event.target.value)} /></label>
        <WalletActions actions={actions} onChange={setActions} />
        <p>Preview only. Transfers and bridges need a saved recipient. You can add recipients after setup. Each live send to an external recipient requires a fresh passkey approval.</p>
        <SetupNotice />
        {ready && <button className="primary" disabled={busy || !label.trim() || !actions.length} onClick={() => void create("enclave")}>
          {busy ? "Creating…" : "Create wallet →"}
        </button>}
        <details className="stack"><summary>Use your own signer</summary>
          <p>Run whale-signer on your machine to keep keys, policy checks and daily totals there.</p>
          <button disabled={busy || !label.trim() || !actions.length} onClick={() => void create("self_hosted")}>Create self-hosted wallet</button>
        </details>
      </details>}
    </div>
  );
}
