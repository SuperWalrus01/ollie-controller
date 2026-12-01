// Taught / drawn routes. A route is stored in the AIM frame (+Y = Ollie's forward after aiming,
// +X = right) relative to its own start point, so it can be run from wherever Ollie is now.
// The odometer frame differs from the aim frame by the heading offset the app learns while driving:
//   odometer bearing = aim bearing + offset.

import { simplifyPath } from './telemetry.js';

const rad = (d) => (d * Math.PI) / 180;

/** Rotate a vector clockwise by `deg` (its compass bearing increases by deg). */
export function rotate(p, deg) {
  const c = Math.cos(rad(deg));
  const s = Math.sin(rad(deg));
  return { x: p.x * c + p.y * s, y: -p.x * s + p.y * c };
}

/** Odometer points (any origin) → aim-frame route starting at (0,0). Null if too short. */
export function toRoute(odomPoints, offset, minStepCm = 20) {
  const pts = simplifyPath(odomPoints, minStepCm);
  if (pts.length < 2) return null;
  const o = pts[0];
  return pts.map((p) => {
    const r = rotate({ x: p.x - o.x, y: p.y - o.y }, -offset);
    return { x: Math.round(r.x), y: Math.round(r.y) };
  });
}

/** Aim-frame route → odometer-frame waypoints starting at `start`. */
export function placeRoute(points, offset, start) {
  return points.map((p) => {
    const r = rotate(p, offset);
    return { x: start.x + r.x, y: start.y + r.y };
  });
}

export function routeLength(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  return d;
}

/** Validate an imported route. Throws with a readable message. */
export function normalizeRoute(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('not a JSON object');
  if (!Array.isArray(obj.points)) throw new Error('missing "points" array');
  const points = obj.points
    .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
    .map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  if (points.length < 2) throw new Error('a route needs at least 2 points');
  return {
    name: String(obj.name || 'Imported route'),
    createdAt: obj.createdAt || new Date().toISOString(),
    source: obj.source === 'drawn' ? 'drawn' : 'taught',
    points,
  };
}
