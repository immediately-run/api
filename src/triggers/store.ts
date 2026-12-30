// store.ts — triggers and their runs in the `ops` object (ASYNC_EXECUTION_SPEC §15 to §17). Every method runs
// without waiting for anything, and as one transaction, so no other call comes between what it reads
// and what it writes. Whatever needs WebCrypto is worked out before.
//
// Three things that had a record of their own in Firestore are read from these rows instead, so they
// can't disagree with them. A run token is its leased run, so ending the run revokes it. The proxy's
// allowlist for a token is its trigger's delegation. And a duplicate is found by the run's event id.
import {
  ENDED_RUN_KEPT_MS,
  LEASE_MS,
  MAX_ATTEMPTS,
  MAX_QUEUED_RUNS,
  MAX_TRIGGERS_PER_OWNER,
  QUEUED_RUN_MAX_AGE_MS,
  RUN_LOG_LENGTH,
  SECRET_OVERLAP_MS,
} from './bounds';
import type { Redelegation, Rotation } from './asked';
import type { DelegatedEndpoint, Endpoint, Outcome, Own, OwnTrigger, Run, Trigger } from './records';

export const TABLES = `
  CREATE TABLE IF NOT EXISTS triggers (
    endpointId TEXT PRIMARY KEY, tenantId TEXT NOT NULL, triggerId TEXT NOT NULL, program TEXT NOT NULL, pin TEXT NOT NULL,
    signing TEXT NOT NULL CHECK (signing IN ('hmac-sha256', 'none')), secret TEXT NOT NULL CHECK (length(secret) >= 32),
    previousSecret TEXT CHECK (length(previousSecret) >= 32), previousSecretUntil INTEGER, createdAt INTEGER NOT NULL,
    ownerUid TEXT, own TEXT, CHECK ((ownerUid IS NULL) = (own IS NULL)), UNIQUE (tenantId, triggerId)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS triggers_of_owner ON triggers (ownerUid) WHERE ownerUid IS NOT NULL;
  CREATE TABLE IF NOT EXISTS runs (
    runId TEXT PRIMARY KEY, tenantId TEXT NOT NULL, triggerId TEXT NOT NULL, endpointId TEXT NOT NULL, ownerUid TEXT,
    program TEXT NOT NULL, pin TEXT NOT NULL, kind TEXT NOT NULL, eventId TEXT NOT NULL, holdsEvent INTEGER NOT NULL,
    state TEXT NOT NULL, receivedAt INTEGER NOT NULL, payload TEXT, verdict TEXT, sweepAt INTEGER, attempt INTEGER NOT NULL,
    leasedAt INTEGER, tokenId TEXT, retriedAt INTEGER, completedAt INTEGER, code TEXT, message TEXT, summary TEXT,
    CHECK ((state = 'leased') = (tokenId IS NOT NULL)), CHECK ((state = 'delivered') = (sweepAt IS NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS runs_by_event ON runs (tenantId, triggerId, eventId) WHERE holdsEvent = 1;
  CREATE UNIQUE INDEX IF NOT EXISTS one_lease ON runs (tenantId, triggerId) WHERE state = 'leased';
  CREATE UNIQUE INDEX IF NOT EXISTS runs_by_token ON runs (tokenId) WHERE tokenId IS NOT NULL;
  CREATE INDEX IF NOT EXISTS runs_by_age ON runs (tenantId, triggerId, receivedAt);
  CREATE INDEX IF NOT EXISTS runs_to_sweep ON runs (sweepAt) WHERE sweepAt IS NOT NULL;
`;

/** `gone` is the one answer about a trigger or run that is unknown, somebody else's or over. Nothing says which. */
export type Gone = 'gone';
export type Queued = { outcome: 'accepted' | 'duplicate'; runId: string } | 'full' | 'delegation-expired' | Gone;
export interface Delivery {
  runId: string;
  eventId: string;
  payload: string;
  receivedAt: number;
  verdict: string;
}
export interface Rotated {
  secret?: string;
  previousSecretValidUntil?: number;
  endpointId?: string;
}
export interface Leased {
  run: Run;
  trigger: OwnTrigger;
  expiresAt: number;
}
/** What the proxy may do for a run token. */
export interface TokenGrant {
  tenantId: string;
  triggerId: string;
  program: string;
  pin: string;
  deliveryId: string;
  ownerUid: string;
  rules: DelegatedEndpoint[];
}

type Row = Record<string, SqlStorageValue>;

const LEASE_EXPIRED: Outcome = { state: 'failed', code: 'lease-expired' };
/** The job didn't report. After every other failure it did, or never ran, or somebody stopped its runner. */
const UNREPORTED: readonly unknown[] = ['lease-expired', 'timeout', 'crashed'];
const isLost = ({ state, code }: { state: string; code?: string | null }): boolean => state === 'failed' && UNREPORTED.includes(code);
const isOwn = (trigger: Trigger): trigger is OwnTrigger => trigger.own !== null;

export class TriggerStore {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  // ── what a delivery needs ──────────────────────────────────────────────────

  /** The only thing that a delivery causes to be read before it is verified (§15.3). */
  endpoint(endpointId: string): Endpoint | null {
    const trigger = this.#trigger('endpointId = ?', endpointId);
    if (!trigger) return null;
    const { signing, secret, previousSecret, previousSecretUntil, own } = trigger;
    return { signing, secret, previousSecret, previousSecretUntil, kind: own?.kind ?? null };
  }

  /** Record a delivery whose signature was right. `gone` if its trigger was deleted or rotated away since. */
  deliver(endpointId: string, delivery: Delivery): Queued {
    return this.#transaction(() => {
      const trigger = this.#trigger('endpointId = ?', endpointId);
      if (!trigger) return 'gone';
      if (isOwn(trigger)) return this.#enqueue(trigger, 'webhook', delivery);
      const first = this.#runOfEvent(trigger, delivery.eventId);
      if (first) return { outcome: first.runId === delivery.runId ? 'accepted' : 'duplicate', runId: first.runId };
      this.#putRun({ ...newRun(trigger, 'webhook', delivery), state: 'delivered', sweepAt: null });
      return { outcome: 'accepted', runId: delivery.runId };
    });
  }

  // ── a tenant's triggers, for the operator ──────────────────────────────────

  /** False if the tenant has a trigger with this id. */
  createForTenant(trigger: Trigger): boolean {
    return this.#transaction(() => {
      if (this.#trigger('tenantId = ? AND triggerId = ?', trigger.tenantId, trigger.triggerId)) return false;
      this.#putTrigger(trigger);
      return true;
    });
  }

  /** Nothing of the trigger is kept, so its endpoint is like one that never was. What it received stays. */
  removeForTenant(endpointId: string): boolean {
    return this.#storage.sql.exec('DELETE FROM triggers WHERE endpointId = ? AND ownerUid IS NULL', endpointId).rowsWritten > 0;
  }

  rotateForTenant(endpointId: string, what: Rotation, minted: { secret: string; endpointId: string }, now: number): Rotated | Gone {
    return this.#transaction(() => {
      const trigger = this.#trigger('endpointId = ? AND ownerUid IS NULL', endpointId);
      return trigger ? this.#rotate(trigger, what, minted, now) : 'gone';
    });
  }

  // ── a user's own triggers ──────────────────────────────────────────────────

  /** False if the owner has as many as a user may have. */
  createOwn(trigger: OwnTrigger): boolean {
    return this.#transaction(() => {
      if (this.listOwn(trigger.own.ownerUid).length >= MAX_TRIGGERS_PER_OWNER) return false;
      this.#putTrigger(trigger);
      return true;
    });
  }

  listOwn(ownerUid: string): OwnTrigger[] {
    return this.#storage.sql.exec<Row>('SELECT * FROM triggers WHERE ownerUid = ? ORDER BY createdAt, triggerId', ownerUid).toArray().map(triggerOf).filter(isOwn);
  }

  removeOwn(ownerUid: string, triggerId: string, now: number): boolean {
    return this.#transaction(() => {
      const trigger = this.#own(ownerUid, triggerId);
      if (!trigger) return false;
      const leased = this.#leased(trigger);
      if (leased) this.#end(leased, withdrawn(leased, now), now);
      for (const run of this.#queue(trigger)) this.#end(run, { state: 'cancelled' }, now);
      this.#storage.sql.exec('DELETE FROM triggers WHERE endpointId = ?', trigger.endpointId);
      return true;
    });
  }

  rotateOwn(ownerUid: string, triggerId: string, what: Rotation, minted: { secret: string; endpointId: string }, now: number): Rotated | 'no-endpoint' | Gone {
    return this.#transaction(() => {
      const trigger = this.#own(ownerUid, triggerId);
      if (!trigger) return 'gone';
      return trigger.own.kind === 'webhook' ? this.#rotate(trigger, what, minted, now) : 'no-endpoint';
    });
  }

  /** Replace the pin and the delegation. The run that is leased under the old ones ends (R-AX-35). */
  redelegate(ownerUid: string, triggerId: string, { pin, delegation, idempotent }: Redelegation, now: number): OwnTrigger | Gone {
    return this.#transaction(() => {
      const trigger = this.#own(ownerUid, triggerId);
      if (!trigger) return 'gone';
      const leased = this.#leased(trigger);
      // Whether a lost run may be tried again is what its own pin said. How long it may still run is the new delegation's.
      if (leased) this.#endLease(leased, { ...trigger, own: { ...trigger.own, delegation } }, withdrawn(leased, now), now);
      const next: OwnTrigger = { ...trigger, pin, own: { ...trigger.own, delegation, idempotent } };
      this.#putTrigger(next);
      // The new pin's job doesn't say that it may be repeated, so nothing that ran once may run again.
      if (!idempotent) for (const run of this.#queue(next, 'attempt > 1')) this.#end(run, { state: now >= (run.sweepAt ?? 0) ? 'expired' : 'cancelled' }, now);
      return next;
    });
  }

  fire(ownerUid: string, triggerId: string, input: { runId: string; payload: string }, now: number): Queued {
    return this.#transaction(() => {
      const trigger = this.#own(ownerUid, triggerId);
      return trigger ? this.#enqueue(trigger, 'manual', { ...input, eventId: `manual:${input.runId}`, receivedAt: now }) : 'gone';
    });
  }

  /** The newest runs, newest first. */
  runs(ownerUid: string, triggerId: string): Run[] | Gone {
    const trigger = this.#own(ownerUid, triggerId);
    return trigger ? this.#runs('tenantId = ? AND triggerId = ? ORDER BY receivedAt DESC, runId DESC LIMIT ?', trigger.tenantId, trigger.triggerId, RUN_LOG_LENGTH) : 'gone';
  }

  // ── the queue and the lease (§17) ──────────────────────────────────────────

  /** Hand the owner's oldest run to their runner, at most one of each trigger at a time (R-AX-37). */
  lease(ownerUid: string, tokenId: string, now: number): Leased | null {
    return this.#transaction(() => {
      const ready = this.listOwn(ownerUid).flatMap((trigger) => {
        const run = this.#settle(trigger, now);
        return run ? [{ run, trigger }] : [];
      });
      const [next] = ready.sort((a, b) => a.run.receivedAt - b.run.receivedAt || (a.run.runId < b.run.runId ? -1 : 1));
      if (!next) return null;
      const { trigger } = next;
      const expiresAt = now + LEASE_MS;
      const run: Run = { ...next.run, state: 'leased', pin: trigger.pin, leasedAt: now, tokenId, sweepAt: expiresAt };
      this.#putRun(run);
      return { run, trigger, expiresAt };
    });
  }

  /** Bring a trigger up to date, and find the run that it could hand out. */
  #settle(trigger: OwnTrigger, now: number): Run | undefined {
    this.#sweepTrigger(trigger, now);
    const { schedule, delegation } = trigger.own;
    const over = now >= delegation.expiresAt;
    if (over) for (const run of this.#queue(trigger)) this.#end(run, { state: 'refused', code: 'delegation-expired' }, now);
    // Missed intervals make one run. A schedule that finds the queue full stays due.
    if (schedule && now >= schedule.nextFireAt && !this.#isFull(trigger)) {
      const eventId = `sched:${schedule.nextFireAt}`;
      if (!this.#runOfEvent(trigger, eventId)) {
        const run = newRun(trigger, 'schedule', { runId: crypto.randomUUID(), eventId, payload: '', receivedAt: now });
        this.#putRun(run);
        if (over) this.#end(run, { state: 'refused', code: 'delegation-expired' }, now);
      }
      this.#putTrigger({ ...trigger, own: { ...trigger.own, schedule: { ...schedule, nextFireAt: now + schedule.everyMinutes * 60_000 } } });
    }
    return this.#leased(trigger) ? undefined : this.#runs("tenantId = ? AND triggerId = ? AND state = 'queued' ORDER BY receivedAt, runId LIMIT 1", trigger.tenantId, trigger.triggerId)[0];
  }

  /** The runner's report. False for any run but the one that the token was made for, while it is leased (R-AX-38). */
  complete(ownerUid: string, runId: string, tokenId: string, outcome: Outcome, now: number): boolean {
    return this.#transaction(() => {
      const run = this.#live(tokenId, now);
      const trigger = run && this.#own(ownerUid, run.triggerId);
      if (!trigger || run.runId !== runId) return false;
      this.#endLease(run, trigger, outcome, now);
      return true;
    });
  }

  /** What a run token allows now, or null. A delegation that ended or was replaced allows nothing (R-AX-43). */
  grantOf(tokenId: string, now: number): TokenGrant | null {
    const run = this.#live(tokenId, now);
    const trigger = run && this.#trigger('tenantId = ? AND triggerId = ?', run.tenantId, run.triggerId);
    if (!trigger || !isOwn(trigger) || trigger.pin !== run.pin || now >= trigger.own.delegation.expiresAt) return null;
    const { tenantId, triggerId, program, pin, own } = trigger;
    return { tenantId, triggerId, program, pin, deliveryId: run.runId, ownerUid: own.ownerUid, rules: own.delegation.endpoints };
  }

  /** End or delete what is due, and say when to come back. */
  sweep(now: number): number | null {
    this.#transaction(() => {
      this.#storage.sql.exec("DELETE FROM runs WHERE sweepAt <= ? AND state NOT IN ('queued', 'leased')", now);
      for (const { tenantId, triggerId } of this.#storage.sql.exec<{ tenantId: string; triggerId: string }>('SELECT DISTINCT tenantId, triggerId FROM runs WHERE sweepAt <= ?', now).toArray()) {
        const trigger = this.#trigger('tenantId = ? AND triggerId = ?', tenantId, triggerId);
        if (trigger && isOwn(trigger)) this.#sweepTrigger(trigger, now);
        // Only an import could leave a run without its trigger. It must end too, or the alarm would never rest.
        else for (const run of this.#runs('tenantId = ? AND triggerId = ? AND sweepAt <= ?', tenantId, triggerId, now)) this.#end(run, { state: 'expired' }, now);
      }
    });
    return this.nextSweep();
  }

  nextSweep(): number | null {
    return this.#storage.sql.exec<{ at: number | null }>('SELECT MIN(sweepAt) AS at FROM runs WHERE sweepAt IS NOT NULL').one().at;
  }

  /** End a lease and queued runs whose time is over. */
  #sweepTrigger(trigger: OwnTrigger, now: number): void {
    const leased = this.#leased(trigger);
    if (leased && now >= (leased.sweepAt ?? 0)) this.#endLease(leased, trigger, LEASE_EXPIRED, now);
    for (const run of this.#queue(trigger, 'sweepAt <= ?', now)) this.#end(run, { state: 'expired' }, now);
  }

  // ── the import ─────────────────────────────────────────────────────────────

  /** Add a row that isn't there. A row that is there is never changed: it is the `same`, or a `conflict`. */
  importTrigger(trigger: Trigger): 'added' | 'same' | 'conflict' {
    const { endpointId, tenantId, triggerId } = trigger;
    const held = this.#trigger('endpointId = ? OR (tenantId = ? AND triggerId = ?)', endpointId, tenantId, triggerId);
    if (held) return JSON.stringify(rowOfTrigger(held)) === JSON.stringify(rowOfTrigger(trigger)) ? 'same' : 'conflict';
    this.#putTrigger(trigger);
    return 'added';
  }

  importRun(run: Run): 'added' | 'same' | 'conflict' {
    const [held] = this.#runs('runId = ? OR (holdsEvent = 1 AND ? = 1 AND tenantId = ? AND triggerId = ? AND eventId = ?)', run.runId, Number(run.holdsEvent), run.tenantId, run.triggerId, run.eventId);
    if (held) return JSON.stringify(rowOfRun(held)) === JSON.stringify(rowOfRun(run)) ? 'same' : 'conflict';
    this.#putRun(run);
    return 'added';
  }

  counts(): { triggers: number; runs: number } {
    return this.#storage.sql.exec<{ triggers: number; runs: number }>('SELECT (SELECT COUNT(*) FROM triggers) AS triggers, (SELECT COUNT(*) FROM runs) AS runs').one();
  }

  // ── inside a transaction ───────────────────────────────────────────────────

  #enqueue(trigger: OwnTrigger, kind: 'webhook' | 'manual', input: Omit<Delivery, 'verdict'> & { verdict?: string }): Queued {
    if (input.receivedAt >= trigger.own.delegation.expiresAt) return 'delegation-expired';
    const first = this.#runOfEvent(trigger, input.eventId);
    if (first?.runId === input.runId) return { outcome: 'accepted', runId: first.runId };
    // A sender may send an event again whose run was lost for good, if the job is safe to repeat (R-AX-22).
    if (first && !(trigger.own.idempotent && isLost(first) && first.attempt >= MAX_ATTEMPTS)) return { outcome: 'duplicate', runId: first.runId };
    if (this.#isFull(trigger)) return 'full';
    if (first) this.#putRun({ ...first, holdsEvent: false });
    this.#putRun(newRun(trigger, kind, input));
    return { outcome: 'accepted', runId: input.runId };
  }

  /** A leased run that may be tried again keeps its place in the queue. */
  #isFull(trigger: OwnTrigger): boolean {
    const places = trigger.own.idempotent ? "state IN ('queued', 'leased')" : "state = 'queued'";
    // Counted, because a queue can hold megabytes of payloads.
    const { n } = this.#storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM runs WHERE tenantId = ? AND triggerId = ? AND ${places}`, trigger.tenantId, trigger.triggerId).one();
    return n >= MAX_QUEUED_RUNS;
  }

  /** End a lease, and its run with it or queue that again, at its old place (R-AX-36). */
  #endLease(run: Run, trigger: OwnTrigger, outcome: Outcome, now: number): void {
    const sweepAt = run.receivedAt + QUEUED_RUN_MAX_AGE_MS;
    const again = trigger.own.idempotent && isLost(outcome) && run.attempt < MAX_ATTEMPTS && now < sweepAt && now < trigger.own.delegation.expiresAt;
    if (again) this.#putRun({ ...run, state: 'queued', tokenId: null, leasedAt: null, attempt: run.attempt + 1, retriedAt: now, sweepAt });
    else this.#end(run, outcome, now);
  }

  #end(run: Run, { state, code = null, message = null, summary = null }: { state: Outcome['state'] } & { [K in 'code' | 'message' | 'summary']?: Run[K] | undefined }, now: number): void {
    this.#putRun({ ...run, state, code, message, summary, payload: null, tokenId: null, completedAt: now, sweepAt: now + ENDED_RUN_KEPT_MS });
  }

  #rotate(trigger: Trigger, what: Rotation, minted: { secret: string; endpointId: string }, now: number): Rotated {
    const { sql } = this.#storage;
    const done: Rotated = {};
    if (what !== 'endpoint') {
      const until = now + SECRET_OVERLAP_MS;
      sql.exec('UPDATE triggers SET secret = ?, previousSecret = secret, previousSecretUntil = ? WHERE endpointId = ?', minted.secret, until, trigger.endpointId);
      Object.assign(done, { secret: minted.secret, previousSecretValidUntil: until });
    }
    if (what !== 'secret') {
      sql.exec('UPDATE triggers SET endpointId = ? WHERE endpointId = ?', minted.endpointId, trigger.endpointId);
      done.endpointId = minted.endpointId;
    }
    return done;
  }

  #own(ownerUid: string, triggerId: string): OwnTrigger | null {
    const trigger = this.#trigger('ownerUid = ? AND triggerId = ?', ownerUid, triggerId);
    return trigger && isOwn(trigger) ? trigger : null;
  }

  #live(tokenId: string, now: number): Run | undefined {
    return this.#runs('tokenId = ? AND sweepAt > ?', tokenId, now)[0];
  }

  #leased = ({ tenantId, triggerId }: Trigger): Run | undefined => this.#runs("tenantId = ? AND triggerId = ? AND state = 'leased'", tenantId, triggerId)[0];

  /** The queued runs, oldest first, or those of them that fit `also`. The id breaks a tie. */
  #queue = ({ tenantId, triggerId }: Trigger, also = 'TRUE', ...values: number[]): Run[] =>
    this.#runs(`tenantId = ? AND triggerId = ? AND state = 'queued' AND ${also} ORDER BY receivedAt, runId`, tenantId, triggerId, ...values);

  #runOfEvent = ({ tenantId, triggerId }: Trigger, eventId: string): Run | undefined => this.#runs('tenantId = ? AND triggerId = ? AND eventId = ? AND holdsEvent = 1', tenantId, triggerId, eventId)[0];

  #trigger(where: string, ...values: string[]): Trigger | null {
    const [row] = this.#storage.sql.exec<Row>(`SELECT * FROM triggers WHERE ${where}`, ...values).toArray();
    return row ? triggerOf(row) : null;
  }

  #runs(where: string, ...values: SqlStorageValue[]): Run[] {
    return this.#storage.sql.exec<Row>(`SELECT * FROM runs WHERE ${where}`, ...values).toArray().map(runOf);
  }

  #putTrigger = (trigger: Trigger): void => this.#put('triggers', 'endpointId', rowOfTrigger(trigger));
  #putRun = (run: Run): void => this.#put('runs', 'runId', rowOfRun(run));

  /** Never `INSERT OR REPLACE`: that deletes whatever row is in the way of a unique index. */
  #put(table: string, key: string, row: Row): void {
    const names = Object.keys(row);
    const changes = names.filter((name) => name !== key).map((name) => `${name} = excluded.${name}`);
    this.#storage.sql.exec(`INSERT INTO ${table} (${names.join()}) VALUES (${names.map(() => '?').join()}) ON CONFLICT (${key}) DO UPDATE SET ${changes.join()}`, ...Object.values(row));
  }

  #transaction<T>(body: () => T): T {
    return this.#storage.transactionSync(body);
  }
}

/** How a lease ends when its owner takes the run back: as cancelled, unless its time was over already. */
const withdrawn = (run: Run, now: number): Outcome => (now >= (run.sweepAt ?? 0) ? LEASE_EXPIRED : { state: 'cancelled' });

function newRun(trigger: Trigger, kind: Run['kind'], { runId, eventId, payload, receivedAt, verdict = null }: Omit<Delivery, 'verdict'> & { verdict?: string | null }): Run {
  const { tenantId, triggerId, endpointId, program, pin, own } = trigger;
  const later = { leasedAt: null, tokenId: null, retriedAt: null, completedAt: null, code: null, message: null, summary: null };
  return { runId, tenantId, triggerId, endpointId, ownerUid: own?.ownerUid ?? null, program, pin, kind, eventId, holdsEvent: true, state: 'queued', receivedAt, payload, verdict, sweepAt: receivedAt + QUEUED_RUN_MAX_AGE_MS, attempt: 1, ...later };
}

function rowOfTrigger({ endpointId, tenantId, triggerId, program, pin, signing, secret, previousSecret, previousSecretUntil, createdAt, own }: Trigger): Row {
  const { ownerUid = null, ...rest } = own ?? {};
  return { endpointId, tenantId, triggerId, program, pin, signing, secret, previousSecret, previousSecretUntil, createdAt, ownerUid, own: own && JSON.stringify(rest, OWN_KEYS) };
}
/** Every key inside `own`, at any depth, in one order: the same trigger always gives the same text. */
const OWN_KEYS = ['label', 'entryPoint', 'delegation', 'idempotent', 'schedule', 'endpoints', 'spaces', 'expiresAt', 'origin', 'methods', 'paths', 'declaredUri', 'spaceId', 'kind', 'mode', 'everyMinutes', 'nextFireAt'];

const triggerOf = ({ ownerUid, own, ...row }: Row): Trigger => ({ ...row, own: own === null ? null : ({ ownerUid, ...JSON.parse(own as string) } as Own) }) as unknown as Trigger;

function rowOfRun(run: Run): Row {
  const { runId, tenantId, triggerId, endpointId, ownerUid, program, pin, kind, eventId, holdsEvent, state, receivedAt, payload, verdict, sweepAt, attempt, leasedAt, tokenId, retriedAt, completedAt, code, message, summary } = run;
  return { runId, tenantId, triggerId, endpointId, ownerUid, program, pin, kind, eventId, holdsEvent: Number(holdsEvent), state, receivedAt, payload, verdict, sweepAt, attempt, leasedAt, tokenId, retriedAt, completedAt, code, message, summary };
}
const runOf = (row: Row): Run => ({ ...row, holdsEvent: row.holdsEvent === 1 }) as unknown as Run;
