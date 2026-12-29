import { AgentMark } from "../components/Connectors.js";
import { Icon } from "../components/Icon.js";
import { useEffect, useState } from "react";
import { api, describe } from "../api.js";
import { Link } from "../router.js";
import { stepUp } from "../stepup.js";

type Approval = {
  id: string;
  walletId: string;
  agentName: string;
  kind: "swap" | "transfer" | "bridge";
  command: Record<string, unknown>;
  estimateUsd: number | null;
  reason: string;
  status: string;
  createdAt: string;
  expiresAt: string;
};

function summary(approval: Approval): string {
  const command = approval.command;
  if (approval.kind === "transfer") return `Send ${String(command.amount)} of ${String(command.token)} on ${String(command.chainKey)} to ${String(command.to)}`;
  if (approval.kind === "bridge") return `Bridge ${String(command.amount)} of ${String(command.asset)} from ${String(command.fromChainKey)} for ${String(command.toAsset ?? command.asset)} on ${String(command.toChainKey)} (${String(command.to)})`;
  return `Swap ${String(command.sellAmount)} of ${String(command.sellToken)} for ${String(command.buyToken)} on ${String(command.chainKey)}`;
}

export function Approvals({ preview = false, onPending }: { preview?: boolean; onPending?: (items: Approval[]) => void }) {
  const [approvals, setApprovals] = useState<Approval[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (approvals) onPending?.(approvals); }, [approvals, onPending]);

  const load = () =>
    api<{ approvals: Approval[] }>("/api/approvals?status=pending")
      .then((reply) => setApprovals(reply.approvals.filter((entry) => entry.status === "pending")))
      .catch((caught: unknown) => setError(describe(caught)));
  useEffect(() => {
    void load();
  }, []);

  const approve = async (approval: Approval) => {
    setError(null);
    try {
      const assertion = await stepUp({ kind: "approval.approve", approvalId: approval.id, command: approval.command });
      await api(`/api/approvals/${approval.id}/approve`, { method: "POST", body: { assertion } });
    } catch (caught) {
      setError(describe(caught));
    }
    await load();
  };
  const deny = async (approval: Approval) => {
    await api(`/api/approvals/${approval.id}/deny`, { method: "POST", body: {} }).catch((caught: unknown) => setError(describe(caught)));
    await load();
  };

  const count = approvals?.length === 100 ? "100+" : approvals?.length;
  if (preview) {
    return (
      <section className="card stack">
        <div className="row">
          <h2><Icon name="shield-check" /> Pending approvals</h2>
          <Link to="/approvals">Review all{count ? ` (${count})` : ""}</Link>
        </div>
        {error ? <p className="error">Could not load approvals.</p> : null}
        {!approvals && !error ? <p className="muted">Loading…</p> : null}
        {approvals?.length === 0 ? <p className="muted">Nothing is waiting for you.</p> : null}
        {approvals?.slice(0, 3).map((approval) => (
          <div key={approval.id} className="agent-name">
            <strong><AgentMark name={approval.agentName} /> {approval.agentName}</strong> · {summary(approval)}
          </div>
        ))}
      </section>
    );
  }

  return (
    <div className="stack">
      <h1><Icon name="shield-check" /> Approvals{count ? ` (${count} pending)` : ""}</h1>
      {error ? <p className="error">{error}</p> : null}
      {approvals === null && !error ? <p className="muted">Loading…</p> : null}
      {approvals?.length === 0 ? <p className="muted">Nothing is waiting for you.</p> : null}
      {approvals?.map((approval) => (
        <div key={approval.id} className="card stack">
          <strong><AgentMark name={approval.agentName} /> {approval.agentName}</strong>
          <h2 className="request-summary">{summary(approval)}</h2>
          <span className="muted">
            {approval.reason}
            {approval.estimateUsd !== null ? ` · about ${approval.estimateUsd.toFixed(2)} USD` : ""} · expires {new Date(approval.expiresAt).toLocaleTimeString()}
          </span>
          <div className="row">
            <button className="primary" onClick={() => void approve(approval)}>
              Approve with passkey
            </button>
            <button className="danger" onClick={() => void deny(approval)}>
              Deny
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
