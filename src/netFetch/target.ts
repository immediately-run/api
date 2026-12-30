// target.ts — where net-fetch may never go, whatever an app was granted (plan 07 §4, threat model T16).
//
// The backend looked at the address that a name leads to. A Worker can't, so this looks at the name,
// and Cloudflare must refuse a name that leads to a private address. alerts/probe.ts checks that it does.

/** Everything under these is ours. A Worker reaches other Workers of the account, and Access is no wall for a token of ours. */
const OUR_ZONES = ['immediately.run', 'meridian-esg.online', 'peterneumark.com'];
/** Our backend, our previews and the frames are at names like these, among everybody else's. */
const HOSTING = ['run.app', 'cloudfunctions.net', 'workers.dev', 'pages.dev'];
/** Names that only a private network knows. */
const PRIVATE = ['localhost', 'local', 'internal', 'home.arpa'];

const isUnder = (host: string, zones: readonly string[]): boolean => zones.some((zone) => host === zone || host.endsWith(`.${zone}`));

/** Why no app may ask for this address, or null. For the first address and for every redirect. */
export function refusedTarget(url: URL): string | null {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'unsupported scheme';
  if (url.username || url.password) return 'credentials in the url';
  // `new URL` has made every way to write an address the usual one. A dot at the end changes no name.
  const host = url.hostname.replace(/\.+$/, '');
  // Also public ones: Cloudflare refuses them all.
  if (host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) return 'an IP address';
  if (!host.includes('.') || isUnder(host, PRIVATE)) return 'a private name';
  if (isUnder(host, OUR_ZONES)) return 'a host of the platform';
  if (isUnder(host, HOSTING)) return 'a host where the platform runs';
  return null;
}
