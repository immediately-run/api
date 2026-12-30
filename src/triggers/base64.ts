// base64.ts — bytes as standard base64, which the runner decodes. In pieces, because a call has a limited number of arguments.
export function base64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
}
