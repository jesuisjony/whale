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

function choose(id, render) {
  const group = document.getElementById(id);
  if (!group) return;
  const update = () => render(group.querySelector("input:checked").value);
  group.addEventListener("change", update);
  update();
  group.hidden = false;
}

choose("example", request => {
  for (const card of document.querySelectorAll(".mode-options article")) {
    const heading = card.querySelector("h3");
    const mode = heading.textContent;
    const ask = request === "external" || mode === "Manual" || (mode === "Partial" && request === "above");
    const badge = card.querySelector("strong") ?? document.createElement("strong");
    badge.textContent = ask ? "Passkey required" : "No passkey prompt";
    badge.className = ask ? "ask" : "automatic";
    heading.after(badge);
  }
});

choose("focus-question", question => {
  const table = document.querySelector("#compare table");
  const answer = document.querySelector("#compare output");
  table.dataset.focus = question;
  answer.textContent = question === "connect"
    ? "Already using an agent with MCP? Whale, Phantom and PayBox list MCP connections. MetaMask offers command-line tools and skills."
    : "Want to set daily limits? Whale and MetaMask both offer them. In Whale’s hosted beta, your agent can lower its limits but cannot spend funds.";
  answer.hidden = false;
});
