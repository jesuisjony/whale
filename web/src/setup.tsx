import { createContext, useContext } from "react";

export const SetupAvailable = createContext<boolean | undefined>(undefined);

export function SetupNotice() {
  const ready = useContext(SetupAvailable);
  if (ready) return null;
  return <div className="paused" role="status">
    <strong>{ready === undefined ? "Checking wallet setup…" : "Passkey setup is paused"}</strong>
    {ready === false && <><p>Whale’s wallet service is unavailable here. Your account is saved. You can return later to continue on this device.</p>
    <button onClick={() => window.location.reload()}>Check again</button></>}
  </div>;
}
