// access.ts — whether Cloudflare Access let the owner through (plan 04 §3). The Worker checks the
// token itself: a Worker that binds this one reaches the admin route without passing Access.
import { createLocalJWKSet, errors, jwtVerify } from 'jose';
import { type Env, need } from './env';

export async function isOwner(request: Request, env: Env): Promise<boolean> {
  // Read all of the configuration first: if some of it is missing, that is an outage, not a refusal.
  const keys = createLocalJWKSet(JSON.parse(need(env, 'ACCESS_KEYS')));
  const expected = { issuer: need(env, 'ACCESS_ISSUER'), audience: need(env, 'ACCESS_AUD'), algorithms: ['RS256'], requiredClaims: ['exp', 'iat'] };
  const email = need(env, 'ACCESS_EMAIL');
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, keys, expected);
    return payload.email === email;
  } catch (error) {
    if (error instanceof errors.JOSEError) return false;
    throw error;
  }
}
