// routes.ts — the routing table (plan 07 §1). Each route under /api/v1 is either passed on to the
// backend or served here. All of them start as `proxy`; a ticket that ports one gives it a handler.
//
// An id is also the route's name in the signed flips value, and the backend knows the same ones.
// Never rename an id once a flips value has used it.
import type { Env } from './env';

export type Handler = (request: Request, env: Env) => Promise<Response>;

export interface Route {
  /** `<method> <path below /api/v1>`. `:x` is one segment, a last `*` is everything below. */
  id: string;
  serve: 'proxy' | Handler;
}

const PREFIX = '/api/v1/';

export const ROUTES: readonly Route[] = [
  // Group 1. `/telemetry/me` moves later, with erasure (Phase 8).
  { id: 'POST /telemetry', serve: 'proxy' },
  { id: 'POST /security-events', serve: 'proxy' },
  { id: 'GET /telemetry/me', serve: 'proxy' },
  { id: 'DELETE /telemetry/me', serve: 'proxy' },
  // Group 2
  { id: 'POST /lfs/batch', serve: 'proxy' },
  { id: 'POST /lfs/object', serve: 'proxy' },
  { id: 'POST /lfs/upload', serve: 'proxy' },
  // Group 3
  { id: 'POST /contribute/pr', serve: 'proxy' },
  { id: 'POST /contribute/commit', serve: 'proxy' },
  // Group 4
  { id: 'POST /triggers/:endpointId/deliveries', serve: 'proxy' },
  { id: 'POST /triggers', serve: 'proxy' },
  { id: 'DELETE /triggers/:endpointId', serve: 'proxy' },
  { id: 'POST /triggers/:endpointId/rotate', serve: 'proxy' },
  // A user's own triggers and runs. The plan doesn't name them. They share the stores of group 4,
  // and one entry keeps them together, because a store has one writer.
  { id: '* /my/*', serve: 'proxy' },
  // Group 5
  { id: 'POST /preauth', serve: 'proxy' },
  { id: 'POST /evidence/export', serve: 'proxy' },
  { id: 'GET /evidence/keys', serve: 'proxy' },
  // Group 6
  { id: 'POST /net-fetch', serve: 'proxy' },
  { id: 'POST /net-fetch-stream', serve: 'proxy' },
  // Sign-in and accounts. They move to the identity Worker, not here. Old builds still call them.
  { id: 'POST /auth/:provider/state', serve: 'proxy' },
  { id: 'POST /auth/:provider/callback', serve: 'proxy' },
  { id: 'POST /auth/:provider/link', serve: 'proxy' },
  { id: 'POST /auth/:provider/unlink', serve: 'proxy' },
  { id: 'POST /auth/google/renew', serve: 'proxy' },
  { id: 'GET /auth/links', serve: 'proxy' },
  { id: 'GET /auth/providers', serve: 'proxy' },
  { id: 'POST /accounts/provision', serve: 'proxy' },
  { id: 'GET /users/:provider/:login', serve: 'proxy' },
];

export const isRouteId = (id: string): boolean => ROUTES.some((route) => route.id === id);

/** Express ignores case, so `/API/v1/…` reaches the backend's routes too. */
export const isApiPath = (path: string): boolean => path.toLowerCase().startsWith(PREFIX);

/**
 * The route of a request, matched as Express does it: no difference between upper and lower case,
 * one slash at the end is ignored, and HEAD is a GET. Null for a path that the table doesn't have.
 */
export function routeOf(method: string, path: string): Route | null {
  if (!isApiPath(path)) return null;
  const segments = path.slice(PREFIX.length).replace(/\/$/, '').split('/');
  const verb = method === 'HEAD' ? 'GET' : method;
  return ROUTES.find((route) => matches(route.id, verb, segments)) ?? null;
}

function matches(id: string, verb: string, segments: readonly string[]): boolean {
  const [wanted, pattern] = id.split(' /') as [string, string];
  if (wanted !== '*' && wanted !== verb) return false;
  const parts = pattern.split('/');
  const open = parts.at(-1) === '*';
  if (open) parts.pop();
  if (open ? segments.length < parts.length : segments.length !== parts.length) return false;
  return parts.every((part, i) => (part.startsWith(':') ? segments[i] !== '' : part === segments[i]?.toLowerCase()));
}
