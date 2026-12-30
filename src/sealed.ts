// sealed.ts — the base of every Durable Object of this Worker (plan 02 §3). Any Worker on the
// account can bind the namespace, so an object only answers a call that its own Worker sealed.
//
// `call` is the only way in. A subclass adds verbs, not methods: whatever is on the prototype can
// be called over RPC, `private` or not. test/sealed.test.ts goes through every exported class.
import { DurableObject } from 'cloudflare:workers';
import { macKey, openCall } from '@immediately-run/edge-auth';
import { type Env, need } from './env';
import { logFailure } from './log';

// Bivariant on purpose, so that a verb can name its own arguments.
export type Verbs = Readonly<Record<string, (...args: any[]) => unknown>>;
export type Answer = { ok: true; value: unknown } | { ok: false; error: 'forbidden' };

export abstract class SealedObject extends DurableObject<Env> {
  /** The class's name as its callers seal it. Not `constructor.name`, which a bundler may change. */
  abstract readonly className: string;
  abstract readonly verbs: Verbs;

  async call(verb: unknown, sealed: unknown): Promise<Answer> {
    try {
      return await this.#answer(verb, sealed);
    } catch (error) {
      // The runtime logs what leaves here, message included.
      logFailure(this.className, error);
      throw new Error(`${this.className} failed`);
    }
  }

  async #answer(verb: unknown, sealed: unknown): Promise<Answer> {
    const refused: Answer = { ok: false, error: 'forbidden' };
    if (typeof verb !== 'string') return refused;
    const to = { className: this.className, object: this.ctx.id.toString(), method: verb };
    const args = await openCall(await macKey(need(this.env, 'OPS_CALL_KEY')), to, sealed, Date.now());
    const run = args && Object.hasOwn(this.verbs, verb) ? this.verbs[verb] : undefined;
    return args && run ? { ok: true, value: await run(...args) } : refused;
  }
}
