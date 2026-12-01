// Trick definitions. All the numbers to tune on the real robot are in TRICK_DEFAULTS.
// Tricks are plain step lists run by runSteps() in sequence.js.

import { Commands } from './protocol.js';

export const TRICK_DEFAULTS = {
  spin:  { power: 200, ms: 1000 },                                          // Spin left / right
  flip:  { forwardPower: 255, forwardMs: 400, reversePower: 255, reverseMs: 250 },
  boost: { ms: 1500 },
};

export const TRICKS = [
  { id: 'spinLeft', label: '↺ Spin L' },
  { id: 'spinRight', label: '↻ Spin R' },
  { id: 'flip', label: '⤴ Flip' },
  { id: 'boost', label: '⚡ Boost' },
];

/** Slider definitions for the hidden tune panel. */
export const TUNE_SCHEMA = [
  { group: 'spin', key: 'power', label: 'Spin power', min: 50, max: 255, step: 5 },
  { group: 'spin', key: 'ms', label: 'Spin time (ms)', min: 200, max: 3000, step: 50 },
  { group: 'flip', key: 'forwardPower', label: 'Flip fwd power', min: 100, max: 255, step: 5 },
  { group: 'flip', key: 'forwardMs', label: 'Flip fwd (ms)', min: 100, max: 1000, step: 25 },
  { group: 'flip', key: 'reversePower', label: 'Flip rev power', min: 100, max: 255, step: 5 },
  { group: 'flip', key: 'reverseMs', label: 'Flip rev (ms)', min: 50, max: 800, step: 25 },
  { group: 'boost', key: 'ms', label: 'Boost time (ms)', min: 300, max: 4000, step: 100 },
];

const M = { off: 0, fwd: 1, rev: 2 };
const raw = (lMode, lPow, rMode, rPow) => Commands.rawMotors(lMode, lPow, rMode, rPow);
const motorsOff = () => raw(M.off, 0, M.off, 0);

/** Merge saved tuning over the defaults (ignores junk from storage). */
export function mergeTuning(saved) {
  const out = structuredClone(TRICK_DEFAULTS);
  for (const { group, key, min, max } of TUNE_SCHEMA) {
    const v = Number(saved?.[group]?.[key]);
    if (Number.isFinite(v)) out[group][key] = Math.min(max, Math.max(min, v));
  }
  return out;
}

export function buildTrick(id, cfg = TRICK_DEFAULTS) {
  const { spin, flip, boost } = cfg;
  switch (id) {
    case 'spinRight': return [
      { cmd: raw(M.fwd, spin.power, M.rev, spin.power), waitMs: spin.ms },
      { cmd: motorsOff() },
      { cmd: Commands.setStabilization(true) },
    ];
    case 'spinLeft': return [
      { cmd: raw(M.rev, spin.power, M.fwd, spin.power), waitMs: spin.ms },
      { cmd: motorsOff() },
      { cmd: Commands.setStabilization(true) },
    ];
    case 'flip': return [
      { cmd: raw(M.fwd, flip.forwardPower, M.fwd, flip.forwardPower), waitMs: flip.forwardMs },
      { cmd: raw(M.rev, flip.reversePower, M.rev, flip.reversePower), waitMs: flip.reverseMs },
      { cmd: motorsOff() },
      { cmd: Commands.setStabilization(true) },
    ];
    case 'boost': return [
      { cmd: Commands.boost(true), waitMs: boost.ms },
      { cmd: Commands.boost(false) },
    ];
    default: throw new Error(`unknown trick ${id}`);
  }
}

/**
 * Always sent after a trick, completed or aborted: both motors off, stabilization on, roll 0.
 * Roll uses wantsResponse so it is queued in order (not merged into the latest-wins drive slot).
 */
export function trickFinalizer(id, heading) {
  const cmds = [motorsOff(), Commands.setStabilization(true), Commands.roll(0, heading, true)];
  if (id === 'boost') cmds.unshift(Commands.boost(false));
  return cmds;
}
