import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encode, checksum, Commands, ResponseParser, STREAM_CONFIG, STREAM_OFF,
  fieldOrder, parseStreamingData, ASYNC_DATA_STREAMING,
} from '../protocol.js';
import { runSteps, abortError } from '../sequence.js';
import { buildTrick, trickFinalizer, mergeTuning, TRICK_DEFAULTS } from '../tricks.js';
import { runReplay, replaySpeed, normalizeRecording, Recorder } from '../replay.js';
import { Telemetry, steerTo, updateOffset, movesInward, bearing, simplifyPath } from '../telemetry.js';
import { rampSpeed, twoThumb, tankMotors } from '../drive.js';
import { MockRobot } from '../ble.js';

const arr = (u8) => Array.from(u8);
const i16 = (v) => { const n = v & 0xffff; return [n >> 8, n & 0xff]; };
const streamPacket = (values) => {
  const data = values.flatMap(i16);
  const body = [ASYNC_DATA_STREAMING, (data.length + 1) >> 8, (data.length + 1) & 0xff, ...data];
  return [0xff, 0xfe, ...body, checksum(body)];
};

// ---------- Data streaming ----------

test('Set Data Streaming packet for N=40, M=1, MASK=0x00070000, PCNT=0, MASK2=0x0F800000', () => {
  assert.deepEqual(arr(encode(Commands.setDataStreaming(STREAM_CONFIG), 0)), [
    0xff, 0xff, 0x02, 0x11, 0x00, 0x0e,
    0x00, 0x28, 0x00, 0x01, 0x00, 0x07, 0x00, 0x00, 0x00, 0x0f, 0x80, 0x00, 0x00,
    0x1f,
  ]);
});

test('streaming off clears both masks', () => {
  const d = Commands.setDataStreaming(STREAM_OFF).data;
  assert.deepEqual(d.slice(4, 8), [0, 0, 0, 0]);
  assert.deepEqual(d.slice(9, 13), [0, 0, 0, 0]);
});

test('field order: MASK high→low, then MASK2 high→low', () => {
  assert.deepEqual(fieldOrder(STREAM_CONFIG.mask, STREAM_CONFIG.mask2),
    ['pitch', 'roll', 'yaw', 'odomX', 'odomY', 'accelOne', 'veloX', 'veloY']);
  assert.deepEqual(fieldOrder(STREAM_CONFIG.mask, 0), ['pitch', 'roll', 'yaw']);
  assert.deepEqual(fieldOrder(0x00010000 | 0x00040000), ['pitch', 'yaw']);
});

test('streaming message split across 3 chunks is reassembled and parsed (int16 signed)', () => {
  const values = [-5, 3, -170, 1234, -567, 1015, -800, 600];
  const pkt = streamPacket(values);
  assert.equal(pkt.length, 5 + 16 + 1);           // header + 8 fields × 2 + CHK
  const p = new ResponseParser();
  assert.deepEqual(p.feed(pkt.slice(0, 7)), []);
  assert.deepEqual(p.feed(pkt.slice(7, 15)), []);
  const out = p.feed(pkt.slice(15));
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'async');
  assert.equal(out[0].id, 0x03);
  assert.equal(out[0].data.length + 1, 8 * 2 + 1);  // DLEN check from the spec
  assert.deepEqual(parseStreamingData(out[0].data, STREAM_CONFIG.mask, STREAM_CONFIG.mask2), {
    pitch: -5, roll: 3, yaw: -170, odomX: 1234, odomY: -567, accelOne: 1015, veloX: -800, veloY: 600,
  });
});

test('streaming with wrong length returns null (MASK2 unsupported → fallback path)', () => {
  const maskOnly = streamPacket([1, 2, 3]);
  const [msg] = new ResponseParser().feed(maskOnly);
  assert.equal(parseStreamingData(msg.data, STREAM_CONFIG.mask, STREAM_CONFIG.mask2), null);
  assert.deepEqual(parseStreamingData(msg.data, STREAM_CONFIG.mask, 0), { pitch: 1, roll: 2, yaw: 3 });
});

test('corrupt streaming packet is dropped and counted; collision after it still parses', () => {
  const p = new ResponseParser();
  const bad = streamPacket([1, 2, 3, 4, 5, 6, 7, 8]);
  bad[bad.length - 1] ^= 0x55;
  const body = [0x07, 0x00, 0x01];
  const collision = [0xff, 0xfe, ...body, checksum(body)];
  const out = p.feed([...bad, ...collision]);
  assert.deepEqual(out, [{ kind: 'async', id: 0x07, data: [] }]);
  assert.ok(p.dropped > 0);
});

// ---------- Trick runner ----------

test('trick runner: abort mid-sequence still sends both off, stabilization on, roll 0', async () => {
  const sent = [];
  const ctrl = new AbortController();
  // A wait that only ends when aborted, so we can abort during the first step.
  const wait = (ms, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(abortError())));
  const run = runSteps(buildTrick('flip'), {
    send: (c) => sent.push(c), signal: ctrl.signal, wait, finalize: trickFinalizer('flip', 90),
  });
  assert.equal(sent.length, 1);                       // first raw-motor step sent, now waiting
  ctrl.abort();
  assert.equal(await run, false);
  const tail = sent.slice(-3);
  assert.deepEqual(tail[0], Commands.rawMotors(0, 0, 0, 0));
  assert.deepEqual(tail[1], Commands.setStabilization(true));
  assert.deepEqual(tail[2], Commands.roll(0, 90, true));
  assert.equal(sent.length, 4);                       // the reverse step never ran
});

test('trick runner completes and finalizes', async () => {
  const sent = [];
  const ok = await runSteps(buildTrick('spinRight'), {
    send: (c) => sent.push(c), wait: async () => {}, finalize: trickFinalizer('spinRight', 0),
  });
  assert.equal(ok, true);
  assert.deepEqual(sent[0], Commands.rawMotors(1, 200, 2, 200));   // left fwd, right rev
  assert.deepEqual(sent.at(-1), Commands.roll(0, 0, true));
});

test('spin left mirrors spin right; boost finalizer also stops boost', () => {
  assert.deepEqual(buildTrick('spinLeft')[0].cmd, Commands.rawMotors(2, 200, 1, 200));
  assert.deepEqual(trickFinalizer('boost', 0)[0], Commands.boost(false));
});

test('tuning merges saved values and clamps junk', () => {
  const t = mergeTuning({ spin: { power: 999, ms: 'abc' }, flip: { forwardMs: 300 } });
  assert.equal(t.spin.power, 255);
  assert.equal(t.spin.ms, TRICK_DEFAULTS.spin.ms);
  assert.equal(t.flip.forwardMs, 300);
  assert.equal(TRICK_DEFAULTS.spin.power, 200);   // defaults not mutated
});

// ---------- Replay scheduler ----------

function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms, signal) => { if (signal?.aborted) throw abortError(); t += ms; },
  };
}

test('replay fires events in order at their scheduled times', async () => {
  const clock = fakeClock();
  const fired = [];
  const events = [
    { t: 0, type: 'roll', speed: 0, heading: 0 },
    { t: 100, type: 'rgb', r: 1, g: 2, b: 3 },
    { t: 250, type: 'roll', speed: 0, heading: 90 },
  ];
  const result = await runReplay(events, { clock, onEvent: (e, { keepalive }) => { if (!keepalive) fired.push([clock.now(), e.t]); } });
  assert.equal(result, 'done');
  assert.deepEqual(fired, [[0, 0], [100, 100], [250, 250]]);
});

test('replay abort stops further events', async () => {
  const clock = fakeClock();
  const ctrl = new AbortController();
  const fired = [];
  const events = [0, 100, 250].map((t) => ({ t, type: 'roll', speed: 0, heading: 0 }));
  const result = await runReplay(events, {
    clock, signal: ctrl.signal,
    onEvent: (e) => { fired.push(e.t); if (e.t === 100) ctrl.abort(); },
  });
  assert.equal(result, 'aborted');
  assert.deepEqual(fired, [0, 100]);
});

test('replay re-sends the moving roll every 500 ms during long gaps', async () => {
  const clock = fakeClock();
  const calls = [];
  const events = [
    { t: 0, type: 'roll', speed: 100, heading: 10 },
    { t: 1200, type: 'roll', speed: 0, heading: 10 },
  ];
  await runReplay(events, { clock, keepaliveMs: 500, onEvent: (e, { keepalive }) => calls.push([clock.now(), keepalive]) });
  assert.deepEqual(calls, [[0, false], [500, true], [1000, true], [1200, false]]);
});

test('replay timing does not drift when handlers are slow', async () => {
  const clock = fakeClock();
  const at = [];
  const events = [0, 100, 200, 300].map((t) => ({ t, type: 'rgb', r: 0, g: 0, b: 0 }));
  await runReplay(events, { clock, onEvent: async () => { at.push(clock.now()); await clock.sleep(30); } });
  assert.deepEqual(at, [0, 100, 200, 300]);   // each due time is measured from the start
});

test('replay speed scaling', () => {
  assert.equal(replaySpeed(89, { recordedCap: 0.35, currentCap: 0.35 }), 89);
  assert.equal(replaySpeed(89, { recordedCap: 0.35, currentCap: 0.7 }), 178);
  assert.equal(replaySpeed(200, { recordedCap: 1, currentCap: 0.2 }), 40);
  assert.equal(replaySpeed(200, { recordedCap: 1, currentCap: 0.2, ignoreCap: true }), 200);
});

test('recorder timestamps relative to start; import validates', () => {
  const r = new Recorder();
  r.add({ type: 'roll' }, 5);         // ignored when not recording
  r.start(1000, { maxSpeed: 0.4 });
  r.add({ type: 'roll', speed: 50, heading: 0 }, 1100);
  const out = r.stop(1500);
  assert.deepEqual(out, { maxSpeed: 0.4, durationMs: 500, events: [{ t: 100, type: 'roll', speed: 50, heading: 0 }] });
  assert.throws(() => normalizeRecording({ name: 'x' }), /events/);
  const n = normalizeRecording({ events: [{ t: 50, type: 'roll', speed: 1, heading: 0 }, { t: 10, type: 'bogus' }] });
  assert.equal(n.events.length, 1);
  assert.equal(n.durationMs, 50);
});

// ---------- Telemetry & navigation ----------

test('telemetry: speed from velocity, distance sums odometer steps, ignores jumps', () => {
  const t = new Telemetry();
  t.ingest({ odomX: 0, odomY: 0, veloX: 300, veloY: 400 }, 0);
  t.ingest({ odomX: 3, odomY: 4, veloX: 0, veloY: 0 }, 100);
  t.ingest({ odomX: 6, odomY: 8, veloX: 0, veloY: 0 }, 200);
  t.ingest({ odomX: 900, odomY: 8, veloX: 0, veloY: 0 }, 300);   // reset/jump, not counted
  assert.equal(t.distanceCm, 10);
  t.ingest({ odomX: 0, odomY: 0, veloX: 300, veloY: 400 }, 400);
  assert.equal(t.speed, 50);
  assert.deepEqual(t.rel, { x: 0, y: 0 });
});

test('heading offset averages on the circle across 0/360', () => {
  let o = updateOffset(null, 350);
  o = updateOffset(o, 10, 0.5);
  assert.ok(Math.abs(o - 0) < 1e-9 || Math.abs(o - 360) < 1e-9);
});

test('steerTo points at the target, slows down, arrives', () => {
  const c = steerTo({ x: 0, y: 0 }, { x: 0, y: 200 }, { offset: 0, maxSpeed: 0.5 });
  assert.equal(c.heading, 0);
  assert.equal(c.speed, Math.round(0.5 * 255));
  const withOffset = steerTo({ x: 0, y: 0 }, { x: 100, y: 0 }, { offset: 40, maxSpeed: 0.5 });
  assert.equal(withOffset.heading, 50);                 // bearing 90 − offset 40
  const near = steerTo({ x: 0, y: 0 }, { x: 0, y: 30 }, { offset: 0, maxSpeed: 1 });
  assert.ok(near.speed < 255 * 0.6);
  assert.equal(steerTo({ x: 0, y: 0 }, { x: 5, y: 5 }, { offset: 0, maxSpeed: 1 }), null);
});

test('fence direction check and bearings', () => {
  assert.equal(bearing(1, 0), 90);
  assert.equal(movesInward({ x: 0, y: 300 }, 180), true);   // north of home, heading south
  assert.equal(movesInward({ x: 0, y: 300 }, 0), false);
});

test('path simplification keeps ~20 cm spacing and the end point', () => {
  const pts = Array.from({ length: 101 }, (_, i) => ({ x: i, y: 0 }));
  const out = simplifyPath(pts, 20);
  assert.deepEqual(out.map((p) => p.x), [0, 20, 40, 60, 80, 100]);
});

// ---------- Driving feel ----------

test('acceleration ramp limits speed-up, not slow-down', () => {
  assert.equal(rampSpeed(0, 200, 1 / 15, 2), 34);
  assert.equal(rampSpeed(150, 0, 1 / 15, 0.5), 0);
});

test('two-thumb steering and reverse', () => {
  const r = twoThumb(0, 1, 1, 0.5, 0.5, 180);
  assert.equal(r.baseHeading, 90);
  assert.deepEqual(r.cmd, { heading: 90, speed: 128 });
  assert.deepEqual(twoThumb(0, -1, 0, 0.1, 0.5).cmd, { heading: 180, speed: 128 });
  assert.equal(twoThumb(0, 0, 1, 0.1, 0.5).cmd.speed, 0);        // spin in place
});

test('tank motor mapping', () => {
  assert.deepEqual(tankMotors(1, -0.5, 0.5), { lMode: 1, lPower: 128, rMode: 2, rPower: 64 });
  assert.deepEqual(tankMotors(0.05, 0, 1), { lMode: 0, lPower: 0, rMode: 0, rPower: 0 });
});

// ---------- Mock robot end-to-end ----------

test('mock robot streams chunked telemetry that parses with the config masks', async () => {
  const mock = new MockRobot({ latencyMs: 0 });
  const packets = [];
  mock.onEvent = (e) => { if (e.type === 'response' && e.packet.kind === 'async') packets.push(e.packet); };
  await mock.connect();
  mock.send(Commands.setDataStreaming(STREAM_CONFIG));
  mock.send(Commands.roll(128, 0));
  await new Promise((r) => setTimeout(r, 450));
  mock.disconnect();
  assert.ok(packets.length >= 2, `got ${packets.length} packets`);
  const f = parseStreamingData(packets.at(-1).data, STREAM_CONFIG.mask, STREAM_CONFIG.mask2);
  assert.ok(f, 'parsed');
  assert.ok(Math.hypot(f.veloX, f.veloY) > 500, 'moving');
  assert.equal(mock.badBytes, 0);
});

test('STOP queue flush drops queued motion but keeps setup writes', async () => {
  const mock = new MockRobot({ latencyMs: 50 });
  mock.onEvent = () => {};
  await mock.connect();
  mock.send(Commands.rawMotors(1, 255, 1, 255));          // queued motion → dropped
  mock.send(Commands.rawMotors(2, 255, 2, 255));          // queued motion → dropped
  mock.send(Commands.setDataStreaming(STREAM_CONFIG));    // queued setup → kept
  mock.send(Commands.roll(100, 0, true));                 // queued motion → dropped
  const dropped = mock.clearQueue();
  const kept = mock.queue.map((i) => i.cmd.cid);
  mock.disconnect();
  assert.equal(dropped, 3);
  assert.deepEqual(kept, [0x11]);
});
