// lfs.ts — Git LFS for the browser, which can't reach GitHub's LFS hosts itself (LARGE_FILE_SUPPORT_SPEC
// §4). Files are streamed and never held: a Worker has 128 MB, and a file may have 100.
import { readAtMost, readJson } from '../body';
import { callerOf } from '../caller';
import { isAllowedOrigin } from '../cors';
import type { Env } from '../env';
import { callGitHub, isHeaderToken, isRepoNamePart } from '../github';
import { admitRelay } from '../limits';

export const MAX_OBJECT = 100 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const BATCH_TYPE = 'application/vnd.git-lfs+json';

type Code = 'forbidden' | 'invalid' | 'redirect' | 'too-large' | 'network';
const STATUS: Record<Code, number> = { invalid: 400, forbidden: 403, 'too-large': 413, redirect: 502, network: 502 };
const refuse = (code: Code, reason: string): Response => Response.json({ ok: false, code, reason }, { status: STATUS[code] });

/** The page, the user and the budget, in that order. Null if the request may go on. */
async function guard(request: Request, env: Env, route: Parameters<typeof admitRelay>[1]): Promise<Response | null> {
  if (!isAllowedOrigin(request.headers.get('Origin'), env)) return refuse('forbidden', 'origin not allowed');
  const caller = await callerOf(request, env);
  return caller instanceof Response ? caller : admitRelay(env, route, caller.uid);
}

/**
 * Where GitHub keeps LFS files, and `lfs.github.com`, which confirms an upload. Nobody else can
 * choose what these names resolve to, so there is no address to check. The bucket's name is part of
 * the host: with it in the path, a caller could name their own.
 */
export function isLfsHost(url: URL): boolean {
  const { protocol, hostname, port, username, password } = url;
  if (protocol !== 'https:' || port || username || password) return false;
  return hostname.endsWith('.githubusercontent.com') || hostname === 'lfs.github.com' || /^github-cloud\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(hostname);
}

function lfsUrl(href: unknown, base?: string): URL | Response {
  if (typeof href !== 'string' || !URL.canParse(href, base)) return refuse('invalid', 'malformed url');
  const url = new URL(href, base);
  return isLfsHost(url) ? url : refuse('forbidden', 'host not an LFS object store');
}

const NOT_FORWARDED = ['host', 'connection', 'content-length', 'transfer-encoding', 'origin', 'referer', 'cookie'];

/** The headers that GitHub's batch answer asked for. Null if one isn't a header. */
function headersOf(given: unknown): Headers | null {
  const headers = new Headers();
  try {
    for (const [name, value] of Object.entries((given as object | null | undefined) ?? {})) if (!NOT_FORWARDED.includes(name.toLowerCase())) headers.set(name, String(value));
    return headers;
  } catch {
    return null;
  }
}

export async function batch(request: Request, env: Env): Promise<Response> {
  const refused = await guard(request, env, 'lfs-batch');
  if (refused) return refused;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const asked = parseBatch(body);
  if (typeof asked === 'string') return refuse('invalid', asked);
  const answer = await callGitHub(`https://github.com/${asked.owner}/${asked.repo}.git/info/lfs/objects/batch`, {
    method: 'POST',
    headers: { Accept: BATCH_TYPE, 'Content-Type': BATCH_TYPE, ...(asked.token ? { Authorization: `Bearer ${asked.token}` } : {}) },
    body: JSON.stringify({ operation: asked.operation, transfers: ['basic'], objects: asked.objects }),
  });
  if (!answer) return refuse('network', 'GitHub gave no answer');
  // GitHub's own refusal goes back in the answer, as the backend's relay does it.
  const { status, statusText, headers, body: text } = answer;
  const passed = ['content-type', 'retry-after'].flatMap((name) => (headers.has(name) ? [[name, headers.get(name)]] : []));
  return Response.json({ ok: true, response: { status, statusText, headers: Object.fromEntries(passed), body: text, truncated: false } });
}

interface Batch {
  owner: string;
  repo: string;
  operation: 'download' | 'upload';
  objects: { oid: string; size: number }[];
  token: string | undefined;
}

/** The request, or what is wrong with it. */
function parseBatch(raw: unknown): Batch | string {
  if (typeof raw !== 'object' || raw === null) return 'body must be an object';
  const { owner, repo, objects, operation, token } = raw as Record<string, unknown>;
  if (!isRepoNamePart(owner)) return 'invalid owner';
  if (!isRepoNamePart(repo)) return 'invalid repo';
  if (!Array.isArray(objects) || objects.length === 0 || objects.length > 256) return 'objects must be a non-empty array (≤256)';
  const list: Batch['objects'] = [];
  for (const object of objects as ({ oid?: unknown; size?: unknown } | null)[]) {
    if (typeof object?.oid !== 'string' || !/^[0-9a-f]{64}$/.test(object.oid)) return 'invalid object oid';
    if (!Number.isInteger(object.size) || (object.size as number) < 0) return 'invalid object size';
    list.push({ oid: object.oid, size: object.size as number });
  }
  if (token !== undefined && token !== '' && !isHeaderToken(token)) return 'invalid token';
  return { owner, repo, operation: operation === 'upload' ? 'upload' : 'download', objects: list, token: token || undefined };
}

export async function download(request: Request, env: Env): Promise<Response> {
  const refused = await guard(request, env, 'lfs-object');
  if (refused) return refused;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const { href, headers: given } = (body ?? {}) as { href?: unknown; headers?: unknown };
  const headers = headersOf(given);
  if (!headers) return refuse('invalid', 'malformed headers');
  // Compressed bytes would have another length than the file.
  headers.set('Accept-Encoding', 'identity');
  let url = lfsUrl(href);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url instanceof Response) return url;
    const answer = await fetch(url.toString(), { headers: hop === 0 ? headers : { 'Accept-Encoding': 'identity' }, redirect: 'manual' }).catch(() => null);
    if (!answer) return refuse('network', 'the object store gave no answer');
    const location = answer.headers.get('Location');
    if (answer.status >= 300 && answer.status < 400 && location) {
      url = lfsUrl(location, url.toString());
      continue;
    }
    if (!answer.ok) return refuse('network', `object store returned ${answer.status}`);
    return streamed(answer);
  }
  return refuse('redirect', 'too many redirects');
}

/**
 * The file as it comes. One that turns out to be too long breaks off, so the browser's read fails: it
 * never sees the start of a file as a whole one.
 */
function streamed(answer: Response): Response {
  const headers = new Headers({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
  const encoded = (answer.headers.get('Content-Encoding') ?? 'identity') !== 'identity';
  const length = answer.headers.get('Content-Length');
  const size = !encoded && length !== null && /^\d+$/.test(length) ? Number(length) : null;
  if (size !== null && size > MAX_OBJECT) return refuse('too-large', `object exceeds ${MAX_OBJECT} bytes`);
  if (!answer.body) return new Response(null, { headers });
  // With the length, the browser also notices if the store breaks off.
  return new Response(answer.body.pipeThrough(size === null ? upTo(MAX_OBJECT) : new FixedLengthStream(size)), { headers });
}

function upTo(max: number): TransformStream<Uint8Array, Uint8Array> {
  let size = 0;
  return new TransformStream({
    transform(part, controller) {
      size += part.byteLength;
      if (size > max) controller.error(new Error('too large'));
      else controller.enqueue(part);
    },
  });
}

export async function upload(request: Request, env: Env): Promise<Response> {
  const refused = await guard(request, env, 'lfs-upload');
  if (refused) return refused;
  const asked = parseUpload(request);
  if (asked instanceof Response) return asked;
  const { url, headers, verify, size } = asked;
  // The store needs the length before the first byte. The browser always says it.
  const body = request.body ? request.body.pipeThrough(new FixedLengthStream(size)) : new Uint8Array();
  const stored = await fetch(url.toString(), { method: 'PUT', headers, body, redirect: 'manual' }).catch(() => null);
  if (!stored) return refuse('network', 'the object store gave no answer');
  await stored.body?.cancel();
  // The bytes are gone by now, so a redirect can't be followed. GitHub's store sends none.
  if (stored.status >= 300 && stored.status < 400) return refuse('redirect', 'the object store redirected the upload');
  if (!stored.ok) return refuse('network', `upload PUT returned ${stored.status}`);
  if (verify) {
    verify.headers.set('Content-Type', verify.headers.get('Content-Type') ?? BATCH_TYPE);
    const verified = await fetch(verify.url.toString(), { method: 'POST', headers: verify.headers, body: JSON.stringify({ oid: verify.oid, size: verify.size }), redirect: 'manual' }).catch(() => null);
    if (!verified) return refuse('network', 'GitHub gave no answer to verify');
    await readAtMost(verified.body, MAX_OBJECT).catch(() => null);
    if (!verified.ok) return refuse('network', `verify returned ${verified.status}`);
  }
  return Response.json({ ok: true, status: stored.status });
}

interface Upload {
  url: URL;
  headers: Headers;
  size: number;
  verify: { url: URL; headers: Headers; oid: unknown; size: unknown } | null;
}

/** The body is the file, so everything else is in headers. All of it is checked before a byte moves. */
function parseUpload(request: Request): Upload | Response {
  const url = lfsUrl(request.headers.get('X-LFS-Href') ?? undefined);
  if (url instanceof Response) return url;
  const length = request.headers.get('Content-Length');
  if (request.body && (length === null || !/^\d+$/.test(length))) return refuse('invalid', 'content-length is required');
  const size = Number(length ?? 0);
  if (size > MAX_OBJECT) return refuse('too-large', `object exceeds ${MAX_OBJECT} bytes`);
  let given: unknown;
  let action: { href?: unknown; headers?: unknown; oid?: unknown; size?: unknown } | null;
  try {
    given = JSON.parse(request.headers.get('X-LFS-Object-Headers') || '{}');
    action = JSON.parse(request.headers.get('X-LFS-Verify') || 'null') as typeof action;
  } catch {
    return refuse('invalid', 'malformed x-lfs-* header json');
  }
  const headers = headersOf(given);
  const verifyHeaders = headersOf(action?.headers);
  if (!headers || !verifyHeaders) return refuse('invalid', 'malformed x-lfs-* header json');
  if (!action) return { url, headers, size, verify: null };
  const verifyUrl = lfsUrl(action.href);
  return verifyUrl instanceof Response ? verifyUrl : { url, headers, size, verify: { url: verifyUrl, headers: verifyHeaders, oid: action.oid, size: action.size } };
}
