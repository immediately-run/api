import { reset } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetFlips } from '../src/flipsCache';
import { call, env } from './lib/env';
import { flips, post } from './lib/people';

const sent: Request[] = [];
let options: RequestInit | undefined;
const reply = vi.fn<() => Response>();
afterEach(() => reset());
beforeEach(async () => {
  forgetFlips();
  await post(await flips(1));
  sent.length = 0;
  reply.mockReset().mockImplementation(() => new Response('from the backend'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    options = init as RequestInit;
    sent.push(new Request(input as string, init as RequestInit));
    return reply();
  });
});
const last = () => sent.at(-1) as Request;

describe('a request to the backend', () => {
  it('says who sent it, whatever the client claims', async () => {
    await call(
      new Request('https://api.example/api/v1/telemetry', {
        method: 'POST',
        body: '{}',
        headers: {
          'X-IR-Client-IP': '198.51.100.1',
          'x-ir-client-country': 'XX',
          'X-IR-Client-Region': 'made up',
          'X-IR-Proxy-Auth': 'a guess',
          'CF-Connecting-IP': '203.0.113.7',
          'CF-IPCountry': 'HU',
        },
      }),
    );
    const { headers } = last();
    expect(headers.get('X-IR-Client-IP')).toBe('203.0.113.7');
    expect(headers.get('X-IR-Client-Country')).toBe('HU');
    expect(headers.get('X-IR-Proxy-Auth')).toBe(env.PROXY_SECRET);
    expect(headers.has('X-IR-Client-Region')).toBe(false);
  });

  it('carries no claim about the client when Cloudflare makes none', async () => {
    await call(new Request('https://api.example/api/v1/telemetry', { method: 'POST', body: '{}', headers: { 'X-IR-Client-IP': '198.51.100.1', 'X-IR-Client-Country': 'XX' } }));
    expect(last().headers.has('X-IR-Client-IP')).toBe(false);
    expect(last().headers.has('X-IR-Client-Country')).toBe(false);
  });

  it('carries nothing else that could pass for an address, a country or a session', async () => {
    const dropped = { 'X-Forwarded-For': '198.51.100.1', Forwarded: 'for=198.51.100.1', 'X-Real-IP': '198.51.100.1', 'True-Client-IP': '198.51.100.1', 'X-Client-Geo-Location': 'XX,YY', 'X-AppEngine-Country': 'XX', Cookie: 'CF_Authorization=x', 'Cf-Access-Jwt-Assertion': 'x' };
    await call(new Request('https://api.example/api/v1/auth/providers', { headers: dropped }));
    for (const name of Object.keys(dropped)) expect(last().headers.has(name), name).toBe(false);
  });

  it('is otherwise the client’s', async () => {
    const headers = { Authorization: 'Bearer t', 'X-IR-Space-Token': 's', 'X-Firebase-AppCheck': 'a', Origin: 'https://immediately.run', 'Content-Type': 'application/json' };
    await call(new Request('https://api.example/api/v1/users/github/a%2Fb?x=1&y=%20', { method: 'POST', body: '{"a":1}', headers }));
    expect(last().url).toBe(`${env.BACKEND_ORIGIN}/api/v1/users/github/a%2Fb?x=1&y=%20`);
    expect(last().method).toBe('POST');
    expect(await last().text()).toBe('{"a":1}');
    for (const [name, value] of Object.entries(headers)) expect(last().headers.get(name)).toBe(value);
  });

  it('is never answered from a cache', async () => {
    await call(new Request('https://api.example/api/v1/telemetry/me'));
    expect(options?.cache).toBe('no-store');
  });
});

describe('the backend’s answer', () => {
  it('is passed back as it is, a redirect too', async () => {
    // Following it would send the proxy secret to wherever it points.
    reply.mockImplementation(() => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/' } }));
    const answer = await call(new Request('https://api.example/api/v1/auth/providers'));
    expect([answer.status, answer.headers.get('Location'), sent.length]).toEqual([302, 'https://elsewhere.example/', 1]);
    expect(options?.redirect).toBe('manual');
  });

  it('is streamed', async () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    reply.mockImplementation(() => new Response(readable));
    const answer = await call(new Request('https://api.example/api/v1/net-fetch-stream', { method: 'POST', body: '{}' }));
    const writer = writable.getWriter();
    void writer.write(new TextEncoder().encode('first'));
    // The backend has not finished, and the first part is here.
    const first = await answer.body?.getReader().read();
    expect(new TextDecoder().decode(first?.value)).toBe('first');
  });

  it('is 503 when there is none, and when the secret isn’t set', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    reply.mockImplementation(() => {
      throw new TypeError('no route to host');
    });
    const request = () => new Request('https://api.example/api/v1/auth/providers');
    const answer = await call(request());
    expect([answer.status, answer.headers.get('Retry-After')]).toEqual([503, '5']);
    sent.length = 0;
    expect((await call(request(), { PROXY_SECRET: '' })).status).toBe(503);
    expect(sent).toHaveLength(0);
  });
});

describe('a path', () => {
  it.each(['/api/v1/mystery', '/API/v1/telemetry', '/api/v1/auth/firebase-bridge'])('below /api/v1 goes to the backend, also %s', async (path) => {
    expect(await (await call(new Request(`https://api.example${path}`, { method: 'POST', body: '{}' }))).text()).toBe('from the backend');
  });

  it.each(['/', '/api/v1', '/api/v2/telemetry', '/internal/telemetry-sink', '/internal/v1/other', '/api/v1/../../internal/telemetry-sink', '/_admin', '/_admin/flips/', '/telemetry'])('elsewhere is a 404 and reaches nobody: %s', async (path) => {
    expect((await call(new Request(`https://api.example${path}`, { method: 'POST', body: '{}' }))).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});
