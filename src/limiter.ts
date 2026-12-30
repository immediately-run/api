// limiter.ts — the rate limits: one object for each thing that is counted (plan 07 §2). It starts
// empty at the cutover and forgets itself when its window is over, so nothing has to sweep.
import { SealedObject } from './sealed';

export interface Limit {
  windowMs: number;
  max: number;
}
export type Admission = { allowed: true } | { allowed: false; retryAfter: number };

export class RateLimiter extends SealedObject {
  readonly className = 'RateLimiter';

  readonly verbs = {
    /** Count one request. A window begins with its first request, and a refused one isn't counted. */
    take: async ({ windowMs, max }: Limit): Promise<Admission> => {
      const now = Date.now();
      const { storage } = this.ctx;
      const window = await storage.get<{ endsAt: number; used: number }>('window');
      if (!window || now >= window.endsAt) {
        await Promise.all([storage.put('window', { endsAt: now + windowMs, used: 1 }), storage.setAlarm(now + windowMs)]);
        return { allowed: true };
      }
      if (window.used >= max) return { allowed: false, retryAfter: Math.max(1, Math.ceil((window.endsAt - now) / 1000)) };
      await storage.put('window', { ...window, used: window.used + 1 });
      return { allowed: true };
    },
  };

  /** Only the runtime calls this. */
  override async alarm(): Promise<void> {
    const window = await this.ctx.storage.get<{ endsAt: number }>('window');
    // A new window may have begun since this alarm was due.
    if (window && Date.now() < window.endsAt) await this.ctx.storage.setAlarm(window.endsAt);
    else await this.ctx.storage.deleteAll();
  }
}
