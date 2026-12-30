// triggers.test.ts — webhooks from outside, a user's own triggers, and the runs (ASYNC_EXECUTION_SPEC §15 to §17).
import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { macKey, macOf } from '@immediately-run/edge-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { callOps, opsId } from '../src/objects';
import { DELEGATION_MAX_MS, LEASE_MS, MAX_ATTEMPTS, MAX_DELIVERY_BYTES, MAX_QUEUED_RUNS, MAX_TRIGGERS_PER_OWNER, QUEUED_RUN_MAX_AGE_MS, REPLAY_WINDOW_MS, SECRET_OVERLAP_MS } from '../src/triggers/bounds';
import { TRIGGER_ROUTES } from '../src/triggers/import';
import { runTokenId } from '../src/triggers/secrets';
import worker from '../src/worker';
import { call, env } from './lib/env';
import { apiToken, attestation, fakeIdentity } from './lib/identity';
import { askHere, askMine, flipHere, outside, withoutLimiter } from './lib/local';

const START = Date.UTC(2096, 0, 1);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PIN = 'a'.repeat(40);
const ON = { PERSONAL_TRIGGERS_ENABLED: '1' };
let sent: unknown[];
beforeEach(async () => {
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await flipHere(...TRIGGER_ROUTES);
  // Whatever a delivery says, nothing here may call anybody (R-AX-24).
  sent = outside(() => new Response('?'));
});
afterEach(async () => {
  expect(sent).toEqual([]);
  vi.useRealTimers();
  await reset();
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const read = async (answer: Response | Promise<Response>): Promise<any> => {
  const got = await answer;
  return { status: got.status, ...((await got.json()) as object) };
};
const sql = (query: string, ...values: SqlStorageValue[]) => runInDurableObject(env.OPS.get(opsId(env)), (_, state) => state.storage.sql.exec(query, ...values).toArray());

const hmac = async (secret: string, text: string): Promise<string> => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
};
const signature = async (secret: string, body: string, at = Date.now()) => {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${await hmac(secret, `${t}.${body}`)}`;
};
interface Webhook {
  secret: string;
  deliveriesUrl: string;
}
let events = 0;
const deliver = async ({ secret, deliveriesUrl }: Webhook, { body = 'hello', event = `e${(events += 1)}` as string | null, headers = {}, over = ON }: { body?: string; event?: string | null; headers?: Record<string, string>; over?: Partial<Env> } = {}) =>
  call(new Request(`https://api.example${deliveriesUrl}`, { method: 'POST', headers: { 'X-IR-Signature': await signature(secret, body), 'CF-Connecting-IP': '203.0.113.7', ...(event === null ? {} : { 'X-IR-Event-Id': event }), ...headers }, body }), over);

const operator = { over: { IDENTITY: fakeIdentity() } };
const asOperator = async (path: string, body: unknown = {}, method = 'POST') => askHere(path, body, { method, token: await apiToken('github:1', { roles: ['operator'] }), ...operator });
const TENANTS = { tenantId: 'public', triggerId: 'on-push', program: 'github.com/ir/job', pin: PIN, signing: 'hmac-sha256' };
const tenantHook = async (over = {}): Promise<Webhook & { endpointId: string }> => read(asOperator('/triggers', { ...TENANTS, ...over }));

const delegation = (over = {}) => ({ endpoints: [{ origin: 'https://api.example.com', methods: ['GET'] }], spaces: [], expiresAt: Date.now() + 30 * 24 * HOUR, ...over });
const mine = (over = {}) => ({ label: 'Mine', program: 'github.com/me/job', entryPoint: 'run', pin: PIN, kind: 'webhook', signing: 'hmac-sha256', delegation: delegation(), ...over });
const schedule = (over = {}) => mine({ kind: 'schedule', signing: undefined, schedule: { everyMinutes: 60 }, ...over });
const make = async (over = {}, uid?: string): Promise<{ triggerId: string } & Webhook> => {
  const { status, trigger, secret } = await read(askMine('POST /triggers', mine(over), { ...(uid && { uid }) }));
  expect(status).toBe(201);
  return { triggerId: trigger.triggerId, deliveriesUrl: trigger.deliveriesUrl, secret };
};
const lease = async (uid?: string) => (await read(askMine('POST /runs/lease', {}, { ...(uid && { uid }), over: withoutLimiter }))).run;
const complete = (run: { runId: string; runToken: string }, report: object = { outcome: 'succeeded' }, uid = 'github:42') => askMine(`POST /runs/${run.runId}/complete`, { runToken: run.runToken, ...report }, { uid, over: withoutLimiter });
const runs = async (triggerId: string) => (await read(askMine(`GET /triggers/${triggerId}/runs`))).runs;
const states = async (triggerId: string) => (await runs(triggerId)).map(({ state, code }: { state: string; code?: string }) => (code ? `${state}:${code}` : state));

describe('a delivery', () => {
  it('is accepted once, and its second sending is a duplicate', async () => {
    const hook = await tenantHook();
    const first = await read(deliver(hook, { event: 'x', body: '{"a":1}' }));
    expect(first).toEqual({ status: 202, ok: true, outcome: 'accepted', deliveryId: expect.any(String) });
    expect(await read(deliver(hook, { event: 'x', body: '{"a":1}' }))).toEqual({ ...first, outcome: 'duplicate' });
    expect((await read(deliver(hook, { event: 'y' }))).outcome).toBe('accepted');
    expect(await sql('SELECT state, payload, verdict, sweepAt FROM runs WHERE eventId = ?', 'x')).toEqual([{ state: 'delivered', payload: btoa('{"a":1}'), verdict: 'ok', sweepAt: null }]);
  });

  it('gets one and the same answer for everything that isn’t right', async () => {
    const hook = await tenantHook();
    const wrong = await Promise.all([
      deliver({ ...hook, deliveriesUrl: `/api/v1/triggers/ep_${'0'.repeat(64)}/deliveries` }),
      deliver({ ...hook, secret: `irs_${'0'.repeat(64)}` }),
      deliver(hook, { event: null }),
      deliver(hook, { event: 'e'.repeat(257) }),
      deliver(hook, { headers: { 'X-IR-Signature': '' } }),
      deliver(hook, { headers: { 'X-IR-Signature': 't=1' } }),
      // The scheme of the trigger counts, and not that of the request (R-AX-21).
      deliver(hook, { headers: { 'X-IR-Signature': '', 'X-IR-Secret': hook.secret } }),
    ]);
    const answers = await Promise.all(wrong.map(async (answer) => [answer.status, await answer.text(), [...answer.headers.keys()].sort().join()]));
    expect(answers[0]?.slice(0, 2)).toEqual([404, '{"ok":false,"code":"absent"}']);
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(await sql('SELECT * FROM runs')).toEqual([]);
  });

  it('must be signed now', async () => {
    const hook = await tenantHook();
    const at = async (ms: number) => (await deliver(hook, { headers: { 'X-IR-Signature': await signature(hook.secret, 'hello', Date.now() + ms) } })).status;
    expect([await at(-REPLAY_WINDOW_MS), await at(-REPLAY_WINDOW_MS - 1000), await at(1000)]).toEqual([202, 404, 404]);
  });

  it('without a signing scheme carries the secret, and never the endpoint id', async () => {
    const hook = await tenantHook({ signing: 'none' });
    const by = async (secret: string) => (await deliver(hook, { headers: { 'X-IR-Signature': '', 'X-IR-Secret': secret } })).status;
    expect([await by(hook.secret), await by(hook.endpointId), await by('')]).toEqual([202, 404, 404]);
  });

  it('is refused whole if it is too long', async () => {
    const hook = await tenantHook();
    expect((await deliver(hook, { body: 'x'.repeat(MAX_DELIVERY_BYTES) })).status).toBe(202);
    expect(await read(deliver(hook, { body: 'x'.repeat(MAX_DELIVERY_BYTES + 1) }))).toEqual({ status: 413, ok: false, code: 'limit-exceeded' });
  });

  it('is counted for its endpoint and for its sender, before anything is read', async () => {
    const nowhere = { secret: 'x', deliveriesUrl: '/api/v1/triggers/ep_1/deliveries' };
    const ask = (id: number, from: string) => deliver({ ...nowhere, deliveriesUrl: `/api/v1/triggers/ep_${id}/deliveries` }, { headers: { 'CF-Connecting-IP': from } });
    for (let i = 0; i < 60; i += 1) expect((await ask(1, `192.0.2.${i}`)).status).toBe(404);
    const shed = await ask(1, '192.0.2.200');
    expect([shed.status, shed.headers.get('Retry-After')]).toEqual([429, '60']);
    expect(await shed.json()).toEqual({ ok: false, code: 'rate-limited', retryAfterSeconds: 60 });
    for (let i = 0; i < 120; i += 1) expect((await ask(100 + i, '198.51.100.1')).status).toBe(404);
    expect((await ask(300, '198.51.100.1')).status).toBe(429);
    // The backend's old address passes requests on, and says whose they are. Anybody else is not believed.
    const passed = (proof: string) => deliver({ ...nowhere, deliveriesUrl: `/api/v1/triggers/ep_${proof.length + 400}/deliveries` }, { headers: { 'CF-Connecting-IP': '198.51.100.1', 'X-IR-Client-IP': '203.0.113.9', 'X-IR-Proxy-Auth': proof } });
    expect([(await passed(env.PROXY_SECRET)).status, (await passed('no')).status]).toEqual([404, 429]);
  });

  it('is refused with a 503, which its source tries again, while the endpoint can’t be read', async () => {
    const hook = await tenantHook();
    expect(await read(deliver(hook, { over: { OPS_CALL_KEY: '' } }))).toMatchObject({ status: 503 });
  });
});

describe('the queue for deliveries', () => {
  /** An `ops` object that can say where a delivery goes and then can't take it. */
  const failing = async (run: () => Promise<void>) => {
    await runInDurableObject(env.OPS.get(opsId(env)), (ops) => {
      const verbs = ops.verbs as { deliver: unknown };
      const { deliver: own } = verbs;
      verbs.deliver = (...args: unknown[]) => {
        verbs.deliver = own;
        throw new Error(`down ${args.length}`);
      };
    });
    await run();
  };
  const outcomeOf = async (body: unknown, over: Partial<Env> = {}, attempts = 1): Promise<string> => {
    const seen: string[] = [];
    const message = { body, attempts, ack: () => seen.push('ack'), retry: ({ delaySeconds }: { delaySeconds: number }) => seen.push(`retry ${delaySeconds}`) };
    await worker.queue({ queue: 'trigger-deliveries', messages: [message] } as unknown as MessageBatch, { ...env, ...over });
    return seen.join();
  };

  it('takes what the object can’t take, and gives it to the object once', async () => {
    const hook = await tenantHook();
    const messages: unknown[] = [];
    const DELIVERIES = { send: async (message: unknown) => void messages.push(message) } as unknown as Env['DELIVERIES'];
    let accepted: any;
    await failing(async () => {
      accepted = await read(deliver(hook, { event: 'q', over: { ...ON, DELIVERIES } }));
    });
    expect(accepted).toMatchObject({ status: 202, outcome: 'accepted' });
    expect(await sql('SELECT * FROM runs')).toEqual([]);
    expect([await outcomeOf(messages[0]), await outcomeOf(messages[0])]).toEqual(['ack', 'ack']);
    // The queue may give a message twice, and the source may send the event again.
    expect(await read(deliver(hook, { event: 'q' }))).toMatchObject({ outcome: 'duplicate', deliveryId: accepted.deliveryId });
    expect(await sql('SELECT runId FROM runs')).toEqual([{ runId: accepted.deliveryId }]);
  });

  it('accepts nothing if neither takes it', async () => {
    const hook = await tenantHook();
    const DELIVERIES = { send: async () => Promise.reject(new Error('down')) } as unknown as Env['DELIVERIES'];
    await failing(async () => expect(await read(deliver(hook, { over: { ...ON, DELIVERIES } }))).toEqual({ status: 503, ok: false, code: 'unavailable' }));
  });

  it('drops a message that this Worker didn’t write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { endpointId } = await tenantHook();
    const body = JSON.stringify([endpointId, { runId: 'r', eventId: 'e', payload: '', receivedAt: Date.now(), verdict: 'ok' }]);
    const by = async (secret: string, label = 'ir-trigger-delivery-v1', text = body) => ({ body, mac: await macOf(await macKey(secret), label, [text]) });
    const foreign = [null, 'x', {}, { body }, { body, mac: '' }, await by(env.OPS_CALL_KEY), await by(env.TRIGGER_DELIVERIES_MSG_KEY, 'ir-other-v1'), await by(env.TRIGGER_DELIVERIES_MSG_KEY, undefined, `${body} `)];
    for (const message of foreign) expect(await outcomeOf(message)).toBe('ack');
    expect(await sql('SELECT * FROM runs')).toEqual([]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line).security)).toEqual(foreign.map(() => 'api:foreign-queue-message'));
    expect(await outcomeOf(await by(env.TRIGGER_DELIVERIES_MSG_KEY))).toBe('ack');
    expect(await sql('SELECT runId FROM runs')).toEqual([{ runId: 'r' }]);
  });

  it('tries again while the object is down or the trigger’s own queue is full', async () => {
    const hook = await make();
    const endpointId = hook.deliveriesUrl.split('/')[4] ?? '';
    const messageOf = async (runId: string) => {
      const body = JSON.stringify([endpointId, { runId, eventId: runId, payload: '', receivedAt: Date.now(), verdict: 'ok' }]);
      return { body, mac: await macOf(await macKey(env.TRIGGER_DELIVERIES_MSG_KEY), 'ir-trigger-delivery-v1', [body]) };
    };
    expect(await outcomeOf(await messageOf('r1'), { OPS_CALL_KEY: 'x'.repeat(43) })).toBe('retry 30');
    expect(await outcomeOf(await messageOf('r1'), { OPS_CALL_KEY: 'x'.repeat(43) }, 6)).toBe('retry 300');
    for (let i = 0; i < MAX_QUEUED_RUNS; i += 1) expect(await outcomeOf(await messageOf(`f${i}`))).toBe('ack');
    expect(await outcomeOf(await messageOf('r2'))).toBe('retry 300');
    expect(await outcomeOf(await messageOf('f0'))).toBe('ack');
  });
});

describe('a tenant’s triggers', () => {
  it('are the operator’s to manage', async () => {
    for (const [method, path] of [['POST', '/triggers'], ['DELETE', '/triggers/ep_1'], ['POST', '/triggers/ep_1/rotate']] as const) {
      expect((await askHere(path, TENANTS, { method, token: null })).status).toBe(401);
      expect(await read(askHere(path, TENANTS, { method }))).toEqual({ status: 403, ok: false, code: 'forbidden', reason: 'trigger management is a tenant-owner act' });
    }
  });

  it('are made with checked fields, one for each id', async () => {
    const made = await read(asOperator('/triggers', TENANTS));
    expect(made).toEqual({ status: 201, ok: true, tenantId: 'public', endpointId: expect.stringMatching(/^ep_[0-9a-f]{64}$/), secret: expect.stringMatching(/^irs_[0-9a-f]{64}$/), deliveriesUrl: `/api/v1/triggers/${made.endpointId}/deliveries` });
    expect(await read(asOperator('/triggers', TENANTS))).toMatchObject({ status: 409, code: 'conflict' });
    for (const over of [{ tenantId: undefined }, { tenantId: 'Public' }, { triggerId: 'X' }, { program: 'GitHub.com/ir/job' }, { pin: 'main' }, { signing: 'md5' }]) {
      expect(await read(asOperator('/triggers', { ...TENANTS, triggerId: 'other', ...over })), JSON.stringify(over)).toMatchObject({ status: 400, code: 'invalid' });
    }
    expect(await read(asOperator('/triggers', '{'))).toMatchObject({ status: 400 });
  });

  it('are gone at once when deleted, and what they received stays', async () => {
    const hook = await tenantHook();
    await deliver(hook);
    expect(await read(asOperator(`/triggers/${hook.endpointId}`, {}, 'DELETE'))).toEqual({ status: 200, ok: true, retired: hook.endpointId });
    expect((await deliver(hook)).status).toBe(404);
    expect((await asOperator(`/triggers/${hook.endpointId}`, {}, 'DELETE')).status).toBe(404);
    expect(await sql('SELECT COUNT(*) AS n FROM runs')).toEqual([{ n: 1 }]);
  });

  it('keep the old secret for a minute after a rotation, and the old endpoint not at all', async () => {
    const hook = await tenantHook();
    const next = await read(asOperator(`/triggers/${hook.endpointId}/rotate`, { what: 'secret' }));
    expect(next).toEqual({ status: 200, ok: true, secret: expect.stringMatching(/^irs_/), previousSecretValidUntil: Date.now() + SECRET_OVERLAP_MS });
    const status = async (secret: string) => (await deliver({ ...hook, secret })).status;
    later(SECRET_OVERLAP_MS);
    expect([await status(hook.secret), await status(next.secret)]).toEqual([202, 202]);
    later(1);
    expect([await status(hook.secret), await status(next.secret)]).toEqual([404, 202]);
    const moved = await read(asOperator(`/triggers/${hook.endpointId}/rotate`, { what: 'endpoint' }));
    expect(moved).toEqual({ status: 200, ok: true, endpointId: expect.any(String), deliveriesUrl: `/api/v1/triggers/${moved.endpointId}/deliveries` });
    expect((await deliver({ ...hook, secret: next.secret })).status).toBe(404);
    expect((await deliver({ ...moved, secret: next.secret })).status).toBe(202);
    expect((await asOperator(`/triggers/${moved.endpointId}/rotate`, { what: 'all' })).status).toBe(400);
  });

  it('are apart from users’ own: the operator can’t touch those', async () => {
    const { deliveriesUrl } = await make();
    const endpointId = deliveriesUrl.split('/')[4];
    expect([(await asOperator(`/triggers/${endpointId}`, {}, 'DELETE')).status, (await asOperator(`/triggers/${endpointId}/rotate`, { what: 'both' })).status]).toEqual([404, 404]);
  });
});

describe('the gate of /my', () => {
  const EVERY = ['GET /triggers', 'POST /triggers', 'DELETE /triggers/p-1', 'POST /triggers/p-1/rotate', 'POST /triggers/p-1/delegation', 'POST /triggers/p-1/fire', 'GET /triggers/p-1/runs', 'POST /runs/lease', 'POST /runs/r/complete', 'GET /nothing'];

  it.each(EVERY)('stands before %s', async (what) => {
    // Off, it is as if there were nothing, whoever asks.
    for (const over of [{ PERSONAL_TRIGGERS_ENABLED: '0' }, { PERSONAL_TRIGGERS_ENABLED: '' }]) expect(await read(askMine(what, {}, { over, headers: { Origin: 'https://evil.example' } }))).toEqual({ status: 404, ok: false, code: 'absent' });
    expect(await read(askMine(what, {}, { headers: { Origin: 'https://evil.example' } }))).toMatchObject({ status: 403, reason: 'origin not allowed' });
    expect((await askMine(what, {}, { headers: { Authorization: '' } })).status).toBe(401);
    expect(await read(askMine(what, {}, { headers: { Authorization: `Bearer ${await apiToken('github:42', { tenant: 'other' })}` } }))).toEqual({ status: 403, error: 'forbidden' });
    for (const token of ['', 'x', await attestation('github:43'), await attestation(undefined, { sub: undefined }), await attestation('github:42', { exp: Math.floor(START / 1000) - 1, iat: Math.floor(START / 1000) - 601 }), `${(await attestation()).slice(0, -8)}AAAAAAAA`, await apiToken()]) {
      expect(await read(askMine(what, {}, { headers: { 'X-IR-Attestation': token } }))).toEqual({ status: 403, error: 'attest-required' });
    }
  });

  it('takes one attestation token sixty times a minute', async () => {
    const headers = { 'X-IR-Attestation': await attestation() };
    for (let i = 0; i < 60; i += 1) expect((await askMine('GET /triggers', {}, { headers })).status).toBe(200);
    expect((await askMine('GET /triggers', {}, { headers })).status).toBe(429);
    expect((await askMine('GET /triggers')).status).toBe(200);
  });

  it('counts leases and completions apart from changes', async () => {
    for (let i = 0; i < 12; i += 1) expect((await askMine('POST /runs/lease')).status).toBe(200);
    expect((await askMine('POST /runs/lease')).status).toBe(429);
    for (let i = 0; i < 30; i += 1) expect((await askMine('DELETE /triggers/x')).status).toBe(404);
    expect((await askMine('DELETE /triggers/x')).status).toBe(429);
    expect((await askMine('POST /runs/r/complete', { runToken: 'x', outcome: 'succeeded' })).status).toBe(404);
  });
});

describe('a user’s own triggers', () => {
  it('are shown without their secret, which only the answer to making a webhook has', async () => {
    const made = await read(askMine('POST /triggers', mine({ idempotent: true })));
    expect(made).toMatchObject({ status: 201, ok: true, secret: expect.stringMatching(/^irs_/), trigger: { label: 'Mine', kind: 'webhook', signing: 'hmac-sha256', idempotent: true, delegation: delegation() } });
    const clock = await read(askMine('POST /triggers', schedule()));
    expect(clock.secret).toBeUndefined();
    expect(clock.trigger).toMatchObject({ kind: 'schedule', schedule: { everyMinutes: 60, nextFireAt: START + HOUR } });
    expect(clock.trigger.deliveriesUrl).toBeUndefined();
    const { triggers } = await read(askMine('GET /triggers'));
    expect(triggers).toHaveLength(2);
    expect(JSON.stringify(triggers)).not.toMatch(/irs_/);
  });

  it.each<[string, object]>([
    ['another tenant', { tenantId: 'acme' }], ['no label', { label: ' ' }], ['a long label', { label: 'x'.repeat(81) }], ['half a character', { label: '\ud800' }],
    ['a branch', { pin: 'main' }], ['an entry point like a commit', { entryPoint: PIN }], ['a webhook with a schedule', { schedule: { everyMinutes: 60 } }],
    ['a kind that isn’t one', { kind: 'cron' }], ['no delegation', { delegation: undefined }], ['a delegation without an end', { delegation: { endpoints: [], spaces: [] } }],
    ['one for too long', { delegation: delegation({ expiresAt: START + DELEGATION_MAX_MS + 1 }) }], ['one for too short', { delegation: delegation({ expiresAt: START + HOUR - 1 }) }],
    ['an http endpoint', { delegation: delegation({ endpoints: [{ origin: 'http://api.example.com' }] }) }], ['any host', { delegation: delegation({ endpoints: [{ origin: 'https://*.example.com' }] }) }],
    ['an empty list of paths', { delegation: delegation({ endpoints: [{ origin: 'https://api.example.com', paths: [] }] }) }],
    ['writing to a private space', { delegation: delegation({ spaces: [{ declaredUri: 'x', spaceId: 's', kind: 'personal', mode: 'rw' }] }) }],
    ['a space id with a slash', { delegation: delegation({ spaces: [{ declaredUri: 'x', spaceId: 'a/b', kind: 'shared', mode: 'ro' }] }) }],
  ])('can’t have %s', async (_, over) => {
    expect(await read(askMine('POST /triggers', mine(over)))).toMatchObject({ status: 400, ok: false, code: 'invalid', reason: expect.any(String) });
  });

  it('are ten at most, and nobody else’s', async () => {
    const { triggerId } = await make();
    for (let i = 1; i < MAX_TRIGGERS_PER_OWNER; i += 1) await make();
    expect(await read(askMine('POST /triggers', mine()))).toMatchObject({ status: 429, code: 'limit-exceeded' });
    const other = { uid: 'google:7' };
    for (const [what, body] of [[`DELETE /triggers/${triggerId}`, {}], [`POST /triggers/${triggerId}/rotate`, { what: 'both' }], [`POST /triggers/${triggerId}/delegation`, { pin: PIN, delegation: delegation() }], [`POST /triggers/${triggerId}/fire`, {}], [`GET /triggers/${triggerId}/runs`, {}]] as const) {
      expect((await askMine(what, body, other)).status, what).toBe(404);
    }
    expect((await read(askMine('GET /triggers', {}, other))).triggers).toEqual([]);
    await askMine(`POST /triggers/${triggerId}/fire`);
    expect(await lease('google:7')).toBeNull();
    // Deleting makes room.
    expect((await askMine(`DELETE /triggers/${triggerId}`)).status).toBe(200);
    await make();
  });

  it('take deliveries only while the setting is on, and a schedule never does', async () => {
    const hook = await make();
    expect((await deliver(hook, { over: { PERSONAL_TRIGGERS_ENABLED: '0' } })).status).toBe(404);
    expect((await deliver(hook)).status).toBe(202);
    const { triggerId } = await make({ kind: 'schedule', signing: undefined, schedule: { everyMinutes: 60 } });
    const [row] = await sql('SELECT endpointId, secret FROM triggers WHERE triggerId = ?', triggerId);
    expect((await deliver({ secret: String(row?.secret), deliveriesUrl: `/api/v1/triggers/${row?.endpointId}/deliveries` })).status).toBe(404);
  });

  it('are rotated, but a schedule has nothing to rotate', async () => {
    const hook = await make();
    const next = await read(askMine(`POST /triggers/${hook.triggerId}/rotate`, { what: 'both' }));
    expect(next).toEqual({ status: 200, ok: true, secret: expect.any(String), previousSecretValidUntil: START + SECRET_OVERLAP_MS, deliveriesUrl: expect.any(String) });
    expect([(await deliver(hook)).status, (await deliver(next)).status]).toEqual([404, 202]);
    const { trigger } = await read(askMine('POST /triggers', schedule()));
    expect((await askMine(`POST /triggers/${trigger.triggerId}/rotate`, { what: 'both' })).status).toBe(400);
  });
});

describe('a run', () => {
  it('goes to its owner’s runner with a token, and is over once reported', async () => {
    const hook = await make();
    const { deliveryId } = await read(deliver(hook, { body: 'päyload', event: 'x' }));
    const run = await lease();
    expect(run).toEqual({
      runId: deliveryId, triggerId: hook.triggerId, label: 'Mine', kind: 'webhook', eventId: 'x', receivedAt: START, payloadBase64: btoa(String.fromCharCode(...new TextEncoder().encode('päyload'))),
      program: 'github.com/me/job', entryPoint: 'run', pin: PIN, delegation: delegation(), runToken: expect.stringMatching(/^irrt_[0-9a-f]{64}$/), leaseExpiresAt: START + LEASE_MS,
    });
    expect(await lease()).toBeNull();
    // Only a hash of the token is stored.
    expect(JSON.stringify(await sql('SELECT * FROM runs'))).not.toContain(run.runToken.slice(5));
    for (const wrong of [{ ...run, runToken: `irrt_${'0'.repeat(64)}` }, { ...run, runId: 'other' }]) expect((await complete(wrong)).status).toBe(404);
    expect((await complete(run, undefined, 'google:7')).status).toBe(404);
    expect((await askMine(`POST /runs/${run.runId}/complete`, { outcome: 'succeeded' })).status).toBe(404);
    expect(await read(complete(run, { outcome: 'succeeded', summary: 'done' }))).toEqual({ status: 200, ok: true });
    expect((await complete(run)).status).toBe(404);
    expect(await runs(hook.triggerId)).toEqual([{ runId: deliveryId, triggerId: hook.triggerId, kind: 'webhook', eventId: 'x', receivedAt: START, state: 'succeeded', leasedAt: START, completedAt: START, summary: 'done' }]);
    expect(await sql('SELECT payload, tokenId FROM runs')).toEqual([{ payload: null, tokenId: null }]);
  });

  it('can only end in a way that a runner may report', async () => {
    const { triggerId } = await make();
    await askMine(`POST /triggers/${triggerId}/fire`, { payload: 'x' });
    const run = await lease();
    for (const report of [{}, { outcome: 'cancelled' }, { outcome: 'failed' }, { outcome: 'failed', code: 'lease-expired' }, { outcome: 'succeeded', code: 'crashed' }, { outcome: 'succeeded', summary: 'x'.repeat(1025) }]) expect((await complete(run, report)).status, JSON.stringify(report)).toBe(400);
    expect((await complete(run, { outcome: 'failed', code: 'job-error', message: 'no' })).status).toBe(200);
    expect(await states(triggerId)).toEqual(['failed:job-error']);
  });

  it('is leased oldest first, and one of each trigger at a time', async () => {
    const [a, b] = [await make(), await make()];
    const order: string[] = [];
    for (const hook of [a, a, b]) {
      order.push((await read(deliver(hook))).deliveryId);
      later(1);
    }
    const [first, second] = [await lease(), await lease()];
    expect([first.runId, second.runId]).toEqual([order[0], order[2]]);
    expect(await lease()).toBeNull();
    await complete(first);
    expect((await lease()).runId).toBe(order[1]);
  });

  it('is never handed to two runners that ask at once', async () => {
    const { triggerId } = await make();
    await askMine(`POST /triggers/${triggerId}/fire`);
    const leased = await Promise.all(Array.from({ length: 5 }, () => lease()));
    expect(leased.filter(Boolean)).toHaveLength(1);
  });

  it('that isn’t reported in time ends, and a late report changes nothing', async () => {
    const { triggerId } = await make();
    await askMine(`POST /triggers/${triggerId}/fire`);
    const run = await lease();
    later(LEASE_MS);
    expect((await complete(run)).status).toBe(404);
    await runDurableObjectAlarm(env.OPS.get(opsId(env)));
    expect(await states(triggerId)).toEqual(['failed:lease-expired']);
  });

  it('of a job that is safe to repeat is tried three times, and then its sender may send it again', async () => {
    const hook = await make({ idempotent: true });
    const first = await read(deliver(hook, { event: 'x' }));
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const run = await lease();
      expect(run.runId).toBe(first.deliveryId);
      expect((await read(deliver(hook, { event: 'x' }))).outcome).toBe('duplicate');
      if (attempt === 1) await complete(run, { outcome: 'failed', code: 'crashed' });
      else later(LEASE_MS);
    }
    expect(await lease()).toBeNull();
    expect(await runs(hook.triggerId)).toMatchObject([{ state: 'failed', code: 'lease-expired', attempt: 3 }]);
    const again = await read(deliver(hook, { event: 'x' }));
    expect([again.outcome, again.deliveryId === first.deliveryId]).toEqual(['accepted', false]);
    expect((await read(deliver(hook, { event: 'x' }))).deliveryId).toBe(again.deliveryId);
  });

  it('that its job reported as failed is never tried again', async () => {
    const hook = await make({ idempotent: true });
    await deliver(hook, { event: 'x' });
    await complete(await lease(), { outcome: 'failed', code: 'job-error' });
    expect(await lease()).toBeNull();
    expect((await read(deliver(hook, { event: 'x' }))).outcome).toBe('duplicate');
  });

  it('waits in a queue of 25, where a leased one that may be repeated keeps its place', async () => {
    for (const idempotent of [false, true]) {
      const { triggerId } = await make({ idempotent });
      const fire = async () => (await callOps(env, 'fire', 'github:42', triggerId, '')) as unknown;
      for (let i = 0; i < MAX_QUEUED_RUNS; i += 1) expect(await fire()).toMatchObject({ outcome: 'accepted' });
      expect(await fire()).toBe('full');
      await lease();
      expect(await fire()).toEqual(idempotent ? 'full' : { outcome: 'accepted', runId: expect.any(String) });
      if (!idempotent) await askMine(`DELETE /triggers/${triggerId}`);
      else expect(await read(askMine(`POST /triggers/${triggerId}/fire`))).toMatchObject({ status: 429, code: 'limit-exceeded' });
    }
  });

  it('that nobody leased for a day has expired, and a week later it is gone', async () => {
    const { triggerId } = await make();
    await askMine(`POST /triggers/${triggerId}/fire`);
    const object = env.OPS.get(opsId(env));
    const alarm = () => runInDurableObject(object, (_, state) => state.storage.getAlarm());
    expect(await alarm()).toBe(START + QUEUED_RUN_MAX_AGE_MS);
    later(QUEUED_RUN_MAX_AGE_MS);
    await runDurableObjectAlarm(object);
    expect(await states(triggerId)).toEqual(['expired']);
    expect(await alarm()).toBe(Date.now() + 7 * 24 * HOUR);
    later(7 * 24 * HOUR);
    await runDurableObjectAlarm(object);
    expect(await states(triggerId)).toEqual([]);
    expect(await alarm()).toBeNull();
  });

  it('fired by hand has a short text', async () => {
    const { triggerId } = await make();
    expect(await read(askMine(`POST /triggers/${triggerId}/fire`, { payload: 'é'.repeat(8192) }))).toEqual({ status: 202, ok: true, runId: expect.any(String) });
    for (const payload of ['é'.repeat(8193), 7]) expect((await askMine(`POST /triggers/${triggerId}/fire`, { payload })).status).toBe(400);
    expect((await askMine(`POST /triggers/${triggerId}/fire`, '{')).status).toBe(400);
  });

  it('of a deleted trigger is over, and its token too', async () => {
    const { triggerId } = await make({ idempotent: true });
    for (let i = 0; i < 2; i += 1) await askMine(`POST /triggers/${triggerId}/fire`);
    const run = await lease();
    await askMine(`DELETE /triggers/${triggerId}`);
    expect((await complete(run)).status).toBe(404);
    expect(await callOps(env, 'readRunToken', await runTokenId(run.runToken))).toBeNull();
    expect(await sql('SELECT state, payload FROM runs')).toEqual([{ state: 'cancelled', payload: null }, { state: 'cancelled', payload: null }]);
    expect((await askMine(`GET /triggers/${triggerId}/runs`)).status).toBe(404);
  });
});

describe('a schedule', () => {
  it('fires when a runner asks, once for all the times it missed', async () => {
    const { triggerId } = await make({ kind: 'schedule', signing: undefined, schedule: { everyMinutes: 60 } });
    later(HOUR - 1);
    expect(await lease()).toBeNull();
    later(1);
    const run = await lease();
    expect(run).toMatchObject({ triggerId, kind: 'schedule', eventId: `sched:${START + HOUR}`, payloadBase64: '' });
    await complete(run);
    expect(await lease()).toBeNull();
    later(5 * HOUR);
    await complete(await lease());
    expect(await lease()).toBeNull();
    expect((await runs(triggerId)).map(({ eventId }: { eventId: string }) => eventId)).toEqual([`sched:${START + 2 * HOUR}`, `sched:${START + HOUR}`]);
  });

  it('stays due while its queue is full', async () => {
    const { triggerId } = await make({ kind: 'schedule', signing: undefined, schedule: { everyMinutes: 60 }, idempotent: true });
    for (let i = 0; i < MAX_QUEUED_RUNS; i += 1) await callOps(env, 'fire', 'github:42', triggerId, '');
    later(HOUR);
    await complete(await lease());
    expect(await sql("SELECT COUNT(*) AS n FROM runs WHERE kind = 'schedule'")).toEqual([{ n: 0 }]);
    await lease();
    expect(await sql("SELECT eventId FROM runs WHERE kind = 'schedule'")).toEqual([{ eventId: `sched:${START + HOUR}` }]);
  });
});

describe('a delegation', () => {
  it('that has ended lets nothing run', async () => {
    const end = START + 2 * HOUR;
    const hook = await make({ delegation: delegation({ expiresAt: end }), idempotent: true });
    const clock = await make({ delegation: delegation({ expiresAt: end }), kind: 'schedule', signing: undefined, schedule: { everyMinutes: 60 } });
    for (let i = 0; i < 2; i += 1) await deliver(hook, { event: `x${i}` });
    later(2 * HOUR - 1);
    expect(await lease()).not.toBeNull();
    later(1);
    expect(await read(deliver(hook))).toEqual({ status: 409, ok: false, code: 'delegation-expired' });
    expect(await lease()).toBeNull();
    expect(await states(hook.triggerId)).toEqual(expect.arrayContaining(['refused:delegation-expired', 'leased']));
    expect(await states(clock.triggerId)).toEqual(['refused:delegation-expired']);
  });

  it('that is replaced ends the run that has the old one', async () => {
    const { triggerId } = await make({ idempotent: true });
    await askMine(`POST /triggers/${triggerId}/fire`);
    const run = await lease();
    const tokenId = await runTokenId(run.runToken);
    expect(await callOps(env, 'readRunToken', tokenId)).toMatchObject({ ownerUid: 'github:42', rules: [{ origin: 'https://api.example.com', methods: ['GET'] }] });
    const pin = 'b'.repeat(40);
    expect(await read(askMine(`POST /triggers/${triggerId}/delegation`, { pin, idempotent: true, delegation: delegation({ endpoints: [] }) }))).toMatchObject({ status: 200, trigger: { pin, delegation: { endpoints: [] } } });
    expect(await callOps(env, 'readRunToken', tokenId)).toBeNull();
    expect((await complete(run)).status).toBe(404);
    expect(await states(triggerId)).toEqual(['cancelled']);
    await askMine(`POST /triggers/${triggerId}/fire`);
    expect(await lease()).toMatchObject({ pin, delegation: { endpoints: [] } });
  });

  it('for a job that may not be repeated stops what would run again', async () => {
    const { triggerId } = await make({ idempotent: true });
    await askMine(`POST /triggers/${triggerId}/fire`);
    await complete(await lease(), { outcome: 'failed', code: 'timeout' });
    expect(await states(triggerId)).toEqual(['queued']);
    await askMine(`POST /triggers/${triggerId}/delegation`, { pin: PIN, delegation: delegation() });
    expect(await states(triggerId)).toEqual(['cancelled']);
  });

  it('covers a run token until the lease ends', async () => {
    const { triggerId } = await make();
    await askMine(`POST /triggers/${triggerId}/fire`);
    const tokenId = await runTokenId((await lease()).runToken);
    later(LEASE_MS - 1);
    expect(await callOps(env, 'readRunToken', tokenId)).not.toBeNull();
    later(1);
    expect(await callOps(env, 'readRunToken', tokenId)).toBeNull();
  });
});

it('shows a user their own tenant only', async () => {
  const get = (over: Record<string, unknown> = {}) => apiToken('github:42', over).then((token) => askHere('/tenant', null, { method: 'GET', token }));
  expect((await get()).status).toBe(404);
  await sql("INSERT INTO tenants VALUES ('acme', 'org', 'Acme', 1), ('public', 'public', 'immediately.run', 1)");
  expect(await read(get())).toEqual({ status: 200, kind: 'public', name: 'immediately.run' });
  expect((await get({ tenant: 'acme' })).status).toBe(403);
  expect((await askHere('/tenant', null, { method: 'GET', token: null })).status).toBe(401);
});
