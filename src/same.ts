// same.ts — whether two secrets are the same, in a time that says nothing about either.
import { encode } from '@immediately-run/edge-auth';

export async function isSame(a: string, b: string): Promise<boolean> {
  const key = (await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])) as CryptoKey;
  return crypto.subtle.verify('HMAC', key, await crypto.subtle.sign('HMAC', key, encode(a)), encode(b));
}
