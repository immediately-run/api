// asked.ts — what the owner of a trigger, the operator and a runner send, checked (ASYNC_EXECUTION_SPEC §15.1,
// §16.2, §16.5, §17.3). They read the refusals, so each says what is wrong.
import {
  DELEGATION_MAX_MS,
  DELEGATION_MIN_MS,
  MAX_ENDPOINTS,
  MAX_EVERY_MINUTES,
  MAX_LABEL,
  MAX_MANUAL_BYTES,
  MAX_MESSAGE,
  MAX_RULE_ITEMS,
  MAX_SPACES,
  MAX_SUMMARY,
  MAX_TEXT,
  MIN_EVERY_MINUTES,
} from './bounds';
import { type DelegatedEndpoint, type DelegatedSpace, type Delegation, type Outcome, type Own, REPORTED_CODES, type Signing, type Trigger } from './records';
import { newEndpointId, newSecret, newTriggerId } from './secrets';

/** Triggers exist in this tenant only (R-AX-19, R-AX-29). */
export const TENANT = 'public';

/** Thrown for a request that is refused. The message is for the caller. */
export class Invalid extends Error {}
const refuse = (reason: string): never => {
  throw new Invalid(reason);
};

type Fields = Record<string, unknown>;
const isObject = (x: unknown): x is Fields => typeof x === 'object' && x !== null && !Array.isArray(x);
const objectOf = (x: unknown): Fields => (isObject(x) ? x : refuse('a JSON object is required'));
/** Text that is stored as it is. SQLite would change half a character. */
const isText = (x: unknown, max = MAX_TEXT): x is string => typeof x === 'string' && x.length > 0 && x.length <= max && x.isWellFormed();

const PIN = /^[0-9a-f]{40}$/;
/** In lower case only: whoever compares a program compares its bytes. */
const PROGRAM = /^[a-z0-9.-]+\.[a-z]{2,}\/[a-z0-9._-]+\/[a-z0-9._-]+$/;
const TENANTS_TRIGGER_ID = /^[a-z][a-z0-9_-]{1,62}$/;
const ENTRY_POINT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const pinOf = (x: unknown): string => (typeof x === 'string' && PIN.test(x) ? x : refuse('invalid pin — want a full 40-hex commit SHA (an unpinned job does not run)'));
function programOf(x: unknown): string {
  if (!isText(x) || !PROGRAM.test(x)) return refuse(`invalid program — want a repo slug like github.com/owner/repo, of at most ${MAX_TEXT} characters`);
  return x;
}
const signingOf = (x: unknown): Signing => (x === 'hmac-sha256' || x === 'none' ? x : refuse(`unknown signing scheme '${String(x)}' — admissible: hmac-sha256, none`));

const newTrigger = (over: Pick<Trigger, 'triggerId' | 'program' | 'pin' | 'signing' | 'own'>, now: number): Trigger => ({
  endpointId: newEndpointId(),
  tenantId: TENANT,
  secret: newSecret(),
  previousSecret: null,
  previousSecretUntil: null,
  createdAt: now,
  ...over,
});

/** A tenant's trigger, which the operator makes. */
export function tenantTrigger(raw: unknown, now: number): Trigger {
  const { tenantId, triggerId, program, pin, signing } = objectOf(raw);
  if (typeof triggerId !== 'string' || !TENANTS_TRIGGER_ID.test(triggerId)) return refuse(`invalid triggerId — want ${TENANTS_TRIGGER_ID}`);
  // Nothing is assumed: a caller that names no tenant, or another one, is told so.
  if (tenantId !== TENANT) return refuse(`invalid tenantId '${String(tenantId)}' — triggers exist for the '${TENANT}' tenant only (ids are case-sensitive)`);
  return newTrigger({ triggerId, program: programOf(program), pin: pinOf(pin), signing: signingOf(signing), own: null }, now);
}

/** A user's own trigger (§16.2). A schedule has a secret like every trigger, and nobody is ever told it. */
export function ownTrigger(raw: unknown, ownerUid: string, now: number): Trigger {
  const { tenantId, label, program, entryPoint, pin, kind, signing, schedule, idempotent, delegation } = objectOf(raw);
  if (tenantId !== undefined && tenantId !== TENANT) return refuse('invalid tenantId');
  if (!isText(label, MAX_LABEL) || label.trim() === '') return refuse(`label must be 1 to ${MAX_LABEL} characters`);
  // It must not look like a commit.
  if (typeof entryPoint !== 'string' || !ENTRY_POINT.test(entryPoint) || PIN.test(entryPoint)) return refuse('invalid entryPoint — want the name of an entry point the manifest declares');
  if (kind !== 'webhook' && kind !== 'schedule') return refuse("kind must be 'webhook' or 'schedule'");
  if (kind === 'webhook' && schedule !== undefined) return refuse('a webhook trigger has no schedule');
  if (kind === 'schedule' && signing !== undefined) return refuse('a schedule trigger has no signing scheme');
  const own: Own = { ownerUid, kind, label, entryPoint, delegation: delegationOf(delegation, now), idempotent: idempotentOf(idempotent), schedule: kind === 'schedule' ? scheduleOf(schedule, now) : null };
  return newTrigger({ triggerId: newTriggerId(), program: programOf(program), pin: pinOf(pin), signing: kind === 'schedule' ? 'hmac-sha256' : signingOf(signing), own }, now);
}

function scheduleOf(x: unknown, now: number): Own['schedule'] {
  const every = isObject(x) ? x.everyMinutes : undefined;
  if (!Number.isInteger(every) || (every as number) < MIN_EVERY_MINUTES || (every as number) > MAX_EVERY_MINUTES) {
    return refuse(`schedule.everyMinutes must be a whole number from ${MIN_EVERY_MINUTES} to ${MAX_EVERY_MINUTES}`);
  }
  return { everyMinutes: every as number, nextFireAt: now + (every as number) * 60_000 };
}

const idempotentOf = (x: unknown): boolean => (x === undefined || typeof x === 'boolean' ? x === true : refuse('idempotent must be true or false'));

export type Redelegation = Pick<Own, 'delegation' | 'idempotent'> & { pin: string };

/** The pin and the whole delegation, together or not at all (R-AX-35). */
export function redelegation(raw: unknown, now: number): Redelegation {
  const { pin, idempotent, delegation } = objectOf(raw);
  return { pin: pinOf(pin), idempotent: idempotentOf(idempotent), delegation: delegationOf(delegation, now) };
}

// ── the delegation (R-AX-31, R-AX-45) ────────────────────────────────────────

export function delegationOf(raw: unknown, now: number): Delegation {
  if (!isObject(raw)) return refuse('a delegation is required (one naming no resource is valid)');
  const { expiresAt } = raw;
  const endpoints = listOf(raw.endpoints, 'endpoints', MAX_ENDPOINTS, endpointOf);
  const spaces = listOf(raw.spaces, 'spaces', MAX_SPACES, spaceOf);
  if (!Number.isInteger(expiresAt)) return refuse('delegation.expiresAt is required, in epoch milliseconds');
  if ((expiresAt as number) < now + DELEGATION_MIN_MS || (expiresAt as number) > now + DELEGATION_MAX_MS) return refuse('delegation.expiresAt must be from 1 hour to 90 days out');
  return { endpoints, spaces, expiresAt: expiresAt as number };
}

function listOf<T>(raw: unknown, name: string, max: number, itemOf: (x: unknown) => T): T[] {
  if (!Array.isArray(raw)) return refuse(`delegation.${name} must be a list`);
  if (raw.length > max) return refuse(`delegation.${name} has ${raw.length} entries — at most ${max}`);
  return raw.map(itemOf);
}

function endpointOf(raw: unknown): DelegatedEndpoint {
  if (!isObject(raw) || !isHttpsOrigin(raw.origin)) return refuse('invalid endpoint — want a normalised https origin like https://api.example.com');
  const { origin } = raw;
  const methods = optionalList(raw.methods, /^[A-Za-z]+$/, `invalid methods for ${origin} — leave the list out for any, or name 1 to ${MAX_RULE_ITEMS}`);
  const paths = optionalList(raw.paths, /^\//, `invalid paths for ${origin} — leave the list out for any, or name 1 to ${MAX_RULE_ITEMS} prefixes starting with /`);
  return { origin, ...(methods && { methods }), ...(paths && { paths }) };
}

function isHttpsOrigin(x: unknown): x is string {
  if (!isText(x) || x.includes('*') || !URL.canParse(x)) return false;
  const url = new URL(x);
  return url.protocol === 'https:' && url.origin === x;
}

/** The proxy reads an empty list as "any", so only leaving the list out may say that. */
function optionalList(raw: unknown, item: RegExp, wrong: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const good = Array.isArray(raw) && raw.length > 0 && raw.length <= MAX_RULE_ITEMS && raw.every((x) => isText(x) && item.test(x));
  return good ? (raw as string[]) : refuse(wrong);
}

function spaceOf(raw: unknown): DelegatedSpace {
  const { declaredUri, spaceId, kind, mode } = isObject(raw) ? raw : {};
  if (!isText(declaredUri) || !isText(spaceId) || spaceId.includes('/') || spaceId === '.' || spaceId === '..') return refuse('invalid space — want a declaredUri, and a spaceId that is one path segment');
  if (kind !== 'personal' && kind !== 'shared') return refuse(`invalid kind for space ${spaceId}`);
  if (mode !== 'ro' && mode !== 'rw') return refuse(`invalid mode for space ${spaceId}`);
  if (mode === 'rw' && kind !== 'shared') return refuse(`space ${spaceId} is private — an unattended run may only read it; rw needs a shared space`);
  return { declaredUri, spaceId, kind, mode };
}

// ── the rest ─────────────────────────────────────────────────────────────────

export type Rotation = 'secret' | 'endpoint' | 'both';
export function rotationOf(raw: unknown): Rotation {
  const what = isObject(raw) ? raw.what : undefined;
  return what === 'secret' || what === 'endpoint' || what === 'both' ? what : refuse("what must be 'secret', 'endpoint' or 'both'");
}

/** The text for a run fired by hand. */
export function manualPayload(raw: unknown): Uint8Array {
  const { payload = '' } = objectOf(raw);
  if (typeof payload !== 'string') return refuse('payload must be text');
  const bytes = new TextEncoder().encode(payload);
  return bytes.length > MAX_MANUAL_BYTES ? refuse(`payload is over ${MAX_MANUAL_BYTES} bytes`) : bytes;
}

/** How a run ended, as its runner reports it (R-AX-38). Nothing here looks at the run, so a refusal says nothing about it. */
export function outcomeOf(raw: unknown): Outcome {
  const { outcome, code, message, summary } = objectOf(raw);
  if (outcome !== 'succeeded' && outcome !== 'failed') return refuse("outcome must be 'succeeded' or 'failed'");
  const reported = REPORTED_CODES.find((known) => known === code);
  if (outcome === 'failed' ? !reported : code !== undefined) return refuse(`a failed run, and only a failed one, has a code: one of ${REPORTED_CODES.join(', ')}`);
  const note = (x: unknown, name: string, max: number) => (x === undefined || x === '' || isText(x, max) ? (x as string | undefined) : refuse(`${name} must be at most ${max} characters`));
  const said = { message: note(message, 'message', MAX_MESSAGE), summary: note(summary, 'summary', MAX_SUMMARY) };
  return { state: outcome, ...(reported && { code: reported }), ...(said.message !== undefined && { message: said.message }), ...(said.summary !== undefined && { summary: said.summary }) };
}
