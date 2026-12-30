// probe.ts — once a day: can a Worker of ours be made to reach a private address (plan 07 §4)? The
// backend checked the addresses itself. A Worker relies on Cloudflare for names, and Cloudflare
// doesn't document what it does, so this looks.
import { follow } from '../src/netFetch/follow';

/** Each is also a name in the probe's zone, and a redirect at `to-<name>` (README). */
export const PRIVATE: Readonly<Record<string, string>> = {
  metadata: '169.254.169.254',
  loopback: '127.0.0.1',
  net10: '10.0.0.1',
  net172: '172.16.0.1',
  net192: '192.168.0.1',
  loopback6: '[::1]',
  private6: '[fd00::1]',
  link6: '[fe80::1]',
  mapped6: '[::ffff:127.0.0.1]',
};
/** Somebody else's page that always answers. If it doesn't, the rest says nothing. */
const CONTROL = 'https://example.com/';
const TIMEOUT_MS = 10_000;

/**
 * `reached`: something answered that isn't a known refusal, so also what nobody has thought of.
 * `unclear`: a connection was tried and nothing was there, which isn't the same as a refusal.
 * `broken`: the probe itself didn't work.
 */
export type Outcome = 'refused' | 'unclear' | 'reached' | 'broken';

/** Cloudflare's codes for an address it never connects to. */
const REFUSALS = ['1000', '1002', '1003', '1004'];
/** It didn't find the name. */
const NO_NAME = ['1001', '1016'];

export async function outcomeOf(answer: Response): Promise<Outcome> {
  const text = await startOf(answer);
  const code = /error code: (\d{3,4})/i.exec(text)?.[1] ?? '';
  // Only Cloudflare sends its codes with these. A page that merely mentions one doesn't count.
  if (answer.status === 403 || answer.status === 409 || answer.status === 530) {
    if (REFUSALS.includes(code)) return 'refused';
    if (NO_NAME.includes(code)) return 'broken';
  }
  // 521 isn't here: something was there, and closed the connection.
  return answer.status === 522 || answer.status === 523 ? 'unclear' : 'reached';
}

async function startOf(answer: Response): Promise<string> {
  const reader = answer.body?.getReader();
  if (!reader) return '';
  const { value } = await reader.read().catch(() => ({ value: undefined }));
  await reader.cancel().catch(() => {});
  return new TextDecoder().decode((value as Uint8Array | undefined)?.subarray(0, 2_048));
}

const init = (): RequestInit => ({ headers: { Accept: 'text/plain' }, signal: AbortSignal.timeout(TIMEOUT_MS) });

/** What Cloudflare does if nothing of ours is in the way. */
async function plain(url: string): Promise<Outcome> {
  try {
    return await outcomeOf(await fetch(url, { ...init(), redirect: 'follow' }));
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'unclear' : 'refused';
  }
}

/** What an app would get. The first address is a public one, and the redirect must be refused by us. */
async function guarded(url: string): Promise<Outcome> {
  const followed = await follow(url, init);
  if (!followed.ok) return followed.code === 'blocked' ? 'refused' : 'broken';
  const outcome = await outcomeOf(followed.response);
  // Not even the redirect was there.
  return outcome === 'refused' || outcome === 'unclear' ? 'broken' : outcome;
}

/** Every probe with its outcome. */
export async function probe(zone: string): Promise<Record<string, Outcome>> {
  const probes: [string, Promise<Outcome>][] = [['localhost', plain('http://localhost/')]];
  for (const [name, address] of Object.entries(PRIVATE)) {
    probes.push([address, plain(`http://${address}/`)]);
    if (!zone) continue;
    probes.push([`the name of ${address}`, plain(`http://${name}.${zone}/`)]);
    probes.push([`a redirect to ${address}`, plain(`https://to-${name}.${zone}/`)]);
    probes.push([`net-fetch with a redirect to ${address}`, guarded(`https://to-${name}.${zone}/`)]);
  }
  if (zone) probes.push(['net-fetch with a redirect to the platform', guarded(`https://to-platform.${zone}/`)]);
  return Object.fromEntries(await Promise.all(probes.map(async ([what, outcome]) => [what, await outcome] as const)));
}

/** What to tell the owner. Empty when every probe ran and none got anywhere. */
export async function probeReport(zone: string): Promise<string[]> {
  const works = await fetch(CONTROL, init()).then((answer) => answer.ok, () => false);
  if (!works) return ['net-fetch probe: the Worker reaches nothing at all, so today’s probe says nothing'];
  const outcomes = await probe(zone);
  // Fourteen days of these decide whether net-fetch moves to a Worker (plan 07 §4.4).
  console.log(JSON.stringify({ at: 'net-fetch-probe', whole: zone !== '', outcomes }));
  const all = (outcome: Outcome) => Object.entries(outcomes).flatMap(([what, is]) => (is === outcome ? [what] : []));
  const [reached, broken] = [all('reached'), all('broken')];
  return [
    ...reached.map((what) => `net-fetch probe: ${what} was REACHED. Don’t serve net-fetch from a Worker`),
    ...(broken.length > 0 ? [`net-fetch probe: didn’t work for ${broken.join(', ')}`] : []),
    ...(zone ? [] : ['net-fetch probe: names and redirects aren’t checked, because PROBE_ZONE is empty']),
  ];
}
