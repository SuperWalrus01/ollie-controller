import { Commands, JoystickMath, parsePowerState, ASYNC_COLLISION } from './protocol.js';
import { OllieBLE, MockRobot } from './ble.js';

const $ = (id) => document.getElementById(id);
const capture = (el, id) => { try { el.setPointerCapture(id); } catch { /* synthetic or already-released pointer */ } };
const isMock = new URLSearchParams(location.search).has('mock');
const link = isMock ? new MockRobot() : new OllieBLE();

const DRIVE_HZ = 15;
const KEEPALIVE_MS = 500;

const s = {
  linkState: 'idle',
  name: null,
  maxSpeed: Number(localStorage.getItem('maxSpeed')) || 0.35,
  color: localStorage.getItem('color') || '#00ff00',
  target: null,          // {heading, speed} or null = stopped
  lastSent: null,
  lastSentAt: 0,
  lastHeading: 0,
  pendingColor: null,
  pendingPowerSeq: null,
  battery: null,
  aiming: false,
  aimHeading: 0,
  boosting: false,
  tilt: false,
  tiltHeld: false,
  collisions: 0,
  scriptId: 0,
  scriptRunning: false,
  loop: null,
  lostReason: null,
  wakeLock: null,
};

const connected = () => s.linkState === 'connected';
const vibrate = (ms) => navigator.vibrate?.(ms);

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
  const [r, g, b] = hexToRgb(s.color);
  link.send(Commands.setRGB(r, g, b));
  link.send(Commands.collisionDetection());
  clearInterval(s.loop);
  s.loop = setInterval(tick, 1000 / DRIVE_HZ);
  refreshBattery();
  requestWakeLock();
  vibrate(30);
}

function onDisconnected() {
  clearInterval(s.loop);
  s.loop = null;
  cancelScript();
  s.target = null;
  s.aiming = false;
  s.boosting = false;
  s.tiltHeld = false;
  releaseWakeLock();
}

function handleResponse(p) {
  if (p.kind === 'reply') {
    if (p.mrsp !== 0) log(`Command seq ${p.seq} failed: MRSP 0x${p.mrsp.toString(16)}`);
    if (p.seq === s.pendingPowerSeq) {
      s.pendingPowerSeq = null;
      const b = parsePowerState(p.data);
      if (b) { s.battery = b; log(`Battery ${b.voltage.toFixed(2)} V (${b.percent}%)`); render(); }
    }
  } else if (p.id === ASYNC_COLLISION) {
    s.collisions++;
    vibrate(80);
    log('Collision!');
    render();
  }
}

// ---------- Drive loop ----------

function tick() {
  if (!connected()) return;
  if (s.pendingColor) {
    const [r, g, b] = hexToRgb(s.pendingColor);
    s.pendingColor = null;
    link.send(Commands.setRGB(r, g, b));
  }
  const desired = s.target ?? { heading: s.lastHeading, speed: 0 };
  const changed = !s.lastSent || desired.heading !== s.lastSent.heading || desired.speed !== s.lastSent.speed;
  const stale = performance.now() - s.lastSentAt >= KEEPALIVE_MS;
  if (changed || (desired.speed > 0 && stale)) sendNow(desired);
}

function sendNow(cmd) {
  if (!connected()) return;
  link.send(Commands.roll(cmd.speed, cmd.heading));
  s.lastSent = { ...cmd };
  s.lastSentAt = performance.now();
  s.lastHeading = cmd.heading;
}

function setJoystick(x, y) {
  if (s.aiming) return;
  cancelScript();
  s.target = JoystickMath.drive(x, y, s.maxSpeed);
}

/** Finger lifted: stop now, bypassing the rate limiter. */
function releaseJoystick() {
  s.target = null;
  sendNow({ heading: s.lastHeading, speed: 0 });
}

function emergencyStop() {
  cancelScript();
  s.tiltHeld = false;
  s.target = null;
  if (s.boosting) setBoost(false);
  sendNow({ heading: s.lastHeading, speed: 0 });
  vibrate(40);
  render();
}

function setBoost(on) {
  if (s.boosting === on) return;
  s.boosting = on;
  link.send(Commands.boost(on));
  render();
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
  sendNow({ heading: s.aimHeading, speed: 0 });
  link.send(Commands.setHeading(0));
  link.send(Commands.setBackLED(0));
  s.aiming = false;
  s.target = null;
  s.lastHeading = 0;
  s.lastSent = { heading: 0, speed: 0 };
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
    releaseJoystick();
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
  if (!held) releaseJoystick();
  $('tilt-hold').classList.toggle('on', held);
  $('tilt-hold').textContent = held ? 'DRIVING' : 'HOLD TO DRIVE';
}

// ---------- Scripted moves ----------

async function runScript(name) {
  cancelScript();
  const id = ++s.scriptId;
  s.scriptRunning = true;
  render();
  const speed = Math.round(s.maxSpeed * 255);
  const alive = () => id === s.scriptId && connected();
  const leg = async (heading, ms, spd = speed) => {
    if (!alive()) return false;
    s.target = { heading: ((heading % 360) + 360) % 360, speed: spd };
    await new Promise((r) => setTimeout(r, ms));
    return alive();
  };
  let ok = true;
  if (name === 'square') for (const h of [0, 90, 180, 270]) { if (!(ok = await leg(h, 1200))) break; }
  if (name === 'eight') {
    for (let i = 0; i < 36 && ok; i++) ok = await leg(i * 10, 110);
    for (let i = 0; i < 36 && ok; i++) ok = await leg(-i * 10, 110);
  }
  if (name === 'spin') for (let i = 0; i < 24 && ok; i++) ok = await leg(i * 15, 60, 0);
  if (ok) {
    s.target = null;
    sendNow({ heading: s.lastHeading, speed: 0 });
    s.scriptRunning = false;
    render();
  }
}

function cancelScript() {
  if (!s.scriptRunning) return;
  s.scriptId++;
  s.scriptRunning = false;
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

// ---------- Debug console ----------

const consoleLog = $('console-log');
function log(msg) {
  const t = new Date();
  const ts = `${t.toTimeString().slice(0, 8)}.${String(t.getMilliseconds()).padStart(3, '0')}`;
  const div = document.createElement('div');
  div.textContent = `${ts} ${msg}`;
  if (msg.startsWith('→')) div.className = 'tx';
  else if (msg.startsWith('←')) div.className = 'rx';
  else if (/fail|error|lost|missing|giving up/i.test(msg)) div.className = 'err';
  consoleLog.appendChild(div);
  while (consoleLog.childElementCount > 400) consoleLog.firstChild.remove();
  if (!$('console').hidden) consoleLog.scrollTop = consoleLog.scrollHeight;
}

function setConsole(open) {
  $('console').hidden = !open;
  $('console-toggle').checked = open;
  document.body.classList.toggle('console-open', open);
  if (open) consoleLog.scrollTop = consoleLog.scrollHeight;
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

  // Drive screen
  $('robot-name').textContent = s.name ?? 'Ollie';
  $('reconnecting').hidden = s.linkState !== 'reconnecting';
  const b = s.battery;
  $('battery').textContent = b ? `${b.state === 'charging' ? '⚡' : '🔋'} ${b.percent}%  ·  ${b.voltage.toFixed(2)} V` : '🔋 —';
  $('battery').className = b && (b.state === 'low' || b.state === 'critical') ? 'warn' : 'muted';
  $('collisions').hidden = !s.collisions;
  $('collisions').textContent = `💥 ${s.collisions}`;
  $('script-badge').hidden = !s.scriptRunning;

  $('joy-pad').hidden = s.aiming || s.tilt;
  $('aim-pad').hidden = !s.aiming;
  $('tilt-pad').hidden = s.aiming || !s.tilt;
  $('aim-deg').textContent = `${s.aimHeading}°`;
  $('aim-btn').textContent = s.aiming ? '✓ Done' : '◎ Aim';
  $('aim-btn').classList.toggle('aiming', s.aiming);
  $('boost-btn').classList.toggle('on', s.boosting);
  $('boost-btn').disabled = s.aiming;
  $('speed').value = Math.round(s.maxSpeed * 100);
  $('speed-out').textContent = `${Math.round(s.maxSpeed * 100)}%`;
  $('color').value = s.color;
}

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
$('disconnect-btn').addEventListener('click', () => {
  if (!confirm(`Disconnect from ${s.name ?? 'Ollie'}?`)) return;
  emergencyStop();
  if (s.tilt) setTilt(false);
  link.disconnect();
});

// Joystick
const pad = $('joy-pad');
const knob = $('knob');
let joyPointer = null;
function moveKnob(e) {
  const r = pad.getBoundingClientRect();
  const radius = (r.width - knob.offsetWidth) / 2;
  let dx = e.clientX - (r.left + r.width / 2);
  let dy = e.clientY - (r.top + r.height / 2);
  const d = Math.hypot(dx, dy);
  if (d > radius) { dx *= radius / d; dy *= radius / d; }
  knob.style.transform = `translate(${dx}px, ${dy}px)`;
  setJoystick(dx / radius, -dy / radius);
}
pad.addEventListener('pointerdown', (e) => {
  if (joyPointer !== null) return;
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

// Boost (press and hold)
const boost = $('boost-btn');
boost.addEventListener('pointerdown', (e) => { capture(boost, e.pointerId); setBoost(true); });
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) boost.addEventListener(ev, () => setBoost(false));
boost.addEventListener('contextmenu', (e) => e.preventDefault());

$('speed').addEventListener('input', (e) => {
  s.maxSpeed = Number(e.target.value) / 100;
  localStorage.setItem('maxSpeed', s.maxSpeed);
  $('speed-out').textContent = `${e.target.value}%`;
});
$('color').addEventListener('input', (e) => {
  s.color = e.target.value;
  s.pendingColor = s.color;   // sent on the next loop tick, so dragging doesn't flood BLE
  localStorage.setItem('color', s.color);
});
$('stop-btn').addEventListener('pointerdown', emergencyStop);

// Menu
const menu = $('menu');
$('menu-btn').addEventListener('click', () => menu.showModal());
$('tilt-toggle').addEventListener('change', (e) => setTilt(e.target.checked));
$('console-toggle').addEventListener('change', (e) => setConsole(e.target.checked));
menu.addEventListener('close', () => {
  const v = menu.returnValue;
  if (['square', 'eight', 'spin'].includes(v)) runScript(v);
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

// Safety: stop whenever the page isn't visible.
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

// Init
$('no-bt').hidden = link.constructor.supported;
$('mock-note').hidden = !isMock;
if (isMock) log('Demo mode: MockRobot');
else if (!OllieBLE.supported) log('Web Bluetooth not available in this browser');
render();
