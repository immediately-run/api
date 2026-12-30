// caller.ts — who is calling: the user of an `api` token (IDENTITY_SPEC §6.2).
import { type AttestationVerifier, attestationVerifier, boundKeys, Budget, identityLiveness, keyRing, type Question, signingKey, type UserToken, type UserVerifier, userVerifier } from '@immediately-run/edge-auth';
import { type Env, need } from './env';
import { admitAttestation } from './limits';

/** Identity's `Internal` entrypoint, which answers with `{ok, answer}` or a refusal (IDENTITY_SPEC §5.2). */
export interface IdentityBinding {
  getKeys(): Promise<unknown[]>;
  sessionLive(token: string): Promise<{ ok: true; answer: string } | { ok: false }>;
  ciVersion(token: string): Promise<{ ok: true; answer: string } | { ok: false }>;
}

const now = () => Date.now();
interface Verifiers {
  users: UserVerifier;
  attestations: AttestationVerifier;
}
// They remember keys and sessions for a short time, so one isolate has one of each.
let verifiers: Verifiers | null = null;

async function verifiersOf(env: Env): Promise<Verifiers> {
  if (verifiers) return verifiers;
  const key = await signingKey(JSON.parse(need(env, 'API_SERVICE_KEY')));
  const theirs = await keyRing(JSON.parse(need(env, 'IDENTITY_SERVICE_KEYS')));
  const send = async (token: string, { act }: Question): Promise<string> => {
    const reply = act === 'ciVersion' ? await env.IDENTITY.ciVersion(token) : await env.IDENTITY.sessionLive(token);
    if (!reply.ok) throw new Error('identity refused');
    return reply.answer;
  };
  const issuer = need(env, 'ISSUER');
  const keys = boundKeys(() => env.IDENTITY.getKeys(), now);
  const identity = identityLiveness({ caller: 'api', key, now }, { keys: theirs, send }, () => new Budget());
  // It takes tokens of the tenant `public` only. Before it takes another's, look at /my: triggers are kept
  // by uid, and a uid is unique in its own tenant only.
  verifiers = { users: userVerifier({ issuer, audience: 'api', keys, now, identity }), attestations: attestationVerifier({ issuer, keys, now }) };
  return verifiers;
}

/** The signed-in person who sent the request, or the answer to give instead. */
export async function callerOf(request: Request, env: Env): Promise<UserToken | Response> {
  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  // The same body as the backend's, which tells the host to get another token.
  if (!token) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const outcome = await (await verifiersOf(env)).users.verify(token);
  if (outcome.ok) {
    // CI's tokens are for one use at the pre-auth, and are no person.
    return outcome.token.ci ? Response.json({ error: 'forbidden' }, { status: 403 }) : outcome.token;
  }
  if (outcome.error === 'unavailable') return unavailable(outcome.retryAfter);
  return outcome.error === 'auth-required' ? Response.json({ error: 'unauthorized' }, { status: 401 }) : Response.json({ error: 'forbidden' }, { status: 403 });
}

const unavailable = (retryAfter: number): Response => Response.json({ error: 'unavailable' }, { status: 503, headers: { 'Retry-After': String(retryAfter) } });

/**
 * Null if the request also carries a sign that a real browser runs the page (IDENTITY_SPEC §6.4, §8), or the
 * answer to give instead. It gives no rights, so it comes beside `callerOf` and never in its place.
 */
export async function refuseUnattested(request: Request, env: Env, uid: string): Promise<Response | null> {
  const outcome = await (await verifiersOf(env)).attestations.verify(request.headers.get('X-IR-Attestation'), { anonymous: false, user: uid });
  if (outcome.ok) return admitAttestation(env, outcome.token.jti);
  return outcome.error === 'unavailable' ? unavailable(outcome.retryAfter) : Response.json({ error: 'attest-required' }, { status: 403 });
}

/** For tests, which share an isolate. */
export const forgetVerifier = (): void => {
  verifiers = null;
};
