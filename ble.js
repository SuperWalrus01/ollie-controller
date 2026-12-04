// Robot links: OllieBLE (Web Bluetooth, works in Bluefy / Chrome) and MockRobot (demo, no hardware).
// Both emit events via `onEvent({type, ...})`:
//   state     {state: 'idle'|'connecting'|'handshaking'|'connected'|'reconnecting', name}
//   response  {packet}        parsed packet from ResponseParser
//   lost      {reason}        connection dropped without the user asking
//   log       {message}
//
// send(cmd, {slot}) queues a write. Every write goes through ONE queue (Web Bluetooth allows a single
// GATT operation at a time). Packets with a `slot` (drive packets) are latest-wins: if one with the same
// slot is still waiting, its bytes are replaced instead of queueing another, so a backed-up queue never
// fills with stale rolls. clearQueue() drops queued motion writes (used by STOP); setup writes stay.

import { encode, checksum, ResponseParser, Commands, hex, ASYNC_COLLISION, ASYNC_DATA_STREAMING, fieldOrder } from './protocol.js';

const uuid = (s) => `22bb746f-${s}-7554-2d6f-726568705327`;
export const UUID = {
  robotControl: uuid('2ba0'),
  radio: uuid('2bb0'),
  wake: uuid('2bbf'),
  txPower: uuid('2bb2'),
  antiDoS: uuid('2bbd'),
  commands: uuid('2ba1'),
  responses: uuid('2ba6'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRoll = (cmd) => cmd.did === 0x02 && cmd.cid === 0x30;
const isMotion = (cmd) => cmd?.did === 0x02 && [0x30, 0x31, 0x33].includes(cmd.cid);
const MAX_QUEUE = 40;

class BaseLink {
  constructor() {
    this.onEvent = () => {};
    this.seq = 0;
    this.name = null;
    this.connected = false;
    this.logPackets = false;
    this.queue = [];
    this.parser = new ResponseParser();
  }
  emit(type, detail = {}) { this.onEvent({ type, ...detail }); }
  log(message) { this.emit('log', { message }); }
  setState(state) { this.emit('state', { state, name: this.name }); }
  nextSeq() { const s = this.seq; this.seq = (this.seq + 1) & 0xff; return s; }
  get badBytes() { return this.parser.dropped; }

  /** Encode + enqueue. Returns the sequence number. */
  send(cmd, { slot } = {}) {
    const seq = this.nextSeq();
    if (!this.connected) return seq;
    const bytes = encode(cmd, seq);
    const withResponse = cmd.wantsResponse !== false;
    const key = slot ?? (isRoll(cmd) && !withResponse ? 'drive' : null);
    if (key) {
      const pending = this.queue.find((i) => i.slot === key);
      if (pending) { pending.bytes = bytes; pending.withResponse = withResponse; pending.cmd = cmd; return seq; }
    }
    if (this.queue.length >= MAX_QUEUE) {
      this.log(`Queue full (${this.queue.length}) — dropping oldest`);
      this.queue.shift();
    }
    this.queue.push({ bytes, withResponse, slot: key, cmd });
    this._pump();
    return seq;
  }

  /**
   * Drop queued MOTION writes (roll, raw motors, boost) so STOP goes out next. Setup writes
   * (streaming config, colour, power state, heading…) are kept, or the app and robot disagree.
   * Pass all=true to drop everything (disconnect).
   */
  clearQueue(all = false) {
    const before = this.queue.length;
    this.queue = all ? [] : this.queue.filter((i) => !isMotion(i.cmd));
    return before - this.queue.length;
  }

  async _pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && this.connected) {
        const item = this.queue.shift();
        try {
          await this._write(item);
          if (this.logPackets) this.log(`→ ${hex(item.bytes)}`);
        } catch (err) {
          this.log(`Write failed: ${err.message}`);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  _received(bytes) {
    if (this.logPackets) this.log(`← ${hex(bytes)}`);
    for (const packet of this.parser.feed(bytes)) this.emit('response', { packet });
  }
}

export class OllieBLE extends BaseLink {
  static get supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }

  constructor() {
    super();
    this.device = null;
    this.chars = {};
    this.userDisconnect = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this._onDisconnect = this._onDisconnect.bind(this);
    this._onNotify = this._onNotify.bind(this);
  }

  /** Opens the browser's device chooser. Must be called from a tap. */
  async connect() {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: '2B-' }],
      optionalServices: [UUID.robotControl, UUID.radio],
    });
    if (this.device && this.device !== device) {
      this.device.removeEventListener('gattserverdisconnected', this._onDisconnect);
      if (this.device.gatt.connected) this.device.gatt.disconnect();
    }
    this.device = device;
    this.name = device.name || 'Ollie';
    device.addEventListener('gattserverdisconnected', this._onDisconnect);
    this.userDisconnect = false;
    try {
      await this._connectGatt();
    } catch (err) {
      this.log(`Connect failed: ${err.message}`);
      this.setState('idle');
      throw err;
    }
  }

  /** Reconnect to the robot picked earlier in this page session (no chooser). */
  async reconnect() {
    if (!this.device) return this.connect();
    this.userDisconnect = false;
    clearTimeout(this.reconnectTimer);
    await this._connectGatt();
  }

  get canReconnect() { return !!this.device; }

  disconnect() {
    this.userDisconnect = true;
    clearTimeout(this.reconnectTimer);
    this.connected = false;
    this.clearQueue(true);
    if (this.device?.gatt.connected) this.device.gatt.disconnect();
    this.setState('idle');
  }

  // --- internals ---

  async _write({ bytes, withResponse }) {
    const ch = this.chars[UUID.commands];
    if (!ch || !this.connected) return;
    if (!withResponse && ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) {
      await ch.writeValueWithoutResponse(bytes);
    } else if (ch.writeValueWithResponse) {
      await ch.writeValueWithResponse(bytes);
    } else {
      await ch.writeValue(bytes);
    }
  }

  async _handshakeWrite(id, bytes, label) {
    const ch = this.chars[id];
    if (!ch) throw new Error(`missing characteristic for ${label}`);
    this.log(`Handshake: ${label} ← ${hex(bytes)}`);
    if (ch.writeValueWithResponse) await ch.writeValueWithResponse(bytes);
    else await ch.writeValue(bytes);
  }

  async _connectGatt() {
    this.setState('connecting');
    this.log(`Connecting to ${this.name}`);
    const server = await this.device.gatt.connect();

    this.setState('handshaking');
    this.chars = {};
    for (const id of [UUID.robotControl, UUID.radio]) {
      const svc = await server.getPrimaryService(id);
      for (const ch of await svc.getCharacteristics()) this.chars[ch.uuid.toLowerCase()] = ch;
    }
    this.log(`Discovered ${Object.keys(this.chars).length} characteristics`);

    // Order matters: anti-DoS → TX power → wake, or Ollie drops the link after a few seconds.
    await this._handshakeWrite(UUID.antiDoS, new TextEncoder().encode('011i3'), 'anti-DoS');
    await this._handshakeWrite(UUID.txPower, Uint8Array.of(0x07), 'TX power');
    await this._handshakeWrite(UUID.wake, Uint8Array.of(0x01), 'wake');

    const resp = this.chars[UUID.responses];
    if (!resp) throw new Error('missing responses characteristic');
    resp.addEventListener('characteristicvaluechanged', this._onNotify);
    await resp.startNotifications();
    this.log('Handshake: subscribed to responses');

    this.parser.reset();
    this.clearQueue(true);
    this.reconnectAttempt = 0;
    this.connected = true;
    this.send(Commands.stopOnDisconnect());
    this.log('Handshake complete');
    this.setState('connected');
  }

  _onNotify(event) {
    const v = event.target.value;
    this._received(Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
  }

  _onDisconnect() {
    const wasConnected = this.connected;
    this.connected = false;
    this.chars = {};
    this.clearQueue(true);
    if (this.userDisconnect) { this.log('Disconnected'); this.setState('idle'); return; }
    if (wasConnected) this.emit('lost', { reason: 'connection lost' });
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.reconnectAttempt >= 8) {
      this.log('Giving up auto-reconnect — tap Reconnect');
      this.setState('idle');
      return;
    }
    const delay = Math.min(8000, 1000 * 2 ** this.reconnectAttempt++);
    this.log(`Reconnecting in ${delay / 1000}s…`);
    this.setState('reconnecting');
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      try { await this._connectGatt(); }
      catch (err) {
        this.log(`Reconnect failed: ${err.message}`);
        if (!this.userDisconnect) this._scheduleReconnect();
      }
    }, delay);
  }
}

// ---------------------------------------------------------------------------------------------
// MockRobot: fake Ollie with simple physics. Integrates Roll / raw motors into a pose and streams
// pitch/roll/yaw/odometer/accel/velocity like the real firmware (in ≤20-byte chunks).
// Options: noMask2 — pretend the firmware ignores MASK2 (tests the fallback path).
// ---------------------------------------------------------------------------------------------

const TOP_SPEED_MM_S = 2500;      // speed 255 ≈ 2.5 m/s in the mock
const MOCK_TURN_DPS = 300;        // the real Ollie turns gradually; an instant turn hid the heading-feedback loop
const norm360 = (a) => ((a % 360) + 360) % 360;
const norm180 = (a) => { const d = norm360(a); return d > 180 ? d - 360 : d; };
const i16 = (v) => { const n = Math.max(-32768, Math.min(32767, Math.round(v))) & 0xffff; return [n >> 8, n & 0xff]; };

export class MockRobot extends BaseLink {
  static get supported() { return true; }

  constructor({ noMask2 = false, latencyMs = 8 } = {}) {
    super();
    this.canReconnect = false;
    this.noMask2 = noMask2;
    this.latencyMs = latencyMs;
    this._resetPhysics();
  }

  _resetPhysics() {
    // Odometer frame vs roll heading differ by an unknown offset until the app calibrates (like a real robot).
    this.offset = 40;
    this.dir = 40;                 // direction of travel in odometer frame (°)
    this.dirTarget = 40;           // where a Roll asked it to face; it turns toward it gradually like the real Ollie
    this.x = 0; this.y = 0;        // cm
    this.v = 0; this.vTarget = 0;  // mm/s
    this.motors = null;            // {l, r} signed −255…255 while on raw motors
    this.boosting = false;
    this.stream = null;
    clearInterval(this.physicsTimer);
    clearInterval(this.streamTimer);
  }

  async connect() {
    this.name = '2B-MOCK';
    this.setState('connecting');
    await sleep(400);
    this.setState('handshaking');
    for (const step of ['anti-DoS ← 30 31 31 69 33', 'TX power ← 07', 'wake ← 01', 'subscribed to responses']) {
      this.log(`[mock] Handshake: ${step}`);
      await sleep(120);
    }
    this._resetPhysics();
    this.parser.reset();
    this.connected = true;
    this.canReconnect = true;
    this.physicsTimer = setInterval(() => this._step(0.05), 50);
    this.send(Commands.stopOnDisconnect());
    this.setState('connected');
  }

  reconnect() { return this.connect(); }

  disconnect() {
    this.connected = false;
    this.clearQueue(true);
    this._resetPhysics();
    this.log('[mock] disconnected');
    this.setState('idle');
  }

  simulateCollision() {
    const body = [ASYNC_COLLISION, 0x00, 0x01];
    this._received([0xff, 0xfe, ...body, checksum(body)]);
  }

  simulateDrop() {
    this.connected = false;
    this.clearQueue(true);
    this._resetPhysics();
    this.emit('lost', { reason: 'simulated drop' });
    this.setState('idle');
  }

  async _write({ bytes, cmd, withResponse }) {
    await sleep(this.latencyMs);          // pretend each GATT write takes a few ms
    if (!this.connected) return;
    this._apply(cmd);
    const isPower = cmd.did === 0x00 && cmd.cid === 0x20;
    if (!withResponse || bytes[1] !== 0xff) return;
    const data = isPower ? this._powerData() : [];
    const body = [0x00, bytes[4], data.length + 1, ...data];
    this._notify([0xff, 0xff, ...body, checksum(body)]);
  }

  _apply({ did, cid, data }) {
    if (did !== 0x02) return;
    switch (cid) {
      case 0x30: { // roll
        this.motors = null;
        const heading = (data[1] << 8) | data[2];
        this.dirTarget = norm360(heading + this.offset);
        this.vTarget = (data[0] / 255) * TOP_SPEED_MM_S;
        break;
      }
      case 0x33: { // raw motors
        const signed = (mode, p) => (mode === 1 ? p : mode === 2 ? -p : 0);
        const l = signed(data[0], data[1]);
        const r = signed(data[2], data[3]);
        this.motors = l || r ? { l, r } : null;
        if (!this.motors) this.vTarget = 0;
        break;
      }
      case 0x01: { // set heading: current direction becomes this heading
        const h = (data[0] << 8) | data[1];
        this.offset = norm360(this.dir - h);
        this.dirTarget = this.dir;
        break;
      }
      case 0x31: this.boosting = data[0] === 1; break;
      case 0x11: { // set data streaming
        const n = (data[0] << 8) | data[1];
        const mask = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
        const mask2 = data.length >= 13 && !this.noMask2
          ? ((data[9] << 24) | (data[10] << 16) | (data[11] << 8) | data[12]) >>> 0 : 0;
        clearInterval(this.streamTimer);
        this.stream = mask || mask2 ? { mask, mask2 } : null;
        if (this.stream) this.streamTimer = setInterval(() => this._emitStream(), (1000 * n) / 400);
        break;
      }
    }
  }

  _step(dt) {
    if (this.motors) {
      const { l, r } = this.motors;
      this.v = ((l + r) / 2 / 255) * TOP_SPEED_MM_S;
      this.dir = norm360(this.dir + ((l - r) / 255) * 400 * dt);
      this.dirTarget = this.dir;
    } else {
      const turn = norm360(this.dirTarget - this.dir);
      const d = turn > 180 ? turn - 360 : turn;
      const maxTurn = MOCK_TURN_DPS * dt;
      this.dir = norm360(this.dir + Math.max(-maxTurn, Math.min(maxTurn, d)));
      const target = this.vTarget * (this.boosting ? 1.6 : 1);
      const maxDelta = 4000 * dt;
      this.v += Math.max(-maxDelta, Math.min(maxDelta, target - this.v));
    }
    const rad = (this.dir * Math.PI) / 180;
    this.vx = this.v * Math.sin(rad);
    this.vy = this.v * Math.cos(rad);
    this.x += (this.vx * dt) / 10;
    this.y += (this.vy * dt) / 10;
  }

  _emitStream() {
    if (!this.connected || !this.stream) return;
    const values = {
      pitch: Math.sin(Date.now() / 700) * 3, roll: Math.cos(Date.now() / 900) * 2,
      yaw: norm180(this.offset - this.dir),   // counter-clockwise positive, like the real Ollie
      odomX: this.x, odomY: this.y,
      accelOne: 1000 + Math.abs(this.vTarget - this.v) * 0.3,
      veloX: this.vx, veloY: this.vy,
    };
    const data = fieldOrder(this.stream.mask, this.stream.mask2).flatMap((f) => i16(values[f] ?? 0));
    const body = [ASYNC_DATA_STREAMING, (data.length + 1) >> 8, (data.length + 1) & 0xff, ...data];
    this._notify([0xff, 0xfe, ...body, checksum(body)]);
  }

  _notify(packet) {
    // Real notifications arrive in ≤20-byte chunks; do the same to exercise reassembly.
    setTimeout(() => {
      for (let i = 0; i < packet.length; i += 20) this._received(packet.slice(i, i + 20));
    }, 15);
  }

  _powerData() { return [0x01, 0x02, 0x01, 0x8a, 0x00, 0x0c, 0x02, 0x58]; }
}
