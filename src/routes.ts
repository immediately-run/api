// routes.ts — the routing table (plan 07 §1). The signed flips value says for each route under /api/v1
// whether it is passed on to the backend or served here. A ticket that ports one gives it a handler.
//
// An id is also the route's name in the signed flips value, and the backend knows the same ones.
// Never rename an id once a flips value has used it.
import type { Env } from './env';
import * as contribute from './handlers/contribute';
import * as lfs from './handlers/lfs';

export type Handler = (request: Request, env: Env) => Promise<Response>;

/** Where a route is served, in the only order that a route with a store may take. */
export const STATES = ['proxy', 'frozen', 'local'] as const;
export type State = (typeof STATES)[number];
export type Flips = Readonly<Record<string, State>>;

export interface Route {
  /** `<method> <path below /api/v1>`. `:x` is one segment, a last `*` is everything below. */
  id: string;
  /**
   * Whether the route writes to a store that has one writer. Such a route never moves back: the
   * old store is stale from the freeze on. Any other route may be passed on again.
   */
  store: boolean;
  /** Serves the route here. Without one, a flip to `local` can only refuse. */
  handler?: Handler;
  /**
   * How far a route with a store has come in every environment. This build never goes back behind
   * it, whatever value it reads. Raise it after the production flip, and never lower it.
   */
  atLeast?: Exclude<State, 'proxy'>;
}

const PREFIX = '/api/v1/';

export const ROUTES: readonly Route[] = [
  // Group 1. `/telemetry/me` moves later, with erasure (Phase 8).
  { id: 'POST /telemetry', store: true },
  { id: 'POST /security-events', store: true },
  { id: 'GET /telemetry/me', store: true },
  { id: 'DELETE /telemetry/me', store: true },
  // Group 2
  { id: 'POST /lfs/batch', store: false, handler: lfs.batch },
  { id: 'POST /lfs/object', store: false, handler: lfs.download },
  { id: 'POST /lfs/upload', store: false, handler: lfs.upload },
  // Group 3
  { id: 'POST /contribute/pr', store: true, handler: contribute.pullRequest },
  { id: 'POST /contribute/commit', store: true, handler: contribute.commit },
  // Group 4
  { id: 'POST /triggers/:endpointId/deliveries', store: true },
  { id: 'POST /triggers', store: true },
  { id: 'DELETE /triggers/:endpointId', store: true },
  { id: 'POST /triggers/:endpointId/rotate', store: true },
  // A user's own triggers and runs. The plan doesn't name them. They share the stores of group 4,
  // and one entry keeps them together, because a store has one writer.
  { id: '* /my/*', store: true },
  // Group 5
  { id: 'POST /preauth', store: true },
  { id: 'POST /evidence/export', store: true },
  { id: 'GET /evidence/keys', store: false },
  // Group 6
  { id: 'POST /net-fetch', store: false },
  { id: 'POST /net-fetch-stream', store: false },
  // Sign-in and accounts. They move to the identity Worker, not here. Old builds still call them, and
  // this value has no say about their stores.
  { id: 'POST /auth/:provider/state', store: false },
  { id: 'POST /auth/:provider/callback', store: false },
  { id: 'POST /auth/:provider/link', store: false },
  { id: 'POST /auth/:provider/unlink', store: false },
  { id: 'POST /auth/google/renew', store: false },
  { id: 'GET /auth/links', store: false },
  { id: 'GET /auth/providers', store: false },
  { id: 'POST /accounts/provision', store: false },
  { id: 'GET /users/:provider/:login', store: false },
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

/** Where to serve a route by the current value, or `refused`. `flips` is null if there is none to read. */
export function stateOf(route: Route, flips: Flips | null): State | 'refused' {
  // Without a value nobody knows whether the store has moved, so an outage is the safe answer.
  if (!flips) return route.store ? 'refused' : 'proxy';
  const state = flips[route.id] ?? 'proxy';
  return route.store && isBefore(state, route.atLeast ?? 'proxy') ? (route.atLeast as State) : state;
}

const isBefore = (a: State, b: State): boolean => STATES.indexOf(a) < STATES.indexOf(b);

/**
 * Whether the owner may go from one value to the next: a route with a store moves one step forward
 * or not at all. A route that a value leaves out is `proxy`, so forgetting one is a step back too.
 */
export const isStep = (from: Flips, to: Flips): boolean =>
  ROUTES.every(({ id, store }) => {
    const step = STATES.indexOf(to[id] ?? 'proxy') - STATES.indexOf(from[id] ?? 'proxy');
    return !store || step === 0 || step === 1;
  });
