// secrets.ts — the ids and secrets of triggers and runs, and whether a delivery is signed (ASYNC_EXECUTION_SPEC
// §15.2, §15.3, §15.9). An endpoint id, a secret and a run token each have 256 random bits.
import { encode } from '@immediately-run/edge-auth';
import { isSame } from '../same';
import { REPLAY_WINDOW_MS } from './bounds';
import type { Endpoint } from './records';

const hex = (bytes: ArrayBuffer | Uint8Array): string => Array.from(new Uint8Array(bytes as ArrayBuffer), (b) => b.toString(16).padStart(2, '0')).join('');
const random = (bytes: number): string => hex(crypto.getRandomValues(new Uint8Array(bytes)));

// A log scanner can name the prefixes.
export const newEndpointId = (): string => `ep_${random(32)}`;
export const newSecret = (): string => `irs_${random(32)}`;
export const newRunToken = (): string => `irrt_${random(32)}`;
/** Of a personal trigger. A tenant names its own. */
export const newTriggerId = (): string => `p-${random(12)}`;

/** The only form in which a run token is stored. */
export const runTokenId = async (token: string): Promise<string> => hex(await crypto.subtle.digest('SHA-256', encode(token)));

const hmacKey = (secret: string): Promise<CryptoKey> => crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export type Verdict = 'ok' | 'ok-previous';

/**
 * Which secret the delivery proves, or null. A source with a signing scheme sends `t=<seconds>,v1=<hex>` over
 * `<t>.<body>`, and may send several `v1` while it rotates its own secret. A source without one sends the
 * secret itself, never the endpoint id: that is in the URL, and URLs are logged everywhere.
 */
export async function verify(endpoint: Endpoint, body: Uint8Array, headers: Headers, now: number): Promise<Verdict | null> {
  const { signing, secret, previousSecret, previousSecretUntil } = endpoint;
  const proves = signing === 'none' ? carries(headers.get('X-IR-Secret')) : signs(headers.get('X-IR-Signature'), body, now);
  if (!proves) return null;
  if (await proves(secret)) return 'ok';
  const overlaps = previousSecret !== null && previousSecretUntil !== null && now <= previousSecretUntil;
  return overlaps && (await proves(previousSecret)) ? 'ok-previous' : null;
}

type Proof = (secret: string) => Promise<boolean>;

const carries = (header: string | null): Proof | null => (header ? (secret) => isSame(header, secret) : null);

function signs(header: string | null, body: Uint8Array, now: number): Proof | null {
  const signature = parse(header);
  if (!signature) return null;
  const age = now - signature.seconds * 1000;
  if (age < 0 || age > REPLAY_WINDOW_MS) return null;
  const start = encode(`${signature.seconds}.`);
  const signed = new Uint8Array(start.length + body.length);
  signed.set(start);
  signed.set(body, start.length);
  return async (secret) => {
    const key = await hmacKey(secret);
    const results = await Promise.all(signature.v1.map((mac) => crypto.subtle.verify('HMAC', key, mac, signed)));
    return results.includes(true);
  };
}

function parse(header: string | null): { seconds: number; v1: Uint8Array[] } | null {
  if (!header || header.length > 4096) return null;
  let seconds: number | null = null;
  const v1: Uint8Array[] = [];
  for (const part of header.split(',')) {
    const [, name, value = ''] = /^\s*(t|v1)\s*=\s*(\S+)\s*$/.exec(part) ?? [];
    if (name === 't' && /^\d{1,12}$/.test(value)) seconds = Number(value);
    if (name === 'v1' && /^[0-9a-f]{64}$/.test(value)) v1.push(Uint8Array.from(value.match(/../g) ?? [], (byte) => parseInt(byte, 16)));
  }
  return seconds === null || v1.length === 0 ? null : { seconds, v1 };
}
