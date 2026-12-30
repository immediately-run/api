// serve.test.ts — the Worker obeys the flips value (plan 07 §1.4), and answers pages (CORS).
import { reset } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetFlips } from '../src/flipsCache';
import { ROUTES } from '../src/routes';
import { call, env } from './lib/env';
import { flips, post } from './lib/people';

const START = Date.UTC(2096, 0, 1);
const PAGE = 'https://staging.immediately.run';
let backend: string[];
beforeEach(() => {
  forgetFlips();
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  backend = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    backend.push(new URL(input as string).pathname.replace('/api/v1', ''));
    return new Response('from the backend');
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

const ask = (id: string, over = {}, headers: Record<string, string> = { Origin: PAGE }) => {
  const [method, path] = id.replaceAll(/:\w+/g, 'x').replace('* /my/*', 'GET /my/triggers').split(' ') as [string, string];
  return call(new Request(`https://api.example/api/v1${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) }), over);
};
const statuses = async (store: boolean, over = {}) => [...new Set(await Promise.all(ROUTES.filter((r) => r.store === store).map(async (r) => (await ask(r.id, over)).status)))];
const COMMIT = 'POST /triggers/:endpointId/rotate';

describe('without a value that can be read', () => {
  const outages: [string, () => Promise<object>][] = [
    ['nobody posted one', async () => ({})],
    ['the object doesn’t answer', async () => (await post(await flips(1)), { OPS: { idFromName: () => { throw new Error('gone'); } } })],
    ['its key is missing', async () => (await post(await flips(1)), { OPS_CALL_KEY: '' })],
    ['the owner’s key was removed', async () => (await post(await flips(1)), { OWNER_KEYS: env.OWNER_KEYS.split('\n').slice(1).join('\n') })],
  ];
  it.each(outages)('every route with a store is refused: %s', async (_, make) => {
    const over = await make();
    expect(await statuses(true, over)).toEqual([503]);
    expect(backend).toEqual([]);
    // Everything else goes on.
    expect(await statuses(false, over)).toEqual([200]);
  });

  it('asks again with the next request', async () => {
    expect((await ask(COMMIT)).status).toBe(503);
    await post(await flips(1));
    expect((await ask(COMMIT)).status).toBe(200);
  });
});

describe('with a value', () => {
  it('passes a route on, refuses it while frozen, and never passes it on after that', async () => {
    await post(await flips(1));
    expect(await (await ask(COMMIT)).text()).toBe('from the backend');
    await post(await flips(2, { [COMMIT]: 'frozen' }));
    vi.setSystemTime(START + 30_000);
    const frozen = await ask(COMMIT);
    expect([frozen.status, frozen.headers.get('Retry-After'), frozen.headers.get('Access-Control-Allow-Origin')]).toEqual([503, '60', PAGE]);
    await post(await flips(3, { [COMMIT]: 'local' }));
    vi.setSystemTime(START + 60_000);
    // The handler here asks who is calling.
    expect((await ask(COMMIT)).status).toBe(401);
    expect(backend).toHaveLength(1);
  });

  it('passes a stateless route on again after a newer value', async () => {
    await post(await flips(1, { 'GET /evidence/keys': 'frozen' }));
    expect((await ask('GET /evidence/keys')).status).toBe(503);
    await post(await flips(2));
    vi.setSystemTime(START + 30_000);
    expect((await ask('GET /evidence/keys')).status).toBe(200);
  });

  it('keeps it for 30 seconds and no longer, also if the object can’t be asked then', async () => {
    await post(await flips(1));
    await ask(COMMIT);
    vi.setSystemTime(START + 29_999);
    expect((await ask(COMMIT, { OPS_CALL_KEY: '' })).status).toBe(200);
    vi.setSystemTime(START + 30_000);
    expect((await ask(COMMIT, { OPS_CALL_KEY: '' })).status).toBe(503);
  });
});

describe('a page', () => {
  it('may ask from our origins, with credentials, and read when to come back', async () => {
    const request = (origin: string) => new Request('https://api.example/api/v1/telemetry', { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    const { status, headers } = await call(request(PAGE));
    expect([status, headers.get('Access-Control-Allow-Origin'), headers.get('Access-Control-Allow-Credentials'), headers.get('Access-Control-Allow-Headers')]).toEqual([204, PAGE, 'true', 'authorization,content-type']);
    expect(headers.get('Access-Control-Allow-Methods')).toContain('DELETE');
    const strange = await call(request('https://staging.immediately.run.example'));
    expect(strange.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(strange.headers.get('Access-Control-Allow-Headers')).toBeNull();
    expect(backend).toEqual([]);
  });

  it('gets the backend’s own headers with the backend’s answer', async () => {
    await post(await flips(1));
    expect((await ask('POST /telemetry')).headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('on another origin can’t read a refusal', async () => {
    expect((await ask(COMMIT, {}, { Origin: 'https://example.com' })).headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});
