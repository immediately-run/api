// bounds.ts — the published numbers of triggers and runs (ASYNC_EXECUTION_SPEC §15 to §17). The host keeps
// a copy of six of them (site-main, backendBounds.ts): endpoints, spaces, items of a rule, text,
// message and summary. A change to one of those changes both files.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A signature older than this is refused (§15.4). */
export const REPLAY_WINDOW_MS = 5 * MINUTE;
/** A longer delivery is refused and never cut (§15.7). */
export const MAX_DELIVERY_BYTES = 64 * 1024;
/** How long the secret before the last rotation still works (§15.2). An endpoint id has no overlap. */
export const SECRET_OVERLAP_MS = MINUTE;

/** A run token's life, which is also the lease's: nothing renews it (§15.9, R-AX-34). */
export const LEASE_MS = 15 * MINUTE;
export const MAX_TRIGGERS_PER_OWNER = 10;
/** Runs that one trigger may have waiting. */
export const MAX_QUEUED_RUNS = 25;
export const DELEGATION_MIN_MS = HOUR;
export const DELEGATION_MAX_MS = 90 * DAY;
/** An older queued run ends as `expired`. */
export const QUEUED_RUN_MAX_AGE_MS = DAY;
/** How often a run of a job that is safe to repeat is tried, the first time included (R-AX-36). */
export const MAX_ATTEMPTS = 3;
/** How long an ended run is kept. */
export const ENDED_RUN_KEPT_MS = 7 * DAY;
export const RUN_LOG_LENGTH = 20;

/** Of a run fired by hand, decoded. */
export const MAX_MANUAL_BYTES = 16 * 1024;
export const MAX_ENDPOINTS = 16;
export const MAX_SPACES = 8;
/** Paths or methods on one endpoint. */
export const MAX_RULE_ITEMS = 32;
/** One string that an owner sends and that is stored as it is. */
export const MAX_TEXT = 512;
export const MAX_LABEL = 80;
export const MAX_MESSAGE = 500;
export const MAX_SUMMARY = 1024;
/** Of a schedule. */
export const MIN_EVERY_MINUTES = 15;
export const MAX_EVERY_MINUTES = 7 * 24 * 60;
