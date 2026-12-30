// log.ts — the one place that logs. Workers Logs and Logpush keep every line, and Logpush can't
// redact. So a line says where something failed and the kind of error, never its message: a parse
// error quotes what it parsed, and that can be a key or a request.

export function logFailure(at: string, error: unknown): void {
  console.error(JSON.stringify({ at, error: error instanceof Error ? error.name : 'unknown' }));
}
