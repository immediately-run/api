// rules.ts — when a Worker's numbers are bad enough to tell somebody. The plan sets no limits, so
// these are a first guess. Change them once there is real traffic.

export interface Numbers {
  script: string;
  requests: number;
  /** Runs that ended in an exception or hit a limit. A 5xx that the Worker answered isn't one. */
  errors: number;
  /** 99 of 100 runs took less than this, until the last byte. */
  p99Ms: number;
}

/** One failure at night isn't an outage, though it may be all of the traffic. */
const MIN_ERRORS = 3;
const MAX_ERROR_RATE = 0.05;
const MAX_P99_MS = 5_000;
/** `api` streams whole downloads and model answers (`net-fetch-stream`), which take as long as they take. */
const MAX_P99_MS_OF: Readonly<Record<string, number>> = { api: 60_000 };

/** What to say about one Worker. Empty when all is well. */
export function breaches({ script, requests, errors, p99Ms }: Numbers): string[] {
  const found: string[] = [];
  if (errors >= MIN_ERRORS && errors > requests * MAX_ERROR_RATE) found.push(`${script}: ${errors} of ${requests} requests failed`);
  const limit = MAX_P99_MS_OF[script.replace(/-staging$/, '')] ?? MAX_P99_MS;
  if (p99Ms > limit) found.push(`${script}: the slowest 1% of ${requests} requests took over ${(p99Ms / 1000).toFixed(1)} s (limit ${limit / 1000} s)`);
  return found;
}
