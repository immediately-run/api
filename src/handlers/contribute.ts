// contribute.ts — a pull request and a commit in the user's name (CONTRIBUTE_SPEC, TRUST_AND_SAFETY_SPEC
// §6 TS-18, COLLABORATION_SESSIONS_SPEC §6.9). The user's GitHub token passes through and is never
// kept or logged, and neither is the message.
import { readJson } from '../body';
import { callerOf } from '../caller';
import type { Env } from '../env';
import { callGitHub, type GitHubAnswer, isHeaderToken, isRepoNamePart, objectOf } from '../github';
import { admitCommit, takePullRequest } from '../limits';
import { logFailure } from '../log';
import { callOps } from '../objects';

const API = 'https://api.github.com';
const MAX_TEXT = 64 * 1024;

const refuse = (status: number, error: string, more: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response => Response.json({ error, ...more }, { status, headers });

const github = (token: string, method: string, path: string, body?: object, mayFollow?: (to: URL) => boolean): Promise<GitHubAnswer | null> =>
  callGitHub(
    `${API}${path}`,
    { method, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) },
    mayFollow,
  );

/** GitHub's own words for a refusal. */
const messageOf = (answer: GitHubAnswer): string => {
  const { message } = objectOf(answer);
  return typeof message === 'string' ? message : '';
};

export async function pullRequest(request: Request, env: Env): Promise<Response> {
  const caller = await callerOf(request, env);
  if (caller instanceof Response) return caller;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const asked = parsePullRequest(body);
  if (typeof asked === 'string') return refuse(400, 'invalid_request', { reason: asked });

  let budget: Awaited<ReturnType<typeof takePullRequest>>;
  try {
    budget = await takePullRequest(env, caller.uid, asked.appKey);
  } catch (error) {
    logFailure('contribute-budget', error);
    return refuse(503, 'budget_unavailable');
  }
  if (budget.bound) {
    // An abuse event. The uid and the app are what somebody who looks into it needs.
    console.warn(JSON.stringify({ security: 'contribute:rate-limited', bound: budget.bound, uid: caller.uid, appKey: asked.appKey }));
    return refuse(429, 'rate_limited', { bound: budget.bound }, { 'Retry-After': String(budget.retryAfter) });
  }

  const { owner, repo, title, head, base, prBody, githubToken } = asked;
  const answer = await github(githubToken, 'POST', `/repos/${owner}/${repo}/pulls`, { title, head, base, body: prBody });
  if (!answer) return refuse(502, 'network', { reason: 'GitHub gave no answer' });
  if (answer.status >= 400) return refuse(502, 'github_refused', { status: answer.status, reason: messageOf(answer) });
  const { html_url, number } = objectOf(answer);
  if (typeof html_url !== 'string' || typeof number !== 'number') return refuse(502, 'github_refused', { reason: 'unparseable PR response' });
  return Response.json({ html_url, number });
}

interface PullRequest {
  appKey: string;
  owner: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  prBody: string;
  githubToken: string;
}

/** The request, or what is wrong with it. */
function parsePullRequest(raw: unknown): PullRequest | string {
  if (typeof raw !== 'object' || raw === null) return 'body must be an object';
  const { appKey, owner, repo, head, base, title, prBody, githubToken } = raw as Record<string, unknown>;
  const isText = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
  if (!isText(appKey)) return 'invalid appKey';
  if (!isRepoNamePart(owner) || !isRepoNamePart(repo)) return 'invalid owner/repo';
  if (!isText(head) || !isText(base)) return 'invalid head/base';
  if (!isText(title)) return 'invalid title';
  if (typeof prBody !== 'string' || prBody.length > MAX_TEXT) return 'invalid prBody';
  if (!isHeaderToken(githubToken)) return 'invalid githubToken';
  return { appKey, owner, repo, head, base, title, prBody, githubToken };
}

/**
 * The commit of the `contribute` task. It is made here and not in the browser, because a changed
 * client would leave out the mark. The order is what makes the mark safe:
 *
 * 1. GitHub says which repository this is and that the user may push to it. A mark is for good, so
 *    without the question anybody could mark a stranger's repository.
 * 2. If the message credits somebody else, the repository is marked. No mark, no commit.
 * 3. The commit is made, and then the branch moves, without force.
 */
export async function commit(request: Request, env: Env): Promise<Response> {
  const caller = await callerOf(request, env);
  if (caller instanceof Response) return caller;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const asked = parseCommit(body);
  if (typeof asked === 'string') return refuse(400, 'invalid_request', { reason: asked });
  const tooMany = await admitCommit(env, caller.uid);
  if (tooMany) return tooMany;
  const call = github.bind(null, asked.githubToken);

  // A renamed repository answers with a redirect to its number. The writes then use the name that GitHub gave.
  const repository = await call('GET', `/repos/${asked.owner}/${asked.repo}`, undefined, (to) => to.origin === API && /^\/repositories\/\d+$/.test(to.pathname));
  const notYours = refuse(403, 'forbidden', { reason: 'the repository is not one you can push to' });
  if (repository?.status === 404) return notYours;
  // A 403 may also be a rate limit or single sign-on, so it goes back in GitHub's own words.
  if (!isOk(repository)) return failed(repository, 'reading the repository');
  const { id, full_name, permissions } = objectOf(repository);
  const [owner, name, ...rest] = typeof full_name === 'string' ? full_name.split('/') : [];
  if (!Number.isSafeInteger(id) || rest.length > 0 || !isRepoNamePart(owner) || !isRepoNamePart(name)) return refuse(502, 'github_refused', { reason: 'reading the repository: unparseable response' });
  if ((permissions as { push?: unknown } | null | undefined)?.push !== true) return notYours;

  if (creditsSomebody(asked.message)) {
    try {
      // The object answers once the mark is stored. One whose commit then fails stays: it only protects more.
      await callOps(env, 'markRepository', { provider: 'github', repositoryId: id as number }, 'co-authored-by');
    } catch (error) {
      logFailure('repository-mark', error);
      return refuse(503, 'latch_unavailable', { reason: 'the repository could not be marked shared' });
    }
  }

  const git = `/repos/${owner}/${name}/git`;
  const created = await call('POST', `${git}/commits`, { message: asked.message, tree: asked.tree, parents: [asked.parent] });
  if (!isOk(created)) return failed(created, 'creating the commit');
  const { sha } = objectOf(created);
  if (!isSha(sha)) return refuse(502, 'github_refused', { reason: 'creating the commit: unparseable response' });

  const branch = asked.branch.split('/').map(encodeURIComponent).join('/');
  const create = asked.branchMode === 'create';
  const moved = create ? await call('POST', `${git}/refs`, { ref: `refs/heads/${asked.branch}`, sha }) : await call('PATCH', `${git}/refs/heads/${branch}`, { sha, force: false });
  if (moved && moved.status < 400) return Response.json({ commit: sha });

  // GitHub says 422 for "no fast-forward", "exists already" and "doesn't exist" alike, documents a 409 for
  // the same calls, and a call without an answer may have worked. Where the branch is now tells which.
  const ref = await call('GET', `${git}/ref/heads/${branch}`);
  const head = isOk(ref) ? (objectOf(ref).object as { sha?: unknown } | undefined)?.sha : undefined;
  if (head === sha) return Response.json({ commit: sha });
  if ((moved?.status === 422 || moved?.status === 409) && isSha(head)) {
    if (create) return refuse(409, 'branch_exists', { reason: 'a branch with this name already exists', head });
    if (head !== asked.parent) return refuse(409, 'conflict', { reason: 'the branch has moved', head });
  }
  return failed(moved, create ? 'creating the branch' : 'moving the branch');
}

const isOk = (answer: GitHubAnswer | null): answer is GitHubAnswer => answer !== null && answer.status < 400;
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

/** Only a status below 500 is GitHub saying no. After anything else the call may have worked. */
function failed(answer: GitHubAnswer | null, step: string): Response {
  const said = answer ? messageOf(answer) : '';
  if (answer && answer.status < 500) return refuse(502, 'github_refused', { reason: `${step}: ${said || 'no reason given'}` });
  return refuse(502, 'github_unreachable', { reason: `${step}: ${answer ? `GitHub answered ${answer.status}: ${said}` : 'no answer'}` });
}

interface Commit {
  owner: string;
  repo: string;
  branch: string;
  /** `update` moves a branch, `create` makes one for a pull request. */
  branchMode: 'update' | 'create';
  tree: string;
  /** The one parent, and where an `update` expects the branch. */
  parent: string;
  message: string;
  githubToken: string;
}

/** The request, or what is wrong with it. */
function parseCommit(raw: unknown): Commit | string {
  if (typeof raw !== 'object' || raw === null) return 'body must be an object';
  const { owner, repo, branch, branchMode, tree, parent, message, githubToken } = raw as Record<string, unknown>;
  if (!isRepoNamePart(owner) || !isRepoNamePart(repo)) return 'invalid owner/repo';
  if (!isBranchName(branch)) return 'invalid branch';
  if (branchMode !== 'create' && branchMode !== 'update') return 'invalid branchMode';
  if (!isSha(tree)) return 'invalid tree';
  if (!isSha(parent)) return 'invalid parent';
  if (typeof message !== 'string' || message.trim() === '' || message.length > MAX_TEXT) return 'invalid message';
  if (!isHeaderToken(githubToken)) return 'invalid githubToken';
  return { owner, repo, branch, branchMode, tree, parent, message, githubToken };
}

/** `git check-ref-format`, as CONTRIBUTE_SPEC §8.8 lists it, and nothing that a URL can't hold. */
const isBranchName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 255 &&
  !/[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$/.test(name) &&
  !/\p{Surrogate}/u.test(name) &&
  name !== '@' &&
  name.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'));

/**
 * Whether any line is a `Co-authored-by:` trailer. This is wider than git, which reads only the last
 * paragraph: a false match protects a repository too much, and a miss doesn't protect it. For the
 * same reason every character counts that some reader takes for the end of a line.
 */
const creditsSomebody = (message: string): boolean => message.split(/\r\n|[\n\r\u2028\u2029]/).some((line) => /^\s*co-authored-by\s*:/i.test(line));
