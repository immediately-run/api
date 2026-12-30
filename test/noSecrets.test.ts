import { reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import alerts from '../alerts/worker';
import type { Env } from '../src/env';
import { forgetFlips } from '../src/flipsCache';
import { callOps, opsId } from '../src/objects';
import { TRIGGER_ROUTES } from '../src/triggers/import';
import worker from '../src/worker';
import { call, env } from './lib/env';
import { fakeIdentity } from './lib/identity';
import { flipHere, PAGE } from './lib/local';
import { leaksOf, SECRETS, secretRequest } from './lib/noSecrets';
import { accessToken, ask, flips, post } from './lib/people';

describe('the log test', () => {
  const request = secretRequest('https://api.example/api/v1/telemetry');
  const token = request.headers.get('Authorization') ?? '';
  it.each<[string, () => unknown, string]>([
    ['a header', () => console.log(request.headers.get('Authorization')), 'authorization'],
    ['a header that nobody has heard of', () => console.info('got', { value: request.headers.get('X-Some-New-Header') }), 'x-some-new-header'],
    ['all headers', () => console.log(request.headers), 'cookie'],
    ['all headers as JSON', () => console.log(JSON.stringify([...request.headers])), 'x-ir-space-token'],
    ['the request', () => console.error('failed', request), 'query'],
    ['the start of a token', () => console.warn(token.slice(0, 16)), 'authorization'],
    ['a token in base64', () => console.log(btoa(SECRETS.authorization ?? '')), 'authorization'],
    ['the body', async () => console.log(await request.clone().text()), 'body'],
    ['the body as bytes', async () => console.log(await request.clone().arrayBuffer()), 'body'],
    ['a full address', () => console.log(`from ${request.headers.get('CF-Connecting-IP')}`), 'cf-connecting-ip'],
    ['an error that quotes a token', () => console.error(new Error('bad', { cause: new Error(token) })), 'authorization'],
  ])('fails on %s', async (_, run, name) => expect((await leaksOf(run)).leaks).toContain(name));

  it('fails on an error that nobody caught', async () => {
    const throwing = () => Promise.reject(new Error(`no such session: ${SECRETS.cookie}`));
    expect((await leaksOf(throwing)).leaks).toEqual(['cookie']);
  });

  it('passes what may be logged, and gives the console back', async () => {
    const before = Object.getOwnPropertyNames(console);
    expect((await leaksOf(() => console.log('POST /telemetry', 503, '203.0.113.0'))).leaks).toEqual([]);
    expect(Object.getOwnPropertyNames(console)).toEqual(before);
  });
});

describe('the API Worker logs no secret', () => {
  beforeEach(async () => {
    forgetFlips();
    await post(await flips(1));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
  });
  afterEach(() => reset());

  const at = (path: string, headers = {}, method = 'POST') => secretRequest(`https://api.example${path}`, method, headers);
  const own = Object.fromEntries(env.TEST.wrangler.secrets.required.map((name) => [name, env[name]]));
  /** Not JSON, and an error of `JSON.parse` quotes it. */
  const broken = SECRETS.query as string;

  it.each<[string, number, () => Request | Promise<Request>, Partial<Env>?]>([
    ['passes a request on', 200, () => at('/api/v1/telemetry')],
    ['has no such path', 404, () => at('/elsewhere')],
    ['can’t read the flips value', 503, () => at('/api/v1/telemetry'), { OWNER_KEYS: broken }],
    ['has no proxy secret', 503, () => at('/api/v1/telemetry'), { PROXY_SECRET: '' }],
    ['refuses a stranger at the admin route', 403, () => at('/_admin/flips')],
    ['refuses the owner’s bad value', 400, async () => at('/_admin/flips', { 'cf-access-jwt-assertion': await accessToken() })],
    ['can’t read the Access keys', 503, () => at('/_admin/flips'), { ACCESS_KEYS: broken }],
    ['refuses a bad service token', 403, () => at('/internal/v1/readFlips')],
    ['can’t read the backend’s keys', 503, () => at('/internal/v1/readFlips'), { BACKEND_SERVICE_KEYS: broken }],
    ['answers the backend', 200, async () => at('/internal/v1/readFlips', { authorization: `Bearer ${(await ask()).token}` })],
    ['can’t sign an answer', 503, async () => at('/internal/v1/readFlips', { authorization: `Bearer ${(await ask()).token}` }), { API_SERVICE_KEY: broken }],
    ['can’t seal a call', 503, async () => at('/internal/v1/readFlips', { authorization: `Bearer ${(await ask()).token}` }), { OPS_CALL_KEY: broken }],
  ])('when it %s', async (_, status, request, over) => {
    let answer: Response | undefined;
    const { leaks, lines } = await leaksOf(async () => (answer = await call(await request(), over)), own);
    expect(answer?.status).toBe(status);
    expect(leaks).toEqual([]);
    // A failure says where it happened, so there was something to check.
    expect(lines).toHaveLength(status === 503 ? 1 : 0);
  });

  it('when the backend can’t be reached', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => Promise.reject(new Error(`${url} ${JSON.stringify([...new Headers(init?.headers as Headers)])}`)));
    const { leaks, lines } = await leaksOf(() => call(at('/api/v1/telemetry')), own);
    expect([leaks, lines]).toEqual([[], ['{"at":"api","error":"Error"}']]);
  });

  it('when the ops object fails', async () => {
    await callOps(env, 'readFlips');
    await runInDurableObject(env.OPS.get(opsId(env)), (ops) => {
      ops.verbs.readFlips = () => {
        throw new Error(`near "${SECRETS.body}": syntax error`);
      };
    });
    const { leaks, lines } = await leaksOf(() => callOps(env, 'readFlips'), own);
    expect(leaks).toEqual([]);
    expect(lines[0]).toBe('{"at":"Ops","error":"Error"}');
  });

  it('and the runtime doesn’t log requests by itself', () => {
    expect(env.TEST.configs).not.toHaveLength(0);
    for (const { observability } of env.TEST.configs) expect(observability).toMatchObject({ enabled: true, head_sampling_rate: 1, logs: { invocation_logs: false } });
  });
});

describe('the routes of triggers log no secret', () => {
  beforeEach(async () => {
    await flipHere(...TRIGGER_ROUTES);
    await callOps(env, 'createTrigger', { endpointId: 'ep_1', tenantId: 'public', triggerId: 't', program: 'x', pin: 'x', signing: 'none', secret: `${SECRETS.query}${SECRETS.body}`, previousSecret: null, previousSecretUntil: null, createdAt: 1, own: null });
  });
  afterEach(() => reset());
  const own = Object.fromEntries(env.TEST.wrangler.secrets.required.map((name) => [name, env[name]]));
  const at = (path: string, headers = {}, method = 'POST') => secretRequest(`https://api.example${path}`, method, headers);
  const delivery = (headers = {}) => at('/api/v1/triggers/ep_1/deliveries', { 'x-ir-secret': `${SECRETS.query}${SECRETS.body}`, 'x-ir-event-id': `${SECRETS.cookie}`, ...headers });
  const down = { OPS_CALL_KEY: '' };
  /** The object can say where it goes, and then can't take it. */
  const failing = () => runInDurableObject(env.OPS.get(opsId(env)), (ops) => {
    ops.verbs.deliver = () => {
      throw new Error(`constraint failed: ${SECRETS.body}`);
    };
  });

  it.each<[string, number, number, () => Request | Promise<Request>, Partial<Env>?]>([
    ['takes a delivery', 202, 0, () => delivery()],
    ['refuses a delivery', 404, 0, () => delivery({ 'x-ir-secret': `${SECRETS.cookie}` })],
    ['can’t read an endpoint', 503, 1, () => delivery(), down],
    // The object says so too.
    ['can neither store nor queue a delivery', 503, 3, async () => (await failing(), delivery()), { DELIVERIES: { send: async (message: unknown) => Promise.reject(new Error(JSON.stringify(message))) } as unknown as Env['DELIVERIES'] }],
    ['refuses a caller of /my', 403, 0, () => at('/api/v1/my/triggers', { origin: PAGE }), { PERSONAL_TRIGGERS_ENABLED: '1' }],
  ])('when it %s', async (_, status, count, request, over) => {
    const ready = await request();
    let answer: Response | undefined;
    const { leaks, lines } = await leaksOf(async () => (answer = await call(ready, { IDENTITY: fakeIdentity(), ...over })), own);
    expect([answer?.status, leaks, lines.length]).toEqual([status, [], count]);
  });

  it('when a queued message is somebody else’s', async () => {
    const { leaks, lines } = await leaksOf(() => worker.queue({ queue: 'q', messages: [{ body: { body: SECRETS.body, mac: SECRETS.query }, ack: () => {} }] } as unknown as MessageBatch, env), own);
    expect([leaks, lines]).toEqual([[], ['{"security":"api:foreign-queue-message","queue":"q"}']]);
  });
});

describe('the alert Worker logs no secret', () => {
  const own = { CF_ACCOUNT_ID: SECRETS.query as string, CF_ANALYTICS_TOKEN: SECRETS.authorization as string, ALERT_WEBHOOK_URL: `https://hooks.example/${SECRETS.body}` };
  it('when nothing can be reached', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => Promise.reject(new Error(`${url} ${JSON.stringify([...new Headers(init?.headers as Headers)])}`)));
    const run = () => alerts.scheduled({ scheduledTime: Date.now() } as ScheduledController, { ...own, PROBE_ZONE: '', ENVIRONMENT: 'staging', REQUESTS: { writeDataPoint: () => {} } });
    const { leaks, lines } = await leaksOf(run);
    expect(leaks).toEqual([]);
    // The two failures, and what it throws so that the run counts as failed.
    expect(lines).toHaveLength(3);
  });
});
