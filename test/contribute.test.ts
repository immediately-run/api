// contribute.test.ts — route group 3 (plan 07 §3): a pull request and a commit as the user.
import { abortAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callOps, opsId } from '../src/objects';
import { env } from './lib/env';
import { apiToken } from './lib/identity';
import { askHere, flipHere, outside, type Sent, withoutLimiter } from './lib/local';

const [PR, COMMIT] = ['POST /contribute/pr', 'POST /contribute/commit'];
const API = 'https://api.github.com';
const SHA = (c: string) => c.repeat(40);
const answered = async (answer: Response) => [answer.status, await answer.json()];

beforeEach(() => flipHere(PR, COMMIT));
afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

describe('a pull request', () => {
  const asked = { appKey: 'app', owner: 'octo', repo: 'app', head: 'me:fix', base: 'main', title: 'Fix', prBody: '', githubToken: 'gho_x' };
  const ask = (change = {}, options = {}) => askHere('/contribute/pr', { ...asked, ...change }, options);
  const works = () => outside(() => Response.json({ html_url: 'https://github.com/octo/app/pull/1', number: 1, more: true }, { status: 201 }));

  it('is opened with the user’s token', async () => {
    const sent = works();
    expect(await answered(await ask())).toEqual([200, { html_url: 'https://github.com/octo/app/pull/1', number: 1 }]);
    expect([sent[0]!.url, sent[0]!.headers.get('Authorization'), JSON.parse(sent[0]!.body)]).toEqual([`${API}/repos/octo/app/pulls`, 'Bearer gho_x', { title: 'Fix', head: 'me:fix', base: 'main', body: '' }]);
  });

  it('is limited for each app and for each user, and a refusal is on record', async () => {
    const sent = works();
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 10; i++) expect((await ask()).status).toBe(200);
    const refused = await ask();
    expect([Number(refused.headers.get('Retry-After')) > 3500, ...(await answered(refused))]).toEqual([true, 429, { error: 'rate_limited', bound: 'per-app' }]);
    expect(JSON.parse(warned.mock.calls[0]![0] as string)).toEqual({ security: 'contribute:rate-limited', bound: 'per-app', uid: 'github:42', appKey: 'app' });
    for (let i = 0; i < 40; i++) expect((await ask({ appKey: `app${i % 4}` })).status).toBe(200);
    expect(await answered(await ask({ appKey: 'another' }))).toEqual([429, { error: 'rate_limited', bound: 'per-uid' }]);
    expect((await ask({}, { uid: 'github:7' })).status).toBe(200);
    expect(sent).toHaveLength(51);
  });

  it('isn’t opened if nobody can count it', async () => {
    const sent = works();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await answered(await ask({}, { over: withoutLimiter }))).toEqual([503, { error: 'budget_unavailable' }]);
    expect(sent).toEqual([]);
  });

  it('says what GitHub said', async () => {
    outside(() => Response.json({ message: 'Validation Failed' }, { status: 422 }));
    expect(await answered(await ask())).toEqual([502, { error: 'github_refused', status: 422, reason: 'Validation Failed' }]);
    outside(() => new Response('<html>'));
    expect((await ask()).status).toBe(502);
    outside(() => Promise.reject(new Error('gho_x')));
    expect(await answered(await ask())).toEqual([502, { error: 'network', reason: 'GitHub gave no answer' }]);
  });

  it('needs a user and a whole request', async () => {
    const sent = works();
    expect((await ask({}, { token: null })).status).toBe(401);
    expect((await ask({}, { token: await apiToken('ci:x', { ci: true, ci_version: 1, sid: undefined, provider: undefined, login: undefined }) })).status).toBe(403);
    for (const change of [{ appKey: '' }, { owner: '..' }, { repo: 'a/b' }, { head: '' }, { base: 1 }, { title: 'x'.repeat(257) }, { prBody: null }, { prBody: 'x'.repeat(65_537) }, { githubToken: 'a\nb' }]) expect((await ask(change)).status, JSON.stringify(change).slice(0, 40)).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe('a commit', () => {
  const asked = { owner: 'Octo', repo: 'old-name', branch: 'feat/x', branchMode: 'update', tree: SHA('a'), parent: SHA('b'), message: 'Do it\n\nCo-authored-by: X <x@example.com>', githubToken: 'gho_x' };
  const ask = (change = {}, options = {}) => askHere('/contribute/commit', { ...asked, ...change }, options);
  /** Every mark, as `key reason`. No verb reads them. */
  const marks = () => runInDurableObject(env.OPS.get(opsId(env)), (_, state) => state.storage.sql.exec<{ repository: string; reason: string }>('SELECT repository, reason FROM repo_marks').toArray().map((m) => `${m.repository} ${m.reason}`));

  const REPO = { id: 77, full_name: 'octo/new-name', permissions: { push: true } };
  type Step = 'repo' | 'commit' | 'move' | 'ref';
  const stepOf = ({ url, method }: Sent): Step => (url.endsWith('/git/commits') ? 'commit' : method === 'GET' ? (url.includes('/git/ref/') ? 'ref' : 'repo') : 'move');
  const github = (change: Partial<Record<Step, () => Response | Promise<Response>>> = {}) => {
    const usual: Record<Step, () => Response> = {
      repo: () => Response.json(REPO),
      commit: () => Response.json({ sha: SHA('c') }, { status: 201 }),
      move: () => Response.json({}),
      ref: () => Response.json({ object: { sha: SHA('b') } }),
    };
    return outside((sent) => (change[stepOf(sent)] ?? usual[stepOf(sent)])());
  };

  it('marks the repository, then commits, then moves the branch', async () => {
    let marksAtCommit: string[] = [];
    const sent = github({ commit: async () => ((marksAtCommit = await marks()), Response.json({ sha: SHA('c') }, { status: 201 })) });
    expect(await answered(await ask())).toEqual([200, { commit: SHA('c') }]);
    expect(marksAtCommit).toEqual(['github:77 co-authored-by']);
    expect(sent.map((s) => `${s.method} ${s.url.replace(API, '')}`)).toEqual(['GET /repos/Octo/old-name', 'POST /repos/octo/new-name/git/commits', 'PATCH /repos/octo/new-name/git/refs/heads/feat/x']);
    expect([JSON.parse(sent[1]!.body), JSON.parse(sent[2]!.body)]).toEqual([{ message: asked.message, tree: SHA('a'), parents: [SHA('b')] }, { sha: SHA('c'), force: false }]);
  });

  it('marks nothing if nobody else is credited', async () => {
    github();
    expect((await ask({ message: 'Mention co-authored-by: in the text? no: this line starts otherwise' })).status).toBe(200);
    expect(await marks()).toEqual([]);
    for (const [i, message] of ['a\rCo-Authored-By: x', 'a\u2028co-authored-by : x', '  CO-AUTHORED-BY:x\n\nlater text'].entries()) {
      github({ repo: () => Response.json({ ...REPO, id: 100 + i }) });
      expect((await ask({ message })).status).toBe(200);
    }
    expect(await marks()).toHaveLength(3);
  });

  it('isn’t made without the mark', async () => {
    const sent = github();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The flips value is still in this isolate's memory.
    await ask({ message: 'no credit' });
    sent.length = 0;
    expect((await answered(await ask({}, { over: { OPS: { idFromName: () => { throw new Error('gone'); } } } })))[0]).toBe(503);
    expect(sent.map(stepOf)).toEqual(['repo']);
  });

  it('marks no repository that the user can’t push to', async () => {
    for (const repo of [() => Response.json({ ...REPO, permissions: { push: false } }), () => Response.json({ ...REPO, permissions: undefined }), () => new Response('{}', { status: 404 })]) {
      const sent = github({ repo });
      expect((await ask()).status).toBe(403);
      expect(sent.map(stepOf)).toEqual(['repo']);
    }
    github({ repo: () => Response.json({ message: 'SSO' }, { status: 403 }) });
    expect(await answered(await ask())).toEqual([502, { error: 'github_refused', reason: 'reading the repository: SSO' }]);
    for (const wrong of [{ id: 'x' }, { full_name: 'a/b/c' }, { full_name: '../..' }]) {
      github({ repo: () => Response.json({ ...REPO, ...wrong }) });
      expect((await ask()).status).toBe(502);
    }
    await callOps(env, 'readFlips');
    expect(await marks()).toEqual([]);
  });

  it('follows a renamed repository to its number, and nowhere else', async () => {
    let to = `${API}/repositories/77`;
    let first = true;
    const repo = () => ((first = !first), first ? Response.json(REPO) : new Response(null, { status: 301, headers: { Location: to } }));
    github({ repo });
    expect((await ask()).status).toBe(200);
    for (to of ['https://example.com/repositories/77', `${API}/repos/a/b`]) {
      first = true;
      const sent = github({ repo });
      expect((await ask()).status).toBe(502);
      expect(sent).toHaveLength(1);
    }
  });

  it.each<[string, object, Parameters<typeof github>[0], unknown[]]>([
    ['the branch has moved', {}, { move: () => new Response('{}', { status: 422 }), ref: () => Response.json({ object: { sha: SHA('d') } }) }, [409, { error: 'conflict', reason: 'the branch has moved', head: SHA('d') }]],
    ['a branch with the name exists', { branchMode: 'create' }, { move: () => new Response('{}', { status: 422 }) }, [409, { error: 'branch_exists', reason: 'a branch with this name already exists', head: SHA('b') }]],
    ['the answer to the move was lost, but it worked', {}, { move: () => Promise.reject(new Error('lost')), ref: () => Response.json({ object: { sha: SHA('c') } }) }, [200, { commit: SHA('c') }]],
    ['nobody knows whether it worked', {}, { move: () => new Response('{}', { status: 502 }), ref: () => new Response('{}', { status: 502 }) }, [502, { error: 'github_unreachable', reason: 'moving the branch: GitHub answered 502: ' }]],
    ['the tree isn’t there', {}, { commit: () => Response.json({ message: 'Tree SHA does not exist' }, { status: 422 }) }, [502, { error: 'github_refused', reason: 'creating the commit: Tree SHA does not exist' }]],
  ])('says so if %s', async (_, change, answers, expected) => {
    github(answers);
    expect(await answered(await ask(change))).toEqual(expected);
  });

  it('is refused if the request isn’t right', async () => {
    const sent = github();
    const branches = ['', '/a', 'a/', 'a..b', 'a b', 'a.lock', '.a', 'a/.b', '@', 'a@{b', 'a~1', '-a', 'a//b', '\ud800'];
    for (const change of [...branches.map((branch) => ({ branch })), { owner: '..' }, { branchMode: 'force' }, { tree: 'x' }, { parent: SHA('A') }, { message: ' ' }, { githubToken: 'a b' }]) expect((await ask(change)).status, JSON.stringify(change)).toBe(400);
    expect(sent).toEqual([]);
  });

  it('is limited to 30 a minute', async () => {
    github();
    const all = await Promise.all(Array.from({ length: 31 }, () => ask()));
    expect(all.filter((a) => a.status === 429)).toHaveLength(1);
  });
});

describe('OP-3: a mark', () => {
  const mark = (id: number) => callOps(env, 'markRepository', { provider: 'github', repositoryId: id }, 'co-authored-by');
  const all = () => runInDurableObject(env.OPS.get(opsId(env)), (_, state) => state.storage.sql.exec('SELECT * FROM repo_marks').toArray());

  it('stays as it was first set, also after a restart', async () => {
    await mark(1);
    const first = await all();
    await abortAllDurableObjects();
    await mark(1);
    expect(await all()).toEqual(first);
  });

  it('can’t be read or removed by any verb', async () => {
    // A verb about a mark would be in this list. The import adds marks, and test/import.test.ts shows that it removes none.
    const verbs = await runInDurableObject(env.OPS.get(opsId(env)), (ops) => Object.keys(ops.verbs));
    expect(verbs.filter((verb) => /mark|repo/i.test(verb))).toEqual(['markRepository']);
    await expect(mark(1.5)).rejects.toThrow();
  });
});
