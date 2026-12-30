// objects.ts — the only place that names this Worker's objects and calls them (plan 02 §3), so no
// other code can open an empty twin under a slightly different name.
import { macKey, sealCall } from '@immediately-run/edge-auth';
import { type Env, need } from './env';
import type { Admission, Limit, RateLimiter } from './limiter';
import type { Ops } from './ops';
import type { Answer } from './sealed';

type OpsVerbs = Ops['verbs'];

/** There is one `ops` object, in the default jurisdiction (plan 02 §2). */
export const opsId = (env: Env): DurableObjectId => env.OPS.idFromName('ops');

export const callOps = <V extends keyof OpsVerbs>(env: Env, verb: V, ...args: Parameters<OpsVerbs[V]>): Promise<Awaited<ReturnType<OpsVerbs[V]>>> => callObject(env, env.OPS, 'Ops', opsId(env), verb, args);

/** Count one request under `key`. */
export const callLimiter = (env: Env, key: string, limit: Limit): Promise<Admission> => callObject(env, env.LIMITER, 'RateLimiter', env.LIMITER.idFromName(key), 'take', [limit]);

async function callObject<T>(env: Env, namespace: DurableObjectNamespace<Ops> | DurableObjectNamespace<RateLimiter>, className: string, id: DurableObjectId, verb: string, args: unknown[]): Promise<T> {
  const sealed = await sealCall(await macKey(need(env, 'OPS_CALL_KEY')), { className, object: id.toString(), method: verb }, args, Date.now());
  const answer = (await namespace.get(id).call(verb, sealed)) as Answer;
  if (!answer.ok) throw new Error(`${className} refused its own Worker`);
  return answer.value as T;
}
