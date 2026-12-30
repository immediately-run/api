// proxy.ts — pass a request on to the backend, and say honestly who sent it (plan 07 §1.2).
import { type Env, need } from './env';
import { isSame } from './same';

/**
 * What a client could use to pose as somebody else, or as us. The backend believes the
 * `x-ir-client-` headers, and today it reads the country from `x-client-geo-location` and
 * `x-appengine-`. It reads no cookie, and Access puts its own on this hostname.
 */
const DROPPED = /^(x-ir-client-.*|x-ir-proxy-auth|cf-.*|x-forwarded-.*|forwarded|x-real-ip|true-client-ip|x-client-geo-location|x-appengine-.*|cookie)$/;

/** Who sent this. Webhooks to the backend's old address come through it, and it says whose they are. */
export async function clientAddress(request: Request, env: Env): Promise<string> {
  const proof = request.headers.get('X-IR-Proxy-Auth');
  const passedOn = proof !== null && (await isSame(proof, need(env, 'PROXY_SECRET')));
  return (passedOn ? request.headers.get('X-IR-Client-IP') : request.headers.get('CF-Connecting-IP')) ?? 'unknown';
}

export async function toBackend(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers([...request.headers].filter(([name]) => !DROPPED.test(name)));
  // Cloudflare sets these two, over whatever the client sent.
  const ip = request.headers.get('CF-Connecting-IP');
  const country = request.headers.get('CF-IPCountry');
  if (ip) headers.set('X-IR-Client-IP', ip);
  if (country) headers.set('X-IR-Client-Country', country);
  headers.set('X-IR-Proxy-Auth', need(env, 'PROXY_SECRET'));
  return fetch(`${need(env, 'BACKEND_ORIGIN')}${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    body: request.body,
    // The browser follows a redirect. If we did, the secret would go wherever it points.
    redirect: 'manual',
    // One person's answer must never be another's.
    cache: 'no-store',
  });
}
