import { describe, expect, it } from 'vitest';
import { ROUTES, routeOf } from '../src/routes';

/** One request for every route that the backend serves (its `app.ts` and `personalTriggerRoutes.ts` at 99a96e6), and the entry it must find. */
const REQUESTS: readonly [string, string][] = [
  ['POST /auth/github/state', 'POST /auth/:provider/state'],
  ['POST /auth/google/callback', 'POST /auth/:provider/callback'],
  ['POST /auth/google/renew', 'POST /auth/google/renew'],
  ['GET /auth/providers', 'GET /auth/providers'],
  ['GET /auth/links', 'GET /auth/links'],
  ['POST /auth/google/link', 'POST /auth/:provider/link'],
  ['POST /auth/google/unlink', 'POST /auth/:provider/unlink'],
  ['GET /users/github/octocat', 'GET /users/:provider/:login'],
  ['POST /accounts/provision', 'POST /accounts/provision'],
  ['POST /net-fetch', 'POST /net-fetch'],
  ['POST /net-fetch-stream', 'POST /net-fetch-stream'],
  ['POST /preauth', 'POST /preauth'],
  ['POST /security-events', 'POST /security-events'],
  ['POST /telemetry', 'POST /telemetry'],
  ['GET /telemetry/me', 'GET /telemetry/me'],
  ['DELETE /telemetry/me', 'DELETE /telemetry/me'],
  ['POST /lfs/batch', 'POST /lfs/batch'],
  ['POST /lfs/object', 'POST /lfs/object'],
  ['POST /lfs/upload', 'POST /lfs/upload'],
  ['POST /contribute/pr', 'POST /contribute/pr'],
  ['POST /contribute/commit', 'POST /contribute/commit'],
  ['POST /triggers/ep1/deliveries', 'POST /triggers/:endpointId/deliveries'],
  ['POST /triggers', 'POST /triggers'],
  ['DELETE /triggers/ep1', 'DELETE /triggers/:endpointId'],
  ['POST /triggers/ep1/rotate', 'POST /triggers/:endpointId/rotate'],
  ['POST /evidence/export', 'POST /evidence/export'],
  ['GET /evidence/keys', 'GET /evidence/keys'],
  ['POST /my/triggers', '* /my/*'],
  ['GET /my/triggers', '* /my/*'],
  ['DELETE /my/triggers/t1', '* /my/*'],
  ['POST /my/triggers/t1/rotate', '* /my/*'],
  ['POST /my/triggers/t1/delegation', '* /my/*'],
  ['POST /my/triggers/t1/fire', '* /my/*'],
  ['GET /my/triggers/t1/runs', '* /my/*'],
  ['POST /my/runs/lease', '* /my/*'],
  ['POST /my/runs/r1/complete', '* /my/*'],
];
const find = (request: string) => {
  const [method, path] = request.split(' ') as [string, string];
  return routeOf(method, `/api/v1${path}`)?.id;
};

describe('the routing table', () => {
  it.each(REQUESTS)('has %s', (request, id) => expect(find(request)).toBe(id));

  it('has nothing that the backend doesn’t', () => {
    expect(new Set(REQUESTS.map(([, id]) => id))).toEqual(new Set(ROUTES.map((route) => route.id)));
    expect(new Set(ROUTES.map((route) => route.id)).size).toBe(ROUTES.length);
  });

  it('passes every route on', () => expect(ROUTES.every((route) => route.serve === 'proxy')).toBe(true));

  it('matches as Express does', () => {
    expect(routeOf('POST', '/API/v1/Contribute/COMMIT/')?.id).toBe('POST /contribute/commit');
    expect(routeOf('HEAD', '/api/v1/telemetry/me')?.id).toBe('GET /telemetry/me');
  });

  it.each(['GET /telemetry', 'POST /telemetry/other', 'POST /contribute//commit', 'POST /triggers//deliveries', 'POST /mystery', 'GET /mystery'])('doesn’t find %s', (request) => {
    expect(find(request)).toBeUndefined();
  });

  it('knows only paths below /api/v1', () => expect(routeOf('POST', '/telemetry')).toBeNull());
});
