const status = document.querySelector("[data-copy-status]");

function announce(message) {
  if (status) status.textContent = message;
}

async function copyFrom(button) {
  const source = document.getElementById(button.dataset.copyFrom);
  if (!source) return;
  const label = button.querySelector("[data-copy-text]");
  try {
    await navigator.clipboard.writeText(source.textContent.trim());
    if (label) label.textContent = "Copied";
    announce("Copied to the clipboard");
  } catch {
    announce("Copy failed. Select the text and copy it by hand.");
    return;
  }
  setTimeout(() => {
    if (label) label.textContent = "Copy";
  }, 1600);
}

if (navigator.clipboard) {
  for (const button of document.querySelectorAll("[data-copy-from]")) {
    button.hidden = false;
    button.addEventListener("click", () => copyFrom(button));
  }
}

const chapterLinks = [...document.querySelectorAll("[data-chapter-link]")];

if (chapterLinks.length > 0 && "IntersectionObserver" in window) {
  const byId = new Map(chapterLinks.map((link) => [link.hash.slice(1), link]));
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      for (const link of chapterLinks) link.removeAttribute("aria-current");
      byId.get(entry.target.id)?.setAttribute("aria-current", "true");
    }
  }, { rootMargin: "0px 0px -70% 0px" });
  for (const id of byId.keys()) {
    const chapter = document.getElementById(id);
    if (chapter) observer.observe(chapter);
  }
}

const picker = document.querySelector(".hosts-picker");
if (picker) {
  const guides = [...document.querySelectorAll(".agent-guides article")];
  const links = guides.map(guide => {
    const link = document.createElement("a");
    link.className = "host-btn";
    link.href = "#" + guide.id;
    link.append(...guide.querySelector("h4").cloneNode(true).childNodes);
    picker.append(link);
    return link;
  });

  function showGuide() {
    const selected = links.find(link => link.hash === location.hash) ?? links[0];
    for (const [index, link] of links.entries()) {
      guides[index].hidden = link !== selected;
      if (link === selected) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
    if (location.hash === selected.hash) picker.scrollIntoView({ block: "start" });
  }

  showGuide();
  window.addEventListener("hashchange", showGuide);
}

const examples = document.getElementById("example");
if (examples) {
  const cards = document.querySelectorAll(".mode-options article");
  function showApprovals() {
    const request = examples.querySelector("input:checked").value;
    for (const card of cards) {
      const mode = card.dataset.mode;
      const ask = request === "external" || mode === "manual" || (mode === "partial" && request === "above");
      const badge = card.querySelector("strong");
      badge.textContent = ask ? "Passkey required" : "Auto";
      badge.className = ask ? "ask" : "automatic";
      badge.hidden = false;
    }
  }
  examples.addEventListener("change", showApprovals);
  showApprovals();
  examples.hidden = false;
}

const clients = document.querySelector(".client-choice");
if (clients) {
  const install = document.getElementById("local-install");
  const base = install.textContent;
  const manual = document.getElementById("manual-client");
  const note = document.getElementById("client-note");
  const names = { codex: "Codex", claude: "Claude Code", cursor: "Cursor", muse: "Muse", gemini: "Gemini" };
  const terminal = document.getElementById("client-terminal");
  const alternatives = document.querySelectorAll(".client-alternative");
  function chooseClient() {
    const key = clients.querySelector("input:checked").value;
    const name = names[key];
    install.textContent = name ? base + " --client " + key : base;
    manual.hidden = key !== "manual";
    terminal.hidden = !name && key !== "manual" && key !== "grok";
    for (const panel of alternatives) panel.hidden = panel.id !== "agent-" + key;
    note.hidden = terminal.hidden || key === "grok";
    note.textContent = name
      ? "Setup checks Whale locally, then adds it to your " + name + " user settings." + (key === "cursor" ? "" : " Install the " + name + " CLI first.")
      : "Setup prints a configuration you can review and add yourself.";
    install.closest(".paste-card").querySelector("[data-copy-text]").textContent = "Copy";
  }
  clients.addEventListener("change", chooseClient);
  chooseClient();
  clients.hidden = false;

}
