// limits.ts — the budgets, with the numbers that the backend had.
import type { Env } from './env';
import type { Admission, Limit } from './limiter';
import { logFailure } from './log';
import { callLimiter } from './objects';

const MINUTE = 60_000;
const RELAY: Limit = { windowMs: MINUTE, max: 60 };
const COMMIT: Limit = { windowMs: MINUTE, max: 30 };
const ATTESTATION: Limit = { windowMs: MINUTE, max: 60 };
const OWN_TRIGGERS = { write: { windowMs: MINUTE, max: 30 }, lease: { windowMs: MINUTE, max: 12 }, complete: { windowMs: MINUTE, max: 60 } };
const DELIVERIES_TO_ENDPOINT: Limit = { windowMs: MINUTE, max: 60 };
const DELIVERIES_FROM_ADDRESS: Limit = { windowMs: MINUTE, max: 120 };
const PULLS_PER_APP: Limit = { windowMs: 60 * MINUTE, max: 10 };
const PULLS_PER_USER: Limit = { windowMs: 24 * 60 * MINUTE, max: 50 };

const tooMany = (retryAfter: number): Response =>
  Response.json({ ok: false, code: 'rate-limited', reason: `rate limit exceeded; retry in ${retryAfter}s` }, { status: 429, headers: { 'Retry-After': String(retryAfter) } });

/**
 * For limits that only protect capacity: without an answer the request goes on, and every check of
 * what the caller may do still runs. Null if it may go on.
 */
async function capacity(env: Env, key: string, limit: Limit, refuse = tooMany): Promise<Response | null> {
  try {
    const admission = await callLimiter(env, key, limit);
    return admission.allowed ? null : refuse(admission.retryAfter);
  } catch (error) {
    logFailure('rate-limit', error);
    return null;
  }
}

export const admitRelay = (env: Env, route: 'lfs-batch' | 'lfs-object' | 'lfs-upload', uid: string): Promise<Response | null> => capacity(env, `${route}:${uid}`, RELAY);

export const admitCommit = (env: Env, uid: string): Promise<Response | null> => capacity(env, `contribute-commit:${uid}`, COMMIT);

/** One attestation token may be used for several requests (IDENTITY_SPEC §6.4). */
export const admitAttestation = (env: Env, jti: string): Promise<Response | null> => capacity(env, `attestation:${jti}`, ATTESTATION);

/** Completions are counted apart, so that a burst of the others can't lose a finished run's result. */
export const admitOwner = (env: Env, uid: string, kind: keyof typeof OWN_TRIGGERS): Promise<Response | null> => capacity(env, `personal-trigger-${kind}:${uid}`, OWN_TRIGGERS[kind]);

/** An outside sender reads this answer, so it stays as it was. */
const shed = (retryAfterSeconds: number): Response =>
  Response.json({ ok: false, code: 'rate-limited', retryAfterSeconds }, { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } });

export const admitDelivery = async (env: Env, endpointId: string, address: string): Promise<Response | null> =>
  (await capacity(env, `trigger-ingress-ep:${endpointId}`, DELIVERIES_TO_ENDPOINT, shed)) ?? capacity(env, `trigger-ingress-ip:${address}`, DELIVERIES_FROM_ADDRESS, shed);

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
