// records.ts — what the `ops` object stores about triggers and their runs, and what an owner is shown.

export type Signing = 'hmac-sha256' | 'none';
export type Kind = 'webhook' | 'schedule';

export interface DelegatedEndpoint {
  origin: string;
  methods?: string[];
  paths?: string[];
}
export interface DelegatedSpace {
  declaredUri: string;
  spaceId: string;
  kind: 'personal' | 'shared';
  mode: 'ro' | 'rw';
}
/** All that a personal trigger's runs may do (R-AX-31). */
export interface Delegation {
  endpoints: DelegatedEndpoint[];
  spaces: DelegatedSpace[];
  expiresAt: number;
}

/** What an endpoint id leads to before a delivery is verified (§15.3), and nothing else about the trigger. */
export interface Endpoint {
  signing: Signing;
  secret: string;
  previousSecret: string | null;
  previousSecretUntil: number | null;
  /** Null for a tenant's trigger. */
  kind: Kind | null;
}

export interface Trigger {
  endpointId: string;
  tenantId: string;
  triggerId: string;
  program: string;
  pin: string;
  signing: Signing;
  secret: string;
  previousSecret: string | null;
  previousSecretUntil: number | null;
  createdAt: number;
  /** Null for a tenant's trigger, which the operator manages. */
  own: Own | null;
}
/** What only a personal trigger has (§16). */
export interface Own {
  ownerUid: string;
  kind: Kind;
  label: string;
  entryPoint: string;
  delegation: Delegation;
  /** The manifest at the pin says that the job is safe to repeat (R-AX-4c). */
  idempotent: boolean;
  schedule: { everyMinutes: number; nextFireAt: number } | null;
}
export type OwnTrigger = Trigger & { own: Own };

export type RunKind = 'webhook' | 'schedule' | 'manual';
/** `delivered` is a tenant trigger's delivery. Nothing runs those yet. */
export type RunState = 'delivered' | 'queued' | 'leased' | 'succeeded' | 'failed' | 'cancelled' | 'refused' | 'expired';

/** What a runner may report. */
export const REPORTED_CODES = ['job-error', 'timeout', 'forbidden', 'entry-unresolved', 'stale-kernel', 'crashed', 'runner-stopped'] as const;
export const CODES = [...REPORTED_CODES, 'lease-expired', 'delegation-expired'] as const;
export type Code = (typeof CODES)[number];

export interface Run {
  runId: string;
  tenantId: string;
  triggerId: string;
  endpointId: string;
  ownerUid: string | null;
  program: string;
  pin: string;
  kind: RunKind;
  eventId: string;
  /** Whether a delivery with the same event id is a duplicate of this run. False once a sender's retry made another. */
  holdsEvent: boolean;
  state: RunState;
  receivedAt: number;
  /** Base64. An ended run has none: this was the only copy. */
  payload: string | null;
  verdict: string | null;
  /** When the next thing happens to the run by itself. Null for `delivered`. */
  sweepAt: number | null;
  attempt: number;
  leasedAt: number | null;
  /** SHA-256 of the run token, in hex, while the run is leased. The run is the token's whole record. */
  tokenId: string | null;
  retriedAt: number | null;
  completedAt: number | null;
  code: Code | null;
  message: string | null;
  summary: string | null;
}

export interface Outcome {
  state: 'succeeded' | 'failed' | 'cancelled' | 'refused' | 'expired';
  code?: Code;
  message?: string;
  summary?: string;
}

export const deliveriesUrl = (endpointId: string): string => `/api/v1/triggers/${endpointId}/deliveries`;

/** Never the secret. */
export const triggerView = ({ endpointId, triggerId, program, pin, signing, createdAt, own }: OwnTrigger): Record<string, unknown> => ({
  triggerId,
  label: own.label,
  kind: own.kind,
  program,
  entryPoint: own.entryPoint,
  pin,
  ...(own.kind === 'webhook' ? { signing, deliveriesUrl: deliveriesUrl(endpointId) } : { schedule: own.schedule }),
  delegation: own.delegation,
  ...(own.idempotent && { idempotent: true }),
  createdAt,
});

/** Never the payload, and never the token's id. */
export const runView = (run: Run): Record<string, unknown> => ({
  runId: run.runId,
  triggerId: run.triggerId,
  kind: run.kind,
  eventId: run.eventId,
  receivedAt: run.receivedAt,
  state: run.state,
  ...(run.attempt > 1 && { attempt: run.attempt }),
  ...(run.leasedAt !== null && { leasedAt: run.leasedAt }),
  ...(run.completedAt !== null && { completedAt: run.completedAt }),
  ...(run.code !== null && { code: run.code }),
  ...(run.message !== null && { message: run.message }),
  ...(run.summary !== null && { summary: run.summary }),
});
