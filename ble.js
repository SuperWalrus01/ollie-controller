// Robot links: OllieBLE (Web Bluetooth, works in Bluefy / Chrome) and MockRobot (demo, no hardware).
// Both emit events via `onEvent({type, ...})`:
//   state     {state: 'idle'|'connecting'|'handshaking'|'connected'|'reconnecting', name}
//   response  {packet}        parsed packet from ResponseParser
//   lost      {reason}        connection dropped without the user asking
//   log       {message}

import { encode, checksum, ResponseParser, Commands, hex, ASYNC_COLLISION } from './protocol.js';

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

class BaseLink {
  constructor() {
    this.onEvent = () => {};
    this.seq = 0;
    this.name = null;
    this.connected = false;
  }
  emit(type, detail = {}) { this.onEvent({ type, ...detail }); }
  log(message) { this.emit('log', { message }); }
  setState(state) { this.emit('state', { state, name: this.name }); }
  nextSeq() { const s = this.seq; this.seq = (this.seq + 1) & 0xff; return s; }
}

export class OllieBLE extends BaseLink {
  static get supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }

  constructor() {
    super();
    this.device = null;
    this.chars = {};
    this.parser = new ResponseParser();
    this.chain = Promise.resolve();
    this.driveSlot = null;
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
    if (this.device?.gatt.connected) this.device.gatt.disconnect();
    this.setState('idle');
  }

  /** Encode and queue a command. Returns the sequence number. */
  send(cmd) {
    const seq = this.nextSeq();
    if (!this.connected) return seq;
    const bytes = encode(cmd, seq);
    if (isRoll(cmd) && cmd.wantsResponse === false) {
      // Latest-wins: if a drive packet is still waiting in the queue, just replace its bytes.
      if (this.driveSlot) { this.driveSlot.bytes = bytes; return seq; }
      const slot = { bytes };
      this.driveSlot = slot;
      this._enqueue(async () => {
        if (this.driveSlot === slot) this.driveSlot = null;
        await this._write(slot.bytes, false);
      });
    } else {
      this._enqueue(() => this._write(bytes, true));
    }
    return seq;
  }

  // --- internals ---

  _enqueue(fn) {
    // Web Bluetooth allows only one GATT operation at a time, so serialise every write.
    this.chain = this.chain.then(fn).catch((err) => this.log(`Write failed: ${err.message}`));
  }

  async _write(bytes, withResponse) {
    const ch = this.chars[UUID.commands];
    if (!ch || !this.connected) return;
    if (!withResponse && ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) {
      await ch.writeValueWithoutResponse(bytes);
    } else if (ch.writeValueWithResponse) {
      await ch.writeValueWithResponse(bytes);
    } else {
      await ch.writeValue(bytes);
    }
    this.log(`→ ${hex(bytes)}`);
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
    this.chain = Promise.resolve();
    this.driveSlot = null;
    this.reconnectAttempt = 0;
    this.connected = true;
    this.send(Commands.stopOnDisconnect());
    this.log('Handshake complete');
    this.setState('connected');
  }

  _onNotify(event) {
    const v = event.target.value;
    const bytes = Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    this.log(`← ${hex(bytes)}`);
    for (const packet of this.parser.feed(bytes)) this.emit('response', { packet });
  }

  _onDisconnect() {
    const wasConnected = this.connected;
    this.connected = false;
    this.chars = {};
    this.driveSlot = null;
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

/** Fake robot for trying the UI without hardware. Logs packets and answers power-state. */
export class MockRobot extends BaseLink {
  static get supported() { return true; }
  constructor() { super(); this.parser = new ResponseParser(); this.canReconnect = false; }

  async connect() {
    this.name = '2B-MOCK';
    this.setState('connecting');
    await sleep(400);
    this.setState('handshaking');
    for (const step of ['anti-DoS ← 30 31 31 69 33', 'TX power ← 07', 'wake ← 01', 'subscribed to responses']) {
      this.log(`[mock] Handshake: ${step}`);
      await sleep(120);
    }
    this.connected = true;
    this.canReconnect = true;
    this.send(Commands.stopOnDisconnect());
    this.setState('connected');
  }

  reconnect() { return this.connect(); }

  disconnect() {
    this.connected = false;
    this.log('[mock] disconnected');
    this.setState('idle');
  }

  send(cmd) {
    const seq = this.nextSeq();
    const bytes = encode(cmd, seq);
    if (!this.connected) return seq;
    this.log(`→ ${hex(bytes)}`);
    if (cmd.wantsResponse === false) return seq;
    const data = cmd.did === 0x00 && cmd.cid === 0x20 ? [0x01, 0x02, 0x01, 0x8a, 0x00, 0x0c, 0x02, 0x58] : [];
    const body = [0x00, seq, data.length + 1, ...data];
    const reply = [0xff, 0xff, ...body, checksum(body)];
    setTimeout(() => {
      // Deliver in two chunks to exercise reassembly.
      const mid = reply.length >> 1;
      for (const chunk of [reply.slice(0, mid), reply.slice(mid)]) {
        this.log(`← ${hex(chunk)}`);
        for (const packet of this.parser.feed(chunk)) this.emit('response', { packet });
      }
    }, 30);
    return seq;
  }

  simulateCollision() {
    const body = [ASYNC_COLLISION, 0x00, 0x01];
    for (const packet of this.parser.feed([0xff, 0xfe, ...body, checksum(body)])) this.emit('response', { packet });
  }

  simulateDrop() {
    this.connected = false;
    this.emit('lost', { reason: 'simulated drop' });
    this.setState('idle');
  }
}
