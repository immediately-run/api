// worker.ts — the API Worker (plan 07 §1).
import { preflight, withCors } from './cors';
import type { Env } from './env';
import { adminFlips } from './flipRoutes';
import { currentFlips } from './flipsCache';
import { internal } from './internal';
import { logFailure } from './log';
import { toBackend } from './proxy';
import { isApiPath } from './paths';
import { type Route, routeOf, stateOf } from './routes';
import { consume } from './triggers/queue';

export { RateLimiter } from './limiter';
export { Ops } from './ops';

const unavailable = (retryAfter = 5): Response =>
  Response.json({ ok: false, code: 'unavailable', error: 'unavailable' }, { status: 503, headers: { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' } });

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    // Nothing outside /api/v1 is passed on. The backend has internal routes, and they aren't public.
    if (isApiPath(path)) return api(request, env, path);
    try {
      if (path === '/_admin/flips') return await adminFlips(request, env);
      return (await internal(request, env, path)) ?? Response.json({ error: 'not-found' }, { status: 404 });
    } catch (error) {
      // Nothing may escape: the runtime would log the message.
      logFailure(path === '/_admin/flips' ? 'flips-post' : 'internal', error);
      return unavailable();
    }
  },

  queue: consume,
} satisfies ExportedHandler<Env>;

async function api(request: Request, env: Env, path: string): Promise<Response> {
  try {
    // A preflight has the method that will follow in a header. No route has one of its own.
    if (request.method === 'OPTIONS') return preflight(request, env);
    const route = routeOf(request.method, path);
    // A path that the table doesn't have goes to the backend too, which may be newer than this build.
    if (!route) return await toBackend(request, env);
    return await serve(route, request, env);
  } catch (error) {
    logFailure('api', error);
    return withCors(unavailable(), request, env);
  }
}

async function serve(route: Route, request: Request, env: Env): Promise<Response> {
  const state = stateOf(route, await currentFlips(env));
  if (state === 'proxy') return toBackend(request, env);
  // `frozen` is a cutover, which takes minutes. A build without the handler can't serve what has moved here.
  const answer = state === 'local' && route.handler ? await route.handler(request, env) : unavailable(state === 'frozen' ? 60 : 5);
  return withCors(answer, request, env);
}
