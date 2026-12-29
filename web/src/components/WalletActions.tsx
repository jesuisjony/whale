import type { Policy } from "../api.js";

export const walletActions: Policy["actions"] = ["swap", "transfer", "bridge", "binance_perp"];

export function WalletActions({ actions, onChange }: { actions: Policy["actions"]; onChange: (actions: Policy["actions"]) => void }) {
  return (
    <fieldset>
      <legend>Actions</legend>
      <div className="action-options">
        {walletActions.map((action) => (
          <label key={action} className="row">
            <input type="checkbox" checked={actions.includes(action)} onChange={() => onChange(actions.includes(action) ? actions.filter((item) => item !== action) : [...actions, action])} />
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d={{ binance_perp: "M3 17l6-8 5 4 7-9M3 21h18", swap: "M3 7h18l-4-4M21 17H3l4 4", transfer: "M4 20 20 4M5 4h15v15", bridge: "M2 9h20M4 5v15M20 5v15M4 19a8 8 0 0 1 16 0" }[action]} />
            </svg>
            {action}
          </label>
        ))}
      </div>
      {!actions.length && <p className="error">Select at least one action.</p>}
    </fieldset>
  );
}
