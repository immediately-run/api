// worker.ts — the API Worker (plan 07 §1).
import type { Env } from './env';
import { adminFlips, readFlips } from './flipRoutes';
import { logFailure } from './log';
import { toBackend } from './proxy';
import { isApiPath, routeOf } from './routes';

export { Ops } from './ops';

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    try {
      if (path === '/_admin/flips') return await adminFlips(request, env);
      if (path === '/internal/v1/readFlips') return await readFlips(request, env);
      // Nothing outside /api/v1 is passed on. The backend has internal routes, and they aren't public.
      if (!isApiPath(path)) return Response.json({ error: 'not-found' }, { status: 404 });
      // A path that the table doesn't have goes to the backend too, which may be newer than this build.
      const serve = routeOf(request.method, path)?.serve ?? 'proxy';
      return await (serve === 'proxy' ? toBackend(request, env) : serve(request, env));
    } catch (error) {
      // Nothing may escape: the runtime would log the message.
      logFailure(isApiPath(path) ? 'api' : path === '/_admin/flips' ? 'flips-post' : 'flips-read', error);
      return Response.json({ ok: false, code: 'unavailable', error: 'unavailable' }, { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store' } });
    }
  },
} satisfies ExportedHandler<Env>;
