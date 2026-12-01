import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rotate, toRoute, placeRoute, routeLength, normalizeRoute } from '../routes.js';
import { bearing } from '../telemetry.js';

const close = (a, b, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${a} ≈ ${b}`);

test('rotate is clockwise: north rotated 90° points east', () => {
  const r = rotate({ x: 0, y: 100 }, 90);
  close(r.x, 100); close(r.y, 0);
  close(bearing(r.x, r.y), 90);
});

test('taught route is stored relative to its start, in the aim frame', () => {
  // Odometer frame is rotated 40° from aim: driving "aim-forward" 1 m moves along bearing 40° on the odometer.
  const offset = 40;
  const odom = [];
  for (let d = 0; d <= 100; d += 5) {
    const r = rotate({ x: 0, y: d }, offset);
    odom.push({ x: 500 + r.x, y: -200 + r.y });
  }
  const route = toRoute(odom, offset);
  assert.deepEqual(route[0], { x: 0, y: 0 });
  close(route.at(-1).x, 0, 2);
  close(route.at(-1).y, 100, 2);
});

test('placing a route uses the current offset and start point (round trip)', () => {
  const odom = [{ x: 0, y: 0 }, { x: 0, y: 50 }, { x: 50, y: 50 }, { x: 50, y: 120 }];
  const route = toRoute(odom, 25);
  const placed = placeRoute(route, 25, { x: 300, y: 300 });
  odom.forEach((p, i) => { close(placed[i].x, p.x + 300, 2); close(placed[i].y, p.y + 300, 2); });
});

test('re-aimed robot: same aim-frame route lands rotated in the odometer frame', () => {
  const route = [{ x: 0, y: 0 }, { x: 0, y: 100 }];        // 1 m straight ahead
  const placed = placeRoute(route, 90, { x: 0, y: 0 });     // odometer now 90° off
  close(placed[1].x, 100); close(placed[1].y, 0);
});

test('short drives are not routes; length and import validation', () => {
  assert.equal(toRoute([{ x: 0, y: 0 }, { x: 3, y: 4 }], 0), null);
  assert.equal(routeLength([{ x: 0, y: 0 }, { x: 30, y: 40 }, { x: 30, y: 140 }]), 150);
  assert.throws(() => normalizeRoute({ points: [{ x: 1, y: 2 }] }), /at least 2/);
  assert.equal(normalizeRoute({ points: [{ x: 0, y: 0 }, { x: 1.4, y: 9.6 }] }).points[1].y, 10);
});
