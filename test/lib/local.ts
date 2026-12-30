// local.ts — calling routes that are served here, with the outside world made up.
import { forgetVerifier } from '../../src/caller';
import type { Env } from '../../src/env';
import { forgetFlips } from '../../src/flipsCache';
import { vi } from 'vitest';
import { call, env } from './env';
import { apiToken, fakeIdentity } from './identity';
import { flips, post } from './people';

export const PAGE = 'https://staging.immediately.run';

/** Flip these routes to `local`, one allowed step at a time. */
export async function flipHere(...ids: string[]): Promise<void> {
  forgetFlips();
  for (const [i, state] of ['proxy', 'frozen', 'local'].entries()) await post(await flips(i + 1, Object.fromEntries(ids.map((id) => [id, state]))));
}

export interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** What GitHub or a store answers. The list is what was sent to it. */
export function outside(answer: (sent: Sent) => Response | Promise<Response>): Sent[] {
  const all: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input as string, init as RequestInit);
    const sent = { url: request.url, method: request.method, headers: request.headers, body: request.body ? await request.text() : '' };
    all.push(sent);
    return answer(sent);
  });
  return all;
}

export async function askHere(path: string, body: unknown, { uid = 'github:42', token, headers = {}, over = {} }: { uid?: string; token?: string | null; headers?: Record<string, string>; over?: Partial<Env> } = {}): Promise<Response> {
  // It keeps identity's answers, and each call may have another identity.
  forgetVerifier();
  const bearer = token === undefined ? await apiToken(uid) : token;
  return call(
    new Request(`https://api.example/api/v1${path}`, {
      method: 'POST',
      headers: { Origin: PAGE, 'Content-Type': 'application/json', ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }), ...headers },
      body: typeof body === 'string' || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
    }),
    { IDENTITY: fakeIdentity(), ...over },
  );
}
export const withoutLimiter = { LIMITER: { idFromName: () => { throw new Error('gone'); } } as unknown as typeof env.LIMITER };
