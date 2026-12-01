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
  /** Set Data Streaming: N, M (u16), MASK (u32), PCNT (u8), MASK2 (u32), all big-endian. */
  setDataStreaming: ({ n, m, mask, pcnt, mask2 = 0 }) => ({
    did: SPHERO, cid: 0x11,
    data: [...u16(n), ...u16(m), ...u32(mask), pcnt & 0xff, ...u32(mask2)],
  }),
};

const u16 = (v) => [(v >>> 8) & 0xff, v & 0xff];
const u32 = (v) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

export const ASYNC_COLLISION = 0x07;
export const ASYNC_DATA_STREAMING = 0x03;

// ---------- Data streaming ----------

/** Field names for the mask bits we use. Unknown bits still count (as `m1_<bit>` / `m2_<bit>`) so ordering stays right. */
const MASK1_FIELDS = { 18: 'pitch', 17: 'roll', 16: 'yaw' };
const MASK2_FIELDS = { 27: 'odomX', 26: 'odomY', 25: 'accelOne', 24: 'veloX', 23: 'veloY' };

export const STREAM_BITS = {
  pitch: 0x00040000, roll: 0x00020000, yaw: 0x00010000,                 // MASK
  odomX: 0x08000000, odomY: 0x04000000, accelOne: 0x02000000,            // MASK2
  veloX: 0x01000000, veloY: 0x00800000,
};

/** 400 / 40 = 10 Hz, one sample per packet, stream forever. */
export const STREAM_CONFIG = { n: 40, m: 1, mask: 0x00070000, pcnt: 0, mask2: 0x0f800000 };
export const STREAM_OFF = { n: 40, m: 1, mask: 0, pcnt: 0, mask2: 0 };

/** Field order in a streaming packet: highest→lowest bit of MASK, then highest→lowest of MASK2. */
export function fieldOrder(mask, mask2 = 0) {
  const names = [];
  for (let bit = 31; bit >= 0; bit--) if ((mask >>> bit) & 1) names.push(MASK1_FIELDS[bit] ?? `m1_${bit}`);
  for (let bit = 31; bit >= 0; bit--) if ((mask2 >>> bit) & 1) names.push(MASK2_FIELDS[bit] ?? `m2_${bit}`);
  return names;
}

/** Decode streaming data (int16 big-endian per set bit). Returns null if the length doesn't match. */
export function parseStreamingData(data, mask, mask2 = 0) {
  const names = fieldOrder(mask, mask2);
  if (data.length !== names.length * 2) return null;
  const out = {};
  names.forEach((name, i) => {
    let v = (data[2 * i] << 8) | data[2 * i + 1];
    if (v & 0x8000) v -= 0x10000;
    out[name] = v;
  });
  return out;
}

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
