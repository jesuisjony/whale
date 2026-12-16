import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Me } from "./api.js";
import { Activity } from "./pages/Activity.js";
import { Approvals } from "./pages/Approvals.js";
import { Connect } from "./pages/Connect.js";
import { Device } from "./pages/Device.js";
import { Login } from "./pages/Login.js";
import { Settings } from "./pages/Settings.js";
import { WalletDetail } from "./pages/WalletDetail.js";
import { Wallets } from "./pages/Wallets.js";
import { Link, navigate, useLocation } from "./router.js";
import "./styles.css";

type Meta = { hostedChains: string[] };

function App() {
  const { path, query } = useLocation();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [meta, setMeta] = useState<Meta>({ hostedChains: [] });

  useEffect(() => {
    api<Me>("/api/me").then(setMe, () => setMe(null));
    api<Meta>("/api/meta").then(setMeta, () => undefined);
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
  else if (path.startsWith("/wallets/")) page = <WalletDetail walletId={path.slice("/wallets/".length)} chains={meta.hostedChains} />;
  else page = <Wallets />;

  return (
    <main>
      <header className="top">
        <Link to="/">Whale</Link>
        {me ? (
          <span className="row">
            <Link to="/">Wallets</Link>
            <Link to="/approvals">Approvals</Link>
            <Link to="/activity">Activity</Link>
            <Link to="/settings">Settings</Link>
            <span className="muted">{me.email}</span>
            <button onClick={() => void logout()}>Sign out</button>
          </span>
        ) : null}
      </header>
      {page}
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
