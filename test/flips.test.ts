import { abortAllDurableObjects, reset } from 'cloudflare:test';
import { Budget, keyRing, openAnswer, openOwnerSigned, type OwnerSigned } from '@immediately-run/edge-auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callOps } from '../src/objects';
import { ROUTES } from '../src/routes';
import { call, env } from './lib/env';
import { accessToken, adminRequest, ask, flips, post } from './lib/people';
import { sshSign } from './lib/ssh';
import { SIGNED } from './lib/sshKeygen';

afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

const current = () => callOps(env, 'readFlips');
const outcome = async (answer: Response) => [answer.status, await answer.json()];

describe('the ops object', () => {
  it('takes a value that an owner signed, and a newer one after it', async () => {
    expect(await outcome(await post(await flips(1)))).toEqual([200, { version: 1 }]);
    const second = await flips(2, { 'POST /telemetry': 'frozen', 'POST /lfs/batch': 'local', '* /my/*': 'proxy' });
    expect(await outcome(await post(second))).toEqual([200, { version: 2 }]);
    expect(await current()).toEqual(second);
  });

  it('takes what ssh-keygen signs', async () => {
    expect(await outcome(await post(SIGNED))).toEqual([200, { version: 7 }]);
  });

  it('refuses an older value, also after a cold start', async () => {
    const [first, third] = [await flips(1), await flips(3)];
    await post(first);
    await post(third);
    expect(await outcome(await post(first))).toEqual([409, { error: 'not-newer' }]);
    await abortAllDurableObjects();
    expect(await outcome(await post(first))).toEqual([409, { error: 'not-newer' }]);
    expect(await outcome(await post(await flips(2)))).toEqual([409, { error: 'not-newer' }]);
    expect(await current()).toEqual(third);
  });

  it('refuses to move a route with a store back, or past `frozen`, and takes a stateless one back', async () => {
    const [commit, lfs] = ['POST /contribute/commit', 'POST /lfs/batch'];
    const refused = [409, { error: 'not-a-step' }];
    await post(await flips(1, { [lfs]: 'local' }));
    expect(await outcome(await post(await flips(2, { [commit]: 'local' })))).toEqual(refused);
    expect((await post(await flips(2, { [commit]: 'frozen', [lfs]: 'proxy' }))).status).toBe(200);
    expect((await post(await flips(3, { [commit]: 'local' }))).status).toBe(200);
    for (const back of [{ [commit]: 'frozen' }, { [commit]: 'proxy' }, {}]) expect(await outcome(await post(await flips(4, back)))).toEqual(refused);
    expect(await current()).toEqual(await flips(3, { [commit]: 'local' }));
  });

  it('takes any state as the first value, for the day when this object was lost', async () => {
    expect((await post(await flips(9, { 'POST /contribute/commit': 'local' }))).status).toBe(200);
  });

  it('refuses another value with the same version, and takes the same one again', async () => {
    const value = await flips(4);
    await post(value);
    expect(await outcome(await post(value))).toEqual([200, { version: 4 }]);
    expect(await outcome(await post(await flips(4, { 'POST /telemetry': 'local' })))).toEqual([409, { error: 'not-newer' }]);
    expect(await current()).toEqual(value);
  });

  it('keeps the newer of two that arrive at once', async () => {
    const [five, six] = [await flips(5), await flips(6)];
    await Promise.all([post(six), post(five)]);
    expect(await current()).toEqual(six);
  });

  it.each<[string, () => Promise<OwnerSigned>]>([
    ['unsigned', async () => ({ ...(await flips(1)), signature: '' })],
    ['changed after it was signed', async () => ({ ...(await flips(1)), document: (await flips(9)).document })],
    ['signed by somebody else', async () => sshSign(env.TEST.notOwner, (await flips(1)).document, 'ir-flips')],
    ['signed for another purpose', async () => sshSign(env.TEST.owner, (await flips(1)).document, 'ir-roles')],
    ['for another environment', () => flips(1, {}, { env: 'production' })],
    ['of another issuer', () => flips(1, {}, { iss: 'https://immediately.run/_identity' })],
    ['without an environment', () => flips(1, {}, { env: undefined })],
  ])('refuses a value that is %s, also after a cold start', async (_, make) => {
    const value = await make();
    expect(await outcome(await post(value))).toEqual([403, { error: 'not-signed' }]);
    await abortAllDurableObjects();
    expect(await outcome(await post(value))).toEqual([403, { error: 'not-signed' }]);
    expect(await current()).toBeNull();
  });

  it.each<[string, () => Promise<OwnerSigned>]>([
    ['no version', () => flips(undefined)],
    ['a version that can’t be compared', () => flips('2')],
    ['no routes', () => flips(1, null)],
    ['a list of routes', () => flips(1, ['POST /telemetry'])],
    ['a route that doesn’t exist', () => flips(1, { 'POST /telemtry': 'local' })],
    ['a state that doesn’t exist', () => flips(1, { 'POST /telemetry': 'Local' })],
    ['a field that nobody knows', () => flips(1, {}, { frozen: ['POST /telemetry'] })],
  ])('refuses a signed value with %s', async (_, make) => {
    expect(await outcome(await post(await make()))).toEqual([422, { error: 'malformed' }]);
    expect(await current()).toBeNull();
  });
});

describe('/_admin/flips', () => {
  const now = () => Math.floor(Date.now() / 1000);
  it.each<[string, () => Promise<string | null>]>([
    ['no token', async () => null],
    ['no JWT', async () => 'x'],
    ['another key', () => accessToken({}, env.TEST.stranger)],
    ['another team', () => accessToken({ iss: 'https://other.cloudflareaccess.com' })],
    ['another application', () => accessToken({ aud: ['another-application'] })],
    ['somebody else', () => accessToken({ email: 'else@example.com' })],
    ['no address', () => accessToken({ email: undefined })],
    ['an expired token', () => accessToken({ iat: now() - 120, exp: now() - 60 })],
    ['a token that never expires', () => accessToken({ exp: undefined })],
    ['another algorithm', () => accessToken({}, env.TEST.backend, 'ES256')],
  ])('refuses %s, whatever the owner signed', async (_, token) => {
    for (const method of ['POST', 'GET']) expect(await outcome(await call(adminRequest(await flips(1), await token(), method)))).toEqual([403, { error: 'forbidden' }]);
    expect(await current()).toBeNull();
  });

  it.each(['ACCESS_ISSUER', 'ACCESS_AUD', 'ACCESS_KEYS', 'ACCESS_EMAIL'] as const)('lets nobody in without %s', async (name) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const missing of ['', undefined as unknown as string]) expect((await call(adminRequest(await flips(1), await accessToken({ email: undefined })), { [name]: missing })).status).toBe(503);
    expect(await current()).toBeNull();
  });

  it('shows the owner the current value', async () => {
    const value = await flips(1);
    await post(value);
    expect(await outcome(await call(adminRequest(null, await accessToken(), 'GET')))).toEqual([200, { flips: value }]);
  });

  it('refuses a body that is no value, and other methods', async () => {
    for (const body of ['', 'null', '[]', '{"document":"x"}']) expect((await post(body)).status).toBe(400);
    expect((await call(adminRequest(null, await accessToken(), 'DELETE'))).status).toBe(405);
  });
});

describe('readFlips', () => {
  const open = async (answer: Response, jti: string) => openAnswer(await answer.text(), { callee: 'api', caller: 'backend', act: 'readFlips', jti }, await keyRing([env.TEST.api]), Date.now, new Budget());

  it('gives the owner’s value in a signed answer to this very question', async () => {
    const value = await flips(1, { 'POST /telemetry': 'frozen' });
    await post(value);
    const [one, two] = [await ask(), await ask()];
    const [first, second] = [await call(one.request()), await call(two.request())];
    expect(first.status).toBe(200);
    const text = await first.text();
    const given = (await open(new Response(text), one.jti)) as OwnerSigned;
    expect(given).toEqual(value);
    // What the backend does next: check the owner's signature itself.
    expect(await openOwnerSigned(given, { namespace: 'ir-flips', ownerKeys: env.OWNER_KEYS.trim().split('\n'), env: env.ENVIRONMENT, iss: env.ISSUER })).toMatchObject({ version: 1 });
    // The first answer is worth nothing for the second question.
    await expect(open(new Response(text), two.jti)).rejects.toThrow('not an answer to this question');
    expect(await open(second, two.jti)).toEqual(value);
  });

  it('shows a new value at once', async () => {
    await post(await flips(1));
    await call((await ask()).request());
    const newer = await flips(2);
    await post(newer);
    const { request, jti } = await ask();
    expect(await open(await call(request()), jti)).toEqual(newer);
  });

  it('says that there is no value before the first post', async () => {
    const { request, jti } = await ask();
    expect(await open(await call(request()), jti)).toBeNull();
  });

  it('takes a token once, also after a cold start', async () => {
    const { request } = await ask();
    expect((await call(request())).status).toBe(200);
    expect((await call(request())).status).toBe(403);
    await abortAllDurableObjects();
    expect((await call(request())).status).toBe(403);
  });

  it('forgets a used token when it has expired', async () => {
    expect(await callOps(env, 'useToken', 'a', Date.now() + 1000)).toBe(true);
    expect(await callOps(env, 'useToken', 'a', Date.now() + 1000)).toBe(false);
    expect(await callOps(env, 'useToken', 'b', Date.now() - 1)).toBe(true);
    expect(await callOps(env, 'useToken', 'b', Date.now() - 1)).toBe(true);
  });

  it('refuses everybody else', async () => {
    const at = (token?: string) => call(new Request('https://api.example/internal/v1/readFlips', { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} }));
    expect((await at()).status).toBe(401);
    expect((await at((await ask({}, Date.now() - 120_000)).token)).status).toBe(401);
    expect((await at((await ask({ callee: 'identity' })).token)).status).toBe(403);
    expect((await at((await ask({ act: 'telemetry-ingest' })).token)).status).toBe(403);
    expect((await at((await ask({ on: 'x' })).token)).status).toBe(403);
    expect((await at(await accessToken())).status).toBe(403);
    expect((await call(new Request('https://api.example/internal/v1/readFlips'))).status).toBe(405);
  });

  it('can carry the state of every route, and a post too long to answer with is refused', async () => {
    const all = await flips(1, Object.fromEntries(ROUTES.map((route) => [route.id, 'frozen'])));
    expect((await post(all)).status).toBe(200);
    const { request, jti } = await ask();
    expect(await open(await call(request()), jti)).toEqual(all);
    const longest = await sshSign(env.TEST.owner, all.document.replace('{', `{${'\n'.repeat(30_000)}`).replace('"version":1', '"version":2'), 'ir-flips');
    expect((await post(longest)).status).toBe(200);
    const again = await ask();
    expect(await open(await call(again.request()), again.jti)).toEqual(longest);
    const longer = await sshSign(env.TEST.owner, all.document.replace('{', `{${' '.repeat(33_000)}`), 'ir-flips');
    expect(await outcome(await post(longer))).toEqual([413, { error: 'too-long' }]);
  });
});
