// Driving feel: modes, acceleration ramp, two-thumb and tank mappings. Pure functions.

import { norm360 } from './telemetry.js';

/** accel = how much of full speed can be added per second. rotationRate = Sphero CID 0x03 (×0.784 °/s). */
export const DRIVE_MODES = {
  beginner: { label: 'Beginner', maxSpeed: 0.25, accel: 0.8, rotationRate: 0x50 },
  normal:   { label: 'Normal',   maxSpeed: 0.45, accel: 2.0, rotationRate: 0xc8 },
  sport:    { label: 'Sport',    maxSpeed: 1.0,  accel: 6.0, rotationRate: 0xff },
};

export const TWO_THUMB_TURN_DPS = 180;   // steering rate at full right-thumb deflection
export const AXIS_DEAD_ZONE = 0.08;

/** Speeding up is limited to `accel` × 255 per second; slowing down is immediate. */
export function rampSpeed(current, desired, dtSec, accel) {
  if (desired <= current) return desired;
  const step = Math.max(1, accel * 255 * dtSec);
  return Math.min(desired, Math.round(current + step));
}

/**
 * Two-thumb: left thumb = throttle (−1…1, back = reverse), right thumb = steer (−1…1).
 * Steering turns the base heading over time; with no throttle Ollie rotates in place.
 */
export function twoThumb(baseHeading, throttle, steer, dtSec, maxSpeed, turnDps = TWO_THUMB_TURN_DPS) {
  const s = Math.abs(steer) > AXIS_DEAD_ZONE ? steer : 0;
  const heading = norm360(baseHeading + s * turnDps * dtSec);
  if (Math.abs(throttle) <= AXIS_DEAD_ZONE) return { baseHeading: heading, cmd: { heading: Math.round(heading), speed: 0 } };
  const speed = Math.round(Math.min(1, Math.abs(throttle)) * maxSpeed * 255);
  const driveHeading = throttle < 0 ? norm360(heading + 180) : heading;
  return { baseHeading: heading, cmd: { heading: Math.round(driveHeading), speed } };
}

/** Tank: each thumb drives one wheel (−1…1). Returns raw motor modes/powers. */
export function tankMotors(left, right, maxSpeed) {
  const wheel = (v) => {
    if (Math.abs(v) <= AXIS_DEAD_ZONE) return [0, 0];
    return [v > 0 ? 1 : 2, Math.round(Math.min(1, Math.abs(v)) * maxSpeed * 255)];
  };
  const [lMode, lPower] = wheel(left);
  const [rMode, rPower] = wheel(right);
  return { lMode, lPower, rMode, rPower };
}
