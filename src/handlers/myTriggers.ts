// myTriggers.ts — a signed-in user's own triggers and runs, below /my (ASYNC_EXECUTION_SPEC §16.6, §17). Every
// request passes the one gate at the top, whatever it asks for.
import { readJson } from '../body';
import { callerOf, refuseUnattested } from '../caller';
import { isAllowedOrigin } from '../cors';
import { type Env, isTrue } from '../env';
import { admitOwner } from '../limits';
import { callOps } from '../objects';
import { matches, segmentsOf } from '../paths';
import { manualPayload, outcomeOf, ownTrigger, redelegation, rotationOf } from '../triggers/asked';
import { base64 } from '../triggers/base64';
import { MAX_TRIGGERS_PER_OWNER } from '../triggers/bounds';
import { type OwnTrigger, runView, triggerView } from '../triggers/records';
import { absent, answering, invalid, limitExceeded, notQueued, rotatedView } from './triggers';

const ok = (fields: object = {}, status = 200): Response => Response.json({ ok: true, ...fields }, { status, headers: { 'Cache-Control': 'no-store' } });
const forbidden = (reason: string): Response => Response.json({ ok: false, code: 'forbidden', reason }, { status: 403 });

export async function handle(request: Request, env: Env): Promise<Response> {
  if (!isTrue(env.PERSONAL_TRIGGERS_ENABLED)) return absent();
  if (!isAllowedOrigin(request.headers.get('Origin'), env)) return forbidden('origin not allowed');
  const caller = await callerOf(request, env);
  if (caller instanceof Response) return caller;
  const { uid } = caller;
  const unattested = await refuseUnattested(request, env, uid);
  if (unattested) return unattested;

  const segments = segmentsOf(new URL(request.url).pathname);
  const [, action] = Object.entries(ACTIONS).find(([pattern]) => matches(pattern, request.method, segments)) ?? [];
  if (!action) return absent();
  const refused = action.rate && (await admitOwner(env, uid, action.rate));
  if (refused) return refused;
  return answering(async () => {
    const body = action.reads ? await readJson(request) : null;
    if (body instanceof Response) return body;
    return body === undefined ? invalid('malformed JSON') : action.run({ env, uid, id: segments[2] ?? '', body });
  });
}

interface Asked {
  env: Env;
  uid: string;
  id: string;
  body: unknown;
}
interface Action {
  /** What it is counted as. Reading isn't. */
  rate?: 'write' | 'lease' | 'complete';
  /** Whether it takes a body. */
  reads?: true;
  run(asked: Asked): Promise<Response>;
}

const ACTIONS: Readonly<Record<string, Action>> = {
  'GET /my/triggers': { run: async ({ env, uid }) => ok({ triggers: (await callOps(env, 'listOwn', uid)).map(triggerView) }) },

  'POST /my/triggers': {
    rate: 'write',
    reads: true,
    async run({ env, uid, body }) {
      const trigger = ownTrigger(body, uid, Date.now()) as OwnTrigger;
      if (!(await callOps(env, 'createTrigger', trigger))) return limitExceeded(`at most ${MAX_TRIGGERS_PER_OWNER} triggers per user`);
      return ok({ trigger: triggerView(trigger), ...(trigger.own.kind === 'webhook' && { secret: trigger.secret }) }, 201);
    },
  },

  'DELETE /my/triggers/:id': { rate: 'write', run: async ({ env, uid, id }) => ((await callOps(env, 'removeOwn', uid, id)) ? ok() : absent()) },

  'POST /my/triggers/:id/rotate': {
    rate: 'write',
    reads: true,
    async run({ env, uid, id, body }) {
      const rotated = await callOps(env, 'rotateOwn', uid, id, rotationOf(body));
      if (rotated === 'no-endpoint') return invalid('a schedule trigger has no endpoint to rotate');
      return rotated === 'gone' ? absent() : Response.json(rotatedView(rotated), { headers: { 'Cache-Control': 'no-store' } });
    },
  },

  'POST /my/triggers/:id/delegation': {
    rate: 'write',
    reads: true,
    async run({ env, uid, id, body }) {
      const trigger = await callOps(env, 'redelegate', uid, id, redelegation(body, Date.now()));
      return trigger === 'gone' ? absent() : ok({ trigger: triggerView(trigger) });
    },
  },

  'POST /my/triggers/:id/fire': {
    rate: 'write',
    reads: true,
    async run({ env, uid, id, body }) {
      const queued = await callOps(env, 'fire', uid, id, base64(manualPayload(body)));
      return typeof queued === 'string' ? notQueued(queued) : ok({ runId: queued.runId }, 202);
    },
  },

  'GET /my/triggers/:id/runs': {
    async run({ env, uid, id }) {
      const runs = await callOps(env, 'readRuns', uid, id);
      return runs === 'gone' ? absent() : ok({ runs: runs.map(runView) });
    },
  },

  'POST /my/runs/lease': {
    rate: 'lease',
    async run({ env, uid }) {
      const leased = await callOps(env, 'leaseRun', uid);
      if (!leased) return ok({ run: null });
      const { run, trigger, runToken, expiresAt } = leased;
      const { runId, triggerId, kind, eventId, receivedAt, payload } = run;
      const { label, entryPoint, delegation } = trigger.own;
      return ok({ run: { runId, triggerId, label, kind, eventId, receivedAt, payloadBase64: payload ?? '', program: trigger.program, entryPoint, pin: trigger.pin, delegation, runToken, leaseExpiresAt: expiresAt } });
    },
  },

  'POST /my/runs/:id/complete': {
    rate: 'complete',
    reads: true,
    async run({ env, uid, id, body }) {
      const { runToken } = (body ?? {}) as { runToken?: unknown };
      if (typeof runToken !== 'string') return absent();
      return (await callOps(env, 'completeRun', uid, id, runToken, outcomeOf(body))) ? ok() : absent();
    },
  },
};
