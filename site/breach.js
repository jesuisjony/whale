(() => {
  const figure = document.querySelector(".hero-art");
  const canvas = figure?.querySelector("canvas");
  const ctx = canvas?.getContext("2d");
  const art = figure?.querySelector("img");
  if (!ctx || !art || !window.IntersectionObserver) return;
  const toggle = figure.querySelector("button");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const outline = new Path2D(`
    M44 119 L62 99 Q81 85 119 100 L172 110 L216 109 L240 122 L308 135
    Q330 121 349 92 L396 69 Q459 48 444 80 L426 106
    Q474 89 499 101 Q513 111 486 126 L473 152 L460 163 Q455 184 431 191
    Q494 234 532 316 L512 328 L320 337 Q243 306 176 251
    C125 229 130 204 64 161 Q45 150 44 119Z`);
  const edge = "M0 0H640V321Q560 309 495 323T340 329T178 320T0 326Z";
  const waterline = new Path2D(edge);
  ctx.scale(2, 2);
  const sketch = () => ctx.drawImage(art, 0, 0, 640, 420);

  function draw(phase) {
    const rise = (1 - Math.cos(phase)) / 2;
    const drift = Math.sin(phase);
    ctx.clearRect(0, 0, 640, 420);
    ctx.save();
    ctx.clip(waterline);
    ctx.drawImage(art, 0, 243, 157, 83, 0, 243, 157, 83);
    ctx.save();
    ctx.globalAlpha = .68;
    ctx.drawImage(art, 5, 273, 138, 40, 157, 274, 208, 49);
    ctx.translate(931, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(art, 5, 273, 138, 40, 365, 274, 201, 49);
    ctx.restore();
    ctx.drawImage(art, 566, 249, 74, 75, 566, 249, 74, 75);
    ctx.translate(344 - 32 * drift, 324 + 307 * (1 - rise));
    ctx.rotate(.32 * drift - .07 * (1 - rise));
    ctx.translate(-344, -324);
    ctx.clip(outline);
    sketch();
    ctx.restore();

    ctx.save();
    ctx.clip(new Path2D("M0 0H640V420H0Z " + edge), "evenodd");
    sketch();
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = Math.min(1, rise * 1.5);
    ctx.translate(0, 24 * (1 - rise));
    ctx.clip(new Path2D("M504 111Q621 146 625 319H533L501 254L435 194L475 161Z"));
    sketch();
    ctx.restore();
  }

  let active = false;
  let paused = false;
  let elapsed = 0;
  let previous;
  let frame;
  function tick(now) {
    if (previous !== undefined) elapsed += Math.min(now - previous, 64);
    previous = now;
    draw(2 * Math.PI * (elapsed % 8600) / 8600);
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(frame);
    previous = undefined;
    const still = reduced.matches || !art.naturalWidth;
    art.hidden = !still;
    canvas.hidden = toggle.hidden = still;
    if (!still && active && !paused && !document.hidden) frame = requestAnimationFrame(tick);
  }
  toggle.addEventListener("click", () => {
    paused = !paused;
    toggle.textContent = paused ? "▶" : "Ⅱ";
    toggle.setAttribute("aria-label", paused ? "Play whale animation" : "Pause whale animation");
    sync();
  });
  reduced.addEventListener("change", sync);
  art.addEventListener("load", sync);
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(([entry]) => {
    active = entry.isIntersecting;
    sync();
  }).observe(figure);
})();
