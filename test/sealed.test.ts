// Every way into every Durable Object that this Worker exports, called by somebody without the key
// (plan 02 §3, G-ID-8). The test finds classes, methods and verbs itself, so it also covers those
// that later tickets add.
import { runInDurableObject } from 'cloudflare:test';
import { DurableObject } from 'cloudflare:workers';
import { macKey, randomId, sealCall } from '@immediately-run/edge-auth';
import { describe, expect, it } from 'vitest';
import { callOps, opsId } from '../src/objects';
import { SealedObject } from '../src/sealed';
import * as worker from '../src/worker';
import { env } from './lib/env';

type AnyClass = { prototype: object };
type Stub = DurableObjectStub & Record<string, (...args: unknown[]) => Promise<unknown>>;
const isObjectClass = (x: unknown): x is AnyClass => typeof x === 'function' && x.prototype instanceof DurableObject;
const classes = Object.entries<unknown>(worker).filter((e): e is [string, AnyClass] => isObjectClass(e[1]));

function stubOf(className: string): { stub: Stub; object: string } {
  const binding = env.TEST.wrangler.durable_objects.bindings.find((b) => b.class_name === className);
  const namespace = (env as unknown as Record<string, DurableObjectNamespace>)[binding?.name ?? ''];
  if (!namespace) throw new Error(`${className} has no binding, so this test can't reach it`);
  const id = namespace.idFromName(`probe ${randomId()}`);
  return { stub: namespace.get(id) as unknown as Stub, object: id.toString() };
}

/** Everything on the class's prototypes, which is what RPC can reach. */
function methodsOf(start: AnyClass): string[] {
  const names = new Set<string>();
  for (let p = start.prototype; p && p !== DurableObject.prototype; p = Object.getPrototypeOf(p) as object) for (const name of Object.getOwnPropertyNames(p)) names.add(name);
  names.delete('constructor');
  return [...names];
}

it('finds the classes', () => expect(classes.map(([name]) => name)).toContain('Ops'));

describe.each(classes)('%s', (name, theClass) => {
  it('can only be entered through `call`', () => {
    expect(theClass.prototype).toBeInstanceOf(SealedObject);
    // `fetch`, a WebSocket handler or a helper method would be a second way in. Only the runtime can
    // call `alarm`, as the last test shows.
    expect(methodsOf(theClass).filter((method) => method !== 'alarm')).toEqual(['call']);
  });

  it('answers no verb without a right MAC', async () => {
    const { stub, object } = stubOf(name);
    const verbs = await runInDurableObject(stub, (instance) => Object.keys((instance as unknown as SealedObject).verbs));
    expect(verbs.length).toBeGreaterThan(0);
    const ours = await macKey(env.OPS_CALL_KEY);
    const now = Date.now();
    for (const verb of [...verbs, 'constructor', 'toString', 'missing']) {
      const to = { className: name, object, method: verb };
      const right = await sealCall(ours, to, [], now);
      const wrong: [string, unknown][] = [
        ['nothing', undefined],
        ['null', null],
        ['arguments without a MAC', { at: now, args: '[]' }],
        ['another key', await sealCall(await macKey(randomId(32)), to, [], now)],
        ['another verb', await sealCall(ours, { ...to, method: `${verb}2` }, [], now)],
        ['another object', await sealCall(ours, { ...to, object: opsId(env).toString() }, [], now)],
        ['another class', await sealCall(ours, { ...to, className: 'Other' }, [], now)],
        ['an old call', await sealCall(ours, to, [], now - 31_000)],
        ['other arguments', { ...right, args: '["x"]' }],
      ];
      for (const [what, sealed] of wrong) expect(await stub.call?.(verb, sealed), `${verb}: ${what}`).toEqual({ ok: false, error: 'forbidden' });
    }
    // A sealed call for a verb that isn't there, so nothing inherited passes for one.
    for (const verb of ['constructor', 'toString']) expect(await stub.call?.(verb, await sealCall(ours, { className: name, object, method: verb }, [], now))).toEqual({ ok: false, error: 'forbidden' });
    expect(await stub.call?.(undefined, undefined)).toEqual({ ok: false, error: 'forbidden' });
    // And a stranger's calls leave nothing behind.
    expect(await runInDurableObject(stub, (_, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\'").toArray())).toEqual([]);
  });

  it('shows nothing else to a caller', async () => {
    const { stub } = stubOf(name);
    for (const property of ['verbs', 'className', 'ctx', 'env', 'alarm']) await expect((async () => stub[property]?.())(), property).rejects.toThrow();
    await expect(stub.fetch('https://x/')).rejects.toThrow();
  });
});

it('and the Worker itself gets in', async () => expect(await callOps(env, 'readFlips')).toBeNull());
