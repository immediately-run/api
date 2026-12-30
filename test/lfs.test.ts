// lfs.test.ts — route group 2 (plan 07 §3).
import { reset } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLfsHost, MAX_OBJECT } from '../src/handlers/lfs';
import { apiToken, fakeIdentity } from './lib/identity';
import { askHere, flipHere, outside, withoutLimiter } from './lib/local';

const STORE = 'https://github-cloud.s3.amazonaws.com/alambic/x?X-Amz-Signature=abc';
const VERIFY = 'https://lfs.github.com/o/r/verify';
const OID = 'a'.repeat(64);
const batch = { owner: 'octo', repo: 'app', operation: 'download', objects: [{ oid: OID, size: 3 }], token: 'gho_x' };

beforeEach(() => flipHere('POST /lfs/batch', 'POST /lfs/object', 'POST /lfs/upload'));
afterEach(async () => {
  vi.useRealTimers();
  await reset();
});
const outcome = async (answer: Response) => [answer.status, ((await answer.json()) as { code?: string }).code];

describe.each(['/lfs/batch', '/lfs/object', '/lfs/upload'])('%s', (path) => {
  it('is for a signed-in user on our page, and sends nothing for anybody else', async () => {
    const sent = outside(() => new Response('{}'));
    const at = (options: Parameters<typeof askHere>[2]) => askHere(path, {}, options);
    expect((await at({ token: null })).status).toBe(401);
    expect((await at({ token: await apiToken('github:42', { exp: Math.floor(Date.now() / 1000) - 1, iat: Math.floor(Date.now() / 1000) - 500 }) })).status).toBe(401);
    expect((await at({ token: await apiToken('github:42', { aud: 'space-service' }) })).status).toBe(403);
    expect((await at({ token: await apiToken('ci:deploy', { ci: true, ci_version: 1, sid: undefined, provider: undefined, login: undefined }) })).status).toBe(403);
    expect((await at({ token: await apiToken('github:42', { cli: true }), over: { IDENTITY: fakeIdentity({ live: false }) } })).status).toBe(403);
    expect((await at({ headers: { Origin: 'https://example.com' } })).status).toBe(403);
    expect(sent).toEqual([]);
  });

  it('is an outage, and no sign-out, while identity doesn’t answer', async () => {
    const answer = await askHere(path, {}, { over: { IDENTITY: fakeIdentity({ down: true }) } });
    expect([answer.status, answer.headers.get('Retry-After') !== null]).toEqual([503, true]);
  });

  it('takes 60 a minute from each user, and goes on if nobody can count', async () => {
    outside(() => new Response('{}'));
    const statuses = async (uid: string, over = {}) => (await Promise.all(Array.from({ length: 61 }, () => askHere(path, {}, { uid, over })))).filter((a) => a.status === 429);
    const refused = await statuses('github:1');
    expect(refused).toHaveLength(1);
    expect(Number(refused[0]!.headers.get('Retry-After'))).toBeGreaterThan(55);
    expect(refused[0]!.headers.get('Access-Control-Expose-Headers')).toBe('Retry-After');
    expect((await askHere(path, {}, { uid: 'github:2' })).status).toBe(400);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await statuses('github:1', withoutLimiter)).toHaveLength(0);
  });
});

describe('a batch', () => {
  it('goes to the repository’s LFS address with the user’s token, and the answer comes back whole', async () => {
    const sent = outside(() => new Response('{"objects":[]}', { status: 200, headers: { 'Content-Type': 'application/vnd.git-lfs+json', 'Set-Cookie': 'a=b', Server: 'github.com' } }));
    const answer = await askHere('/lfs/batch', batch);
    expect(await answer.json()).toEqual({ ok: true, response: { status: 200, statusText: '', headers: { 'content-type': 'application/vnd.git-lfs+json' }, body: '{"objects":[]}', truncated: false } });
    expect(sent).toHaveLength(1);
    expect([sent[0]!.url, sent[0]!.headers.get('Authorization')]).toEqual(['https://github.com/octo/app.git/info/lfs/objects/batch', 'Bearer gho_x']);
    expect(JSON.parse(sent[0]!.body)).toEqual({ operation: 'download', transfers: ['basic'], objects: batch.objects });
  });

  it('never follows a redirect with the token', async () => {
    const sent = outside(() => new Response(null, { status: 301, headers: { Location: 'https://example.com/' } }));
    expect(await outcome(await askHere('/lfs/batch', batch))).toEqual([502, 'network']);
    expect(sent).toHaveLength(1);
  });

  it.each([{ owner: '..' }, { repo: 'a/b' }, { objects: [] }, { objects: [null] }, { objects: [{ oid: 'x', size: 1 }] }, { objects: [{ oid: OID, size: -1 }] }, { objects: Array(257).fill(batch.objects[0]) }, { token: 'a\nb' }].map((change) => [Object.keys(change)[0], change] as const))('is refused with a bad %s', async (_, change) => {
    const sent = outside(() => new Response('{}'));
    expect(await outcome(await askHere('/lfs/batch', { ...batch, ...change }))).toEqual([400, 'invalid']);
    expect(sent).toEqual([]);
  });

  it('is refused if it is no JSON, or too long', async () => {
    expect((await askHere('/lfs/batch', 'x')).status).toBe(400);
    expect((await askHere('/lfs/batch', ' '.repeat(101 * 1024))).status).toBe(413);
  });
});

describe('a download', () => {
  it('brings the bytes as they are', async () => {
    const bytes = new Uint8Array([0, 255, 128, 10]);
    const sent = outside(() => new Response(bytes, { headers: { 'Content-Length': '4', 'Content-Type': 'text/html', 'Set-Cookie': 'a=b' } }));
    const answer = await askHere('/lfs/object', { href: STORE, headers: { Authorization: 'RemoteAuth x', Cookie: 'no' } });
    expect(answer.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(answer.headers.has('Set-Cookie')).toBe(false);
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(bytes);
    expect([sent[0]!.headers.get('Authorization'), sent[0]!.headers.get('Cookie')]).toEqual(['RemoteAuth x', null]);
  });

  it('follows a redirect only to a store, and without the headers', async () => {
    const to = 'https://objects.githubusercontent.com/y';
    let next = to;
    const sent = outside(({ url }) => (url === STORE ? new Response(null, { status: 302, headers: { Location: next } }) : new Response('file')));
    const ask = () => askHere('/lfs/object', { href: STORE, headers: { Authorization: 'RemoteAuth x' } });
    expect(await (await ask()).text()).toBe('file');
    expect(sent.map((s) => [s.url, s.headers.get('Authorization')])).toEqual([[STORE, 'RemoteAuth x'], [to, null]]);
    for (next of ['https://example.com/', 'http://169.254.169.254/latest', 'http://objects.githubusercontent.com/y']) expect(await outcome(await ask())).toEqual([403, 'forbidden']);
    expect(sent).toHaveLength(5);
    next = STORE;
    expect(await outcome(await ask())).toEqual([502, 'redirect']);
  });

  it('never shows the start of a file as a whole one', async () => {
    outside(() => new Response('x', { headers: { 'Content-Length': String(MAX_OBJECT + 1) } }));
    expect(await outcome(await askHere('/lfs/object', { href: STORE }))).toEqual([413, 'too-large']);
    const part = new Uint8Array(8 * 1024 * 1024);
    let sent = 0;
    const endless = () => new ReadableStream<Uint8Array>({ pull: (c) => void (sent++, c.enqueue(part)) });
    outside(() => new Response(endless()));
    const answer = await askHere('/lfs/object', { href: STORE });
    await expect(answer.body!.pipeTo(new WritableStream())).rejects.toThrow();
    expect(sent).toBeLessThan(20);
    // The store breaks off early.
    outside(() => new Response('abc', { headers: { 'Content-Length': '5' } }));
    await expect((await askHere('/lfs/object', { href: STORE })).arrayBuffer()).rejects.toThrow();
  });

  it('says what went wrong', async () => {
    outside(() => new Response('<Error>', { status: 403 }));
    expect(await outcome(await askHere('/lfs/object', { href: STORE }))).toEqual([502, 'network']);
    outside(() => Promise.reject(new TypeError('x')));
    expect(await outcome(await askHere('/lfs/object', { href: STORE }))).toEqual([502, 'network']);
    for (const body of [{}, { href: 1 }, { href: '/x' }, { href: STORE, headers: { 'a b': 'x' } }]) expect(await outcome(await askHere('/lfs/object', body))).toEqual([400, 'invalid']);
  });
});

it('knows GitHub’s stores and nobody else’s', () => {
  const isStore = (href: string) => isLfsHost(new URL(href));
  for (const href of [STORE, 'https://github-cloud.s3.us-east-1.amazonaws.com/x', 'https://github-cloud.s3-us-west-2.amazonaws.com/x', 'https://media.githubusercontent.com/x', VERIFY]) expect(isStore(href), href).toBe(true);
  for (const href of ['http://lfs.github.com/', 'https://evil.s3.us-east-1.amazonaws.com/', 'https://s3.amazonaws.com/github-cloud/x', 'https://githubusercontent.com.example/', 'https://xgithubusercontent.com/', 'https://lfs.github.com:8443/', 'https://a@lfs.github.com/', 'https://127.0.0.1/', 'https://github-cloud.s3.x.example.amazonaws.com/']) expect(isStore(href), href).toBe(false);
});

describe('an upload', () => {
  const file = new Uint8Array([1, 2, 3]);
  const send = (more: Record<string, string> = {}, body = file) => askHere('/lfs/upload', body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.byteLength), 'X-LFS-Href': STORE, ...more } });
  const verify = JSON.stringify({ href: VERIFY, headers: { Authorization: 'RemoteAuth v' }, oid: OID, size: 3 });

  it('stores the bytes, and then confirms them', async () => {
    const sent = outside(() => new Response(null, { status: 200 }));
    const answer = await send({ 'X-LFS-Object-Headers': '{"x-amz-content-sha256":"abc"}', 'X-LFS-Verify': verify });
    expect([answer.status, await answer.json()]).toEqual([200, { ok: true, status: 200 }]);
    expect(sent.map((s) => [s.method, s.url])).toEqual([['PUT', STORE], ['POST', VERIFY]]);
    expect([sent[0]!.body, sent[0]!.headers.get('x-amz-content-sha256'), sent[0]!.headers.get('Origin')]).toEqual(['\u0001\u0002\u0003', 'abc', null]);
    expect([JSON.parse(sent[1]!.body), sent[1]!.headers.get('Authorization'), sent[1]!.headers.get('Content-Type')]).toEqual([{ oid: OID, size: 3 }, 'RemoteAuth v', 'application/vnd.git-lfs+json']);
  });

  it('isn’t confirmed if it wasn’t stored, and fails if it wasn’t confirmed', async () => {
    const refusing = (at: string) => outside(({ url }) => new Response(null, { status: url === at ? 403 : 200 }));
    let sent = refusing(STORE);
    expect(await outcome(await send({ 'X-LFS-Verify': verify }))).toEqual([502, 'network']);
    expect(sent).toHaveLength(1);
    sent = refusing(VERIFY);
    expect(await outcome(await send({ 'X-LFS-Verify': verify }))).toEqual([502, 'network']);
    expect(sent).toHaveLength(2);
    outside(() => new Response(null, { status: 307, headers: { Location: STORE } }));
    expect(await outcome(await send())).toEqual([502, 'redirect']);
  });

  it('is checked before a byte moves', async () => {
    const sent = outside(() => new Response(null));
    expect(await outcome(await send({ 'X-LFS-Href': 'https://example.com/' }))).toEqual([403, 'forbidden']);
    expect(await outcome(await send({ 'X-LFS-Verify': verify.replace('lfs.github.com', 'example.com') }))).toEqual([403, 'forbidden']);
    for (const wrong of [{ 'X-LFS-Href': '' }, { 'X-LFS-Object-Headers': '{' }, { 'X-LFS-Verify': '{' }, { 'X-LFS-Object-Headers': '{"a b":"c"}' }]) expect(await outcome(await send(wrong))).toEqual([400, 'invalid']);
    expect(await outcome(await send({ 'Content-Length': String(MAX_OBJECT + 1) }))).toEqual([413, 'too-large']);
    expect(sent).toEqual([]);
  });
});
