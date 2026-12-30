// ssh.ts — sign a document as `ssh-keygen -Y sign` does, with an Ed25519 key.
const utf8 = new TextEncoder();
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const u32 = (n: number) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
const str = (x: string | Uint8Array) => {
  const bytes = typeof x === 'string' ? utf8.encode(x) : x;
  return join(u32(bytes.length), bytes);
};
const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

type Jwk = { kty?: string; crv?: string; x?: string; d?: string };

const blobOf = (jwk: Jwk) => join(str('ssh-ed25519'), str(Uint8Array.from(atob((jwk.x ?? '').replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))));

export const sshLine = (jwk: Jwk): string => `ssh-ed25519 ${base64(blobOf(jwk))} owner`;

export async function sshSign(jwk: Jwk, document: string, namespace: string): Promise<{ document: string; signature: string }> {
  const { kty, crv, x, d } = jwk;
  const key = await crypto.subtle.importKey('jwk', { kty, crv, x, d } as { kty: string }, { name: 'Ed25519' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', utf8.encode(document)));
  const signed = join(utf8.encode('SSHSIG'), str(namespace), str(''), str('sha512'), str(digest));
  const mark = join(str('ssh-ed25519'), str(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, signed))));
  const armored = base64(join(utf8.encode('SSHSIG'), u32(1), str(blobOf(jwk)), str(namespace), str(''), str('sha512'), str(mark)));
  return { document, signature: `-----BEGIN SSH SIGNATURE-----\n${armored}\n-----END SSH SIGNATURE-----\n` };
}
