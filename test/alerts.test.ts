import { beforeEach, describe, expect, it, vi } from 'vitest';
import alerts, { type AlertsEnv } from '../alerts/worker';

const written = vi.fn<(point: AnalyticsEngineDataPoint) => void>();
const env: AlertsEnv = { ENVIRONMENT: 'production', PROBE_ZONE: '', CF_ACCOUNT_ID: 'account', CF_ANALYTICS_TOKEN: 'token', ALERT_WEBHOOK_URL: 'https://hooks.example/x', REQUESTS: { writeDataPoint: (point) => written(point as AnalyticsEngineDataPoint) } };

/** Requests, errors and the 99th percentile in seconds of each Worker. */
type Table = Record<string, [requests: number, errors: number, p99: number]>;
const reply = (table: Table) => ({
  data: { viewer: { accounts: [{ workersInvocationsAdaptive: Object.entries(table).map(([scriptName, [requests, errors, p99]]) => ({ dimensions: { scriptName }, sum: { requests, errors }, quantiles: { wallTimeP99: p99 * 1e6 } })) }] } },
  errors: null,
});

let analytics: () => Response;
let webhook: () => Response;
let asked: { headers: Headers; body: { query: string; variables: Record<string, string> } } | undefined;
const sent: string[] = [];
beforeEach(() => {
  written.mockReset();
  sent.length = 0;
  webhook = () => new Response('ok');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(init?.body as string);
    if (url === 'https://api.cloudflare.com/client/v4/graphql') {
      asked = { headers: new Headers(init?.headers as HeadersInit), body };
      return analytics();
    }
    expect(url).toBe(env.ALERT_WEBHOOK_URL);
    sent.push(body.text);
    return webhook();
  });
});
const run = (over: Partial<AlertsEnv> = {}) => alerts.scheduled({ scheduledTime: Date.parse('2027-01-10T12:05:03Z') } as ScheduledController, { ...env, ...over });
const see = (table: Table) => (analytics = () => Response.json(reply(table)));

describe('the alert Worker', () => {
  it('tells the owner when too many requests fail', async () => {
    see({ api: [1000, 80, 1], identity: [1000, 0, 1] });
    await run();
    expect(sent).toEqual(['immediately.run production\napi: 80 of 1000 requests failed']);
  });

  it('tells the owner when a Worker is slow', async () => {
    see({ identity: [100, 0, 7.5], 'space-service': [100, 0, 4.9] });
    await run();
    expect(sent).toEqual(['immediately.run production\nidentity: the slowest 1% of 100 requests took over 7.5 s (limit 5 s)']);
  });

  it('gives `api` time to stream, in both environments', async () => {
    see({ api: [100, 0, 30], 'api-staging': [100, 0, 30] });
    await run();
    await run({ ENVIRONMENT: 'staging' });
    expect(sent).toEqual([]);
    see({ api: [100, 0, 61] });
    await run();
    expect(sent).toHaveLength(1);
  });

  it.each<[string, Table]>([
    ['all is well', { api: [1000, 0, 1] }],
    ['one of a hundred fails', { api: [1000, 10, 1] }],
    ['a few fail when there is almost no traffic', { api: [2, 2, 1] }],
    ['there is no traffic', {}],
  ])('is silent when %s', async (_, table) => {
    see(table);
    await run();
    expect(sent).toEqual([]);
  });

  it('repeats itself while it lasts', async () => {
    see({ api: [10, 10, 1] });
    await run();
    await run();
    expect(sent).toHaveLength(2);
  });

  it('watches only its own environment', async () => {
    see({ api: [10, 10, 1], 'api-staging': [20, 20, 1] });
    await run();
    await run({ ENVIRONMENT: 'staging' });
    expect(sent).toEqual(['immediately.run production\napi: 10 of 10 requests failed', 'immediately.run staging\napi-staging: 20 of 20 requests failed']);
  });

  it('asks for five whole minutes that ended five minutes ago', async () => {
    see({});
    await run();
    expect(asked?.body.variables).toEqual({ account: 'account', from: '2027-01-10T11:55:00.000Z', to: '2027-01-10T12:00:00.000Z' });
    expect(asked?.headers.get('Authorization')).toBe('Bearer token');
  });

  it('keeps the counts of each Worker', async () => {
    see({ api: [1000, 80, 1.5], 'api-staging': [5, 0, 1] });
    await run();
    expect(written.mock.calls).toEqual([[{ indexes: ['api'], blobs: ['api'], doubles: [1000, 80, 1500, Date.parse('2027-01-10T11:55:00Z')] }]]);
  });

  it.each<[string, () => Response]>([
    ['the API is down', () => new Response('', { status: 502 })],
    ['the token is refused', () => Response.json({ data: null, errors: [{ message: 'not authorized' }] })],
    ['part of the answer is missing', () => Response.json({ ...reply({ api: [1, 0, 1] }), errors: [{ message: 'timeout' }] })],
    ['the account is another one', () => Response.json({ data: { viewer: { accounts: [] } } })],
    ['a number is missing', () => Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ dimensions: { scriptName: 'api' }, sum: { requests: 1, errors: 0 }, quantiles: {} }] }] } } })],
    ['there are more Workers than it asked for', () => Response.json(reply(Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`w${i}`, [1, 0, 1]]))))],
  ])('says that it sees nothing when %s', async (_, answer) => {
    analytics = answer;
    await run();
    expect(sent).toEqual([expect.stringContaining('I could not read how the Workers are doing')]);
    expect(written).not.toHaveBeenCalled();
  });

  it('fails when nobody could be told', async () => {
    see({ api: [10, 10, 1] });
    webhook = () => new Response('', { status: 500 });
    await expect(run()).rejects.toThrow('the notification was not sent');
    await expect(run({ ALERT_WEBHOOK_URL: '' })).rejects.toThrow('the notification was not sent');
  });
});
