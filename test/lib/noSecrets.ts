// noSecrets.ts — does a Worker log anything that it must not (plan 02 §5)? Workers Logs and Logpush
// keep every line, and neither can redact.
//
// The file needs nothing else from this repository, so that every Worker's repository can have a copy.
// Send `secretRequest` through each outcome of the Worker, failures above all, and expect
// `leaksOf(...)` to be empty.

const random = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** What a request carries that no log may have. */
export const SECRETS: Readonly<Record<string, string>> = {
  authorization: random(),
  cookie: random(),
  'x-ir-space-token': random(),
  'x-ir-proxy-auth': random(),
  'x-firebase-appcheck': random(),
  'cf-access-jwt-assertion': random(),
  // Not a header that we know. Logging "all but the secret ones" is how the next one gets out.
  'x-some-new-header': random(),
  query: random(),
  body: random(),
};
/** A shortened address may be logged, a full one may not. */
const ADDRESSES: Readonly<Record<string, string>> = { 'cf-connecting-ip': '203.0.113.77', 'x-forwarded-for': '2001:db8:7:7:7:7:7:77' };

export function secretRequest(url: string, method = 'POST', headers: Record<string, string> = {}): Request {
  const { query, body, authorization, cookie, ...rest } = SECRETS;
  const at = new URL(url);
  at.searchParams.set('q', query ?? '');
  return new Request(at, {
    method,
    headers: { ...rest, ...ADDRESSES, authorization: `Bearer ${authorization}`, cookie: `session=${cookie}`, ...headers },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify({ body }) }),
  });
}

/**
 * Run something and name the secrets that it logged or threw, since the runtime logs what is thrown.
 * `more` are secrets of the Worker itself. `lines` lets a test see that there was anything to check.
 */
export async function leaksOf(run: () => unknown, more: Readonly<Record<string, string>> = {}): Promise<{ leaks: string[]; lines: string[] }> {
  const lines: string[] = [];
  const target = console as unknown as Record<string, unknown>;
  const own = Object.getOwnPropertyDescriptors(target);
  const names = methodsOf(target);
  if (!names.includes('log')) throw new Error('found no console to listen to');
  for (const name of names) Object.defineProperty(target, name, { configurable: true, writable: true, value: (...args: unknown[]) => void lines.push(args.map((arg) => text(arg)).join(' ')) });
  try {
    await run();
  } catch (error) {
    lines.push(text(error));
  } finally {
    for (const name of names) delete target[name];
    Object.defineProperties(target, own);
  }
  const logged = lines.join('\n').toLowerCase();
  const leaks = [
    ...Object.entries({ ...SECRETS, ...more }).filter(([, secret]) => forms(secret).some((form) => logged.includes(form.toLowerCase()))),
    ...Object.entries(ADDRESSES).filter(([, address]) => logged.includes(address)),
  ].map(([name]) => name);
  return { leaks, lines };
}

/** The Workers runtime keeps the console's methods on its prototype. */
function methodsOf(target: object): string[] {
  const names: string[] = [];
  for (let p: object | null = target; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) names.push(...Object.getOwnPropertyNames(p));
  return [...new Set(names)].filter((name) => name !== 'constructor' && typeof (target as Record<string, unknown>)[name] === 'function');
}

/** Any eight characters in a row, so that a shortened or an encoded token is found too. */
function forms(secret: string): string[] {
  return [secret, encodeURIComponent(secret), btoa(secret)].flatMap((form) => (form.length < 8 ? [form] : Array.from({ length: form.length - 7 }, (_, i) => form.slice(i, i + 8))));
}

/** All that is in a value, also where `JSON.stringify` would write `{}`. */
function text(x: unknown, seen: Set<unknown> = new Set()): string {
  if (typeof x !== 'object' || x === null) return String(x);
  if (seen.has(x)) return '';
  seen.add(x);
  const all = (parts: Iterable<unknown>) => [...parts].map((part) => text(part, seen)).join(' ');
  if (x instanceof Error) return all([x.name, x.message, x.stack, x.cause, ...Object.values(x)]);
  if (x instanceof Request) return all([x.url, x.headers]);
  if (x instanceof Response) return all([x.headers]);
  if (x instanceof URL) return x.href;
  if (x instanceof ArrayBuffer) return new TextDecoder().decode(x);
  if (ArrayBuffer.isView(x)) return new TextDecoder().decode(x);
  if (Symbol.iterator in x) return all(x as Iterable<unknown>);
  return all(Object.entries(x).flat());
}
