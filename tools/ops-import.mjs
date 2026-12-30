#!/usr/bin/env node
// ops-import.mjs — moves the triggers, runs, tenants and repository marks from Firestore to the `ops` object
// (plan 07 §2). An operator runs it on their own machine, with the file from the backend's opsExportCli.
// tools/README.md has the steps. Phase 9 removes it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ask, Budget, keyRing, signingKey } from '@immediately-run/edge-auth';

const WAIT_MS = 60_000;
/** The Worker takes 4 MiB, and JSON puts a backslash before every quote. */
const PAGE_BYTES = 1024 * 1024;
const KINDS = ['trigger', 'run', 'tenant', 'mark'];

const USAGE = `Usage: node tools/ops-import.mjs <manifest|run> --origin <https://api…> --iss <https://…/_identity> --env <staging|production> --file <export>
  manifest  print the document that an owner has to sign with ssh-keygen -Y sign -n ir-manifest
  run       also takes --manifest <document> (its signature is in <document>.sig), --key <importer's private JWK>
            and --api-key <the API Worker's public service JWK>`;
class UsageError extends Error {}

/** The export, in pages of whole lines, and how many rows of each kind it says it has. */
export function readExport(text) {
  const lines = text.split('\n').filter(Boolean);
  const { end } = JSON.parse(lines.pop() ?? '{}');
  const counts = Object.fromEntries(KINDS.map((kind) => [`${kind}s`, 0]));
  const pages = [];
  let size = Infinity;
  for (const line of lines) {
    const kind = KINDS.find((name) => Object.hasOwn(JSON.parse(line), name));
    if (!kind) throw new Error('the export has a line that is none of ours');
    counts[`${kind}s`] += 1;
    const bytes = Buffer.byteLength(line) + 1;
    if (size + bytes > PAGE_BYTES) {
      pages.push([]);
      size = 0;
    }
    pages.at(-1).push(line);
    size += bytes;
  }
  if (!end || Object.entries(counts).some(([kinds, n]) => end[kinds] !== n)) throw new Error('the export is not whole');
  return { counts, pages: pages.map((page) => page.join('\n')) };
}

export const digestOf = (page) => createHash('sha256').update(page).digest('base64url');

/** Send every page. The sums of the answers, and what the object holds after the last one. */
export async function run({ pages }, { origin, manifest, key, apiKeys, now = () => Date.now(), send = fetch }) {
  const total = { added: 0, same: 0, conflictCount: 0, conflicts: [], holds: null };
  for (const page of pages) {
    const answer = await ask(
      { caller: 'importer', key, now },
      {
        keys: apiKeys,
        async send(token) {
          const response = await send(`${origin}/internal/v1/import-ops`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ request: { manifest, page } }),
            redirect: 'error',
          });
          if (!response.ok) throw new Error(`the Worker refused: ${response.status} ${await response.text()}`);
          return response.text();
        },
      },
      { callee: 'api', act: 'import-ops' },
      new Budget(WAIT_MS),
    );
    if (answer === 'not-frozen') throw new Error('the trigger routes must be frozen first');
    for (const sum of ['added', 'same', 'conflictCount']) total[sum] += answer[sum];
    total.conflicts.push(...answer.conflicts);
    total.holds = answer.holds;
  }
  return total;
}

/** Everything is there and nothing else is. Marks may be more, because contributions have been adding them here. */
export const isWhole = ({ counts }, { conflictCount, holds }) =>
  conflictCount === 0 && holds !== null && holds.triggers === counts.triggers && holds.runs === counts.runs && holds.tenants === counts.tenants && holds.marks >= counts.marks;

export async function main(argv, log = console.log) {
  try {
    const text = { type: 'string' };
    let parsed;
    try {
      parsed = parseArgs({ args: argv, allowPositionals: true, options: { origin: text, iss: text, env: text, file: text, manifest: text, key: text, 'api-key': text } });
    } catch (error) {
      throw new UsageError(`${error.message}\n${USAGE}`);
    }
    const { values, positionals } = parsed;
    const [command, ...rest] = positionals;
    if (!['manifest', 'run'].includes(command) || rest.length > 0 || !values.origin || !values.iss || !values.env || !values.file) throw new UsageError(USAGE);
    const exported = readExport(readFileSync(values.file, 'utf8'));
    if (command === 'manifest') {
      log(JSON.stringify({ env: values.env, iss: values.iss, verb: 'import-ops', ids: exported.pages.map(digestOf), time: Math.floor(Date.now() / 1000) }));
      return 0;
    }
    if (!values.manifest || !values.key || !values['api-key']) throw new UsageError(USAGE);
    const total = await run(exported, {
      origin: values.origin,
      manifest: { document: readFileSync(values.manifest, 'utf8'), signature: readFileSync(`${values.manifest}.sig`, 'utf8') },
      key: await signingKey(JSON.parse(readFileSync(values.key, 'utf8'))),
      apiKeys: await keyRing([JSON.parse(readFileSync(values['api-key'], 'utf8'))]),
    });
    log(JSON.stringify({ ...total, export: exported.counts, whole: isWhole(exported, total) }, null, 2));
    return isWhole(exported, total) ? 0 : 1;
  } catch (error) {
    log(error.message);
    return error instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
