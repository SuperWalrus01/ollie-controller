import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checksum, encode, Commands, ResponseParser, parsePowerState, JoystickMath } from '../protocol.js';

const arr = (u8) => Array.from(u8);
const reply = (seq, data = []) => {
  const body = [0x00, seq, data.length + 1, ...data];
  return [0xff, 0xff, ...body, checksum(body)];
};

test('Set RGB red, SEQ 0 = known-good vector', () => {
  assert.deepEqual(arr(encode(Commands.setRGB(0xff, 0, 0), 0)),
    [0xff, 0xff, 0x02, 0x20, 0x00, 0x05, 0xff, 0x00, 0x00, 0x01, 0xd8]);
});

test('checksum wraps mod 256', () => {
  assert.equal(checksum([0x02, 0x20, 0x00, 0x05, 0xff, 0x00, 0x00, 0x01]), 0xd8);
});

test('roll is no-response and heading is big-endian', () => {
  const b = arr(encode(Commands.roll(0x80, 300), 7));
  assert.equal(b[1], 0xfe);
  assert.deepEqual(b.slice(2, 6), [0x02, 0x30, 0x07, 0x05]);
  assert.deepEqual(b.slice(6, 10), [0x80, 0x01, 0x2c, 0x01]);
  assert.equal(b.at(-1), checksum(b.slice(2, -1)));
});

test('roll normalises heading', () => {
  assert.deepEqual(Commands.roll(0, 360).data.slice(1, 3), [0, 0]);
  assert.deepEqual(Commands.roll(0, -90).data.slice(1, 3), [0x01, 0x0e]);
});

test('power state command', () => {
  assert.deepEqual(arr(encode(Commands.powerState(), 0)), [0xff, 0xff, 0x00, 0x20, 0x00, 0x01, 0xde]);
});

test('stop on disconnect', () => {
  assert.deepEqual(Commands.stopOnDisconnect(), { did: 2, cid: 0x37, data: [0, 0, 0, 1] });
});

test('parser: simple reply', () => {
  assert.deepEqual(new ResponseParser().feed(reply(3)), [{ kind: 'reply', mrsp: 0, seq: 3, data: [] }]);
});

test('parser: reassembles across chunks', () => {
  const p = new ResponseParser();
  const pkt = reply(9, [1, 2, 1, 0x8a, 0, 12, 2, 0x58]);
  assert.deepEqual(p.feed(pkt.slice(0, 4)), []);
  assert.deepEqual(p.feed(pkt.slice(4, 9)), []);
  assert.deepEqual(p.feed(pkt.slice(9)), [{ kind: 'reply', mrsp: 0, seq: 9, data: [1, 2, 1, 0x8a, 0, 12, 2, 0x58] }]);
});

test('parser: two packets in one chunk', () => {
  assert.equal(new ResponseParser().feed([...reply(1), ...reply(2, [0xaa])]).length, 2);
});

test('parser: async collision', () => {
  const body = [0x07, 0x00, 0x03, 0x11, 0x22];
  assert.deepEqual(new ResponseParser().feed([0xff, 0xfe, ...body, checksum(body)]),
    [{ kind: 'async', id: 0x07, data: [0x11, 0x22] }]);
});

test('parser: bad checksum skipped, resyncs', () => {
  const p = new ResponseParser();
  const bad = reply(1, [5]); bad[bad.length - 1] ^= 0xff;
  assert.deepEqual(p.feed([0x00, 0x13, ...bad, ...reply(2)]), [{ kind: 'reply', mrsp: 0, seq: 2, data: [] }]);
  assert.ok(p.dropped > 0);
});

test('power state decode', () => {
  const p = parsePowerState([0x01, 0x02, 0x01, 0x8a, 0x00, 0x0c, 0x02, 0x58]);
  assert.equal(p.state, 'ok');
  assert.ok(Math.abs(p.voltage - 3.94) < 1e-9);
  assert.equal(p.chargeCount, 12);
  assert.equal(p.secondsSinceCharge, 600);
  assert.ok(p.percent === 67 || p.percent === 68);
});

test('joystick headings: up 0, right 90, down 180, left 270', () => {
  assert.equal(JoystickMath.heading(0, 1), 0);
  assert.equal(JoystickMath.heading(1, 0), 90);
  assert.equal(JoystickMath.heading(0, -1), 180);
  assert.equal(JoystickMath.heading(-1, 0), 270);
  assert.equal(JoystickMath.heading(-1, 1), 315);
});

test('joystick dead zone and speed cap', () => {
  assert.equal(JoystickMath.drive(0.05, 0.05, 1), null);
  assert.deepEqual(JoystickMath.drive(0, 1, 0.35), { heading: 0, speed: 89 });
  assert.deepEqual(JoystickMath.drive(1, 1, 1), { heading: 45, speed: 255 });
  assert.deepEqual(JoystickMath.drive(0, -0.5, 1), { heading: 180, speed: 128 });
});
