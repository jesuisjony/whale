import type { Policy } from "../api.js";

export const walletActions: Policy["actions"] = ["swap", "transfer", "bridge"];

export function WalletActions({ actions, onChange }: { actions: Policy["actions"]; onChange: (actions: Policy["actions"]) => void }) {
  return (
    <fieldset>
      <legend>Actions</legend>
      <div className="row">
        {walletActions.map((action) => (
          <label key={action} className="row">
            <input type="checkbox" checked={actions.includes(action)} onChange={() => onChange(actions.includes(action) ? actions.filter((item) => item !== action) : [...actions, action])} /> {action}
          </label>
        ))}
      </div>
      {!actions.length && <p className="error">Select at least one action.</p>}
    </fieldset>
  );
}
