// caller.ts — who is calling: the user of an `api` token (IDENTITY_SPEC §6.2).
import { boundKeys, Budget, identityLiveness, keyRing, type Question, signingKey, type UserToken, type UserVerifier, userVerifier } from '@immediately-run/edge-auth';
import { type Env, need } from './env';

/** Identity's `Internal` entrypoint, which answers with `{ok, answer}` or a refusal (IDENTITY_SPEC §5.2). */
export interface IdentityBinding {
  getKeys(): Promise<unknown[]>;
  sessionLive(token: string): Promise<{ ok: true; answer: string } | { ok: false }>;
  ciVersion(token: string): Promise<{ ok: true; answer: string } | { ok: false }>;
}

const now = () => Date.now();
// It remembers keys and sessions for a short time, so one isolate has one.
let verifier: UserVerifier | null = null;

async function verifierOf(env: Env): Promise<UserVerifier> {
  if (verifier) return verifier;
  const key = await signingKey(JSON.parse(need(env, 'API_SERVICE_KEY')));
  const keys = await keyRing(JSON.parse(need(env, 'IDENTITY_SERVICE_KEYS')));
  const send = async (token: string, { act }: Question): Promise<string> => {
    const reply = act === 'ciVersion' ? await env.IDENTITY.ciVersion(token) : await env.IDENTITY.sessionLive(token);
    if (!reply.ok) throw new Error('identity refused');
    return reply.answer;
  };
  verifier = userVerifier({
    issuer: need(env, 'ISSUER'),
    audience: 'api',
    keys: boundKeys(() => env.IDENTITY.getKeys(), now),
    now,
    identity: identityLiveness({ caller: 'api', key, now }, { keys, send }, () => new Budget()),
  });
  return verifier;
}

/** The signed-in person who sent the request, or the answer to give instead. */
export async function callerOf(request: Request, env: Env): Promise<UserToken | Response> {
  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  // The same body as the backend's, which tells the host to get another token.
  if (!token) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const outcome = await (await verifierOf(env)).verify(token);
  if (outcome.ok) {
    // CI's tokens are for one use at the pre-auth, and are no person.
    return outcome.token.ci ? Response.json({ error: 'forbidden' }, { status: 403 }) : outcome.token;
  }
  if (outcome.error === 'unavailable') return Response.json({ error: 'unavailable' }, { status: 503, headers: { 'Retry-After': String(outcome.retryAfter) } });
  return outcome.error === 'auth-required' ? Response.json({ error: 'unauthorized' }, { status: 401 }) : Response.json({ error: 'forbidden' }, { status: 403 });
}

/** For tests, which share an isolate. */
export const forgetVerifier = (): void => {
  verifier = null;
};
