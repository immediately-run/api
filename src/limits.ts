// limits.ts — the budgets, with the numbers that the backend had.
import type { Env } from './env';
import type { Admission, Limit } from './limiter';
import { logFailure } from './log';
import { callLimiter } from './objects';

const MINUTE = 60_000;
const RELAY: Limit = { windowMs: MINUTE, max: 60 };
const COMMIT: Limit = { windowMs: MINUTE, max: 30 };
const PULLS_PER_APP: Limit = { windowMs: 60 * MINUTE, max: 10 };
const PULLS_PER_USER: Limit = { windowMs: 24 * 60 * MINUTE, max: 50 };

const tooMany = (retryAfter: number): Response =>
  Response.json({ ok: false, code: 'rate-limited', reason: `rate limit exceeded; retry in ${retryAfter}s` }, { status: 429, headers: { 'Retry-After': String(retryAfter) } });

/**
 * For limits that only protect capacity: without an answer the request goes on, and every check of
 * what the caller may do still runs. Null if it may go on.
 */
async function capacity(env: Env, key: string, limit: Limit): Promise<Response | null> {
  try {
    const admission = await callLimiter(env, key, limit);
    return admission.allowed ? null : tooMany(admission.retryAfter);
  } catch (error) {
    logFailure('rate-limit', error);
    return null;
  }
}

export const admitRelay = (env: Env, route: 'lfs-batch' | 'lfs-object' | 'lfs-upload', uid: string): Promise<Response | null> => capacity(env, `${route}:${uid}`, RELAY);

export const admitCommit = (env: Env, uid: string): Promise<Response | null> => capacity(env, `contribute-commit:${uid}`, COMMIT);

/**
 * Opening pull requests in the user's name is what a hostile app would spend, so this budget is
 * about authority: a throw means that nobody counted, and then there is no pull request. The app's
 * own budget comes first, so a hostile app uses up its own and not the user's.
 */
export async function takePullRequest(env: Env, uid: string, appKey: string): Promise<{ bound: 'per-app' | 'per-uid' | null; retryAfter: number }> {
  const refused = (bound: 'per-app' | 'per-uid', admission: Admission & { allowed: false }) => ({ bound, retryAfter: admission.retryAfter });
  const perApp = await callLimiter(env, `contribute-pr:${uid}:${appKey}`, PULLS_PER_APP);
  if (!perApp.allowed) return refused('per-app', perApp);
  const perUser = await callLimiter(env, `contribute-pr-uid:${uid}`, PULLS_PER_USER);
  return perUser.allowed ? { bound: null, retryAfter: 0 } : refused('per-uid', perUser);
}
