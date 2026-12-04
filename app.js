import {
  Commands, JoystickMath, parsePowerState, ASYNC_COLLISION, ASYNC_DATA_STREAMING,
  STREAM_CONFIG, STREAM_OFF, fieldOrder, parseStreamingData,
} from './protocol.js';
import { OllieBLE, MockRobot } from './ble.js';
import { store } from './storage.js';
import { sleep, runSteps, abortError } from './sequence.js';
import { TRICKS, TUNE_SCHEMA, mergeTuning, buildTrick, trickFinalizer } from './tricks.js';
import { Recorder, runReplay, replaySpeed, normalizeRecording } from './replay.js';
import { Telemetry, steerTo, updateOffset, bearing, movesInward, simplifyPath, angleDiff, norm360, circularMean, OFFSET_SETTLE_MS, OFFSET_STRAIGHT_DEG } from './telemetry.js';
import { DRIVE_MODES, rampSpeed, twoThumb, tankMotors } from './drive.js';
import { drawSparkline, drawMinimap, drawRoutePreview } from './draw.js';
import { toRoute, placeRoute, routeLength, normalizeRoute } from './routes.js';

const $ = (id) => document.getElementById(id);
const capture = (el, id) => { try { el.setPointerCapture(id); } catch { /* synthetic or already-released pointer */ } };
const params = new URLSearchParams(location.search);
const isMock = params.has('mock');
const link = isMock ? new MockRobot({ noMask2: params.has('nomask2') }) : new OllieBLE();
const keysDown = new Set();  // KeyboardEvent.code of held WASD / arrow keys
const CAL_SAMPLES = 5;     // velocity samples (10 Hz) averaged for the heading calibration

const DRIVE_HZ = 15;
const KEEPALIVE_MS = 500;
const BATTERY_POLL_MS = 30_000;
const SETTINGS_KEY = 'ollie.settings';
const RECORDINGS_KEY = 'ollie.recordings';
const ROUTES_KEY = 'ollie.routes';

const clampNum = (v, lo, hi, dflt) => (Number.isFinite(Number(v)) && v !== null ? Math.min(hi, Math.max(lo, Number(v))) : dflt);
const saved = store.get(SETTINGS_KEY, {}) || {};

const s = {
  linkState: 'idle',
  name: null,
  mode: DRIVE_MODES[saved.mode] ? saved.mode : 'normal',
  maxSpeed: clampNum(saved.maxSpeed, 0.1, 1, 0.35),
  color: /^#[0-9a-f]{6}$/i.test(saved.color ?? '') ? saved.color : '#00ff00',
  layout: ['joystick', 'thumbs', 'tank'].includes(saved.layout) ? saved.layout : 'joystick',
  tuning: mergeTuning(saved.tuning),
  loopReplay: !!saved.loopReplay,
  ignoreCap: !!saved.ignoreCap,
  loopRoute: !!saved.loopRoute,
  teach: null,           // {pts} while teaching a route by driving
  fence: { on: false, radiusM: clampNum(saved.fenceRadiusM, 1, 10, 3), tripped: false },

  target: null,          // {heading, speed} or null = stopped
  lastSent: null,
  lastSentAt: 0,
  lastHeading: 0,
  headingSince: 0,       // when the current roll heading started (for heading calibration)
  headingAnchor: 0,      // the heading at headingSince; drifting > OFFSET_STRAIGHT_DEG from it restarts the clock
  calSamples: null,      // offset samples while calibrating, else null
  curSpeed: 0,           // last speed sent (for the acceleration ramp)
  lastTick: 0,
  pendingColor: null,
  pendingPowerSeq: null,
  battery: null,
  aiming: false,
  aimHeading: 0,
  boosting: false,
  tilt: false,
  tiltHeld: false,
  cruise: false,
  thumbs: { throttle: 0, steer: 0, heading: 0, active: false },
  kbd: false,            // a WASD / arrow key is held (keyboard drives like the two-thumb layout)
  kbdReversing: false,   // S held: both wheels run backwards on raw motors instead of turning round
  tank: { l: 0, r: 0 },
  lastTank: null,
  rawActive: false,      // robot is on raw motors (stabilization off)
  collisions: 0,

  seq: null,             // running sequence {kind, label, ctrl, usesLoop}
  seqProgress: null,

  loop: null,
  batteryTimer: null,
  lostReason: null,
  wakeLock: null,

  telemetryOpen: false,
  telDirty: true,
  streaming: { on: false, mask: 0, mask2: 0, fallback: false },
  offset: null,          // odometer direction = roll heading + offset
  path: [],
  draft: null,
  drawing: false,
  mapView: null,
};

const tel = new Telemetry();
// Handle for debugging from the browser console (e.g. logging a drive test).
window.ollieDebug = { s, tel, send: (cmd) => link.send(cmd), Commands, sendDrive: (c) => sendDrive(c) };
const rec = new Recorder();
const connected = () => s.linkState === 'connected';
const vibrate = (p) => { try { navigator.vibrate?.(p); } catch { /* not supported */ } };

function saveSettings() {
  store.set(SETTINGS_KEY, {
    mode: s.mode, maxSpeed: s.maxSpeed, color: s.color, layout: s.layout, tuning: s.tuning,
    loopReplay: s.loopReplay, ignoreCap: s.ignoreCap, fenceRadiusM: s.fence.radiusM, loopRoute: s.loopRoute,
  });
}

// ---------- Link events ----------

link.onEvent = (e) => {
  switch (e.type) {
    case 'state': {
      const was = connected();
      s.linkState = e.state;
      s.name = e.name;
      if (!was && connected()) onConnected();
      if (was && !connected()) onDisconnected();
      render();
      break;
    }
    case 'lost':
      s.lostReason = e.reason;
      log(`Lost connection: ${e.reason}`);
      render();
      break;
    case 'response': handleResponse(e.packet); break;
    case 'log': log(e.message); break;
  }
};

function onConnected() {
  s.lostReason = null;
  s.lastSent = null;
  s.target = null;
  s.curSpeed = 0;
  s.offset = null;
  s.rawActive = false;
  s.lastTank = null;
  s.streaming = { on: false, mask: 0, mask2: 0, fallback: false };
  tel.reset();
  const [r, g, b] = hexToRgb(s.color);
  link.send(Commands.setRGB(r, g, b));
  link.send(Commands.collisionDetection());
  clearInterval(s.loop);
  s.lastTick = 0;
  s.loop = setInterval(tick, 1000 / DRIVE_HZ);
  clearInterval(s.batteryTimer);
  s.batteryTimer = setInterval(refreshBattery, BATTERY_POLL_MS);
  refreshBattery();
  requestWakeLock();
  vibrate(30);
}

function onDisconnected() {
  clearInterval(s.loop);
  clearInterval(s.batteryTimer);
  s.loop = null;
  abortSequence();
  s.target = null;
  s.aiming = false;
  s.boosting = false;
  s.tiltHeld = false;
  s.cruise = false;
  s.rawActive = false;
  s.streaming.on = false;
  if (s.teach) { s.teach = null; log('Teaching cancelled: disconnected'); }
  releaseInputs();
  releaseWakeLock();
}

function handleResponse(p) {
  if (p.kind === 'reply') {
    if (p.mrsp !== 0) log(`Command seq ${p.seq} failed: MRSP 0x${p.mrsp.toString(16)}`);
    if (p.seq === s.pendingPowerSeq) {
      s.pendingPowerSeq = null;
      const b = parsePowerState(p.data);
      if (b) { s.battery = b; s.telDirty = true; log(`Battery ${b.voltage.toFixed(2)} V (${b.percent}%, ${b.state})`); render(); }
    }
  } else if (p.id === ASYNC_DATA_STREAMING) {
    handleStream(p.data);
  } else if (p.id === ASYNC_COLLISION) {
    s.collisions++;
    vibrate(80);
    log('Collision!');
    render();
  }
}

// ---------- Data streaming / telemetry ----------

function streamingWanted() {
  return connected() && (s.telemetryOpen || s.fence.on || s.seq?.kind === 'nav');
}

function updateStreaming() {
  const want = streamingWanted();
  if (want && !s.streaming.on) {
    const mask2 = s.streaming.fallback ? 0 : STREAM_CONFIG.mask2;
    link.send(Commands.setDataStreaming({ ...STREAM_CONFIG, mask2 }));
    s.streaming = { ...s.streaming, on: true, mask: STREAM_CONFIG.mask, mask2 };
    log(`Streaming on: 10 Hz, MASK 0x${STREAM_CONFIG.mask.toString(16)}, MASK2 0x${mask2.toString(16)}`);
  } else if (!want && s.streaming.on) {
    if (connected()) link.send(Commands.setDataStreaming(STREAM_OFF));
    s.streaming.on = false;
    log('Streaming off');
  }
}

function handleStream(data) {
  if (!s.streaming.on) return;
  const { mask, mask2 } = s.streaming;
  let f = parseStreamingData(data, mask, mask2);
  if (!f) {
    const expected = fieldOrder(mask, mask2).length * 2 + 1;
    if (mask2 && parseStreamingData(data, mask, 0)) {
      log(`⚠ Streaming DLEN ${data.length + 1}, expected ${expected}: this firmware seems to ignore MASK2 (odometer/velocity). Falling back to MASK only.`);
      s.streaming.fallback = true;
      s.streaming.mask2 = 0;
      link.send(Commands.setDataStreaming({ ...STREAM_CONFIG, mask2: 0 }));
      f = parseStreamingData(data, mask, 0);
      render();
    } else {
      tel.badPackets++;
      log(`⚠ Streaming DLEN ${data.length + 1}, expected ${expected} — packet dropped`);
      return;
    }
  }
  const now = performance.now();
  const hadNav = tel.hasOdom && tel.hasVelocity;
  tel.ingest(f, now);
  if (!hadNav && tel.hasOdom && tel.hasVelocity) render();   // enable navigation buttons once data arrives
  if (s.teach && tel.rel) {
    const last = s.teach.pts.at(-1);
    if (!last || Math.hypot(tel.rel.x - last.x, tel.rel.y - last.y) >= 3) s.teach.pts.push({ ...tel.rel });
  }
  estimateOffset(f, now);
  fenceWatch();
  s.telDirty = true;
}

/**
 * Learn how roll headings map onto the odometer frame from the velocity while driving straight.
 * Ollie turns gradually, so velocity lags the commanded heading while it turns. Learning from those
 * samples during navigation feeds back into the steering and makes Ollie circle, so while a
 * navigation sequence runs the offset is frozen (except during its own calibration drive).
 */
function estimateOffset(f, now) {
  if (!('veloX' in f) || s.rawActive || !s.lastSent || s.lastSent.speed < 20) return;
  if (now - s.headingSince < OFFSET_SETTLE_MS || tel.speed < 15) return;
  const sample = bearing(f.veloX, f.veloY) - s.lastSent.heading;
  if (s.calSamples) { s.calSamples.push(norm360(sample)); return; }
  if (s.seq?.kind === 'nav') return;
  s.offset = updateOffset(s.offset, sample);
}

// ---------- Fence ----------

const fenceCm = () => s.fence.radiusM * 100;

function outsideFence() {
  const rel = tel.rel;
  return !!(s.fence.on && rel && Math.hypot(rel.x, rel.y) >= fenceCm());
}

/** Outside the fence, only commands that head back toward home are allowed. */
function applyFence(cmd) {
  if (cmd.speed === 0 || !outsideFence()) return cmd;
  if (s.offset != null && movesInward(tel.rel, cmd.heading + s.offset)) return cmd;
  return { ...cmd, speed: 0 };
}

function fenceWatch() {
  const out = outsideFence();
  if (out && !s.fence.tripped) {
    s.fence.tripped = true;
    s.cruise = false;
    log('Fence: reached the edge — stopped');
    vibrate([60, 40, 60]);
    if (s.seq && s.seq.kind !== 'nav') abortSequence();
    if (s.rawActive) stopRawMotors();
    if (s.lastSent?.speed > 0) sendDrive({ heading: s.lastHeading, speed: 0 });
    render();
  } else if (out && s.lastSent?.speed > 0 && applyFence(s.lastSent).speed === 0) {
    sendDrive({ heading: s.lastHeading, speed: 0 });
  } else if (!out && s.fence.tripped) {
    s.fence.tripped = false;
    render();
  }
}

// ---------- Drive loop ----------

function tick() {
  const now = performance.now();
  const dt = s.lastTick ? Math.min(0.2, (now - s.lastTick) / 1000) : 1 / DRIVE_HZ;
  s.lastTick = now;
  if (!connected()) return;

  if (s.pendingColor) {
    const [r, g, b] = hexToRgb(s.pendingColor);
    s.pendingColor = null;
    link.send(Commands.setRGB(r, g, b));
    rec.add({ type: 'rgb', r, g, b }, now);
  }

  if (s.seq && !s.seq.usesLoop) return;               // tricks & replays drive the motors themselves
  if (s.kbdReversing) { if (s.seq || s.aiming || s.tilt) endKbdReverse(); else { tankTick(now); return; } }
  if (s.layout === 'tank' && !s.kbd && !s.seq && !s.aiming && !s.tilt) { tankTick(now); return; }

  let desired = s.target;
  if (!s.seq && !s.aiming && !s.tilt && (s.layout === 'thumbs' || s.kbd) && s.thumbs.active) {
    const r = twoThumb(s.thumbs.heading, s.thumbs.throttle, s.thumbs.steer, dt, s.maxSpeed);
    s.thumbs.heading = r.baseHeading;
    desired = r.cmd;
  }
  desired = desired ?? { heading: s.lastHeading, speed: 0 };
  const speed = s.aiming ? 0 : rampSpeed(s.curSpeed, desired.speed, dt, DRIVE_MODES[s.mode].accel);
  const cmd = { heading: desired.heading, speed };
  const changed = !s.lastSent || cmd.heading !== s.lastSent.heading || cmd.speed !== s.lastSent.speed;
  const stale = now - s.lastSentAt >= KEEPALIVE_MS;
  if (changed || (cmd.speed > 0 && stale)) sendDrive(cmd);
}

/** Every Roll the app sends goes through here (so it can be recorded and fenced). */
function sendDrive(cmd, { record = true } = {}) {
  if (!connected()) return;
  const now = performance.now();
  if (!Number.isFinite(cmd.speed) || !Number.isFinite(cmd.heading)) {
    log(`⚠ Ignored invalid drive command (speed ${cmd.speed}, heading ${cmd.heading})`);
    return;
  }
  const c = applyFence(cmd);
  link.send(Commands.roll(c.speed, c.heading));
  // Compare with the heading the straight stretch started at, not the last tick: a slow steady turn
  // (1–2° per tick while steering) must not count as driving straight.
  if (!s.lastSent || s.lastSent.speed === 0 || Math.abs(angleDiff(c.heading, s.headingAnchor)) > OFFSET_STRAIGHT_DEG) {
    s.headingSince = now;
    s.headingAnchor = c.heading;
  }
  s.lastSent = { heading: c.heading, speed: c.speed };
  s.lastSentAt = now;
  s.lastHeading = c.heading;
  s.curSpeed = c.speed;
  if (record) rec.add({ type: 'roll', speed: c.speed, heading: c.heading }, now);
}

function sendRaw(m, { record = true } = {}) {
  link.send({ ...Commands.rawMotors(m.lMode, m.lPower, m.rMode, m.rPower), wantsResponse: false }, { slot: 'drive' });
  const moving = m.lPower > 0 || m.rPower > 0;
  if (record) rec.add({ type: 'raw', ...m }, performance.now());
  s.lastSentAt = performance.now();
  if (moving) { s.rawActive = true; return; }
  // Back to normal: stabilization on and an explicit Roll 0 so it doesn't resume an old roll.
  link.send(Commands.setStabilization(true));
  link.send(Commands.roll(0, s.lastHeading, true));
  s.rawActive = false;
  s.lastSent = { heading: s.lastHeading, speed: 0 };
  s.curSpeed = 0;
}

function stopRawMotors() {
  sendRaw({ lMode: 0, lPower: 0, rMode: 0, rPower: 0 });
  s.lastTank = null;
}

function tankTick(now, force = false) {
  let m = tankMotors(s.tank.l, s.tank.r, s.maxSpeed);
  if (s.fence.tripped && outsideFence()) m = { lMode: 0, lPower: 0, rMode: 0, rPower: 0 };  // use joystick / Return home to get back
  const moving = m.lPower > 0 || m.rPower > 0;
  const key = `${m.lMode},${m.lPower},${m.rMode},${m.rPower}`;
  const changed = key !== s.lastTank;
  if (!force && !changed && !(moving && now - s.lastSentAt >= KEEPALIVE_MS)) return;
  s.lastTank = key;
  if (!moving && !s.rawActive) return;
  sendRaw(m);
}

function setJoystick(x, y) {
  if (s.aiming || s.seq) return;
  s.target = JoystickMath.drive(x, y, s.maxSpeed);
}

/** Finger lifted: stop now, bypassing the rate limiter (unless cruise is holding speed). */
function releaseJoystick() {
  if (s.cruise && s.target?.speed > 0) { log('Cruise: holding speed — tap STOP or Cruise to stop'); render(); return; }
  s.target = null;
  sendDrive({ heading: s.lastHeading, speed: 0 });
}

/** STOP always wins: cancels any trick/replay/navigation, flushes queued writes, Roll 0, stabilization on. */
function emergencyStop() {
  abortSequence();
  link.clearQueue();
  s.cruise = false;
  s.tiltHeld = false;
  s.target = null;
  releaseInputs();
  if (s.boosting) { s.boosting = false; link.send(Commands.boost(false)); }
  sendDrive({ heading: s.lastHeading, speed: 0 });
  if (s.rawActive) { link.send(Commands.rawMotors(0, 0, 0, 0)); s.rawActive = false; s.lastTank = null; }
  link.send(Commands.setStabilization(true));
  vibrate(40);
  render();
}

function setBoost(on) {
  if (s.boosting === on || s.seq) return;
  s.boosting = on;
  link.send(Commands.boost(on));
  render();
}

// ---------- Sequences (tricks, replays, scripts, navigation) ----------

/** Only one sequence at a time. STOP / hide / disconnect abort it through its AbortController. */
async function runSequence(kind, label, fn, { usesLoop = false } = {}) {
  if (s.seq || !connected() || s.aiming) return 'busy';
  const ctrl = new AbortController();
  s.seq = { kind, label, ctrl, usesLoop };
  s.seqProgress = null;
  s.target = null;
  s.cruise = false;
  releaseInputs();
  log(`${label}: start`);
  render();
  let result = 'done';
  try {
    await fn(ctrl.signal);
    if (ctrl.signal.aborted) result = 'aborted';
  } catch (err) {
    if (err.name === 'AbortError') result = 'aborted';
    else { result = 'failed'; log(`${label} failed: ${err.message}`); }
  } finally {
    if (s.seq?.ctrl === ctrl) s.seq = null;
    s.target = null;
    s.seqProgress = null;
    if (s.rawActive) stopRawMotors();
    if (connected()) sendDrive({ heading: s.lastHeading, speed: 0 }, { record: kind !== 'replay' });
    log(`${label}: ${result}`);
    render();
  }
  return result;
}

function abortSequence() {
  if (!s.seq) return;
  s.seq.ctrl.abort();
  s.seq = null;   // free the joystick immediately; the runner's finally still sends its cleanup
}

async function playTrick(id, signal) {
  const done = await runSteps(buildTrick(id, s.tuning), {
    send: (c) => {
      link.send(c);
      if (c.did === 0x02 && c.cid === 0x33) s.rawActive = c.data[0] !== 0 || c.data[2] !== 0;
    },
    signal,
    finalize: trickFinalizer(id, s.lastHeading),
  });
  s.rawActive = false;
  s.lastSent = { heading: s.lastHeading, speed: 0 };
  s.curSpeed = 0;
  return done;
}

function triggerTrick(id) {
  if (s.seq || !connected()) return;
  const trick = TRICKS.find((t) => t.id === id);
  rec.add({ type: 'trick', name: id }, performance.now());
  runSequence('trick', trick.label.replace(/^\S+\s/, ''), (signal) => playTrick(id, signal));
}

function runScript(name) {
  const speed = Math.round(s.maxSpeed * 255);
  runSequence('script', `Script: ${name}`, async (signal) => {
    const leg = async (heading, ms, spd = speed) => {
      s.target = { heading: ((heading % 360) + 360) % 360, speed: spd };
      await sleep(ms, signal);
    };
    if (name === 'square') for (const h of [0, 90, 180, 270]) await leg(h, 1200);
    if (name === 'eight') {
      for (let i = 0; i < 36; i++) await leg(i * 10, 110);
      for (let i = 0; i < 36; i++) await leg(-i * 10, 110);
    }
    if (name === 'spin') for (let i = 0; i < 24; i++) await leg(i * 15, 60, 0);
  }, { usesLoop: true });
}

// ---------- Navigation (return home, follow path) ----------

async function ensureCalibrated(signal) {
  if (!tel.hasOdom || !tel.hasVelocity) throw new Error('no odometer/velocity data from the robot');
  if (s.offset != null) return;
  log('Calibrating heading: short drive forward…');
  s.calSamples = [];
  try {
    s.target = { heading: s.lastHeading, speed: Math.round(Math.min(s.maxSpeed, 0.3) * 255) };
    const t0 = performance.now();
    while (s.calSamples.length < CAL_SAMPLES && performance.now() - t0 < 3500) await sleep(100, signal);
    s.target = { heading: s.lastHeading, speed: 0 };
    await sleep(400, signal);
    if (s.calSamples.length < 3) throw new Error('could not measure heading (did Ollie move? is something in the way?)');
    s.offset = circularMean(s.calSamples);
    const spread = Math.max(...s.calSamples.map((a) => Math.abs(angleDiff(a, s.offset))));
    log(`Heading offset ≈ ${Math.round(s.offset)}° (${s.calSamples.length} samples, ±${Math.round(spread)}°)`);
  } finally {
    s.calSamples = null;
  }
}

async function goTo(target, signal, { arriveCm = 15, timeoutMs = 20_000 } = {}) {
  const t0 = performance.now();
  for (;;) {
    const rel = tel.rel;
    const cmd = rel && steerTo(rel, target, { offset: s.offset, maxSpeed: Math.min(s.maxSpeed, 0.6), arriveCm });
    if (rel && !cmd) { s.target = { heading: s.lastHeading, speed: 0 }; return; }
    if (cmd) s.target = cmd;
    if (performance.now() - t0 > timeoutMs) throw new Error('timed out — is something in the way?');
    await sleep(100, signal);
  }
}

function returnHome() {
  runSequence('nav', 'Return home', async (signal) => {
    await ensureCalibrated(signal);
    await goTo({ x: 0, y: 0 }, signal, { arriveCm: 12 });
    s.seqProgress = 1;
  }, { usesLoop: true });
}

async function followPoints(pts, signal) {
  for (let i = 0; i < pts.length; i++) {
    s.seqProgress = i / pts.length;
    await goTo(pts[i], signal);
  }
  s.seqProgress = 1;
}

function runPath() {
  const pts = [...s.path];
  if (!pts.length) return;
  runSequence('nav', 'Follow path', async (signal) => {
    await ensureCalibrated(signal);
    await followPoints(pts, signal);
  }, { usesLoop: true });
}

// ---------- Teach by driving + route library ----------

const navReady = () => connected() && tel.hasOdom && tel.hasVelocity && !s.streaming.fallback;

function startTeach() {
  if (!navReady() || s.seq || s.teach) return;
  s.teach = { pts: tel.rel ? [{ ...tel.rel }] : [] };
  log('Teaching: drive the route, then tap Save route');
  render();
}

function cancelTeach() {
  if (!s.teach) return;
  s.teach = null;
  log('Teaching cancelled');
  render();
}

async function finishTeach() {
  const t = s.teach;
  if (!t) return;
  s.teach = null;
  render();
  await saveRoute(t.pts, 'taught');
}

/** Convert odometer points to an aim-frame route and save it to the library. */
async function saveRoute(odomPts, source) {
  if (s.offset == null) {
    await ask({ title: "Can't save yet", msg: "Ollie's heading isn't calibrated. Drive straight for a second or two, then try again.", okLabel: 'OK' });
    return;
  }
  const points = toRoute(odomPts, s.offset);
  if (!points) { await ask({ title: 'Route too short', msg: 'Drive at least ~20 cm.', okLabel: 'OK' }); return; }
  const lenM = (routeLength(points) / 100).toFixed(1);
  const name = await ask({
    title: 'Save route',
    msg: `${lenM} m · ${points.length} waypoints`,
    value: `${source === 'drawn' ? 'Drawn' : 'Route'} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
    okLabel: 'Save',
  });
  if (name == null) { log('Route discarded'); return; }
  const list = loadRoutes();
  list.unshift({ name: name.trim() || 'Untitled route', createdAt: new Date().toISOString(), source, points });
  saveRoutes(list);
  log(`Saved route "${list[0].name}" (${lenM} m)`);
}

function loadRoutes() {
  const list = store.get(ROUTES_KEY, []);
  return Array.isArray(list) ? list.filter((r) => r && Array.isArray(r.points) && r.points.length >= 2) : [];
}

function saveRoutes(list) {
  if (!store.set(ROUTES_KEY, list)) log('⚠ Could not save routes — storage unavailable. Export them to keep them.');
  renderRoutes();
}

function runRoute(r) {
  $('routes').close();
  runSequence('nav', `Route: ${r.name}`, async (signal) => {
    await ensureCalibrated(signal);
    do {
      const pts = placeRoute(r.points, s.offset, tel.rel).slice(1);   // start where Ollie is now
      s.path = pts;
      render();
      await followPoints(pts, signal);
    } while (s.loopRoute && !signal.aborted);
  }, { usesLoop: true });
}

function renderRoutes() {
  const list = loadRoutes();
  const box = $('route-list');
  box.textContent = '';
  if (!list.length) {
    box.innerHTML = '<p class="small muted">No routes yet. Tap <b>🎓 Teach route</b>, drive a route, then save it. You can also save a drawn path.</p>';
    return;
  }
  list.forEach((r, i) => {
    const item = document.createElement('div');
    item.className = 'rec-item route-item';
    const canvas = document.createElement('canvas');
    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('strong');
    title.textContent = r.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${(routeLength(r.points) / 100).toFixed(1)} m · ${r.source === 'drawn' ? 'drawn' : 'taught'} · ${new Date(r.createdAt).toLocaleDateString()}`;
    const actions = document.createElement('div');
    actions.className = 'actions';
    for (const [act, label] of [['run', '▶'], ['rename', '✎'], ['export', '⤓'], ['copy', '⧉'], ['delete', '🗑']]) {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = label;
      b.dataset.act = act;
      b.dataset.i = i;
      b.setAttribute('aria-label', `${act} ${r.name}`);
      if (act === 'run') b.disabled = !navReady() || !!s.seq || !!s.teach;
      actions.append(b);
    }
    info.append(title, meta, actions);
    item.append(canvas, info);
    box.append(item);
    requestAnimationFrame(() => drawRoutePreview(canvas, r.points));
  });
}

async function routeAction(act, i) {
  const list = loadRoutes();
  const r = list[i];
  if (!r) return;
  if (act === 'run') runRoute(r);
  if (act === 'rename') {
    const name = await ask({ title: 'Rename route', value: r.name, okLabel: 'Rename' });
    if (name != null && name.trim()) { r.name = name.trim(); saveRoutes(list); }
  }
  if (act === 'delete') {
    if (await ask({ title: `Delete "${r.name}"?`, msg: 'This cannot be undone.', okLabel: 'Delete' })) {
      list.splice(i, 1);
      saveRoutes(list);
    }
  }
  if (act === 'export') exportJSON(r, r.name);
  if (act === 'copy') copyJSON(r, r.name, $('route-import-text'));
}

function importRoute() {
  const text = $('route-import-text').value.trim();
  if (!text) return;
  try {
    const r = normalizeRoute(JSON.parse(text));
    const list = loadRoutes();
    list.unshift(r);
    saveRoutes(list);
    $('route-import-text').value = '';
    log(`Imported route "${r.name}"`);
  } catch (err) {
    log(`Route import failed: ${err.message}`);
    ask({ title: 'Import failed', msg: err.message, okLabel: 'OK' });
  }
}

// ---------- Export / copy helpers (recordings + routes) ----------

function exportJSON(obj, name) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name.replace(/[^\w-]+/g, '_') || 'ollie'}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  log(`Exported "${name}" (if nothing downloaded in Bluefy, use ⧉ copy instead)`);
}

async function copyJSON(obj, name, fallbackBox) {
  const json = JSON.stringify(obj);
  try {
    await navigator.clipboard.writeText(json);
    log(`Copied "${name}" to the clipboard`);
  } catch {
    fallbackBox.value = json;
    fallbackBox.closest('details').open = true;
    fallbackBox.select();
    log('Clipboard blocked — JSON put in the import box; select and copy it');
  }
}

// ---------- Record & replay ----------

const fmtDur = (ms) => { const t = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };

function loadRecordings() {
  const list = store.get(RECORDINGS_KEY, []);
  return Array.isArray(list) ? list.filter((r) => r && Array.isArray(r.events)) : [];
}

function saveRecordings(list) {
  if (!store.set(RECORDINGS_KEY, list)) log('⚠ Could not save recordings — storage unavailable. Export them to keep them.');
  renderRecordings();
}

async function toggleRecording() {
  const now = performance.now();
  if (!rec.active) {
    rec.start(now, { maxSpeed: s.maxSpeed });
    const [r, g, b] = hexToRgb(s.color);
    rec.add({ type: 'rgb', r, g, b }, now);
    log('Recording started');
    render();
    return;
  }
  const r = rec.stop(now);
  render();
  if (!r.events.some((e) => e.type !== 'rgb')) { log('Recording had no moves — discarded'); return; }
  const name = await ask({
    title: 'Save recording',
    msg: `${fmtDur(r.durationMs)} · ${r.events.length} events`,
    value: `Run ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
    okLabel: 'Save',
  });
  if (name == null) { log('Recording discarded'); return; }
  const list = loadRecordings();
  list.unshift({ name: name.trim() || 'Untitled', createdAt: new Date().toISOString(), ...r });
  saveRecordings(list);
  log(`Saved recording "${list[0].name}"`);
}

function playRecording(r) {
  $('recordings').close();
  const recordedCap = r.maxSpeed;
  const capOpts = () => ({ recordedCap, currentCap: s.maxSpeed, ignoreCap: s.ignoreCap });
  runSequence('replay', `Replay: ${r.name}`, async (signal) => {
    do {
      const result = await runReplay(r.events, {
        signal,
        durationMs: r.durationMs,
        keepaliveMs: KEEPALIVE_MS,
        onProgress: (p) => { s.seqProgress = p; },
        onEvent: async (e) => {
          if (e.type === 'roll') sendDrive({ heading: e.heading, speed: replaySpeed(e.speed, capOpts()) }, { record: false });
          else if (e.type === 'rgb') link.send(Commands.setRGB(e.r, e.g, e.b));
          else if (e.type === 'trick' && TRICKS.some((t) => t.id === e.name)) await playTrick(e.name, signal);
          else if (e.type === 'raw') {
            const o = capOpts();
            sendRaw({ ...e, lPower: replaySpeed(e.lPower, o), rPower: replaySpeed(e.rPower, o) }, { record: false });
          }
        },
      });
      if (result === 'aborted') throw abortError();
      if (s.rawActive) stopRawMotors();
      sendDrive({ heading: s.lastHeading, speed: 0 }, { record: false });
    } while (s.loopReplay && !signal.aborted);
  });
}

function renderRecordings() {
  const list = loadRecordings();
  const box = $('rec-list');
  box.textContent = '';
  if (!list.length) {
    box.innerHTML = '<p class="small muted">No recordings yet. Tap <b>Record</b>, drive, then tap it again to save.</p>';
    return;
  }
  list.forEach((r, i) => {
    const item = document.createElement('div');
    item.className = 'rec-item';
    const title = document.createElement('strong');
    title.textContent = r.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${fmtDur(r.durationMs)} · ${r.events.length} events · ${new Date(r.createdAt).toLocaleDateString()}`;
    const actions = document.createElement('div');
    actions.className = 'actions';
    for (const [act, label] of [['play', '▶'], ['rename', '✎'], ['export', '⤓'], ['copy', '⧉'], ['delete', '🗑']]) {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = label;
      b.dataset.act = act;
      b.dataset.i = i;
      b.setAttribute('aria-label', `${act} ${r.name}`);
      if (act === 'play') b.disabled = !connected() || !!s.seq;
      actions.append(b);
    }
    item.append(title, meta, actions);
    box.append(item);
  });
}

async function recordingAction(act, i) {
  const list = loadRecordings();
  const r = list[i];
  if (!r) return;
  if (act === 'play') playRecording(r);
  if (act === 'rename') {
    const name = await ask({ title: 'Rename recording', value: r.name, okLabel: 'Rename' });
    if (name != null && name.trim()) { r.name = name.trim(); saveRecordings(list); }
  }
  if (act === 'delete') {
    if (await ask({ title: `Delete "${r.name}"?`, msg: 'This cannot be undone.', okLabel: 'Delete' })) {
      list.splice(i, 1);
      saveRecordings(list);
    }
  }
  if (act === 'export') exportJSON(r, r.name);
  if (act === 'copy') copyJSON(r, r.name, $('import-text'));
}

function importRecording() {
  const text = $('import-text').value.trim();
  if (!text) return;
  try {
    const r = normalizeRecording(JSON.parse(text));
    const list = loadRecordings();
    list.unshift(r);
    saveRecordings(list);
    $('import-text').value = '';
    log(`Imported "${r.name}" (${r.events.length} events)`);
  } catch (err) {
    log(`Import failed: ${err.message}`);
    ask({ title: 'Import failed', msg: err.message, okLabel: 'OK' });
  }
}

// ---------- Aim ----------

function beginAim() {
  emergencyStop();
  s.aiming = true;
  s.aimHeading = 0;
  link.send(Commands.setStabilization(true));
  link.send(Commands.setBackLED(255));
  s.target = { heading: 0, speed: 0 };
  render();
}

function rotateAim(deg) {
  if (!s.aiming) return;
  s.aimHeading = (((s.aimHeading + Math.round(deg)) % 360) + 360) % 360;
  s.target = { heading: s.aimHeading, speed: 0 };
  $('aim-deg').textContent = `${s.aimHeading}°`;
}

function finishAim() {
  sendDrive({ heading: s.aimHeading, speed: 0 }, { record: false });
  link.send(Commands.setHeading(0));
  link.send(Commands.setBackLED(0));
  s.aiming = false;
  s.target = null;
  s.lastHeading = 0;
  s.lastSent = { heading: 0, speed: 0 };
  s.offset = null;            // heading frame changed: recalibrate before navigating
  s.thumbs.heading = 0;
  log('Aim set');
  render();
}

// ---------- Tilt drive ----------

async function setTilt(on) {
  if (on) {
    try {
      if (typeof DeviceOrientationEvent?.requestPermission === 'function') {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') throw new Error('permission denied');
      }
    } catch (err) {
      log(`Tilt unavailable: ${err.message}`);
      $('tilt-toggle').checked = false;
      return;
    }
    window.addEventListener('deviceorientation', onOrientation);
  } else {
    window.removeEventListener('deviceorientation', onOrientation);
    s.tiltHeld = false;
    if (s.tilt) releaseJoystick();
  }
  s.tilt = on;
  render();
}

function onOrientation(e) {
  if (!s.tiltHeld || e.beta == null) return;
  // Phone held flat: tipping the top edge down (beta < 0) = forward, right edge down (gamma > 0) = right.
  const FULL = 35;
  const clamp = (v) => Math.max(-1, Math.min(1, v));
  setJoystick(clamp(e.gamma / FULL), clamp(-e.beta / FULL));
}

function setTiltHeld(held) {
  s.tiltHeld = held;
  if (!held) { s.target = null; sendDrive({ heading: s.lastHeading, speed: 0 }); }
  $('tilt-hold').classList.toggle('on', held);
  $('tilt-hold').textContent = held ? 'DRIVING' : 'HOLD TO DRIVE';
}

// ---------- Settings: mode, layout, cruise ----------

function setMode(mode) {
  s.mode = mode;
  s.maxSpeed = DRIVE_MODES[mode].maxSpeed;
  saveSettings();
  render();
}

function setLayout(layout) {
  if (layout === s.layout) return;
  if (s.rawActive) stopRawMotors();
  s.target = null;
  s.cruise = false;
  releaseInputs();
  if (connected()) sendDrive({ heading: s.lastHeading, speed: 0 });
  s.layout = layout;
  saveSettings();
  render();
}

function toggleCruise() {
  s.cruise = !s.cruise;
  if (!s.cruise) { s.target = null; sendDrive({ heading: s.lastHeading, speed: 0 }); }
  render();
}

// ---------- Battery / misc ----------

function refreshBattery() {
  if (connected()) s.pendingPowerSeq = link.send(Commands.powerState());
}

async function requestWakeLock() {
  try { s.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ }
}
function releaseWakeLock() { s.wakeLock?.release?.(); s.wakeLock = null; }

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ---------- In-page ask/confirm (window.prompt/confirm may not work in Bluefy) ----------

function ask({ title, msg = '', value = null, okLabel = 'OK' }) {
  const dlg = $('ask');
  const input = $('ask-input');
  $('ask-title').textContent = title;
  $('ask-msg').textContent = msg;
  $('ask-msg').hidden = !msg;
  input.hidden = value === null;
  input.value = value ?? '';
  $('ask-ok').textContent = okLabel;
  dlg.returnValue = '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      const ok = dlg.returnValue === 'ok';
      resolve(value === null ? ok : ok ? input.value : null);
    }, { once: true });
    dlg.showModal();
    if (value !== null) { input.focus(); input.select(); }
  });
}
$('ask-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('ask').close('ok'); }
});

// ---------- Debug console ----------

const consoleLog = $('console-log');
function log(msg) {
  const t = new Date();
  const ts = `${t.toTimeString().slice(0, 8)}.${String(t.getMilliseconds()).padStart(3, '0')}`;
  const div = document.createElement('div');
  div.textContent = `${ts} ${msg}`;
  if (msg.startsWith('→')) div.className = 'tx';
  else if (msg.startsWith('←')) div.className = 'rx';
  else if (/fail|error|lost|missing|giving up|⚠/i.test(msg)) div.className = 'err';
  consoleLog.appendChild(div);
  while (consoleLog.childElementCount > 400) consoleLog.firstChild.remove();
  if (!$('console').hidden) consoleLog.scrollTop = consoleLog.scrollHeight;
}

function setConsole(open) {
  $('console').hidden = !open;
  $('console-toggle').checked = open;
  link.logPackets = open;                       // hex for every packet sent/received while open
  $('tune-panel').hidden = !open;
  document.body.classList.toggle('console-open', open);
  if (open) consoleLog.scrollTop = consoleLog.scrollHeight;
}

// ---------- Tune panel ----------

function buildTunePanel() {
  const box = $('tune-sliders');
  box.textContent = '';
  for (const p of TUNE_SCHEMA) {
    const label = document.createElement('label');
    const name = document.createElement('span');
    name.textContent = p.label;
    const out = document.createElement('output');
    out.textContent = s.tuning[p.group][p.key];
    const input = document.createElement('input');
    Object.assign(input, { type: 'range', min: p.min, max: p.max, step: p.step, value: s.tuning[p.group][p.key] });
    input.addEventListener('input', () => {
      s.tuning[p.group][p.key] = Number(input.value);
      out.textContent = input.value;
      saveSettings();
    });
    label.append(name, out, input);
    box.append(label);
  }
}

// ---------- Rendering ----------

const STATE_LABEL = {
  idle: 'Not connected',
  connecting: 'Connecting…',
  handshaking: 'Waking Ollie…',
  connected: 'Connected',
  reconnecting: 'Reconnecting…',
};

function render() {
  const inDrive = connected() || (s.linkState === 'reconnecting' && s.name);
  $('connect-screen').hidden = !!inDrive;
  $('drive-screen').hidden = !inDrive;
  $('stop-bar').hidden = !inDrive;
  document.body.classList.toggle('driving', !!inDrive);
  for (const l of ['joystick', 'thumbs', 'tank']) document.body.classList.toggle(`layout-${l}`, s.layout === l);

  // Connect screen
  const busy = ['connecting', 'handshaking', 'reconnecting'].includes(s.linkState);
  $('status-text').textContent = s.name && s.linkState !== 'idle'
    ? `${STATE_LABEL[s.linkState]} ${s.name}` : STATE_LABEL[s.linkState];
  $('dot').className = `dot ${connected() ? 'connected' : busy ? 'connecting' : ''}`;
  $('connect-btn').disabled = busy || !link.constructor.supported;
  $('connect-btn').textContent = busy ? 'Connecting…' : 'Connect to Ollie';
  $('reconnect-btn').hidden = !link.canReconnect || busy || connected();
  $('reconnect-btn').textContent = `Reconnect to ${s.name ?? 'Ollie'}`;
  $('lost-msg').hidden = !s.lostReason;
  $('lost-msg').textContent = s.lostReason ? `⚠︎ Lost connection: ${s.lostReason}` : '';

  // Info
  $('robot-name').textContent = s.name ?? 'Ollie';
  $('drawer-name').textContent = s.name ?? 'Ollie';
  $('reconnecting').hidden = s.linkState !== 'reconnecting';
  const b = s.battery;
  $('battery').textContent = b ? `${b.state === 'charging' ? '⚡' : '🔋'} ${b.percent}%  ·  ${b.voltage.toFixed(2)} V` : '🔋 —';
  $('battery').className = b && (b.state === 'low' || b.state === 'critical') ? 'warn' : 'muted';
  $('drawer-batt').textContent = b ? `🔋 ${b.percent}%` : '';
  const low = b && (b.state === 'low' || b.state === 'critical');
  $('battery-warn').hidden = !low;
  $('battery-warn').textContent = low ? `⚠ Battery ${b.state} (${b.voltage.toFixed(2)} V) — charge Ollie soon.` : '';
  $('fence-warn').hidden = !s.fence.tripped;
  $('collisions').hidden = !s.collisions;
  $('collisions').textContent = `💥 ${s.collisions}`;
  $('cruise-badge').hidden = !(s.cruise && s.target?.speed > 0);

  // Sequence bar
  $('seq-bar').hidden = !s.seq;
  if (s.seq) $('seq-label').textContent = s.seq.label;

  // Mode / layout
  for (const btn of $('mode-seg').children) btn.classList.toggle('on', btn.dataset.mode === s.mode);
  for (const btn of $('layout-seg').children) btn.classList.toggle('on', btn.dataset.layout === s.layout);
  const cruiseUsable = s.layout === 'joystick' && !s.tilt;
  $('cruise-btn').disabled = !cruiseUsable;
  $('cruise-btn').classList.toggle('on', s.cruise);
  $('cruise-btn').setAttribute('aria-pressed', String(s.cruise));

  const free = !s.aiming && !s.tilt;
  $('joy-pad').hidden = !(free && s.layout === 'joystick');
  $('thumbs-pad').hidden = !(free && s.layout === 'thumbs');
  $('tank-pad').hidden = !(free && s.layout === 'tank');
  $('aim-pad').hidden = !s.aiming;
  $('tilt-pad').hidden = s.aiming || !s.tilt;
  $('drive-area').classList.toggle('disabled-area', !!s.seq);

  $('aim-deg').textContent = `${s.aimHeading}°`;
  $('aim-btn').textContent = s.aiming ? '✓ Done' : '◎ Aim';
  $('aim-btn').classList.toggle('aiming', s.aiming);
  $('aim-btn').disabled = !!s.seq;
  $('boost-btn').classList.toggle('on', s.boosting);
  $('boost-btn').disabled = s.aiming || !!s.seq;
  $('speed').value = Math.round(s.maxSpeed * 100);
  $('speed-out').textContent = `${Math.round(s.maxSpeed * 100)}%`;
  $('color').value = s.color;

  for (const btn of $('tricks').children) btn.disabled = !!s.seq || s.aiming || !connected();
  $('rec-btn').classList.toggle('on', rec.active);
  if (!rec.active) $('rec-label').textContent = 'Record';
  $('rail-rec').classList.toggle('on', rec.active);
  if (!rec.active) $('rail-rec-label').textContent = 'Rec';
  $('rail-aim').disabled = !!s.seq;
  $('rail-aim').classList.toggle('on', s.aiming);
  $('rail-aim').lastChild.textContent = s.aiming ? 'Done' : 'Aim';
  $('recordings-btn').disabled = !!s.seq;

  // Teaching
  $('teach-bar').hidden = !s.teach;
  for (const id of ['teach-btn', 'drawer-teach']) $(id).disabled = !navReady() || !!s.seq || !!s.teach;
  $('rail-teach').disabled = !s.teach && (!navReady() || !!s.seq);
  $('rail-teach').classList.toggle('teaching', !!s.teach);
  $('rail-teach-label').textContent = s.teach ? 'Save' : 'Teach';
  $('save-path-btn').disabled = !s.path.length || !!s.seq || s.offset == null;
  $('loop-route-toggle').checked = s.loopRoute;

  // Telemetry / nav controls
  const navOk = navReady();
  $('return-btn').disabled = !navOk || !!s.seq;
  $('home-btn').disabled = !tel.hasOdom || !!s.seq;
  $('draw-btn').disabled = !navOk || !!s.seq;
  $('draw-btn').innerHTML = s.drawing ? '✕ Cancel' : '✎ <span class="long">Draw path</span><span class="short">Draw</span>';
  $('draw-btn').classList.toggle('on', s.drawing);
  $('path-btn').disabled = !navOk || !s.path.length || !!s.seq;
  $('path-clear').disabled = !s.path.length || !!s.seq;
  $('fence-toggle').checked = s.fence.on;
  $('fence-radius').value = s.fence.radiusM;
  $('fence-out').textContent = `${s.fence.radiusM} m`;
  $('loop-toggle').checked = s.loopReplay;
  $('ignore-cap-toggle').checked = s.ignoreCap;

  updateStreaming();
  s.telDirty = true;
}

function renderTelemetry() {
  const f = tel.fields;
  const rel = tel.rel;
  let status;
  if (!connected()) status = 'Not connected.';
  else if (!tel.packets) status = 'Waiting for data…';
  else if (s.streaming.fallback) status = "Orientation only: this firmware doesn't stream odometer/velocity (MASK2), so navigation is off.";
  else status = `10 Hz · ${tel.packets} packets · ${tel.badPackets} bad`;
  $('tel-status').textContent = status;
  $('t-speed').textContent = tel.hasVelocity ? `${tel.speed.toFixed(0)} cm/s` : '—';
  $('t-dist').textContent = tel.hasOdom ? `${(tel.distanceCm / 100).toFixed(2)} m` : '—';
  $('t-odom').textContent = rel ? `${Math.round(rel.x)} / ${Math.round(rel.y)} cm` : '—';
  $('t-accel').textContent = 'accelOne' in f ? `${tel.accelG.toFixed(2)} g` : '—';
  $('t-ypr').textContent = 'yaw' in f ? `${f.yaw}° / ${f.pitch}° / ${f.roll}°` : '—';
  const b = s.battery;
  $('t-batt').textContent = b ? `${b.state} · ${b.voltage.toFixed(2)} V` : '—';
  $('t-batt').className = b && (b.state === 'low' || b.state === 'critical') ? 'warn' : '';
  drawSparkline($('spark'), tel.spark, performance.now());
  s.mapView = drawMinimap($('minimap'), {
    trail: tel.trail, rel, home: tel.home,
    fenceCm: s.fence.on ? fenceCm() : 0,
    path: s.path, draft: s.draft ?? s.teach?.pts ?? [],
    view: s.drawing ? s.mapView : null,
  });
}

// UI refresh at most ~10 fps, decoupled from packet arrival.
let lastUi = 0;
function uiFrame(ts) {
  requestAnimationFrame(uiFrame);
  if (ts - lastUi < 100) return;
  lastUi = ts;
  if (rec.active) {
    const t = fmtDur(rec.elapsed(performance.now()));
    $('rec-label').textContent = `Stop ${t}`;
    $('rail-rec-label').textContent = t;
  }
  if (s.teach) $('teach-len').textContent = `${(routeLength(s.teach.pts) / 100).toFixed(1)} m`;
  if (s.seq) $('seq-progress').style.width = `${Math.round((s.seqProgress ?? 0) * 100)}%`;
  if (!$('console').hidden) $('bad-count').textContent = `· bad bytes ${link.badBytes} · bad stream ${tel.badPackets}`;
  if (s.telemetryOpen && s.telDirty) { s.telDirty = false; renderTelemetry(); }
}
requestAnimationFrame(uiFrame);

// ---------- UI wiring ----------

$('connect-btn').addEventListener('click', async () => {
  s.lostReason = null;
  try { await link.connect(); }
  catch (err) {
    if (err?.name !== 'NotFoundError') log(`Connect error: ${err.message}`); // NotFoundError = chooser cancelled
    render();
  }
});
$('reconnect-btn').addEventListener('click', async () => {
  try { await link.reconnect(); } catch (err) { log(`Reconnect error: ${err.message}`); render(); }
});
$('disconnect-btn').addEventListener('click', async () => {
  if (!(await ask({ title: `Disconnect from ${s.name ?? 'Ollie'}?`, okLabel: 'Disconnect' }))) return;
  emergencyStop();
  if (s.tilt) setTilt(false);
  if (s.streaming.on) { link.send(Commands.setDataStreaming(STREAM_OFF)); s.streaming.on = false; }
  setTimeout(() => link.disconnect(), 150);
});

// Joystick
const pad = $('joy-pad');
const knob = $('knob');
let joyPointer = null;
function moveKnob(e) {
  const r = pad.getBoundingClientRect();
  const radius = (r.width - knob.offsetWidth) / 2;
  if (!(radius > 0)) return;
  let dx = e.clientX - (r.left + r.width / 2);
  let dy = e.clientY - (r.top + r.height / 2);
  const d = Math.hypot(dx, dy);
  if (d > radius) { dx *= radius / d; dy *= radius / d; }
  knob.style.transform = `translate(${dx}px, ${dy}px)`;
  setJoystick(dx / radius, -dy / radius);
}
pad.addEventListener('pointerdown', (e) => {
  if (joyPointer !== null || s.seq) return;
  joyPointer = e.pointerId;
  capture(pad, e.pointerId);
  pad.classList.add('active');
  moveKnob(e);
});
pad.addEventListener('pointermove', (e) => { if (e.pointerId === joyPointer) moveKnob(e); });
const endJoy = (e) => {
  if (e.pointerId !== joyPointer) return;
  joyPointer = null;
  pad.classList.remove('active');
  knob.style.transform = '';
  releaseJoystick();
};
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) pad.addEventListener(ev, endJoy);

/** One-axis thumb pad (two-thumb + tank layouts). Reports −1…1 (+ = up / right). */
function makeAxis(el, axis, onChange, onEnd) {
  const k = el.querySelector('.axis-knob');
  let pid = null;
  const move = (e) => {
    const r = el.getBoundingClientRect();
    const half = (axis === 'y' ? r.height : r.width) / 2 - 34;
    if (!(half > 0)) return;
    let d = axis === 'y' ? e.clientY - (r.top + r.height / 2) : e.clientX - (r.left + r.width / 2);
    d = Math.max(-half, Math.min(half, d));
    k.style.transform = axis === 'y' ? `translateY(${d}px)` : `translateX(${d}px)`;
    onChange(axis === 'y' ? -d / half : d / half);
  };
  el.addEventListener('pointerdown', (e) => {
    if (pid !== null || s.seq) return;
    pid = e.pointerId;
    capture(el, pid);
    el.classList.add('active');
    move(e);
  });
  el.addEventListener('pointermove', (e) => { if (e.pointerId === pid) move(e); });
  const end = (e) => {
    if (e.pointerId !== pid) return;
    pid = null;
    el.classList.remove('active');
    k.style.transform = '';
    onEnd();
  };
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, end);
  return { reset() { pid = null; el.classList.remove('active'); k.style.transform = ''; } };
}

const startThumbs = () => { if (!s.thumbs.active) { s.thumbs.active = true; s.thumbs.heading = s.lastHeading; } };
const endThumbs = () => {
  if (Math.abs(s.thumbs.throttle) > 0 || Math.abs(s.thumbs.steer) > 0) return;
  s.thumbs.active = false;
  sendDrive({ heading: s.lastHeading, speed: 0 });
};
const axes = [
  makeAxis($('thumb-throttle'), 'y', (v) => { startThumbs(); s.thumbs.throttle = v; },
    () => { s.thumbs.throttle = 0; sendDrive({ heading: s.lastHeading, speed: 0 }); endThumbs(); }),
  makeAxis($('thumb-steer'), 'x', (v) => { startThumbs(); s.thumbs.steer = v; },
    () => { s.thumbs.steer = 0; endThumbs(); }),
  makeAxis($('tank-left'), 'y', (v) => { s.tank.l = v; }, () => { s.tank.l = 0; tankTick(performance.now(), true); }),
  makeAxis($('tank-right'), 'y', (v) => { s.tank.r = v; }, () => { s.tank.r = 0; tankTick(performance.now(), true); }),
];

/** Reset every touch control to neutral (used by STOP and when a sequence starts). */
function releaseInputs() {
  joyPointer = null;
  pad.classList.remove('active');
  knob.style.transform = '';
  axes.forEach((a) => a.reset());
  s.thumbs.active = false;
  s.thumbs.throttle = 0;
  s.thumbs.steer = 0;
  s.tank.l = 0;
  s.tank.r = 0;
  keysDown.clear();
  s.kbd = false;
  s.kbdReversing = false;
}

// ---------- Keyboard (laptops) ----------
// W/S or ↑/↓ = throttle, A/D or ←/→ = steer (like the two-thumb layout), Shift = half speed.
// Space / Esc = STOP. Q/E spin, F flip, B boost, R record, H return home.

const DRIVE_KEYS = {
  KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down',
  KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right',
};

function typingInField(e) {
  const el = e.target;
  return el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

// Roll can only point Ollie somewhere and drive forward, so "back" via Roll means spinning round first.
// S instead runs both wheels backwards (raw motors, like Tank), steering by slowing one wheel.
const REVERSE_STEER = 0.4;   // inner wheel speed while turning in reverse

function startKbdReverse() {
  if (!s.kbdReversing) { s.kbdReversing = true; s.thumbs.active = false; }
}

/** Back on Roll after reversing: keep facing the way Ollie ended up, so it doesn't spin back. */
function endKbdReverse() {
  if (!s.kbdReversing) return;
  s.kbdReversing = false;
  s.tank.l = 0;
  s.tank.r = 0;
  const f = tel.fields;
  // Streaming yaw is counter-clockwise-positive in the Roll heading frame (measured on a real Ollie).
  if (s.streaming.on && f && Number.isFinite(f.yaw)) s.lastHeading = Math.round(norm360(-f.yaw));
  tankTick(performance.now(), true);
}

function applyKeys(shift) {
  const has = (d) => [...keysDown].some((k) => DRIVE_KEYS[k] === d);
  const scale = shift ? 0.5 : 1;
  const throttle = ((has('up') ? 1 : 0) - (has('down') ? 1 : 0)) * scale;
  const steer = (has('right') ? 1 : 0) - (has('left') ? 1 : 0);
  const wasDriving = s.kbd;
  s.kbd = keysDown.size > 0;
  if (throttle < 0) {
    // Reversing, car-style: D swings the back to the right (left wheel faster backwards).
    startKbdReverse();
    s.tank.l = throttle * (steer < 0 ? REVERSE_STEER : 1);
    s.tank.r = throttle * (steer > 0 ? REVERSE_STEER : 1);
    return;
  }
  endKbdReverse();
  if (s.kbd) {
    startThumbs();
    s.thumbs.throttle = throttle;
    s.thumbs.steer = steer;
    if (throttle === 0) sendDrive({ heading: s.lastHeading, speed: 0 });
  } else if (wasDriving) {
    s.thumbs.throttle = 0;
    s.thumbs.steer = 0;
    endThumbs();
  }
}

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || typingInField(e)) return;
  if (document.querySelector('dialog[open]') && e.code !== 'Escape') return;
  if (e.code === 'Space' || e.code === 'Escape') {
    if (!connected() || $('drive-screen')?.hidden) return;
    e.preventDefault();
    emergencyStop();
    return;
  }
  if (!connected() || s.aiming || s.tilt) return;
  if (DRIVE_KEYS[e.code]) {
    e.preventDefault();               // keep arrows from scrolling the page
    if (s.seq) return;                // joystick is greyed while a sequence runs; so are the keys
    keysDown.add(e.code);
    applyKeys(e.shiftKey);
    return;
  }
  if (e.repeat) return;
  const actions = {
    KeyQ: () => triggerTrick('spinLeft'),
    KeyE: () => triggerTrick('spinRight'),
    KeyF: () => triggerTrick('flip'),
    KeyB: () => triggerTrick('boost'),
    KeyR: () => toggleRecording(),
    KeyH: () => { if (!s.seq && navReady()) returnHome(); },
  };
  if (actions[e.code]) { e.preventDefault(); actions[e.code](); }
});
document.addEventListener('keyup', (e) => {
  if (e.key === 'Shift' && s.kbd) { applyKeys(false); return; }
  if (!DRIVE_KEYS[e.code] || !keysDown.has(e.code)) return;
  keysDown.delete(e.code);
  applyKeys(e.shiftKey);
});
// Show whether key presses will reach this page (they go to whichever window is in front).
function renderKbdStatus() {
  const el = $('kbd-status');
  const on = document.hasFocus();
  el.textContent = on ? '⌨ Keys active' : '⌨ Click here to drive with keys';
  el.classList.toggle('on', on);
}
window.addEventListener('focus', renderKbdStatus);
window.addEventListener('blur', renderKbdStatus);
$('kbd-status').addEventListener('click', () => { window.focus(); renderKbdStatus(); });
renderKbdStatus();
// Releasing keys while another window has focus never reaches us: stop instead of driving on.
window.addEventListener('blur', () => { if (s.kbd) { keysDown.clear(); applyKeys(false); } });

// Aim drag
const aimPad = $('aim-pad');
let aimLastX = null;
aimPad.addEventListener('pointerdown', (e) => { capture(aimPad, e.pointerId); aimLastX = e.clientX; });
aimPad.addEventListener('pointermove', (e) => {
  if (aimLastX === null) return;
  rotateAim((e.clientX - aimLastX) * 0.6);
  aimLastX = e.clientX;
});
for (const ev of ['pointerup', 'pointercancel']) aimPad.addEventListener(ev, () => { aimLastX = null; });
$('aim-btn').addEventListener('click', () => (s.aiming ? finishAim() : beginAim()));

// Tilt hold (dead-man switch)
const hold = $('tilt-hold');
hold.addEventListener('pointerdown', (e) => { capture(hold, e.pointerId); setTiltHeld(true); });
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) hold.addEventListener(ev, () => setTiltHeld(false));

// Hold-to-boost
const boost = $('boost-btn');
boost.addEventListener('pointerdown', (e) => { capture(boost, e.pointerId); setBoost(true); });
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) boost.addEventListener(ev, () => setBoost(false));
boost.addEventListener('contextmenu', (e) => e.preventDefault());

$('speed').addEventListener('input', (e) => {
  s.maxSpeed = Number(e.target.value) / 100;
  $('speed-out').textContent = `${e.target.value}%`;
  saveSettings();
});
$('color').addEventListener('input', (e) => {
  s.color = e.target.value;
  s.pendingColor = s.color;   // sent on the next loop tick, so dragging doesn't flood BLE
  saveSettings();
});
$('stop-btn').addEventListener('pointerdown', emergencyStop);

$('mode-seg').addEventListener('click', (e) => { const m = e.target.dataset?.mode; if (m) setMode(m); });
$('layout-seg').addEventListener('click', (e) => { const l = e.target.dataset?.layout; if (l) setLayout(l); });
$('cruise-btn').addEventListener('click', toggleCruise);

// Tricks
for (const t of TRICKS) {
  const b = document.createElement('button');
  b.className = 'btn';
  b.textContent = t.label;
  b.dataset.trick = t.id;
  b.addEventListener('click', () => triggerTrick(t.id));
  $('tricks').append(b);
}
buildTunePanel();
$('tune-reset').addEventListener('click', () => { s.tuning = mergeTuning({}); saveSettings(); buildTunePanel(); });

// Record & replay
$('rec-btn').addEventListener('click', toggleRecording);
$('recordings-btn').addEventListener('click', () => { renderRecordings(); $('recordings').showModal(); });
$('rec-close').addEventListener('click', () => $('recordings').close());
$('rec-list').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b) recordingAction(b.dataset.act, Number(b.dataset.i));
});
$('rec-aim').addEventListener('click', () => { $('recordings').close(); if (connected() && !s.aiming) beginAim(); });
$('loop-toggle').addEventListener('change', (e) => { s.loopReplay = e.target.checked; saveSettings(); });
$('ignore-cap-toggle').addEventListener('change', (e) => { s.ignoreCap = e.target.checked; saveSettings(); });
$('import-btn').addEventListener('click', importRecording);

// Telemetry & navigation
$('telemetry').addEventListener('toggle', () => { s.telemetryOpen = $('telemetry').open; render(); });
$('home-btn').addEventListener('click', () => { tel.setHome(); s.path = []; log('Home set here'); render(); });
$('return-btn').addEventListener('click', returnHome);
$('path-btn').addEventListener('click', runPath);
$('path-clear').addEventListener('click', () => { s.path = []; render(); });
$('draw-btn').addEventListener('click', () => {
  s.drawing = !s.drawing;
  s.draft = null;
  $('minimap').classList.toggle('drawing', s.drawing);
  render();
});
$('fence-toggle').addEventListener('change', (e) => {
  s.fence.on = e.target.checked;
  s.fence.tripped = false;
  log(s.fence.on ? `Fence on: ${s.fence.radiusM} m around home` : 'Fence off');
  render();
});
$('fence-radius').addEventListener('input', (e) => {
  s.fence.radiusM = Number(e.target.value);
  $('fence-out').textContent = `${s.fence.radiusM} m`;
  s.telDirty = true;
  saveSettings();
});

const map = $('minimap');
const mapPoint = (e) => {
  const r = map.getBoundingClientRect();
  const v = s.mapView;
  return { x: (e.clientX - r.left - v.cx) / v.scale, y: -(e.clientY - r.top - v.cy) / v.scale };
};
map.addEventListener('pointerdown', (e) => {
  if (!s.drawing || !s.mapView) return;
  capture(map, e.pointerId);
  s.draft = [mapPoint(e)];
  s.telDirty = true;
});
map.addEventListener('pointermove', (e) => {
  if (!s.drawing || !s.draft) return;
  s.draft.push(mapPoint(e));
  s.telDirty = true;
});
map.addEventListener('pointerup', () => {
  if (!s.drawing || !s.draft) return;
  s.path = simplifyPath(s.draft, 20);
  s.draft = null;
  s.drawing = false;
  map.classList.remove('drawing');
  log(`Path drawn: ${s.path.length} waypoints`);
  render();
});

// Menu
const menu = $('menu');
$('menu-btn').addEventListener('click', () => menu.showModal());
$('tilt-toggle').addEventListener('change', (e) => setTilt(e.target.checked));
$('console-toggle').addEventListener('change', (e) => setConsole(e.target.checked));
menu.addEventListener('close', () => {
  const v = menu.returnValue;
  if (v === 'square' || v === 'eight' || v === 'spin') runScript(v);
  if (v === 'battery') refreshBattery();
  if (v === 'collide') link.simulateCollision?.();
  if (v === 'drop') link.simulateDrop?.();
  if (v === 'sleep') { emergencyStop(); link.send(Commands.sleep()); log('Sleep sent'); }
  menu.returnValue = '';
});
$('collide-btn').hidden = !isMock;
$('drop-btn').hidden = !isMock;

// Console
$('console-toggle-1').addEventListener('click', () => setConsole($('console').hidden));
$('console-close').addEventListener('click', () => setConsole(false));
$('console-clear').addEventListener('click', () => { consoleLog.textContent = ''; });
$('console-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(consoleLog.innerText); log('Copied log'); }
  catch { log('Copy failed'); }
});

// Safety: stop everything whenever the page isn't visible.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (s.tilt) setTilt(false);
    emergencyStop();
    log('Page hidden — stopped');
  } else if (connected()) {
    requestWakeLock();
  }
});
window.addEventListener('pagehide', () => emergencyStop());

// Teach + routes
$('teach-btn').addEventListener('click', startTeach);
$('drawer-teach').addEventListener('click', () => { setDrawer(false); startTeach(); });
$('rail-teach').addEventListener('click', () => (s.teach ? finishTeach() : startTeach()));
$('teach-save').addEventListener('click', finishTeach);
$('teach-cancel').addEventListener('click', cancelTeach);
const openRoutes = () => { setDrawer(false); renderRoutes(); $('routes').showModal(); };
$('routes-btn').addEventListener('click', openRoutes);
$('drawer-routes').addEventListener('click', openRoutes);
$('routes-close').addEventListener('click', () => $('routes').close());
$('route-list').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (b) routeAction(b.dataset.act, Number(b.dataset.i));
});
$('loop-route-toggle').addEventListener('change', (e) => { s.loopRoute = e.target.checked; saveSettings(); });
$('route-import-btn').addEventListener('click', importRoute);
$('save-path-btn').addEventListener('click', () => saveRoute(s.path, 'drawn'));

// Phone landscape: rail + drawer
const setDrawer = (open) => document.body.classList.toggle('drawer-open', open);
$('rail-more').addEventListener('click', () => setDrawer(!document.body.classList.contains('drawer-open')));
$('drawer-close').addEventListener('click', () => setDrawer(false));
$('drawer-scrim').addEventListener('click', () => setDrawer(false));
$('drawer-menu').addEventListener('click', () => menu.showModal());
$('drawer-disconnect').addEventListener('click', () => { setDrawer(false); $('disconnect-btn').click(); });
$('rail-aim').addEventListener('click', () => { setDrawer(false); $('aim-btn').click(); });
$('rail-rec').addEventListener('click', toggleRecording);
$('rail-stop').addEventListener('pointerdown', () => { setDrawer(false); emergencyStop(); });
$('aim-btn').addEventListener('click', () => setDrawer(false));

// In phone landscape the map is the middle column, so keep telemetry open there.
const phoneLandscape = window.matchMedia('(orientation: landscape) and (max-height: 500px)');
const onScreenOrientation = () => {
  setDrawer(false);
  if (phoneLandscape.matches && !$('telemetry').open) $('telemetry').open = true;   // fires 'toggle' → streaming on
  s.telDirty = true;
};
phoneLandscape.addEventListener?.('change', onScreenOrientation);
if (phoneLandscape.matches) { $('telemetry').open = true; s.telemetryOpen = true; }

// Init
// On wide screens (iPad) the map sits beside the controls, so open the telemetry panel by default.
const wide = window.matchMedia('(min-width: 760px)');
if (wide.matches) { $('telemetry').open = true; s.telemetryOpen = true; }
wide.addEventListener?.('change', () => { s.telDirty = true; });
$('no-bt').hidden = link.constructor.supported;
$('mock-note').hidden = !isMock;
if (isMock) log(`Demo mode: MockRobot${params.has('nomask2') ? ' (no MASK2)' : ''}`);
else if (!OllieBLE.supported) log('Web Bluetooth not available in this browser');
render();
