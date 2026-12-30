// cors.ts — which pages may read an answer (as the backend's `cors()` does). The backend adds its own
// headers to what it answers; these are for the answers that are made here.
import { type Env, need } from './env';

export const isAllowedOrigin = (origin: string | null, env: Env): origin is string => origin !== null && need(env, 'ALLOWED_ORIGINS').split(' ').includes(origin);

/** The headers for the page that asked. `sendBeacon` always sends credentials, so they are allowed. */
function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!isAllowedOrigin(origin, env)) return { Vary: 'Origin' };
  return { Vary: 'Origin', 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Expose-Headers': 'Retry-After' };
}

export function withCors(answer: Response, request: Request, env: Env): Response {
  const readable = new Response(answer.body, answer);
  for (const [name, value] of Object.entries(corsHeaders(request, env))) readable.headers.set(name, value);
  return readable;
}

/** Whether the real request may be sent is decided when it comes. This only lets the page ask. */
export function preflight(request: Request, env: Env): Response {
  const headers = new Headers(corsHeaders(request, env));
  if (headers.has('Access-Control-Allow-Origin')) {
    headers.set('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
    headers.set('Access-Control-Allow-Headers', request.headers.get('Access-Control-Request-Headers') ?? '');
    headers.append('Vary', 'Access-Control-Request-Headers');
  }
  return new Response(null, { status: 204, headers });
}
