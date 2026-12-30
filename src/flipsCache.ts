// flipsCache.ts — what this isolate knows of the flips value (plan 07 §1.4). It asks the `ops` object
// again after 30 seconds, and the operator waits two minutes after a flip, so every isolate obeys by then.
import type { Env } from './env';
import { checkFlips } from './flips';
import { logFailure } from './log';
import { callOps } from './objects';
import type { Flips } from './routes';

const MAX_AGE_MS = 30_000;

let kept: { askedAt: number; version: number; routes: Flips } | null = null;

/** Null before the owner's first value, and while the object can't be asked. Neither is kept. */
export async function currentFlips(env: Env): Promise<Flips | null> {
  const askedAt = Date.now();
  if (kept && askedAt >= kept.askedAt && askedAt - kept.askedAt < MAX_AGE_MS) return kept.routes;
  try {
    const signed = await callOps(env, 'readFlips');
    const value = signed && (await checkFlips(signed, env));
    if (!value || typeof value === 'string') {
      logFailure('flips', null);
      return null;
    }
    // Two requests can ask at once. The version only goes up, so an answer that comes late changes nothing.
    if (!kept || value.version >= kept.version) kept = { askedAt, ...value };
    return kept.routes;
  } catch (error) {
    logFailure('flips', error);
    return null;
  }
}

/** For tests, which share an isolate. */
export const forgetFlips = (): void => {
  kept = null;
};
