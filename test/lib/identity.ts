// identity.ts — a signed-in user, and what identity's binding answers about them.
import { keyRing, randomId, serviceVerifier, signAnswer, signingKey, signJws } from '@immediately-run/edge-auth';
import type { IdentityBinding } from '../../src/caller';
import { env } from './env';

export async function apiToken(uid = 'github:42', over: Record<string, unknown> = {}, key = env.TEST.user): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { iss: env.ISSUER, aud: 'api', sub: uid, tenant: 'public', iat, exp: iat + 600, jti: randomId(), provider: 'github', login: 'octocat', sid: 'A'.repeat(22), ...over };
  return signJws(Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined)), 'JWT', await signingKey(key));
}

/** That a real browser runs the page (IDENTITY_SPEC §8). */
export async function attestation(uid: string | undefined = 'github:42', over: Record<string, unknown> = {}, key = env.TEST.user): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { iss: env.ISSUER, aud: 'attest', iat, exp: iat + 600, jti: randomId(), sub: uid, ...over };
  return signJws(Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined)), 'JWT', await signingKey(key));
}

/** Checks the question as identity does, and signs the answer. */
export function fakeIdentity(state: { live?: boolean; down?: boolean } = {}): IdentityBinding {
  const answerTo = async (token: string, act: string) => {
    if (state.down) throw new Error('down');
    const { d: _, ...api } = JSON.parse(env.API_SERVICE_KEY) as JsonWebKey;
    const pairs = { api: { sessionLive: { on: () => true, sid: true }, ciVersion: { on: 'nothing' } } } as const;
    const calls = serviceVerifier({ callee: 'identity', pairs, keys: { api: await keyRing([api]) }, now: () => Date.now() });
    const outcome = await calls.verify(token, { act, on: act === 'ciVersion' ? null : { from: 'token' } });
    if (!outcome.ok) return { ok: false } as const;
    const value = act === 'ciVersion' ? { version: 1 } : { live: state.live ?? true };
    return { ok: true, answer: await signAnswer({ callee: 'identity', key: await signingKey(env.TEST.identity), now: () => Date.now() }, outcome.token, value) } as const;
  };
  return {
    getKeys: async () => (state.down ? Promise.reject(new Error('down')) : [env.TEST.userPublic]),
    sessionLive: (token) => answerTo(token, 'sessionLive'),
    ciVersion: (token) => answerTo(token, 'ciVersion'),
  };
}
