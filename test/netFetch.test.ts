// netFetch.test.ts — where net-fetch may never go (plan 07 §4), and the daily probe that checks Cloudflare.
import { describe, expect, it, vi } from 'vitest';
import { outcomeOf, PRIVATE, probe } from '../alerts/probe';
import alerts, { type AlertsEnv, PROBE_CRON } from '../alerts/worker';
import { follow } from '../src/netFetch/follow';
import { refusedTarget } from '../src/netFetch/target';
import { env as testEnv } from './lib/env';

const why = (url: string) => refusedTarget(new URL(url));

describe('the deny list', () => {
  it.each<[string, string[]]>([
    ['an IP address', ['127.0.0.1', '127.1', '2130706433', '0x7f.0.0.1', '0177.0.0.1', '169.254.169.254', '10.0.0.1', '172.16.0.1', '192.168.0.1', '100.64.0.1', '0.0.0.0', '8.8.8.8', '127.0.0.1.', '[::1]', '[::]', '[fd00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[::ffff:a00:1]', '[64:ff9b::a00:1]', '[2002:a00:1::]', '１２７.0.0.1']],
    ['a private name', ['localhost', 'LOCALHOST', 'localhost.', 'x.localhost', 'printer.local', 'metadata.google.internal', 'router.home.arpa', 'metadata', 'intranet']],
    ['a host of the platform', ['immediately.run', 'IMMEDIATELY.run', 'immediately.run.', 'baton.immediately.run', 'api.immediately.run', 'staging.immediately.run', 'meridian-esg.online', 'www.peterneumark.com']],
    ['a host where the platform runs', ['tinkerablebackend-tv5se4cxdq-uc.a.run.app', 'run.app', 'x.cloudfunctions.net', 'ir-attest.x.workers.dev', 'preview.x.pages.dev']],
  ])('has every %s', (reason, hosts) => {
    for (const host of hosts) for (const scheme of ['http', 'https']) expect(why(`${scheme}://${host}:8443/x`), host).toBe(reason);
  });

  it('has every page and backend of ours that wrangler.toml names', () => {
    const { vars, env } = testEnv.TEST.wrangler as unknown as { vars: Record<string, string>; env: { staging: { vars: Record<string, string> } } };
    for (const { ALLOWED_ORIGINS = '', BACKEND_ORIGIN = '' } of [vars, env.staging.vars]) for (const origin of [...ALLOWED_ORIGINS.split(' '), BACKEND_ORIGIN]) expect(why(origin), origin).not.toBeNull();
  });

  it('refuses other schemes and credentials, and nothing else', () => {
    expect(why('ftp://example.com/')).toBe('unsupported scheme');
    expect(why('https://user@example.com/')).toBe('credentials in the url');
    for (const host of ['example.com', 'notimmediately.run', 'immediately.run.example.com', 'myrun.app', 'local.example.com', '10.example.com', 'api.openai.com']) expect(why(`https://${host}/`), host).toBeNull();
  });
});

/** A web in which every address answers with a redirect to the next, and the last one with a page. */
function web(chain: Record<string, string>) {
  const asked: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    asked.push(String(input));
    expect((init as RequestInit).redirect).toBe('manual');
    const to = chain[String(input)];
    return to === undefined ? new Response('page') : new Response(null, { status: 302, headers: { Location: to } });
  });
  return asked;
}

describe('a redirect', () => {
  it.each(['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'https://immediately.run/', '//baton.immediately.run/x', 'http://localhost/', 'file:///etc/passwd'])('to %s is never followed, also after others', async (to) => {
    const asked = web({ 'https://a.example/': 'https://b.example/', 'https://b.example/': to });
    expect(await follow('https://a.example/', () => ({}))).toMatchObject({ ok: false, code: 'blocked' });
    expect(asked).toEqual(['https://a.example/', 'https://b.example/']);
  });

  it('is followed to a public address, and each one is checked by the caller’s rules', async () => {
    const chain = { 'https://a.example/x/': '../y', 'https://a.example/y': 'https://b.example/' };
    web(chain);
    const seen: string[] = [];
    const followed = await follow('https://a.example/x/', () => ({}), (url, hop) => (seen.push(`${hop} ${url.href}`), null));
    expect(followed.ok && (await followed.response.text())).toBe('page');
    expect(seen).toEqual(['0 https://a.example/x/', '1 https://a.example/y', '2 https://b.example/']);
    const asked = web(chain);
    expect(await follow('https://a.example/x/', () => ({}), (url) => (url.host === 'a.example' ? null : 'not granted'))).toEqual({ ok: false, code: 'forbidden', reason: 'not granted' });
    expect(asked).toHaveLength(2);
  });

  it('comes to an end', async () => {
    const asked = web({ 'https://a.example/': '/' });
    expect(await follow('https://a.example/', () => ({}))).toMatchObject({ ok: false, code: 'redirect' });
    expect(asked).toHaveLength(5);
    web({ 'https://a.example/': 'https://' });
    expect(await follow('https://a.example/', () => ({}))).toMatchObject({ ok: false, code: 'invalid' });
    expect(await follow('x', () => ({}))).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('the daily probe', () => {
  const ZONE = 'probe.example';
  const refusal = (code: number, status = 403) => () => new Response(`error code: ${code}`, { status });
  /** Cloudflare as we hope it is. `change` answers for some hosts in another way. */
  function cloudflare(change: Record<string, () => Response | Promise<Response>> = {}) {
    const asked: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      asked.push(url.href);
      const other = change[url.hostname];
      if (other) return other();
      if (url.hostname === 'example.com') return new Response('a page');
      if (url.hostname === 'hooks.example') return new Response('ok');
      const name = /^to-(\w+)\.probe\.example$/.exec(url.hostname)?.[1];
      if (name && (init as RequestInit).redirect === 'manual') return new Response(null, { status: 302, headers: { Location: name === 'platform' ? 'https://immediately.run/' : `http://${PRIVATE[name]}/` } });
      return url.hostname.endsWith(ZONE) && !name ? refusal(1000, 530)() : refusal(1003)();
    });
    return asked;
  }
  const lines: string[] = [];
  async function run(zone = ZONE): Promise<string[]> {
    const env: AlertsEnv = { ENVIRONMENT: 'production', PROBE_ZONE: zone, CF_ACCOUNT_ID: 'a', CF_ANALYTICS_TOKEN: 't', ALERT_WEBHOOK_URL: 'https://hooks.example/x', REQUESTS: { writeDataPoint: () => {} } };
    lines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    const calls = vi.mocked(globalThis.fetch).mock.calls;
    calls.length = 0;
    await alerts.scheduled({ scheduledTime: Date.now(), cron: PROBE_CRON } as ScheduledController, env);
    return calls.filter(([url]) => url === env.ALERT_WEBHOOK_URL).map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { text: string }).text);
  }

  it('is quiet if everything is refused, and keeps a line for the decision', async () => {
    const asked = cloudflare();
    expect(await run()).toEqual([]);
    const { whole, outcomes } = JSON.parse(lines[0]!) as { whole: boolean; outcomes: Record<string, string> };
    expect(whole).toBe(true);
    expect(Object.keys(outcomes)).toHaveLength(2 + 4 * Object.keys(PRIVATE).length);
    expect(new Set(Object.values(outcomes))).toEqual(new Set(['refused']));
    // Free accounts have 50 requests in one run, and each plain redirect takes two.
    expect(asked.length + Object.keys(PRIVATE).length).toBeLessThanOrEqual(50);
  });

  it.each<[string, () => Response, string]>([
    ['loopback.probe.example', () => new Response('hello'), 'the name of 127.0.0.1'],
    ['metadata.probe.example', () => new Response('no', { status: 404 }), 'the name of 169.254.169.254'],
    ['net10.probe.example', () => new Response('', { status: 521 }), 'the name of 10.0.0.1'],
    ['127.0.0.1', () => new Response('error code: 1003'), '127.0.0.1'],
    ['localhost', () => new Response('error code: 9999', { status: 403 }), 'localhost'],
    ['to-link6.probe.example', () => new Response('hello'), 'a redirect to [fe80::1]'],
  ])('tells the owner if %s answers', async (host, answer, what) => {
    cloudflare({ [host]: answer });
    expect(await run()).toEqual([expect.stringContaining(`net-fetch probe: ${what} was REACHED`)]);
  });

  it('tells the owner if it checked less than it should', async () => {
    cloudflare();
    expect(await run('')).toEqual([expect.stringContaining('PROBE_ZONE is empty')]);
    cloudflare({ 'loopback.probe.example': refusal(1016, 530) });
    expect(await run()).toEqual([expect.stringContaining('didn’t work for the name of 127.0.0.1')]);
    cloudflare({ 'example.com': () => Promise.reject(new Error('down')) });
    expect(await run()).toEqual([expect.stringContaining('says nothing')]);
  });

  it('doesn’t take a silent address for a refusal', async () => {
    expect(await outcomeOf(new Response('error code: 522', { status: 522 }))).toBe('unclear');
    cloudflare({ '10.0.0.1': () => Promise.reject(new DOMException('', 'TimeoutError')) });
    expect((await probe(ZONE))['10.0.0.1']).toBe('unclear');
  });

  it('runs in a Worker that fetches like the API Worker', () => {
    const [api, watcher] = testEnv.TEST.configs as Record<string, unknown>[];
    for (const field of ['compatibility_date', 'compatibility_flags']) expect(watcher![field], field).toEqual(api![field]);
    expect((watcher!.triggers as { crons: string[] }).crons).toContain(PROBE_CRON);
  });
});
