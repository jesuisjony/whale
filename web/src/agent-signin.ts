import type { Agent, SignInMethod } from "./api.js";

const LABELS: Record<SignInMethod, string> = {
  oauth: "OAuth",
  device_code: "Device code",
  api_key: "API key",
};

const SHORT_KEY_PREFIX = /^(whale_[0-9a-f]{4})/;

export function formatSignInMethod(agent: Pick<Agent, "signInMethod" | "keyPrefixes">): string {
  const label = LABELS[agent.signInMethod];
  if (agent.signInMethod !== "api_key") return label;
  const prefix = agent.keyPrefixes[0];
  const short = prefix ? SHORT_KEY_PREFIX.exec(prefix)?.[1] : undefined;
  return short ? `${label} · ${short}…` : label;
}
