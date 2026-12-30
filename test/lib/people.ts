// people.ts — what the owner and the backend send, signed with the keys of this run.
import { signingKey, signServiceToken } from '@immediately-run/edge-auth';
import { SignJWT, importJWK } from 'jose';
import { call, env } from './env';
import { sshSign } from './ssh';

/** A flips value for this environment, signed by the owner. */
export const flips = (version: unknown, routes: unknown = {}, over: Record<string, unknown> = {}) =>
  sshSign(env.TEST.owner, JSON.stringify({ env: env.ENVIRONMENT, iss: env.ISSUER, version, routes, ...over }), 'ir-flips');

export async function accessToken(over: Record<string, unknown> = {}, key = env.TEST.access, alg = 'RS256'): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: env.ACCESS_ISSUER, aud: [env.ACCESS_AUD], email: env.ACCESS_EMAIL, iat: now, exp: now + 60, ...over };
  return new SignJWT(claims).setProtectedHeader({ alg, kid: key.kid }).sign(await importJWK(key, alg));
}

export const adminRequest = (body: unknown, token: string | null, method = 'POST'): Request =>
  new Request('https://api.example/_admin/flips', {
    method,
    headers: token === null ? {} : { 'Cf-Access-Jwt-Assertion': token },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });

export const post = async (body: unknown): Promise<Response> => call(adminRequest(body, await accessToken()));

/** The backend asks for the flips value. The `jti` comes back, to check the answer against. */
export async function ask(change: { callee?: 'api' | 'identity'; act?: string; on?: string } = {}, at = Date.now()) {
  const { token, jti } = await signServiceToken({ caller: 'backend', key: await signingKey(env.TEST.backend), now: () => at }, { callee: 'api', act: 'readFlips', ...change });
  return { token, jti, request: () => new Request('https://api.example/internal/v1/readFlips', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }) };
}
