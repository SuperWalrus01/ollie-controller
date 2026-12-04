import { test } from 'node:test';
import assert from 'node:assert/strict';
import { steerTo, circularMean, angleDiff, norm360 } from '../telemetry.js';

test('circularMean handles wrap-around', () => {
  assert.equal(circularMean([]), null);
  assert.ok(Math.abs(angleDiff(circularMean([350, 10]), 0)) < 1e-9);
  assert.ok(Math.abs(circularMean([330, 334, 335]) - 333) < 0.01);
});

/** Robot that turns at a limited rate toward heading + trueOffset, like the real Ollie. */
function simulate(path, { trueOffset, offset, turnDps = 300, seconds = 20 }) {
  const pose = { x: 0, y: 0 };
  let dir = trueOffset; // facing forward after aiming
  let i = 0;
  let maxDev = 0;
  const dt = 0.1;
  for (let t = 0; t < seconds && i < path.length; t += dt) {
    const cmd = steerTo(pose, path[i], { offset, maxSpeed: 0.45 });
    if (!cmd) { i++; continue; }
    const want = norm360(cmd.heading + trueOffset);
    const d = angleDiff(want, dir);
    dir = norm360(dir + Math.max(-turnDps * dt, Math.min(turnDps * dt, d)));
    const v = (cmd.speed / 255) * 250; // cm/s
    pose.x += v * Math.sin((dir * Math.PI) / 180) * dt;
    pose.y += v * Math.cos((dir * Math.PI) / 180) * dt;
    maxDev = Math.max(maxDev, Math.abs(pose.x));
  }
  return { reached: i, maxDev };
}

test('a straight path is followed without looping when the offset is held fixed', () => {
  const path = [1, 2, 3, 4, 5].map((k) => ({ x: 0, y: k * 25 }));
  // Calibrated offset a few degrees off, as it will be on a real floor.
  const r = simulate(path, { trueOffset: 333, offset: 338 });
  assert.equal(r.reached, path.length);
  assert.ok(r.maxDev < 25, `strayed ${r.maxDev.toFixed(1)} cm sideways`);
});
