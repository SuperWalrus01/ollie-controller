// Canvas drawing for the telemetry panel. Called from requestAnimationFrame, never per packet.

function fit(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** 30-second speed sparkline. */
export function drawSparkline(canvas, spark, nowMs, windowMs = 30_000) {
  const { ctx, w, h } = fit(canvas);
  const max = Math.max(50, ...spark.map((p) => p.v));
  ctx.strokeStyle = css('--line');
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h - 0.5);
  ctx.lineTo(w, h - 0.5);
  ctx.stroke();
  if (spark.length < 2) return;
  ctx.strokeStyle = css('--accent');
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  spark.forEach((p, i) => {
    const x = w - ((nowMs - p.t) / windowMs) * w;
    const y = h - 3 - (p.v / max) * (h - 6);
    if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = css('--muted');
  ctx.font = '10px system-ui';
  ctx.fillText(`${Math.round(max)} cm/s`, 4, 11);
}

/**
 * Top-down map centred on home: +Y (heading 0 after aiming) points up the screen.
 * Returns the transform so touches on the canvas can be converted back to cm.
 */
export function drawMinimap(canvas, { trail, rel, home, fenceCm, path, draft, view }) {
  const { ctx, w, h } = fit(canvas);
  const toRel = (p) => ({ x: p.x - home.x, y: p.y - home.y });
  let extent = view?.extent;
  if (!extent) {
    extent = Math.max(150, fenceCm ? fenceCm * 1.15 : 0);
    for (const p of trail) { const r = toRel(p); extent = Math.max(extent, Math.abs(r.x) * 1.15, Math.abs(r.y) * 1.15); }
    for (const p of path) extent = Math.max(extent, Math.abs(p.x) * 1.15, Math.abs(p.y) * 1.15);
  }
  const scale = (Math.min(w, h) / 2) / extent;
  const cx = w / 2;
  const cy = h / 2;
  const sx = (x) => cx + x * scale;
  const sy = (y) => cy - y * scale;

  // 1 m grid
  ctx.strokeStyle = css('--line');
  ctx.lineWidth = 1;
  const step = extent > 600 ? 200 : 100;
  for (let g = -Math.ceil(extent / step) * step; g <= extent; g += step) {
    ctx.beginPath(); ctx.moveTo(sx(g), 0); ctx.lineTo(sx(g), h); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, sy(g)); ctx.lineTo(w, sy(g)); ctx.stroke();
  }

  if (fenceCm) {
    ctx.strokeStyle = css('--orange');
    ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(cx, cy, fenceCm * scale, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
  }

  const polyline = (pts, color, width, dash) => {
    if (pts.length < 2) return;
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash || []);
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(sx(p.x), sy(p.y)) : ctx.moveTo(sx(p.x), sy(p.y))));
    ctx.stroke(); ctx.setLineDash([]);
  };
  polyline(trail.map(toRel), 'rgba(61,155,255,.55)', 2);
  polyline(path, css('--green'), 2.5, [4, 4]);
  polyline(draft, css('--yellow'), 2.5);
  for (const p of path) { ctx.fillStyle = css('--green'); ctx.beginPath(); ctx.arc(sx(p.x), sy(p.y), 3, 0, Math.PI * 2); ctx.fill(); }

  // Home
  ctx.strokeStyle = css('--text'); ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(cx - 6, cy); ctx.lineTo(cx + 6, cy); ctx.moveTo(cx, cy - 6); ctx.lineTo(cx, cy + 6); ctx.stroke();

  if (rel) {
    ctx.fillStyle = css('--accent');
    ctx.beginPath(); ctx.arc(sx(rel.x), sy(rel.y), 6, 0, Math.PI * 2); ctx.fill();
  }
  ctx.fillStyle = css('--muted'); ctx.font = '10px system-ui';
  ctx.fillText(`grid ${step / 100} m`, 6, h - 6);
  return { scale, cx, cy, extent };
}

/** Small thumbnail of an aim-frame route (+Y up), fitted to the canvas. */
export function drawRoutePreview(canvas, points) {
  const { ctx, w, h } = fit(canvas);
  if (points.length < 2) return;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const scale = (Math.min(w, h) - 14) / Math.max(30, maxX - minX, maxY - minY);
  const ox = w / 2 - ((minX + maxX) / 2) * scale;
  const oy = h / 2 + ((minY + maxY) / 2) * scale;
  const sx = (x) => ox + x * scale;
  const sy = (y) => oy - y * scale;
  ctx.strokeStyle = css('--green');
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(sx(p.x), sy(p.y)) : ctx.moveTo(sx(p.x), sy(p.y))));
  ctx.stroke();
  ctx.fillStyle = css('--text');
  ctx.beginPath(); ctx.arc(sx(points[0].x), sy(points[0].y), 3.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = css('--accent');
  const end = points.at(-1);
  ctx.beginPath(); ctx.arc(sx(end.x), sy(end.y), 3.5, 0, Math.PI * 2); ctx.fill();
}
