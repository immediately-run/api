// body.ts — reading what somebody else sent, up to a limit.

/** The bytes, or null if there are more than `max`. It stops reading there. */
export async function readAtMost(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (body) {
    for await (const part of body) {
      size += part.byteLength;
      // Leaving the loop cancels the stream.
      if (size > max) return null;
      parts.push(part);
    }
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.byteLength;
  }
  return whole;
}

/** What express takes in one JSON body, and so the most that a host sends today. */
const MAX_JSON = 100 * 1024;

/** The body as JSON, `undefined` if it isn't any, or the answer to a body that is too long. */
export async function readJson(request: Request): Promise<unknown> {
  const bytes = await readAtMost(request.body, MAX_JSON);
  if (!bytes) return Response.json({ ok: false, code: 'too-large', reason: 'request entity too large' }, { status: 413 });
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}
