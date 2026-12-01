// Record & replay. The scheduler takes an injectable clock so it can be unit-tested with fake time.

import { abortError, sleep } from './sequence.js';

export const realClock = { now: () => performance.now(), sleep };

export class Recorder {
  constructor() { this.active = false; this.events = []; }
  start(now, meta = {}) { this.active = true; this.t0 = now; this.events = []; this.meta = meta; }
  add(event, now) { if (this.active) this.events.push({ t: Math.round(now - this.t0), ...event }); }
  elapsed(now) { return this.active ? now - this.t0 : 0; }
  stop(now) {
    this.active = false;
    return { ...this.meta, durationMs: Math.round(now - this.t0), events: this.events };
  }
}

/**
 * Play events in order. Each event's due time is computed from the start (start + e.t), so delays
 * don't accumulate. During long gaps the last moving roll is re-sent every `keepaliveMs`.
 * onEvent(event, {keepalive}) may be async (tricks are awaited).
 * Resolves 'done', or 'aborted' if `signal` aborts.
 */
export async function runReplay(events, { clock = realClock, signal, onEvent, keepaliveMs = 500, durationMs, onProgress }) {
  const start = clock.now();
  const total = Math.max(durationMs ?? 0, events.at(-1)?.t ?? 0) || 1;
  let lastRoll = null;
  let lastRollAt = start;

  const waitUntil = async (due) => {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const now = clock.now();
      if (now >= due) return;
      const moving = lastRoll && lastRoll.speed > 0;
      if (moving && now - lastRollAt >= keepaliveMs) {
        await onEvent(lastRoll, { keepalive: true });
        lastRollAt = now;
        continue;
      }
      const nextKeepalive = moving ? lastRollAt + keepaliveMs : Infinity;
      await clock.sleep(Math.max(0, Math.min(due, nextKeepalive) - now), signal);
      onProgress?.(Math.min(1, (clock.now() - start) / total));
    }
  };

  try {
    for (const e of events) {
      await waitUntil(start + e.t);
      if (signal?.aborted) throw abortError();
      await onEvent(e, { keepalive: false });
      if (e.type === 'roll') { lastRoll = e; lastRollAt = clock.now(); }
      onProgress?.(Math.min(1, (clock.now() - start) / total));
    }
    if (durationMs) await waitUntil(start + durationMs);
    onProgress?.(1);
    return 'done';
  } catch (err) {
    if (err.name === 'AbortError') return 'aborted';
    throw err;
  }
}

/** Scale a recorded speed to the current cap. ignoreCap plays the recording as-is. */
export function replaySpeed(speed, { recordedCap, currentCap, ignoreCap }) {
  if (ignoreCap) return speed;
  const scale = currentCap / (recordedCap || currentCap);
  return Math.min(Math.round(currentCap * 255), Math.round(speed * scale));
}

/** Validate/normalise an imported recording. Throws with a readable message. */
export function normalizeRecording(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('not a JSON object');
  if (!Array.isArray(obj.events)) throw new Error('missing "events" array');
  const types = new Set(['roll', 'trick', 'rgb', 'raw']);
  const events = obj.events
    .filter((e) => e && types.has(e.type) && Number.isFinite(e.t))
    .map((e) => ({ ...e, t: Math.max(0, Math.round(e.t)) }))
    .sort((a, b) => a.t - b.t);
  if (!events.length) throw new Error('no playable events');
  return {
    name: String(obj.name || 'Imported'),
    createdAt: obj.createdAt || new Date().toISOString(),
    durationMs: Math.max(Number(obj.durationMs) || 0, events.at(-1).t),
    maxSpeed: Number(obj.maxSpeed) || undefined,
    events,
  };
}
