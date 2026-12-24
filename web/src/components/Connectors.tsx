import { Icon } from "./Icon.js";

const apps = [
  ["Codex", "codex", "codex"],
  ["Claude Code", "claude", "claude"],
  ["Cursor", "cursor", "cursor"],
  ["Gemini", "gemini", "gemini"],
  ["Hermes", "hermes", "hermes"],
  ["Dot", "dots", "dot"],
  ["Grok Bot", "bot", "grok"],
  ["ChatGPT", "h-openai", "mcp"],
  ["Claude", "h-claude-color", "claude-web"],
  ["Muse", "muse", "muse"],
  ["Duet", "duet", "duet"],
] as const;

export function AgentMark({ name }: { name: string }) {
  const app = apps.find(([label]) => label.toLowerCase() === name.trim().toLowerCase());
  return app ? <img className="app-mark" src={`/assets/apps/${app[1]}.png`} alt="" width="32" height="32" /> : <Icon name="plug" />;
}

export function Connectors() {
  return <nav className="connectors" aria-label="Setup guides">
    {apps.map(([name, , guide]) =>
      <a key={guide} href={`https://mywhalewallet.com/#setup-${guide}`} target="_blank" rel="noopener noreferrer">
        <AgentMark name={name} />{name}
        {guide === "muse" && <small>Local plugin</small>}
        {guide === "duet" && <small>Availability</small>}
      </a>
    )}
  </nav>;
}
