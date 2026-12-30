// github.ts — calls to GitHub as the user, with the user's own token. The token passes through and
// is never kept or logged. The hosts are written here and never come from a request, so none of
// this needs net-fetch's checks.
import { readAtMost } from './body';

const MAX_ANSWER = 5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

export interface GitHubAnswer {
  status: number;
  statusText: string;
  headers: Headers;
  body: string;
}

/**
 * What can stand in a header. With anything else `fetch` throws an error that quotes the token.
 */
export const isHeaderToken = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,512}$/.test(value);

/** The owner or the name in a repository path. `.` and `..` would become another API path. */
export const isRepoNamePart = (value: unknown): value is string => typeof value === 'string' && /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(value);

/** GitHub's answer, or null if none came that can be used. `mayFollow` says where one redirect may lead. */
export async function callGitHub(url: string, init: { method: string; headers: Record<string, string>; body?: string }, mayFollow: (to: URL) => boolean = () => false): Promise<GitHubAnswer | null> {
  try {
    const options = { ...init, headers: { 'User-Agent': 'immediately-run', ...init.headers }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) } as const;
    let answer = await fetch(url, options);
    const location = answer.headers.get('Location');
    if (answer.status >= 300 && answer.status < 400 && location) {
      const to = new URL(location, url);
      if (!mayFollow(to)) return null;
      answer = await fetch(to.toString(), options);
      if (answer.status >= 300 && answer.status < 400) return null;
    }
    const body = await readAtMost(answer.body, MAX_ANSWER);
    return body && { status: answer.status, statusText: answer.statusText, headers: answer.headers, body: new TextDecoder().decode(body) };
  } catch {
    // Its message can quote the request.
    return null;
  }
}

/** The JSON object in an answer, or an empty one. */
export function objectOf(answer: GitHubAnswer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(answer.body);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
