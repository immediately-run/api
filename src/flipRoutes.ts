// flipRoutes.ts — how the flips value comes in: the owner posts it to `/_admin/flips`.
import type { OwnerSigned } from '@immediately-run/edge-auth';
import { isOwner } from './access';
import type { Env } from './env';
import { callOps } from './objects';
import type { Posted } from './ops';

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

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
