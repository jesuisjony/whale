import { useEffect, useState } from "react";
import { api, type Agent, type Wallet } from "../api.js";
import { nextStep } from "../next-step.js";
import { navigate } from "../router.js";
import { Icon } from "./Icon.js";

type Approval = { walletId: string; status: string };
type Props = { wallets: Wallet[]; pending?: Pick<Approval, "walletId">[]; detail?: boolean; agents?: Agent[] | null };

export function NextStep({ wallets, pending, detail, agents }: Props) {
  const wallet = wallets.find((entry) => entry.status === "pending")
    ?? wallets.find((entry) => entry.status === "active")
    ?? wallets.find((entry) => entry.status === "frozen");
  const [requests, setRequests] = useState<Approval[]>([]);
  const [connections, setConnections] = useState<Agent[] | null>(null);
  const id = wallet?.id;

  useEffect(() => {
    if (!detail) return;
    let current = true;
    void api<{ approvals: Approval[] }>("/api/approvals?status=pending")
      .then(({ approvals }) => { if (current) setRequests(approvals.filter((item) => item.status === "pending")); })
      .catch(() => { if (current) setRequests([]); });
    return () => { current = false; };
  }, [detail, id]);

  useEffect(() => {
    if (detail || wallet?.status !== "active") return;
    let current = true;
    setConnections(null);
    void api<{ agents: Agent[] }>(`/api/wallets/${id}/agents`)
      .then((reply) => { if (current) setConnections(reply.agents); })
      .catch(() => { if (current) setConnections(null); });
    return () => { current = false; };
  }, [detail, id, wallet?.status]);

  const review = (pending ?? requests).some((item) => wallets.some((entry) => entry.id === item.walletId));
  const connected = (detail ? agents : connections)?.some((agent) => !agent.revoked);
  const step = nextStep(wallet, review, connected);

  if (!review && (!wallet || (detail && wallet.status === "pending"))) return null;

  function follow() {
    if (step.target === "approvals") return navigate("/approvals");
    if (!detail && wallet) return navigate(`/wallets/${wallet.id}`);
    const section = document.getElementById(step.target);
    if (section instanceof HTMLDetailsElement) section.open = true;
    const control = section?.querySelector<HTMLElement>(step.target === "create" ? "input" : "input, button, summary");
    (control ?? section)?.scrollIntoView({ block: "center" });
    control?.focus({ preventScroll: true });
  }

  return (
    <section className="card row next-step">
      <div className="row">
        <Icon name={step.icon} />
        <span className="kicker">Next step</span>
        {!detail && wallet && !review && <strong>{wallet.label}</strong>}
      </div>
      <button className="primary" onClick={follow}>{step.label}</button>
    </section>
  );
}
