// import.test.ts — the triggers of Firestore, added here once (plan 07 §2), and what the backend may ask about a run token.
import { reset, runInDurableObject } from 'cloudflare:test';
import { Budget, keyRing, openAnswer, signingKey, signServiceToken } from '@immediately-run/edge-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { callOps, opsId } from '../src/objects';
import { LEASE_MS } from '../src/triggers/bounds';
import { MARK_ROUTE, pageDigest, TRIGGER_ROUTES } from '../src/triggers/import';
import type { Run, Trigger } from '../src/triggers/records';
import { runTokenId } from '../src/triggers/secrets';
import { call, env } from './lib/env';
import { askMine, flipHere, flipTo } from './lib/local';
import { sshSign } from './lib/ssh';

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

type Caller = 'importer' | 'backend';
/** The value in the signed answer, or the status of a refusal. */
async function ask(caller: Caller, act: string, on: string | null, request: object = {}, over: { key?: JsonWebKey; env?: Partial<Env> } = {}): Promise<any> {
  const now = () => Date.now();
  const { token, jti } = await signServiceToken({ caller, key: await signingKey(over.key ?? env.TEST[caller]), now }, { callee: 'api', act, ...(on !== null && { on }) });
  const answer = await call(new Request(`https://api.example/internal/v1/${act}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ ...(on !== null && { on }), request }) }), over.env);
  if (answer.status !== 200) return answer.status;
  return openAnswer(await answer.text(), { callee: 'api', caller, act, ...(on !== null && { on }), jti }, await keyRing([env.TEST.api]), now, new Budget());
}

const LATER = Date.now() + 1e9;
const trigger = (over: Partial<Trigger> = {}): Trigger => ({ endpointId: `ep_${'1'.repeat(64)}`, tenantId: 'public', triggerId: 'on-push', program: 'github.com/ir/job', pin: 'a'.repeat(40), signing: 'hmac-sha256', secret: `irs_${'2'.repeat(64)}`, previousSecret: null, previousSecretUntil: null, createdAt: 5, own: null, ...over });
const own = (over: object = {}): Trigger['own'] => ({ ownerUid: 'github:42', kind: 'webhook', label: 'Mine', entryPoint: 'run', delegation: { endpoints: [{ origin: 'https://api.example.com', methods: ['GET'], paths: ['/v1'] }], spaces: [{ declaredUri: 'x', spaceId: 's', kind: 'shared', mode: 'rw' }], expiresAt: LATER }, idempotent: true, schedule: null, ...over });
const mine = (over: Partial<Trigger> = {}) => trigger({ endpointId: `ep_${'3'.repeat(64)}`, triggerId: 'p-1', own: own(), ...over });
const run = (over: Partial<Run> = {}): Run => ({ runId: 'r1', tenantId: 'public', triggerId: 'p-1', endpointId: `ep_${'3'.repeat(64)}`, ownerUid: 'github:42', program: 'github.com/ir/job', pin: 'a'.repeat(40), kind: 'webhook', eventId: 'e1', holdsEvent: true, state: 'queued', receivedAt: 7, payload: 'aGk=', verdict: 'ok', sweepAt: LATER, attempt: 1, leasedAt: null, tokenId: null, retriedAt: null, completedAt: null, code: null, message: null, summary: null, ...over });
const TENANT = { tenantId: 'public', kind: 'public', name: 'immediately.run', createdAt: 1 };
const MARK = { repository: 'github:7', reason: 'co-authored-by', markedAt: 9 };
const pageOf = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join('\n');

const manifestOf = async (pages: string[], over: Record<string, unknown> = {}, key = env.TEST.owner, namespace = 'ir-manifest') =>
  sshSign(key, JSON.stringify({ env: env.ENVIRONMENT, iss: env.ISSUER, verb: 'import-ops', ids: await Promise.all(pages.map(pageDigest)), time: Math.floor(Date.now() / 1000), ...over }), namespace);
const send = async (page: string, manifest?: unknown) => ask('importer', 'import-ops', null, { page, manifest: manifest ?? (await manifestOf([page])) });
const rows = (table: string) => runInDurableObject(env.OPS.get(opsId(env)), (_, state) => state.storage.sql.exec(`SELECT * FROM ${table}`).toArray());
const freeze = () => flipTo('frozen', MARK_ROUTE, ...TRIGGER_ROUTES);

describe('the import', () => {
  beforeEach(freeze);

  it('adds every row once, and a second time says that all are there', async () => {
    const page = pageOf({ trigger: trigger() }, { trigger: mine() }, { run: run() }, { run: run({ runId: 'd1', triggerId: 'on-push', ownerUid: null, state: 'delivered', sweepAt: null }) }, { tenant: TENANT }, { mark: MARK });
    const holds = { triggers: 2, runs: 2, tenants: 1, marks: 1 };
    expect(await send(page)).toEqual({ added: 6, same: 0, conflicts: [], conflictCount: 0, holds });
    expect(await send(page)).toEqual({ added: 0, same: 6, conflicts: [], conflictCount: 0, holds });
    expect(await callOps(env, 'listOwn', 'github:42')).toEqual([mine()]);
    expect(await callOps(env, 'readRuns', 'github:42', 'p-1')).toEqual([run()]);
    // What is imported ends by itself like everything else.
    expect(await runInDurableObject(env.OPS.get(opsId(env)), (_, state) => state.storage.getAlarm())).toBe(LATER);
  });

  it('never changes a row that is there', async () => {
    await send(pageOf({ trigger: mine() }, { run: run() }, { tenant: TENANT }, { mark: MARK }));
    const before = await Promise.all(['triggers', 'runs', 'tenants', 'repo_marks'].map(rows));
    const other = pageOf({ trigger: mine({ secret: `irs_${'9'.repeat(64)}` }) }, { trigger: mine({ endpointId: `ep_${'8'.repeat(64)}` }) }, { trigger: mine({ triggerId: 'p-2' }) }, { run: run({ state: 'cancelled' }) }, { run: run({ runId: 'r2' }) }, { tenant: { ...TENANT, name: 'x' } }, { mark: { ...MARK, markedAt: 1 } });
    expect(await send(other)).toMatchObject({ added: 0, same: 1, conflictCount: 6, conflicts: ['trigger public:p-1', 'trigger public:p-1', 'trigger public:p-2', 'run r1', 'run r2', 'tenant public'] });
    expect(await Promise.all(['triggers', 'runs', 'tenants', 'repo_marks'].map(rows))).toEqual(before);
  });

  it('takes only what an owner signed today, for this place', async () => {
    const page = pageOf({ mark: MARK });
    const { signature } = await manifestOf([page]);
    const now = Math.floor(Date.now() / 1000);
    const wrong = [
      undefined, {}, { document: '{}', signature },
      await manifestOf([page], {}, env.TEST.notOwner), await manifestOf([page], {}, env.TEST.owner, 'ir-flips'),
      await manifestOf([page], { env: 'production' }), await manifestOf([page], { iss: 'https://other.example' }), await manifestOf([page], { verb: 'import-identity' }),
      await manifestOf([`${page}\n`]), await manifestOf([page], { ids: null }), await manifestOf([page], { time: now - 86_410 }), await manifestOf([page], { time: now + 60 }), await manifestOf([page], { time: 'x' }),
    ];
    for (const manifest of wrong) expect(await ask('importer', 'import-ops', null, { page, manifest })).toBe(403);
    expect(await ask('importer', 'import-ops', null, { page, manifest: await manifestOf([page]) }, { key: env.TEST.backend })).toBe(401);
    expect(await ask('backend', 'import-ops', null, { page, manifest: await manifestOf([page]) })).toBe(401);
    expect(await rows('repo_marks')).toEqual([]);
    expect(await send(page)).toMatchObject({ added: 1 });
  });

  it.each<[string, object]>([
    ['a field too many', { mark: { ...MARK, x: 1 } }], ['a field too few', { tenant: { tenantId: 'x', kind: 'y', name: 'z' } }], ['two rows in a line', { mark: MARK, tenant: TENANT }], ['no kind', { flips: {} }],
    ['another reason', { mark: { ...MARK, reason: 'x' } }], ['an empty secret', { trigger: trigger({ secret: '' }) }], ['a branch', { trigger: trigger({ pin: 'main' }) }],
    ['a delegation without an end', { trigger: mine({ own: own({ delegation: { endpoints: [], spaces: [] } }) }) }], ['a wide endpoint', { trigger: mine({ own: own({ delegation: { endpoints: [{ origin: 'https://*.example.com' }], spaces: [], expiresAt: Date.now() } }) }) }],
    ['a webhook with a schedule', { trigger: mine({ own: own({ schedule: { everyMinutes: 60, nextFireAt: 1 } }) }) }], ['a schedule without one', { trigger: mine({ own: own({ kind: 'schedule' }) }) }], ['a state that isn’t one', { run: run({ state: 'x' as never }) }],
    ['a token that isn’t hashed', { run: run({ state: 'leased', tokenId: `irrt_${'0'.repeat(64)}` }) }],
  ])('refuses a page with %s, whole', async (_, row) => {
    expect(await send(pageOf({ mark: MARK }, row))).toBe(403);
    expect(await rows('repo_marks')).toEqual([]);
  });

  it('writes nothing of a page that the tables refuse', async () => {
    // Two leases of one trigger, and a lease without its token.
    for (const bad of [[run({ state: 'leased', tokenId: 'a'.repeat(64) }), run({ runId: 'r2', eventId: 'e2', state: 'leased', tokenId: 'b'.repeat(64) })], [run({ state: 'leased' })]]) {
      expect(await send(pageOf({ mark: MARK }, { trigger: mine() }, ...bad.map((row) => ({ run: row }))))).toBe(503);
      expect(await rows('repo_marks')).toEqual([]);
    }
  });

  it('keeps a lease and its token', async () => {
    const token = `irrt_${'5'.repeat(64)}`;
    await send(pageOf({ trigger: mine() }, { run: run({ state: 'leased', leasedAt: Date.now(), sweepAt: Date.now() + LEASE_MS, tokenId: await runTokenId(token) }) }));
    expect(await callOps(env, 'readRunToken', await runTokenId(token))).toMatchObject({ deliveryId: 'r1', ownerUid: 'github:42' });
    expect(await callOps(env, 'completeRun', 'github:42', 'r1', token, { state: 'succeeded' })).toBe(true);
  });
});

it('imports triggers only while every one of their routes is frozen', async () => {
  const page = pageOf({ trigger: trigger() });
  expect(await send(page)).toBe('not-frozen');
  expect(await send(pageOf({ mark: MARK }))).toBe('not-frozen');
  await flipTo('frozen', MARK_ROUTE, ...TRIGGER_ROUTES.slice(1));
  expect(await send(page)).toBe('not-frozen');
  // Marks are only ever added, so they may also come late.
  expect(await send(pageOf({ mark: MARK }))).toMatchObject({ added: 1 });
  expect(await rows('triggers')).toEqual([]);
});

it('is over once the routes are served here, or a trigger that somebody deleted could come back', async () => {
  await flipHere(...TRIGGER_ROUTES);
  expect(await send(pageOf({ trigger: trigger() }))).toBe('not-frozen');
});

describe('the backend', () => {
  it('may ask what a run token allows, and nobody else may', async () => {
    await flipHere(...TRIGGER_ROUTES);
    const { trigger: made } = (await (await askMine('POST /triggers', { label: 'x', program: 'github.com/me/job', entryPoint: 'run', pin: 'a'.repeat(40), kind: 'webhook', signing: 'none', delegation: { endpoints: [{ origin: 'https://api.example.com' }], spaces: [], expiresAt: Date.now() + 1e9 } })).json()) as { trigger: { triggerId: string } };
    await askMine(`POST /triggers/${made.triggerId}/fire`);
    const { run: leased } = (await (await askMine('POST /runs/lease')).json()) as { run: { runId: string; runToken: string } };
    const on = await runTokenId(leased.runToken);
    const over = { env: { PERSONAL_TRIGGERS_ENABLED: '1' } };
    expect(await ask('backend', 'readRun', on, {}, over)).toEqual({ tenantId: 'public', triggerId: made.triggerId, program: 'github.com/me/job', pin: 'a'.repeat(40), deliveryId: leased.runId, ownerUid: 'github:42', rules: [{ origin: 'https://api.example.com' }] });
    expect(await ask('backend', 'readRun', '0'.repeat(64), {}, over)).toBeNull();
    // The switch also stops a run that is under way (R-AX-47).
    expect(await ask('backend', 'readRun', on)).toBeNull();
    expect(await ask('backend', 'readRun', leased.runToken, {}, over)).toBe(403);
    expect(await ask('importer', 'readRun', on, {}, over)).toBe(401);
  });
});
