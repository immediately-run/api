// env.ts — the Worker's environment under test, and the private halves of the keys it trusts.
import { env as raw } from 'cloudflare:workers';
import type { Env } from '../../src/env';
import worker from '../../src/worker';

type Jwk = JsonWebKey & { kid: string; alg: string };
export interface TestEnv extends Env {
  TEST: { api: Jwk; backend: Jwk; access: Jwk; stranger: Jwk; owner: Jwk; notOwner: Jwk; identity: Jwk; user: Jwk; userPublic: Jwk; importer: Jwk; wrangler: { secrets: { required: Exclude<keyof Env, 'OPS' | 'LIMITER' | 'IDENTITY' | 'DELIVERIES'>[] }; durable_objects: { bindings: { name: string; class_name: string }[] } }; configs: { observability: unknown }[] };
}
export const env = raw as unknown as TestEnv;

export const call = (request: Request, over: Partial<Env> = {}): Promise<Response> => worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, { ...env, ...over });
