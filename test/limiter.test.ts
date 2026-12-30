import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callLimiter } from '../src/objects';
import { env } from './lib/env';

const START = Date.UTC(2096, 0, 1);
const LIMIT = { windowMs: 60_000, max: 2 };
const take = (key = 'a') => callLimiter(env, key, LIMIT);
const object = (key = 'a') => env.LIMITER.get(env.LIMITER.idFromName(key));

beforeEach(() => void vi.useFakeTimers({ now: START, toFake: ['Date'] }));
afterEach(async () => {
  vi.useRealTimers();
  await reset();
});

it('counts each key by itself, and starts again when the window is over', async () => {
  expect([await take(), await take(), await take()]).toEqual([{ allowed: true }, { allowed: true }, { allowed: false, retryAfter: 60 }]);
  expect(await take('b')).toEqual({ allowed: true });
  vi.setSystemTime(START + 59_999);
  expect(await take()).toEqual({ allowed: false, retryAfter: 1 });
  vi.setSystemTime(START + 60_000);
  expect(await take()).toEqual({ allowed: true });
});

it('admits no more than the limit when all come at once', async () => {
  const all = await Promise.all(Array.from({ length: 10 }, () => take()));
  expect(all.filter((a) => a.allowed)).toHaveLength(2);
});

it('leaves nothing behind when its window is over, and never ends a new window early', async () => {
  const stored = () => runInDurableObject(object(), async (_, state) => [(await state.storage.list()).size, await state.storage.getAlarm()]);
  await take();
  vi.setSystemTime(START + 60_000);
  await take();
  await runDurableObjectAlarm(object());
  expect(await stored()).toEqual([1, START + 120_000]);
  vi.setSystemTime(START + 120_000);
  await runDurableObjectAlarm(object());
  expect(await stored()).toEqual([0, null]);
});
