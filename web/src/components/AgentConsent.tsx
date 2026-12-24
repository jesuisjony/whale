import { SetupAvailable, SetupNotice } from "../setup.js";
import { useContext, useEffect, useRef, useState } from "react";
import { api, ApiError, describe, type Limits, type Me, type Wallet } from "../api.js";
import { agentScope, type Scope } from "../scope.js";
import { connectionStep, connectionWallets } from "../connection-wallets.js";
import { EnclaveSetup } from "../pages/EnclaveSetup.js";
import { SignInOptions } from "../pages/Login.js";
import { Icon } from "./Icon.js";
import { LimitsFields, limitsFrom } from "./LimitsFields.js";

const steps = [
  { id: "Account", label: "Account", icon: "plug" },
  { id: "Passkey", label: "Wallet setup", icon: "lock" },
  { id: "Permissions", label: "Agent access", icon: "sliders-horizontal" },
] as const;
type Step = (typeof steps)[number]["id"];

export type Consent = { walletId: string; name: string; limits: Limits | null };

// The owner's half of every agent connection, OAuth or device code: pick a wallet, name the agent, set limits inside
// the wallet policy, and see what the agent can and cannot do before allowing it.
export function AgentConsent(props: { defaultName: string; returnTo: string; retry: string; onAllow: (consent: Consent) => Promise<void>; onDeny: () => Promise<void> }) {
  const ready = useContext(SetupAvailable);
  const { defaultName, returnTo, retry } = props;
  const [step, setStep] = useState<Step>("Account");
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [frozen, setFrozen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [walletId, setWalletId] = useState("");
  const [name, setName] = useState(defaultName.trim().slice(0, 64));
  const [limits, setLimits] = useState<Limits | null>(null);
  const [error, setError] = useState<string | null>(null);

  const currentStep = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    currentStep.current?.focus();
  }, [step]);

  const go = (next: Step) => {
    setError(null);
    setStep(next);
  };

  useEffect(() => {
    api<Me>("/api/me")
      .then((reply) => {
        setMe(reply);
        return api<{ wallets: Wallet[] }>("/api/wallets");
      })
      .then((reply) => {
        const { usable, first, frozen } = connectionWallets(reply.wallets);
        setWallets(usable);
        setFrozen(frozen);
        setLoaded(true);
        if (first) {
          setWalletId(first.id);
          setLimits(limitsFrom(first.policy));
        }
      })
      .catch((caught: unknown) => (caught instanceof ApiError && caught.status === 401 ? setMe(null) : setError(describe(caught))));
  }, []);

  const answer = (action: () => Promise<void>) => async () => {
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(describe(caught));
    }
  };
  const create = answer(async () => {
    if (creating || !loaded || frozen || wallets.length) return;
    setCreating(true);
    try {
      const wallet = await api<Wallet>("/api/wallets", { method: "POST", body: { label: "Main wallet", level: "enclave" } });
      setWallets([wallet]);
      setWalletId(wallet.id);
      setLimits(limitsFrom(wallet.policy));
    } catch (caught) {
      setLoaded(false);
      throw caught;
    } finally {
      setCreating(false);
    }
  });
  const refresh = answer(async () => {
    const { wallets: current } = await api<{ wallets: Wallet[] }>("/api/wallets");
    const updated = connectionWallets(current).usable.find((wallet) => wallet.id === walletId);
    if (!updated) {
      setLoaded(false);
      throw new Error("Wallet unavailable.");
    }
    if (updated.status === "active") go("Permissions");
    setWallets((previous) => previous.map((wallet) => wallet.id === updated.id ? updated : wallet));
  });
  const allow = answer(() => props.onAllow({ walletId, name, limits }));
  const deny = answer(props.onDeny);
  const chosen = wallets.find((wallet) => wallet.id === walletId);

  const nextStep = chosen ? connectionStep(chosen) : "Account";

  if (me === undefined && !error) return <p className="muted">Loading…</p>;
  return (
    <>
      {me && loaded && chosen && (
        <div className="progress">
          {steps.filter(({ id }) => id !== "Passkey" || step === "Passkey" || nextStep === "Passkey").map(({ id, label, icon }, index) => (
            <span key={id} ref={id === step ? currentStep : null} tabIndex={-1} aria-current={id === step ? "step" : undefined}>
              <Icon name={icon} /> {index + 1} {label}
            </span>
          ))}
        </div>
      )}
      {me === null ? (
        <SignInOptions returnTo={returnTo} />
      ) : !loaded ? (
        error ? <button onClick={() => window.location.reload()}>Reload wallets</button> : <p>Loading wallets…</p>
      ) : wallets.length === 0 && frozen ? (
        <p>A frozen wallet cannot take a connection. Unfreeze one from the Wallets page with your passkey, then {retry}.</p>
      ) : wallets.length === 0 ? (
        <>
          <h2>Create your first wallet</h2>
          <p>Your passkey controls this wallet. Whale can sign within the rules you approve and enforces daily limits. You’ll review agent access separately.</p>
          <div className="row">
            <SetupNotice />
            <button className="primary" disabled={!ready || creating} onClick={() => void create()}>{creating ? "Creating…" : "Create wallet"}</button>
          </div>
          <a href="/wallets" target="_blank" rel="noopener noreferrer">Prefer your own signer? Set up a self-hosted wallet</a>
        </>
      ) : step === "Account" ? (
        <>
          <label>
            Wallet
            <select
              value={walletId}
              onChange={(event) => {
                setWalletId(event.target.value);
                const next = wallets.find((wallet) => wallet.id === event.target.value);
                if (next) setLimits(limitsFrom(next.policy));
              }}
            >
              {wallets.map((wallet) => (
                <option key={wallet.id} value={wallet.id}>
                  {wallet.label} ({wallet.status})
                </option>
              ))}
            </select>
          </label>
          <button className="primary" onClick={() => go(nextStep)}>Continue</button>
        </>
      ) : step === "Passkey" && chosen ? (
        <EnclaveSetup
          key={chosen.id}
          wallet={chosen}
          onDone={refresh}
          connection={{ back: () => go("Account"), skip: () => go("Permissions"), deny }}
        />
      ) : (
        <>
          <h2>Review agent access to {chosen?.label}</h2>
          {chosen?.status === "pending" && (
            <p className="notice">This wallet is pending. Connecting an agent does not activate it or fund it. Finish setup later from Wallets.</p>
          )}
          <details className="stack">
            <summary>Customize permissions</summary>
            <label>
              Agent name
              <input value={name} maxLength={64} onChange={(event) => setName(event.target.value)} />
            </label>
            {chosen && limits ? <LimitsFields policy={chosen.policy} value={limits} onChange={setLimits} /> : null}
          </details>
          {chosen && limits ? <ScopeList name={name || defaultName} scope={agentScope(chosen.policy, limits)} /> : null}
          <div className="row">
            <button onClick={() => go(nextStep === "Passkey" ? "Passkey" : "Account")}>Back</button>
            <button className="primary" onClick={() => void allow()}>
              Allow
            </button>
            <button onClick={() => void deny()}>Deny</button>
          </div>
        </>
      )}
      {(step === "Account" || !loaded) && <button disabled={creating} onClick={() => void deny()}>Deny</button>}
      {error ? <p role="alert" className="error">{error}</p> : null}
    </>
  );
}

function ScopeList({ name, scope }: { name: string; scope: Scope }) {
  return (
    <div className="grid scope-cards">
      <section aria-label={`What ${name} can do`}>
        <h2><Icon name="check" /> {name} can</h2>
        <ul>
          {scope.can.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>
      <section aria-label={`What ${name} cannot do`}>
        <h2><Icon name="lock" /> {name} cannot</h2>
        <ul>
          {scope.cannot.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
