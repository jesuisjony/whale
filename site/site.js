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

const demo = document.querySelector(".approval-demo");
if (demo) {
  const example = demo.querySelector("select");
  const results = {
    routine: "Only Manual would ask for your passkey.",
    above: "Manual and Partial would ask for your passkey. Full would not.",
    external: "All three modes would ask for your passkey.",
  };
  function preview() {
    demo.querySelector("output").textContent = results[example.value];
  }
  example.addEventListener("change", preview);
  preview();
  demo.hidden = false;
}
