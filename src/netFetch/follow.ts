// follow.ts — a fetch that looks at every address before it goes there (threat model T16, T40). The
// port of net-fetch (IR-106) adds the app's own allowlist as `refuses`, and what it does with headers.
import { refusedTarget } from './target';

const MAX_REDIRECTS = 4;

export type Followed = { ok: true; response: Response } | { ok: false; code: 'invalid' | 'blocked' | 'forbidden' | 'redirect' | 'network'; reason: string };

/** Everything but the first request is a GET without a body, as in the backend. */
export type InitOf = (hop: number, url: URL) => Omit<RequestInit, 'redirect'>;

/** `refuses` says why the caller's own rules don't allow an address, or null. */
export async function follow(start: string, init: InitOf, refuses: (url: URL, hop: number) => string | null = () => null): Promise<Followed> {
  let next = start;
  let base: string | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!URL.canParse(next, base)) return { ok: false, code: 'invalid', reason: hop === 0 ? 'malformed url' : 'bad redirect location' };
    const url: URL = new URL(next, base);
    const blocked = refusedTarget(url);
    if (blocked) return { ok: false, code: 'blocked', reason: blocked };
    const forbidden = refuses(url, hop);
    if (forbidden) return { ok: false, code: 'forbidden', reason: forbidden };
    let response: Response;
    try {
      response = await fetch(url.toString(), { ...init(hop, url), redirect: 'manual' });
    } catch {
      return { ok: false, code: 'network', reason: 'no answer' };
    }
    const location = response.headers.get('Location');
    if (response.status < 300 || response.status >= 400 || location === null) return { ok: true, response };
    await response.body?.cancel();
    [base, next] = [url.toString(), location];
  }
  return { ok: false, code: 'redirect', reason: 'too many redirects' };
}
