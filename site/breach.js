(() => {
  const figure = document.querySelector(".hero-art");
  const canvas = figure?.querySelector("canvas");
  const ctx = canvas?.getContext("2d");
  const art = figure?.querySelector("img");
  if (!ctx || !art || !window.IntersectionObserver) return;
  const toggle = figure.querySelector("button");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const period = 14000;
  const edge = "M0 0H640V250H521Q528 287 534 312L501 323L449 316L388 329L320 334L262 313L172 256L0 240Z";
  const above = new Path2D(edge);
  const sea = new Path2D("M0 0H640V420H0Z " + edge);
  const sprayPath = "M454 66H632V239L518 244L454 189L477 177L512 119L497 87L454 87Z";
  const spray = new Path2D(sprayPath);
  const body = new Path2D("M0 0H640V420H0Z " + sprayPath);
  const sketch = () => ctx.drawImage(art, 0, 0, 640, 420);
  ctx.scale(2, 2);

  function draw(phase) {
    const settle = (1 - Math.cos(phase)) / 2;
    const sway = Math.sin(phase);
    ctx.clearRect(0, 0, 640, 420);
    if (!phase) return sketch();

    ctx.save();
    ctx.clip(above);
    ctx.clip(spray);
    ctx.translate(0, 6 * settle + 3 * sway);
    sketch();
    ctx.restore();

    ctx.save();
    ctx.clip(above);
    ctx.clip(body, "evenodd");
    ctx.translate(401 + 3 * sway, 300 + 18 * settle);
    ctx.rotate(-.044 * settle);
    ctx.translate(-401, -300);
    sketch();
    ctx.restore();

    ctx.save();
    ctx.clip(sea, "evenodd");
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
    draw(2 * Math.PI * (elapsed % period) / period);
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
