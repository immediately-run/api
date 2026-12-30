// tenants.ts — what the page shows about the caller's own tenant (TENANCY_SPEC R-TN-10).
import { callerOf } from '../caller';
import type { Env } from '../env';
import { callOps } from '../objects';

export async function display(request: Request, env: Env): Promise<Response> {
  const caller = await callerOf(request, env);
  if (caller instanceof Response) return caller;
  const tenant = await callOps(env, 'readTenant', caller.tenant);
  return tenant ? Response.json(tenant, { headers: { 'Cache-Control': 'no-store' } }) : Response.json({ ok: false, code: 'absent' }, { status: 404 });
}
