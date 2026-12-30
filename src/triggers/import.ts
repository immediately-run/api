// import.ts — what the backend's `opsExportCli` wrote, added to the `ops` object (plan 07 §2). It only adds:
// a row that is there already is never changed. Phase 9 removes this file.
import { isUid, openOwnerSigned, toBase64Url, encode, type OwnerSigned } from '@immediately-run/edge-auth';
import type { State } from '../routes';
import { delegationOf } from './asked';
import { DELEGATION_MIN_MS } from './bounds';
import { CODES, type Own, type Run, type Trigger } from './records';
import { TriggerStore } from './store';

/** Where the object is, and how far its routes have moved. */
export interface Place {
  env: string;
  iss: string;
  ownerKeys: string[];
  stateOf(route: string): State;
}

export interface Imported {
  added: number;
  same: number;
  /** Rows that differ from what is there. Nothing was written for them. */
  conflicts: string[];
  conflictCount: number;
  /** Everything that the object holds now, so that the operator can compare it with the export. */
  holds: { triggers: number; runs: number; tenants: number; marks: number };
}

/** The moves take some hours. A manifest from last week is for another one. */
const MANIFEST_LIFE_S = 24 * 60 * 60;

/** The routes that write these rows. All must be closed, or the export is old already, and a trigger that somebody deletes comes back. */
export const TRIGGER_ROUTES = ['POST /triggers/:endpointId/deliveries', 'POST /triggers', 'DELETE /triggers/:endpointId', 'POST /triggers/:endpointId/rotate', '* /my/*', 'GET /tenant'];
export const MARK_ROUTE = 'POST /contribute/commit';

export const pageDigest = async (page: string): Promise<string> => toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encode(page))));

/** `manifest` is what an owner signed: `{env, iss, verb, ids, time}`, where the ids are the SHA-256 of every page. */
export async function importRows(storage: DurableObjectStorage, manifest: unknown, page: string, place: Place): Promise<Imported | 'refused' | 'not-frozen'> {
  const doc = await openOwnerSigned((manifest ?? {}) as OwnerSigned, { ...place, namespace: 'ir-manifest' });
  const age = Date.now() / 1000 - (typeof doc?.time === 'number' ? doc.time : NaN);
  const known = doc?.verb === 'import-ops' && age <= MANIFEST_LIFE_S && age >= -30 && Array.isArray(doc.ids) && doc.ids.includes(await pageDigest(page));
  const rows = known ? rowsOf(page) : null;
  if (!rows) return 'refused';
  // From here on nothing waits, so no route moves in between.
  if (rows.some((row) => !isClosedFor(row, place))) return 'not-frozen';
  return storage.transactionSync(() => add(storage, rows));
}

interface Tenant {
  tenantId: string;
  kind: string;
  name: string;
  createdAt: number;
}
interface Mark {
  repository: string;
  reason: string;
  markedAt: number;
}
type ImportRow = { is: 'trigger'; row: Trigger } | { is: 'run'; row: Run } | { is: 'tenant'; row: Tenant } | { is: 'mark'; row: Mark };

/** No mark is ever removed, so a late one does no harm. */
const isClosedFor = ({ is }: ImportRow, { stateOf }: Place): boolean => (is === 'mark' ? stateOf(MARK_ROUTE) !== 'proxy' : TRIGGER_ROUTES.every((route) => stateOf(route) === 'frozen'));

function add(storage: DurableObjectStorage, rows: ImportRow[]): Imported {
  const { sql } = storage;
  const store = new TriggerStore(storage);
  const report = { added: 0, same: 0, conflict: [] as string[] };
  for (const { is, row } of rows) {
    const [name, outcome] =
      is === 'trigger'
        ? [`trigger ${row.tenantId}:${row.triggerId}`, store.importTrigger(row)]
        : is === 'run'
          ? [`run ${row.runId}`, store.importRun(row)]
          : is === 'tenant'
            ? [`tenant ${row.tenantId}`, addTenant(sql, row)]
            : [`mark ${row.repository}`, sql.exec('INSERT OR IGNORE INTO repo_marks (repository, reason, marked_at) VALUES (?, ?, ?)', row.repository, row.reason, row.markedAt).rowsWritten > 0 ? 'added' : 'same'];
    if (outcome === 'conflict') report.conflict.push(name);
    else report[outcome as 'added' | 'same'] += 1;
  }
  const others = sql.exec<{ tenants: number; marks: number }>('SELECT (SELECT COUNT(*) FROM tenants) AS tenants, (SELECT COUNT(*) FROM repo_marks) AS marks').one();
  return { added: report.added, same: report.same, conflicts: report.conflict.slice(0, 100), conflictCount: report.conflict.length, holds: { ...store.counts(), ...others } };
}

function addTenant(sql: SqlStorage, { tenantId, kind, name, createdAt }: Tenant): 'added' | 'same' | 'conflict' {
  const [held] = sql.exec<{ kind: string; name: string }>('SELECT kind, name FROM tenants WHERE tenantId = ?', tenantId).toArray();
  if (held) return held.kind === kind && held.name === name ? 'same' : 'conflict';
  sql.exec('INSERT INTO tenants (tenantId, kind, name, createdAt) VALUES (?, ?, ?, ?)', tenantId, kind, name, createdAt);
  return 'added';
}

// ── are they rows? ───────────────────────────────────────────────────────────

/** One JSON object a line, as in the export. Null if a line isn't one of these. */
function rowsOf(page: string): ImportRow[] | null {
  try {
    return page.split('\n').filter(Boolean).map((line) => rowOf(JSON.parse(line)));
  } catch {
    return null;
  }
}

function rowOf(line: Record<string, unknown>): ImportRow {
  const [[is, row] = [], ...more] = Object.entries(line);
  if (more.length > 0) throw new Error('one row a line');
  switch (is) {
    case 'trigger':
      return { is, row: triggerOf(row) };
    case 'run':
      return { is, row: checked<Run>(row, RUN) };
    case 'tenant':
      return { is, row: checked<Tenant>(row, { tenantId: text, kind: text, name: text, createdAt: time }) };
    case 'mark':
      return { is, row: checked<Mark>(row, { repository: (x) => typeof x === 'string' && /^github:[1-9]\d*$/.test(x), reason: (x) => x === 'co-authored-by', markedAt: time }) };
    default:
      throw new Error('no such row');
  }
}

type Check = (x: unknown) => boolean;
const text: Check = (x) => typeof x === 'string' && x.length > 0 && x.isWellFormed();
const time: Check = (x) => Number.isSafeInteger(x) && (x as number) >= 0;
const flag: Check = (x) => typeof x === 'boolean';
const oneOf = (...values: readonly unknown[]): Check => (x) => values.includes(x);
const orNull = (check: Check): Check => (x) => x === null || check(x);
/** An empty secret is one that everybody knows. */
const secret: Check = (x) => typeof x === 'string' && x.length >= 32;

const TRIGGER: Record<keyof Trigger, Check> = {
  endpointId: text,
  tenantId: text,
  triggerId: text,
  program: text,
  pin: (x) => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x),
  signing: oneOf('hmac-sha256', 'none'),
  secret,
  previousSecret: orNull(secret),
  previousSecretUntil: orNull(time),
  createdAt: time,
  own: (x) => x === null || typeof x === 'object',
};
const OWN: Record<keyof Own, Check> = { ownerUid: isUid, kind: oneOf('webhook', 'schedule'), label: text, entryPoint: text, delegation: (x) => typeof x === 'object', idempotent: flag, schedule: (x) => typeof x === 'object' };
const RUN: Record<keyof Run, Check> = {
  runId: text,
  tenantId: text,
  triggerId: text,
  endpointId: text,
  ownerUid: orNull(isUid),
  program: text,
  pin: text,
  kind: oneOf('webhook', 'schedule', 'manual'),
  eventId: text,
  holdsEvent: flag,
  state: oneOf('delivered', 'queued', 'leased', 'succeeded', 'failed', 'cancelled', 'refused', 'expired'),
  receivedAt: time,
  payload: orNull((x) => typeof x === 'string'),
  verdict: orNull(text),
  sweepAt: orNull(time),
  attempt: (x) => Number.isSafeInteger(x) && (x as number) >= 1,
  leasedAt: orNull(time),
  tokenId: orNull((x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)),
  retriedAt: orNull(time),
  completedAt: orNull(time),
  code: orNull(oneOf(...CODES)),
  message: orNull((x) => typeof x === 'string'),
  summary: orNull((x) => typeof x === 'string'),
};

/** Every field and no other, or a throw. */
function checked<T>(x: unknown, checks: { [K in keyof T]: Check }): T {
  const names = Object.keys(checks);
  const row = (x ?? {}) as Record<string, unknown>;
  if (Object.keys(row).length !== names.length || !names.every((name) => (checks as Record<string, Check>)[name]?.(row[name]))) throw new Error('not such a row');
  return row as T;
}

function triggerOf(x: unknown): Trigger {
  const trigger = checked<Trigger>(x, TRIGGER);
  if (trigger.own === null) return trigger;
  const own = checked<Own>(trigger.own, OWN);
  if (own.kind === 'schedule') checked(own.schedule, { everyMinutes: time, nextFireAt: time });
  else if (own.schedule !== null) throw new Error('a webhook has no schedule');
  // Checked as if it were made at the last moment that it could be. That it has ended since is no fault.
  delegationOf(own.delegation, own.delegation.expiresAt - DELEGATION_MIN_MS);
  return trigger;
}
