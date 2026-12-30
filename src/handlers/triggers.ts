// triggers.ts — where outside bytes come in, and the operator's routes for a tenant's triggers
// (ASYNC_EXECUTION_SPEC §15).
//
// The order of `deliver` is what makes it safe: count, read the endpoint's own record, verify, and only then
// touch anything else. Nothing here ever makes a call that a delivery chose (R-AX-24), and an endpoint
// that is unknown, deleted, or sent a wrong signature gives the same answer.
import { readAtMost, readJson } from '../body';
import { callerOf } from '../caller';
import { type Env, isTrue } from '../env';
import { logFailure } from '../log';
import { admitDelivery } from '../limits';
import { callOps } from '../objects';
import { clientAddress } from '../proxy';
import { segmentsOf } from '../paths';
import { Invalid, rotationOf, tenantTrigger } from '../triggers/asked';
import { base64 } from '../triggers/base64';
import { MAX_DELIVERY_BYTES, MAX_QUEUED_RUNS } from '../triggers/bounds';
import { enqueue } from '../triggers/queue';
import { deliveriesUrl } from '../triggers/records';
import { verify } from '../triggers/secrets';
import type { Delivery, Queued, Rotated } from '../triggers/store';

const json = (status: number, body: object): Response => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export const absent = (): Response => json(404, { ok: false, code: 'absent' });
export const invalid = (reason: string): Response => json(400, { ok: false, code: 'invalid', reason });
export const limitExceeded = (reason: string): Response => json(429, { ok: false, code: 'limit-exceeded', reason });
const down = (): Response => json(503, { ok: false, code: 'unavailable' });

/** Why a run wasn't queued. */
export function notQueued(why: Extract<Queued, string>): Response {
  if (why === 'gone') return absent();
  return why === 'full' ? limitExceeded(`the trigger already has ${MAX_QUEUED_RUNS} queued runs`) : json(409, { ok: false, code: why });
}

const idOf = (request: Request): string => segmentsOf(new URL(request.url).pathname)[1] ?? '';

export async function deliver(request: Request, env: Env): Promise<Response> {
  const endpointId = idOf(request);
  const refused = await admitDelivery(env, endpointId, await clientAddress(request, env));
  if (refused) return refused;
  const body = await readAtMost(request.body, MAX_DELIVERY_BYTES);
  if (!body) return json(413, { ok: false, code: 'limit-exceeded' });

  let endpoint;
  try {
    endpoint = await callOps(env, 'readEndpoint', endpointId);
  } catch (error) {
    // The source tries again after a 503. A 404 would be final.
    logFailure('trigger-endpoint', error);
    return down();
  }
  // A schedule takes no deliveries, and with the setting off no user's trigger does (R-AX-47).
  if (!endpoint || (endpoint.kind !== null && (endpoint.kind === 'schedule' || !isTrue(env.PERSONAL_TRIGGERS_ENABLED)))) return absent();
  const verdict = await verify(endpoint, body, request.headers, Date.now());
  const eventId = request.headers.get('X-IR-Event-Id');
  // Without an event id nobody could tell a second sending from a second event (§15.4).
  if (!verdict || !eventId || eventId.length > 256) return absent();

  const delivery: Delivery = { runId: crypto.randomUUID(), eventId, payload: base64(body), receivedAt: Date.now(), verdict };
  try {
    const queued = await callOps(env, 'deliver', endpointId, delivery);
    return typeof queued === 'string' ? notQueued(queued) : json(202, { ok: true, outcome: queued.outcome, deliveryId: queued.runId });
  } catch (error) {
    logFailure('trigger-delivery', error);
  }
  try {
    await enqueue(env, endpointId, delivery);
    return json(202, { ok: true, outcome: 'accepted', deliveryId: delivery.runId });
  } catch (error) {
    // Nothing has it, so nobody may say that it was accepted.
    logFailure('trigger-enqueue', error);
    return down();
  }
}

/** A tenant's triggers are its owner's to manage (R-AX-19), and `public` belongs to the operator. */
async function refuseOthers(request: Request, env: Env): Promise<Response | null> {
  const caller = await callerOf(request, env);
  if (caller instanceof Response) return caller;
  return caller.roles.includes('operator') ? null : json(403, { ok: false, code: 'forbidden', reason: 'trigger management is a tenant-owner act' });
}

/** The secret is in this answer and never in another. */
export async function create(request: Request, env: Env): Promise<Response> {
  return (await refuseOthers(request, env)) ?? answering(async () => {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    const trigger = tenantTrigger(body, Date.now());
    if (!(await callOps(env, 'createTrigger', trigger))) return json(409, { ok: false, code: 'conflict', reason: 'a trigger with this id already exists for the tenant' });
    const { tenantId, endpointId, secret } = trigger;
    return json(201, { ok: true, tenantId, endpointId, secret, deliveriesUrl: deliveriesUrl(endpointId) });
  });
}

export async function remove(request: Request, env: Env): Promise<Response> {
  const endpointId = idOf(request);
  return (await refuseOthers(request, env)) ?? answering(async () => ((await callOps(env, 'removeTrigger', endpointId)) ? json(200, { ok: true, retired: endpointId }) : absent()));
}

export async function rotate(request: Request, env: Env): Promise<Response> {
  return (await refuseOthers(request, env)) ?? answering(async () => {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    const rotated = await callOps(env, 'rotateTrigger', idOf(request), rotationOf(body));
    if (rotated === 'gone') return absent();
    return json(200, { ...rotatedView(rotated), ...(rotated.endpointId && { endpointId: rotated.endpointId }) });
  });
}

export const rotatedView = ({ endpointId, ...secret }: Rotated): object => ({ ok: true, ...secret, ...(endpointId && { deliveriesUrl: deliveriesUrl(endpointId) }) });

/** Run a handler of a store: what the caller got wrong is a 400, and after a fault nothing is assumed to have happened. */
export async function answering(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Invalid) return invalid(error.message);
    logFailure('triggers', error);
    return down();
  }
}
