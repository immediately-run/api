// queue.ts — deliveries that the `ops` object couldn't take at once. They wait in a Queue instead of being
// refused. Any Worker on the account can put a message into it, so each carries a MAC of ours, and
// one without a right MAC is dropped (plan 02 §3).
import { isMacOf, macKey, macOf } from '@immediately-run/edge-auth';
import { type Env, need } from '../env';
import { logFailure } from '../log';
import { callOps } from '../objects';
import type { Delivery } from './store';

const LABEL = 'ir-trigger-delivery-v1';
/** With the consumer's 100 tries this is eight hours. After that the delivery is lost. */
const RETRY_S = 5 * 60;
/** An object that restarts is back within seconds. */
const SOON_S = 30;
const SOON_TRIES = 5;

export async function enqueue(env: Env, endpointId: string, delivery: Delivery): Promise<void> {
  const body = JSON.stringify([endpointId, delivery]);
  await env.DELIVERIES.send({ body, mac: await macOf(await macKey(need(env, 'TRIGGER_DELIVERIES_MSG_KEY')), LABEL, [body]) });
}

/** Trying a message twice is safe: the run has its id already, and an event makes one run. */
export async function consume(batch: MessageBatch, env: Env): Promise<void> {
  const key = await macKey(need(env, 'TRIGGER_DELIVERIES_MSG_KEY'));
  for (const message of batch.messages) {
    const { body, mac } = (message.body ?? {}) as { body?: unknown; mac?: unknown };
    if (typeof body !== 'string' || !(await isMacOf(key, LABEL, [body], mac))) {
      console.warn(JSON.stringify({ security: 'api:foreign-queue-message', queue: batch.queue }));
      message.ack();
      continue;
    }
    try {
      const outcome = await callOps(env, 'deliver', ...(JSON.parse(body) as [string, Delivery]));
      // Runs may leave the trigger's own queue. Whatever else it answers is final.
      if (outcome === 'full') message.retry({ delaySeconds: RETRY_S });
      else message.ack();
    } catch (error) {
      logFailure('delivery-queue', error);
      message.retry({ delaySeconds: message.attempts <= SOON_TRIES ? SOON_S : RETRY_S });
    }
  }
}
