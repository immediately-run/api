// flips.ts — the value that says where each route is served (plan 07 §1.4). An owner signs it, the
// `ops` object keeps the newest one, and the backend reads it and checks the signature again.
import { isVersion, openOwnerSigned, type OwnerSigned } from '@immediately-run/edge-auth';
import { type Env, need } from './env';
import { type Flips, isRouteId, STATES } from './routes';

const FIELDS = ['env', 'iss', 'version', 'routes'];

/** One public key a line, as in an `authorized_keys` file. */
export const ownerKeys = (env: Env): string[] => need(env, 'OWNER_KEYS').split('\n').map((line) => line.trim()).filter(Boolean);

/** A value that an owner signed for this environment, or why it can't be taken. */
export async function checkFlips(signed: OwnerSigned, env: Env): Promise<{ version: number; routes: Flips } | 'not-signed' | 'malformed'> {
  const doc = await openOwnerSigned(signed, { namespace: 'ir-flips', ownerKeys: ownerKeys(env), env: need(env, 'ENVIRONMENT'), iss: need(env, 'ISSUER') });
  if (!doc) return 'not-signed';
  const { version, routes } = doc;
  // The set of fields and routes is closed: a typing error must not look like a flip that worked.
  const known = Object.keys(doc).every((name) => FIELDS.includes(name));
  return known && isVersion(version) && isRoutes(routes) ? { version, routes } : 'malformed';
}

/** Route id → state. A route that isn't named is `proxy`. */
function isRoutes(x: unknown): x is Flips {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  return Object.entries(x).every(([id, state]) => isRouteId(id) && (STATES as readonly unknown[]).includes(state));
}
