import { useState } from "react";
import { api, describe, type Wallet } from "../api.js";
import { stepUp } from "../stepup.js";

export function LiveControl({ wallet, onChange }: { wallet: Wallet; onChange: (live: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = !wallet.live;
  const allowed = wallet.status !== "archived" && (!live || (wallet.level === "enclave" && wallet.status === "active"));

  async function changeMode() {
    setBusy(true);
    setError(null);
    try {
      const assertion = await stepUp({ kind: "wallet.live", walletId: wallet.id, live });
      const result = await api<{ live: boolean }>(`/api/wallets/${wallet.id}/live`, { method: "PUT", body: { live, assertion } });
      onChange(result.live);
    } catch (caught) {
      setError(describe(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="row">
      <span className="muted" role="status">{wallet.live ? "Live mode · Transactions can move funds." : "Preview mode · Transactions won’t move funds."}</span>
      {allowed && (
        <button className={live ? "danger" : "primary"} disabled={busy} onClick={() => void changeMode()}>
          {live ? "Go live with passkey" : "Go offline with passkey"}
        </button>
      )}
      {error && <span role="alert" className="error">{error}</span>}
    </div>
  );
}
