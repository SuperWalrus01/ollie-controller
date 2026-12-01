// Shared, abortable sequence plumbing used by tricks, replays and navigation.

export function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/** setTimeout that rejects with AbortError as soon as `signal` aborts. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run a declarative step list: [{cmd, waitMs}]. `finalize` commands are ALWAYS sent at the end,
 * including after an abort, so the robot is never left on raw motors.
 * Resolves true if it completed, false if aborted.
 */
export async function runSteps(steps, { send, signal, finalize = [], wait = sleep }) {
  try {
    for (const step of steps) {
      if (signal?.aborted) throw abortError();
      if (step.cmd) send(step.cmd);
      if (step.waitMs) await wait(step.waitMs, signal);
    }
    return true;
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
    return false;
  } finally {
    for (const cmd of finalize) send(cmd);
  }
}
