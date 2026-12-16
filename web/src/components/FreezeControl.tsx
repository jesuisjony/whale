import { useState } from "react";
import { api, describe, type Wallet } from "../api.js";
import { stepUp } from "../stepup.js";

export function FreezeControl({ wallet, reload }: { wallet: Wallet; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (wallet.status === "archived") return null;

  const frozen = wallet.status === "frozen";
  const action = frozen ? "Unfreeze with passkey" : "Freeze wallet";
  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      if (frozen) {
        const assertion = await stepUp({ kind: "wallet.unfreeze", walletId: wallet.id });
        await api(`/api/wallets/${wallet.id}/unfreeze`, { method: "POST", body: { assertion } });
      } else {
        await api(`/api/wallets/${wallet.id}/freeze`, { method: "POST", body: {} });
      }
    } catch (caught) {
      setError(describe(caught));
    }
    await reload();
    setBusy(false);
  };

  return (
    <div className="safety row">
      <button className={frozen ? "primary" : "danger"} disabled={busy} aria-label={`${action} for ${wallet.label}`} onClick={() => void toggle()}>
        {action}
      </button>
      <span className="muted" role="status">
        {frozen ? "Frozen. Agents cannot act." : "Freezing stops all agents immediately. Unfreezing requires your passkey."}
      </span>
      {error ? <span role="alert" className="error">{error}</span> : null}
    </div>
  );
}
