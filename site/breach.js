(() => {
  const figure = document.querySelector(".hero-art");
  const canvas = figure?.querySelector("canvas");
  const ctx = canvas?.getContext("2d");
  if (!ctx || !window.IntersectionObserver) return;
  const poster = figure.querySelector("img");
  const replay = figure.querySelector("button");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const sea = 331;
  ctx.scale(2, 2);

  let seed = 77;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const grain = Array.from({ length: 1700 }, () => [random() * 355 - 145, random() * 133 - 65, random()]);
  const ripples = grain.slice(0, 310).map(() => [random() * 610, random() * 88, random() * 28, random() * 6]);
  const drops = Array.from({ length: 750 }, () => ({
    delay: random() * .34, vx: (random() - .5) * 380,
    vy: 60 + random() * 410, offset: (random() - .5) * 132, size: .25 + random() * 1.7,
  }));

  function ink(path, fill, width = 1) {
    const shape = new Path2D(path);
    ctx.fillStyle = fill;
    ctx.fill(shape);
    ctx.lineWidth = width;
    ctx.strokeStyle = "#202124";
    ctx.stroke(shape);
    return shape;
  }

  function whale(t) {
    const u = (t - 1.54) / 1.09;
    if (Math.abs(u) > 1.45) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, 640, sea + 5);
    ctx.clip();
    ctx.translate(322 - 112 * u, 155 + 234 * u * u);
    ctx.scale(.94, .94);
    ctx.rotate(Math.atan(-1.78 * u) - .14);
    const flick = 39 * Math.sin(3.2 * u - .8);
    const fin = 24 * Math.sin(4 * u);
    ink(`M-37 -17 Q-15 -88 ${75 + fin} -112 Q92 -89 21 -20Z`, "#868686");
    ctx.save();
    ctx.translate(185, flick);
    ctx.rotate(.58 * Math.sin(3.2 * u - 1.25));
    ink("M-12 0 Q13 -46 68 -56 Q63 -19 24 -2 Q63 5 79 46 Q25 44 -12 0", "#47484b");
    ctx.restore();
    const shade = ctx.createLinearGradient(0, -52, 0, 60);
    shade.addColorStop(0, "#18191b");
    shade.addColorStop(.6, "#626366");
    shade.addColorStop(1, "#dad9d5");
    const body = ink(`M-141 -14 Q-148 -37 -102 -45 C-42 -62 40 -56 78 -37 Q101 -48 112 -40 L103 -29 Q140 ${flick - 8} 190 ${flick - 7} L191 ${flick + 9} C110 ${flick + 9} 52 69 -31 59 Q-112 51 -141 -14Z`, shade);
    ctx.save();
    ctx.clip(body);
    ink("M-150 -29 Q-98 -16 -60 11 Q-14 54 105 32 L98 73 L-138 67Z", "#efefeb", 1.7);
    for (let i = 0; i < 12; i++) {
      ctx.beginPath();
      ctx.moveTo(-144, -21 + i * 3);
      ctx.bezierCurveTo(-75, -7 + i * 6, -56, 62 + i, 68, 40 + i * 3);
      ctx.strokeStyle = "#535353";
      ctx.lineWidth = .65;
      ctx.stroke();
    }
    for (const [x, y, r] of grain) {
      ctx.fillStyle = r < .5 ? "#ffffff65" : "#00000048";
      ctx.fillRect(x, y, 1 + r * 2, .8);
    }
    ctx.restore();
    ctx.beginPath();
    ctx.ellipse(-57, 2, 4, 2.6, 0, 0, Math.PI * 2);
    ctx.fillStyle = "#111";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.stroke();
    for (let i = 0; i < 13; i++) {
      ctx.beginPath();
      ctx.arc(-132 + i * 4, -32 - 12 * Math.sin(i / 6) + i % 3 * 2, 1.5, 0, Math.PI * 2);
      ctx.fillStyle = "#ccc";
      ctx.fill();
    }
    ctx.rotate(fin * .012);
    ink("M-25 13 C9 4 34 32 68 59 Q94 79 91 94 Q78 91 73 94 Q62 85 53 87 Q28 73 12 70 Q-20 54 -25 13", "#babbb9");
    ink("M-20 17 Q19 15 81 85 Q34 53 6 47Z", "#56575b", .45);
    ctx.restore();
  }

  function splash(x, time, strength) {
    if (time < 0 || time > 2) return;
    for (const d of drops) {
      const a = time - d.delay;
      const h = a * (d.vy * strength - 352 * a);
      if (a < 0 || h < 0) continue;
      const dx = x + d.offset + d.vx * a;
      const y = sea - h;
      ctx.beginPath();
      ctx.moveTo(dx, y);
      ctx.lineTo(dx - d.vx * .012, y + (d.vy * strength - 704 * a) * .012);
      ctx.lineWidth = d.size;
      ctx.strokeStyle = d.size < 1 ? "#26272a99" : "#878786bb";
      ctx.stroke();
    }
    if (time < 1.8) {
      ctx.strokeStyle = `rgba(55,55,55,${.5 * (1 - time / 1.8)})`;
      for (let i = 0; i < 4; i++) {
        ctx.beginPath();
        ctx.ellipse(x, sea + 8, 40 + i * 9 + 96 * time, 4 + i + time * 9, 0, 0, 2 * Math.PI);
        ctx.stroke();
      }
    }
  }

  function draw(t) {
    ctx.clearRect(0, 0, 640, 420);
    ctx.lineCap = "round";
    whale(t);
    for (const [x, depth, size, phase] of ripples) {
      const y = sea + depth - 20 + Math.sin(phase + t * 4) * 2;
      if (y < sea && x > 96 && x < 540) continue;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(x + size / 2, y + 4 * Math.sin(phase - t * 4), x + size, y);
      ctx.lineWidth = .4 + size / 30;
      ctx.strokeStyle = `rgba(32,32,34,${.57 * Math.sin(depth / 88 * Math.PI)})`;
      ctx.stroke();
    }
    splash(425, t - .26, .83);
    splash(208, t - 2.12, 1.13);
  }

  let frame;
  let start;
  let shown = false;
  function stop() {
    cancelAnimationFrame(frame);
    canvas.hidden = true;
    poster.hidden = false;
    replay.hidden = reduced.matches || !shown;
  }
  function tick(now) {
    const t = (now - start) / 1000;
    if (t > 4.55) return stop();
    draw(t);
    const blend = Math.max(0, Math.min(1, (t - 3.94) / .61));
    if (blend && poster.naturalWidth) {
      ctx.globalAlpha = blend;
      ctx.drawImage(poster, 0, 0, 640, 420);
      ctx.globalAlpha = 1;
    }
    frame = requestAnimationFrame(tick);
  }
  function play() {
    if (reduced.matches) return;
    shown = true;
    poster.hidden = true;
    replay.hidden = true;
    canvas.hidden = false;
    start = performance.now();
    frame = requestAnimationFrame(tick);
  }
  replay.addEventListener("click", play);
  reduced.addEventListener("change", stop);
  new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) stop();
    else if (!shown) play();
  }, { threshold: .4 }).observe(figure);
})();
