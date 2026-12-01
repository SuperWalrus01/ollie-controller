// Sphero API v1 protocol for Ollie. Pure functions — no Bluetooth, fully unit-testable.

/** ~(sum(bytes) % 256) & 0xFF */
export function checksum(bytes) {
  let sum = 0;
  for (const b of bytes) sum += b;
  return ~sum & 0xff;
}

/**
 * Encode a command: [0xFF, SOP2, DID, CID, SEQ, DLEN, ...DATA, CHK]
 * SOP2 = 0xFF (wants response) or 0xFE (no response). DLEN = data.length + 1.
 */
export function encode({ did, cid, data = [], wantsResponse = true }, seq) {
  const body = [did, cid, seq & 0xff, (data.length + 1) & 0xff, ...data];
  return Uint8Array.from([0xff, wantsResponse ? 0xff : 0xfe, ...body, checksum(body)]);
}

const norm360 = (h) => (((Math.round(h) % 360) + 360) % 360);
const SPHERO = 0x02;
const CORE = 0x00;

export const Commands = {
  roll: (speed, heading, wantsResponse = false) => {
    const h = norm360(heading);
    return { did: SPHERO, cid: 0x30, data: [speed & 0xff, h >> 8, h & 0xff, 0x01], wantsResponse };
  },
  stop: (heading) => Commands.roll(0, heading),
  setRGB: (r, g, b, persist = true) => ({ did: SPHERO, cid: 0x20, data: [r, g, b, persist ? 1 : 0] }),
  setBackLED: (brightness) => ({ did: SPHERO, cid: 0x21, data: [brightness & 0xff] }),
  setHeading: (heading) => {
    const h = norm360(heading);
    return { did: SPHERO, cid: 0x01, data: [h >> 8, h & 0xff] };
  },
  setStabilization: (on) => ({ did: SPHERO, cid: 0x02, data: [on ? 1 : 0] }),
  setRotationRate: (rate) => ({ did: SPHERO, cid: 0x03, data: [rate & 0xff] }),
  boost: (on) => ({ did: SPHERO, cid: 0x31, data: [on ? 1 : 0] }),
  rawMotors: (lMode, lPower, rMode, rPower) => ({ did: SPHERO, cid: 0x33, data: [lMode, lPower, rMode, rPower] }),
  collisionDetection: (xt = 0x20, yt = 0x20, xs = 0x20, ys = 0x20, dead = 0x60) =>
    ({ did: SPHERO, cid: 0x12, data: [0x01, xt, yt, xs, ys, dead] }),
  stopOnDisconnect: () => ({ did: SPHERO, cid: 0x37, data: [0, 0, 0, 1] }),
  powerState: () => ({ did: CORE, cid: 0x20, data: [] }),
  ping: () => ({ did: CORE, cid: 0x01, data: [] }),
  sleep: () => ({ did: CORE, cid: 0x22, data: [0, 0, 0, 0, 0] }),
};

export const ASYNC_COLLISION = 0x07;

/**
 * Reassembles response packets from arbitrarily chunked BLE notifications.
 * Emits {kind:'reply', mrsp, seq, data} or {kind:'async', id, data}. Bad checksums are skipped.
 */
export class ResponseParser {
  constructor() { this.buf = []; this.dropped = 0; }
  reset() { this.buf = []; }

  feed(bytes) {
    this.buf.push(...bytes);
    const out = [];
    const b = this.buf;
    for (;;) {
      while (b.length >= 2 && !(b[0] === 0xff && (b[1] === 0xff || b[1] === 0xfe))) { b.shift(); this.dropped++; }
      if (b.length === 1 && b[0] !== 0xff) { b.length = 0; this.dropped++; }
      if (b.length < 5) break;

      const isAsync = b[1] === 0xfe;
      const dlen = isAsync ? (b[3] << 8) | b[4] : b[4];
      if (dlen < 1 || dlen > 1024) { b.shift(); this.dropped++; continue; }
      const total = 5 + dlen;
      if (b.length < total) break;

      const body = b.slice(2, total - 1);
      if (checksum(body) !== b[total - 1]) { b.shift(); this.dropped++; continue; }
      const data = b.slice(5, total - 1);
      out.push(isAsync ? { kind: 'async', id: b[2], data } : { kind: 'reply', mrsp: b[2], seq: b[3], data });
      b.splice(0, total);
    }
    return out;
  }
}

/** Decode Get Power State reply data. */
export function parsePowerState(data) {
  if (!data || data.length < 8) return null;
  const voltage = ((data[2] << 8) | data[3]) / 100;
  const states = { 1: 'charging', 2: 'ok', 3: 'low', 4: 'critical' };
  const pct = ((voltage - 3.4) / (4.2 - 3.4)) * 100; // Ollie LiPo ~3.4 V empty, ~4.2 V full
  return {
    state: states[data[1]] ?? 'unknown',
    voltage,
    chargeCount: (data[4] << 8) | data[5],
    secondsSinceCharge: (data[6] << 8) | data[7],
    percent: Math.round(Math.max(0, Math.min(100, pct))),
  };
}

export const JoystickMath = {
  deadZone: 0.1,
  /** (atan2(x, y) in degrees + 360) % 360 — +y is forward, +x is right. */
  heading: (x, y) => norm360((Math.atan2(x, y) * 180) / Math.PI),
  /** Returns {heading, speed} or null inside the dead zone (→ send stop). */
  drive(x, y, maxSpeed, deadZone = JoystickMath.deadZone) {
    const mag = Math.min(1, Math.hypot(x, y));
    if (mag <= deadZone) return null;
    const cap = Math.max(0, Math.min(1, maxSpeed));
    return { heading: JoystickMath.heading(x, y), speed: Math.round(mag * cap * 255) };
  },
};

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
