// objects.ts — the only place that names this Worker's objects and calls them (plan 02 §3), so no
// other code can open an empty twin under a slightly different name.
import { macKey, sealCall } from '@immediately-run/edge-auth';
import { type Env, need } from './env';
import type { Ops } from './ops';
import type { Answer } from './sealed';

type OpsVerbs = Ops['verbs'];

/** There is one `ops` object, in the default jurisdiction (plan 02 §2). */
export const opsId = (env: Env): DurableObjectId => env.OPS.idFromName('ops');

export async function callOps<V extends keyof OpsVerbs>(env: Env, verb: V, ...args: Parameters<OpsVerbs[V]>): Promise<Awaited<ReturnType<OpsVerbs[V]>>> {
  const id = opsId(env);
  const sealed = await sealCall(await macKey(need(env, 'OPS_CALL_KEY')), { className: 'Ops', object: id.toString(), method: verb }, args, Date.now());
  const answer = (await env.OPS.get(id).call(verb, sealed)) as Answer;
  if (!answer.ok) throw new Error('the ops object refused its own Worker');
  return answer.value as Awaited<ReturnType<OpsVerbs[V]>>;
}
