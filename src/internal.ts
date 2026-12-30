// internal.ts — what other services may ask (IDENTITY_SPEC §5.2): `POST /internal/v1/<verb>` with a service
// token and `{on, request}`. The answer is signed and names the question, because it travels through
// other hands and nobody may give the asker an older one.
import { Budget, keyRing, type Pairs, type Refusal, serviceVerifier, signAnswer, signingKey, STATUS, useUp } from '@immediately-run/edge-auth';
import { readAtMost } from './body';
import { type Env, isTrue, need } from './env';
import { logFailure } from './log';
import { callOps } from './objects';

const PREFIX = '/internal/v1/';
const now = () => Date.now();

const PAIRS = {
  backend: {
    readFlips: { on: 'nothing' },
    /** `on` is the SHA-256 of a run token. */
    readRun: { on: (on) => /^[0-9a-f]{64}$/.test(on) },
  },
  importer: { 'import-ops': { on: 'nothing' } },
} as const satisfies Pairs;

interface Verb {
  caller: keyof typeof PAIRS;
  keys: 'BACKEND_SERVICE_KEYS' | 'IMPORTER_SERVICE_KEYS';
  /** The longest body. */
  max: number;
  /** The answer, or `refused`. */
  run(env: Env, on: string | null, request: Record<string, unknown>): Promise<unknown>;
}

const VERBS: Readonly<Record<string, Verb>> = {
  // From the object and not from a copy: the backend keeps the value for 30 seconds, and a flip waits for that and no more.
  readFlips: { caller: 'backend', keys: 'BACKEND_SERVICE_KEYS', max: 4096, run: (env) => callOps(env, 'readFlips') },
  // The backend serves net-fetch until the end (plan 07 §3), and the run tokens are here by then.
  readRun: { caller: 'backend', keys: 'BACKEND_SERVICE_KEYS', max: 4096, run: async (env, on) => (isTrue(env.PERSONAL_TRIGGERS_ENABLED) ? callOps(env, 'readRunToken', on ?? '') : null) },
  'import-ops': {
    caller: 'importer',
    keys: 'IMPORTER_SERVICE_KEYS',
    max: 4 * 1024 * 1024,
    async run(env, _, { manifest, page }) {
      console.warn(JSON.stringify({ security: 'api:importer-called', verb: 'import-ops' }));
      return typeof page === 'string' ? callOps(env, 'importOps', manifest, page) : 'refused';
    },
  },
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const refuse = (refusal: Refusal): Response => json(STATUS[refusal.error], { error: refusal.error }, refusal.error === 'unavailable' ? { 'Retry-After': String(refusal.retryAfter) } : {});

/** Null if there is no such verb. */
export async function internal(request: Request, env: Env, path: string): Promise<Response | null> {
  const act = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : '';
  const verb = Object.hasOwn(VERBS, act) ? VERBS[act] : undefined;
  if (!verb) return null;
  if (request.method !== 'POST') return json(405, { error: 'invalid' }, { Allow: 'POST' });
  const sent = await sentWith(request, verb.max);
  const budget = new Budget();
  const services = serviceVerifier({ callee: 'api', pairs: PAIRS, keys: { [verb.caller]: await keyRing(JSON.parse(need(env, verb.keys))) }, now });
  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  const outcome = await services.verify(token, { act, on: sent?.on ?? null }, budget);
  if (!outcome.ok) return refuse(outcome);
  if (!sent) return json(400, { error: 'invalid' });
  const usedTokens = {
    use: (id: string, keepUntil: number) =>
      callOps(env, 'useToken', id, keepUntil).catch((error: unknown) => {
        // useUp makes a refusal of it and says nothing.
        logFailure('used-tokens', error);
        throw error;
      }),
  };
  const refused = await useUp(outcome.token, usedTokens, budget);
  if (refused) return refuse(refused);
  const value = await verb.run(env, outcome.token.on, sent.request);
  if (value === 'refused') return json(403, { error: 'forbidden' });
  const answer = await signAnswer({ callee: 'api', key: await signingKey(JSON.parse(need(env, 'API_SERVICE_KEY'))), now }, outcome.token, value);
  return new Response(answer, { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' } });
}

/** `{on, request}`, both of which may be missing. Null for a body that is too long or no object. */
async function sentWith(request: Request, max: number): Promise<{ on: string | null; request: Record<string, unknown> } | null> {
  const bytes = await readAtMost(request.body, max);
  if (!bytes) return null;
  if (bytes.length === 0) return { on: null, request: {} };
  try {
    const { on = null, request: asked = {} } = JSON.parse(new TextDecoder().decode(bytes)) as { on?: unknown; request?: unknown };
    return (on === null || typeof on === 'string') && typeof asked === 'object' && asked !== null ? { on, request: asked as Record<string, unknown> } : null;
  } catch {
    return null;
  }
}
