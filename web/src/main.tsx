import { Avatar, AvatarPicker } from "./components/Avatar.js";
import { Icon } from "./components/Icon.js";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Me } from "./api.js";
import { onboardingNetworks } from "./onboarding.js";
import { Activity } from "./pages/Activity.js";
import { Approvals } from "./pages/Approvals.js";
import { Connect } from "./pages/Connect.js";
import { Device } from "./pages/Device.js";
import { Login } from "./pages/Login.js";
import { Settings } from "./pages/Settings.js";
import { WalletDetail } from "./pages/WalletDetail.js";
import { Wallets } from "./pages/Wallets.js";
import { Link, navigate, useLocation } from "./router.js";
import { SetupAvailable } from "./setup.js";
import "./styles.css";
import "./experience.css";

type Meta = { hostedChains: string[]; passkeyWalletsConfigured?: boolean };

function App() {
  const { path, query } = useLocation();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [meta, setMeta] = useState<Meta>({ hostedChains: [] });

  useEffect(() => {
    api<Me>("/api/me").then(setMe, () => setMe(null));
    api<Meta>("/api/meta").then((data) => setMeta({ ...data, passkeyWalletsConfigured: data.passkeyWalletsConfigured === true }), () => setMeta({ hostedChains: [], passkeyWalletsConfigured: false }));
  }, []);

  const logout = async () => {
    await api("/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
    setMe(null);
    navigate("/login");
  };

  let page;
  if (path === "/connect") page = <Connect requestId={query.get("request") ?? ""} />;
  else if (me === undefined) page = <p className="muted">Loading…</p>;
  else if (me === null) page = <Login error={query.get("error")} returnTo={path === "/login" ? "/" : `${path}${window.location.search}`} />;
  else if (path === "/device") page = <Device initialCode={query.get("code") ?? ""} />;
  else if (path === "/approvals") page = <Approvals />;
  else if (path === "/activity") page = <Activity />;
  else if (path === "/settings") page = <Settings />;
  else if (path.startsWith("/wallets/")) page = <WalletDetail key={path} walletId={path.slice("/wallets/".length)} chains={onboardingNetworks(meta.hostedChains)} />;
  else page = <Wallets />;

  return (
    <main>
      <header className="top">
        <Link to="/" className="brand"><img src="/assets/whale-logo.svg" alt="Whale" width="112" height="42" /></Link>
        {me && <>
          <nav aria-label="Dashboard">
            {Object.entries({ Wallets: "list", Approvals: "shield-check", Activity: "chart-line-up", Settings: "sliders-horizontal" }).map(([name, icon]) => {
              const route = "/" + name.toLowerCase();
              return <Link key={name} to={route} aria-current={path.startsWith(route) || (path === "/" && name === "Wallets") ? "page" : undefined}><Icon name={icon} /> {name}</Link>;
            })}
          </nav>
          <details className="account"><summary aria-label="Account"><Avatar identifier={me.accountId} avatarId={me.avatarId} /></summary>
            <div className="card stack">
              <p>{me.email || "Account"}</p>
              <AvatarPicker identifier={me.accountId} avatarId={me.avatarId} target="account" onSave={(avatarId) => setMe({ ...me, avatarId })} />
              <button onClick={() => void logout()}>Sign out</button>
            </div>
          </details>
        </>}
      </header>
      <SetupAvailable.Provider value={meta.passkeyWalletsConfigured}>
        <div className="page" key={path}>{page}</div>
      </SetupAvailable.Provider>
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
