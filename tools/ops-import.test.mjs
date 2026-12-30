import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { keyRing, serviceVerifier, signAnswer, signingKey } from '@immediately-run/edge-auth';
import { digestOf, isWhole, main, readExport, run } from './ops-import.mjs';

const pair = async (kid) => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = async (key) => ({ ...(await crypto.subtle.exportKey('jwk', key)), kid, alg: 'ES256', use: 'sig' });
  const { key_ops: _, ext: __, ...pub } = await jwk(keys.publicKey);
  const { key_ops: ___, ext: ____, ...priv } = await jwk(keys.privateKey);
  return { pub, priv };
};
const line = (kind, n, size = 0) => JSON.stringify({ [kind]: { n, text: 'é'.repeat(size) } });
const exportOf = (lines, end) => `${[...lines, JSON.stringify({ end })].join('\n')}\n`;
const NONE = { triggers: 0, runs: 0, tenants: 0, marks: 0 };

test('an export is cut into pages of whole lines, and nothing is lost', () => {
  const lines = [line('trigger', 1), ...Array.from({ length: 30 }, (_, i) => line('run', i, 44_000)), line('mark', 1)];
  const { pages, counts } = readExport(exportOf(lines, { ...NONE, triggers: 1, runs: 30, marks: 1 }));
  assert.deepEqual(counts, { triggers: 1, runs: 30, tenants: 0, marks: 1 });
  assert.equal(pages.length, 3);
  for (const page of pages) assert.ok(Buffer.byteLength(page) <= 1024 * 1024);
  assert.deepEqual(pages.join('\n').split('\n'), lines);
});

test('an export that isn’t whole is refused', () => {
  const lines = [line('run', 1)];
  for (const text of ['', `${lines[0]}\n`, exportOf(lines, NONE), exportOf(lines, { runs: 1 }), exportOf([...lines, '{"x":1}'], { ...NONE, runs: 1 })]) assert.throws(() => readExport(text));
});

test('each page goes with its own token, and only the Worker’s own answer counts', async () => {
  const [importer, api, other] = [await pair('importer'), await pair('api'), await pair('other')];
  const exported = readExport(exportOf([line('run', 1, 400_000), line('run', 2, 400_000)], { ...NONE, runs: 2 }));
  const now = () => Date.now();
  const callers = serviceVerifier({ callee: 'api', pairs: { importer: { 'import-ops': { on: 'nothing' } } }, keys: { importer: await keyRing([importer.pub]) }, now });
  const seen = [];
  const worker = (signer) => async (url, { body, headers }) => {
    assert.equal(url, 'https://api.example/internal/v1/import-ops');
    const { ok, token } = await callers.verify(headers.Authorization.slice(7), { act: 'import-ops', on: null });
    assert.ok(ok);
    seen.push([token.useId, digestOf(JSON.parse(body).request.page)]);
    const value = { added: 1, same: 0, conflicts: [], conflictCount: 0, holds: { ...NONE, runs: seen.length } };
    return new Response(await signAnswer({ callee: 'api', key: await signingKey(signer.priv), now }, token, value));
  };
  const options = { origin: 'https://api.example', manifest: {}, key: await signingKey(importer.priv), apiKeys: await keyRing([api.pub]) };
  const total = await run(exported, { ...options, send: worker(api) });
  assert.deepEqual([total.added, total.holds.runs, isWhole(exported, total)], [2, 2, true]);
  assert.equal(new Set(seen.map(([id]) => id)).size, 2);
  assert.deepEqual(seen.map(([, digest]) => digest), exported.pages.map(digestOf));
  await assert.rejects(run(exported, { ...options, send: worker(other) }));
  await assert.rejects(run(exported, { ...options, send: async () => new Response('{"error":"forbidden"}', { status: 403 }) }), /403/);
});

test('it is whole only if the object holds what the export has', () => {
  const exported = { counts: { triggers: 2, runs: 3, tenants: 1, marks: 1 } };
  const holds = { triggers: 2, runs: 3, tenants: 1, marks: 1 };
  assert.ok(isWhole(exported, { conflictCount: 0, holds }));
  assert.ok(isWhole(exported, { conflictCount: 0, holds: { ...holds, marks: 5 } }));
  for (const wrong of [{ conflictCount: 1, holds }, { conflictCount: 0, holds: { ...holds, runs: 2 } }, { conflictCount: 0, holds: { ...holds, triggers: 3 } }, { conflictCount: 0, holds: { ...holds, marks: 0 } }, { conflictCount: 0, holds: null }]) assert.ok(!isWhole(exported, wrong));
});

test('the manifest names every page, and a wrong call prints the usage', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ops-')), 'export.jsonl');
  writeFileSync(file, exportOf([line('mark', 1)], { ...NONE, marks: 1 }));
  const lines = [];
  const options = ['--origin', 'https://api.example', '--iss', 'https://example/_identity', '--env', 'staging'];
  assert.equal(await main(['manifest', ...options, '--file', file], (text) => lines.push(text)), 0);
  const { time, ...manifest } = JSON.parse(lines[0]);
  assert.deepEqual(manifest, { env: 'staging', iss: 'https://example/_identity', verb: 'import-ops', ids: [digestOf(line('mark', 1))] });
  assert.ok(Math.abs(time - Date.now() / 1000) < 5);
  for (const wrong of [[], ['run'], ['manifest', ...options], ['run', ...options, '--file', file], ['manifest', '--nothing']]) assert.equal(await main(wrong, () => {}), 2);
});
