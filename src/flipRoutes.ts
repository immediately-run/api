// flipRoutes.ts — how the flips value comes in (the owner, `/_admin/flips`) and goes out (the
// backend, `/internal/v1/readFlips`).
import { Budget, keyRing, type OwnerSigned, type Refusal, serviceVerifier, signAnswer, signingKey, STATUS, useUp } from '@immediately-run/edge-auth';
import { isOwner } from './access';
import { type Env, need } from './env';
import { logFailure } from './log';
import { callOps } from './objects';
import type { Posted } from './ops';

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const refuse = (refusal: Refusal): Response =>
  json(STATUS[refusal.error], { error: refusal.error }, refusal.error === 'unavailable' ? { 'Retry-After': String(refusal.retryAfter) } : {});

/** Far more than every route needs, and far below what an answer may hold. */
const MAX_FLIPS = 32 * 1024;

const POST_STATUS: Record<Extract<Posted, string>, number> = { 'not-signed': 403, malformed: 422, 'not-newer': 409, 'not-a-step': 409 };

/** GET: the current value. POST: a new one. The answers say what is wrong, because only the owner sees them. */
export async function adminFlips(request: Request, env: Env): Promise<Response> {
  if (!(await isOwner(request, env))) return json(403, { error: 'forbidden' });
  if (request.method === 'GET') return json(200, { flips: await callOps(env, 'readFlips') });
  if (request.method !== 'POST') return json(405, { error: 'invalid' }, { Allow: 'GET, POST' });
  const signed = await signedIn(request);
  if (!signed) return json(400, { error: 'invalid' });
  // Edge-auth opens no answer over 256 KB, and without one the backend would refuse every route that owns a store.
  if (signed.document.length + signed.signature.length > MAX_FLIPS) return json(413, { error: 'too-long' });
  const posted = await callOps(env, 'postFlips', signed);
  return typeof posted === 'string' ? json(POST_STATUS[posted], { error: posted }) : json(200, posted);
}

async function signedIn(request: Request): Promise<OwnerSigned | null> {
  const body = (await request.json().catch(() => null)) as Partial<OwnerSigned> | null;
  return typeof body?.document === 'string' && typeof body.signature === 'string' ? { document: body.document, signature: body.signature } : null;
}

/**
 * The value for the backend, read from the object and not from a copy: the backend keeps it for
 * 30 seconds, and a flip waits for that and no more. The signed answer names the token's `jti`, so
 * nobody can give the backend an older one.
 */
export async function readFlips(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'invalid' }, { Allow: 'POST' });
  const budget = new Budget();
  const services = serviceVerifier({
    callee: 'api',
    pairs: { backend: { readFlips: { on: 'nothing' } } },
    keys: { backend: await keyRing(JSON.parse(need(env, 'BACKEND_SERVICE_KEYS'))) },
    now: Date.now,
  });
  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  const outcome = await services.verify(token, { act: 'readFlips', on: null }, budget);
  if (!outcome.ok) return refuse(outcome);
  const usedTokens = {
    use: (id: string, keepUntil: number) =>
      callOps(env, 'useToken', id, keepUntil).catch((error: unknown) => {
        // useUp makes a refusal of it and says nothing.
        logFailure('used-tokens', error);
        throw error;
      }),
  };
  const refused = await useUp(outcome.token, usedTokens, budget);
  if (refused) return refuse(refused);
  const flips = await budget.wait(() => callOps(env, 'readFlips'));
  const key = await signingKey(JSON.parse(need(env, 'API_SERVICE_KEY')));
  const answer = await signAnswer({ callee: 'api', key, now: Date.now }, outcome.token, flips);
  return new Response(answer, { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' } });
}
