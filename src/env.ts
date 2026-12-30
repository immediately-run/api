// env.ts — the Worker's configuration. The README says what each value is.
import type { IdentityBinding } from './caller';
import type { RateLimiter } from './limiter';
import type { Ops } from './ops';

export interface Env {
  OPS: DurableObjectNamespace<Ops>;
  LIMITER: DurableObjectNamespace<RateLimiter>;
  IDENTITY: IdentityBinding;
  DELIVERIES: Queue<unknown>;
  // wrangler.toml
  ENVIRONMENT: string;
  ISSUER: string;
  BACKEND_ORIGIN: string;
  ALLOWED_ORIGINS: string;
  PERSONAL_TRIGGERS_ENABLED: string;
  // secrets
  OPS_CALL_KEY: string;
  TRIGGER_DELIVERIES_MSG_KEY: string;
  PROXY_SECRET: string;
  OWNER_KEYS: string;
  API_SERVICE_KEY: string;
  BACKEND_SERVICE_KEYS: string;
  IDENTITY_SERVICE_KEYS: string;
  IMPORTER_SERVICE_KEYS: string;
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
  ACCESS_KEYS: string;
  ACCESS_EMAIL: string;
}

/**
 * A value that must be set. A check against a missing value could pass by accident (jose skips an
 * audience that is undefined), so a missing one is an outage.
 */
export function need<E extends object>(env: E, name: keyof E & string): string {
  const value: unknown = env[name];
  if (typeof value !== 'string' || value === '') throw new Error(`${name} is not set`);
  return value;
}

/** A switch in wrangler.toml. Anything but `1` or `true` is off. */
export const isTrue = (value: string | undefined): boolean => value === '1' || value === 'true';
