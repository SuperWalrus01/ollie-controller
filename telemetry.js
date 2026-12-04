// Telemetry state + navigation maths. Plain objects, no DOM — the UI reads these on animation frames.

const SPARK_WINDOW_MS = 30_000;
const MAX_TRAIL = 3000;
const MAX_STEP_CM = 150;   // a jump bigger than this in 100 ms is a reset, not movement

export class Telemetry {
  constructor() { this.reset(); }

  reset() {
    this.fields = {};
    this.speed = 0;          // cm/s
    this.distanceCm = 0;
    this.accelG = 0;
    this.pose = null;        // latest odometer {x, y} in cm
    this.home = { x: 0, y: 0 };
    this.trail = [];
    this.spark = [];         // {t, v}
    this.packets = 0;
    this.badPackets = 0;
    this.hasOdom = false;
    this.hasVelocity = false;
  }

  ingest(f, tMs) {
    this.packets++;
    this.fields = f;
    if ('veloX' in f) {
      this.hasVelocity = true;
      this.speed = Math.hypot(f.veloX, f.veloY) / 10;
    }
    if ('accelOne' in f) this.accelG = f.accelOne / 1000;
    if ('odomX' in f) {
      const p = { x: f.odomX, y: f.odomY };
      if (this.pose) {
        const step = Math.hypot(p.x - this.pose.x, p.y - this.pose.y);
        if (step < MAX_STEP_CM) this.distanceCm += step;
      }
      if (!this.hasOdom) this.home = { ...p };
      this.hasOdom = true;
      this.pose = p;
      const last = this.trail.at(-1);
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= 2) {
        this.trail.push(p);
        if (this.trail.length > MAX_TRAIL) this.trail.shift();
      }
    }
    this.spark.push({ t: tMs, v: this.speed });
    while (this.spark.length && this.spark[0].t < tMs - SPARK_WINDOW_MS) this.spark.shift();
  }

  /** Position relative to home. */
  get rel() {
    return this.pose ? { x: this.pose.x - this.home.x, y: this.pose.y - this.home.y } : null;
  }

  setHome() {
    if (this.pose) this.home = { ...this.pose };
    this.trail = this.pose ? [{ ...this.pose }] : [];
  }
}

// ---------- Angles ----------

export const norm360 = (a) => ((a % 360) + 360) % 360;
/** Signed difference a - b in (-180, 180]. */
export const angleDiff = (a, b) => {
  const d = norm360(a - b);
  return d > 180 ? d - 360 : d;
};
/** Compass bearing of a vector in the odometer frame: 0° = +Y, 90° = +X. */
export const bearing = (dx, dy) => norm360((Math.atan2(dx, dy) * 180) / Math.PI);

/**
 * Heading offset: odometer-frame direction of travel = roll heading + offset.
 * Updated from velocity whenever Ollie drives straight, smoothed on the circle.
 */
export function updateOffset(prev, sample, alpha = 0.25) {
  if (prev == null) return norm360(sample);
  return norm360(prev + alpha * angleDiff(sample, prev));
}

/** Mean of angles in degrees (handles wrap-around, e.g. 350° and 10° → 0°). Null if empty. */
export function circularMean(degs) {
  if (!degs.length) return null;
  let sx = 0, sy = 0;
  for (const d of degs) { sx += Math.sin((d * Math.PI) / 180); sy += Math.cos((d * Math.PI) / 180); }
  return norm360((Math.atan2(sx, sy) * 180) / Math.PI);
}

/** Minimum time the roll heading must stay put before its velocity says anything about the offset. */
export const OFFSET_SETTLE_MS = 700;
/** How far (°) the commanded heading may wander from where it started and still count as "straight". */
export const OFFSET_STRAIGHT_DEG = 3;

/**
 * Steer from `pose` toward `target` (both in cm, odometer frame).
 * Returns {heading, speed} for Roll, or null once within arriveCm.
 */
export function steerTo(pose, target, { offset, maxSpeed, arriveCm = 15, slowCm = 60, minSpeed = 28 }) {
  const dx = target.x - pose.x;
  const dy = target.y - pose.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= arriveCm) return null;
  const top = Math.max(minSpeed, Math.round(maxSpeed * 255));
  const speed = Math.round(minSpeed + (top - minSpeed) * Math.min(1, dist / slowCm));
  return { heading: Math.round(norm360(bearing(dx, dy) - offset)), speed };
}

/** True if travelling in odometer direction `dirDeg` reduces the distance to home. */
export function movesInward(rel, dirDeg) {
  const rad = (dirDeg * Math.PI) / 180;
  return Math.sin(rad) * -rel.x + Math.cos(rad) * -rel.y > 0;
}

/** Drop points closer than minStepCm to the previous kept point. */
export function simplifyPath(points, minStepCm = 20) {
  const out = [];
  for (const p of points) {
    const last = out.at(-1);
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= minStepCm) out.push({ x: Math.round(p.x), y: Math.round(p.y) });
  }
  const end = points.at(-1);
  if (end && out.length && out.at(-1) !== end && Math.hypot(end.x - out.at(-1).x, end.y - out.at(-1).y) > 5) {
    out.push({ x: Math.round(end.x), y: Math.round(end.y) });
  }
  return out;
}
