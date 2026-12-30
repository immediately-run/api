// worker.ts — every five minutes: read how the Workers did, keep the counts, and tell the owner when
// something is wrong. Once a day also: whether net-fetch could be made to reach what it must not.
// It remembers nothing, so it repeats itself until things are well again.
import { need } from '../src/env';
import { logFailure } from '../src/log';
import { readNumbers } from './analytics';
import { probeReport } from './probe';
import { breaches, type Numbers } from './rules';

export interface AlertsEnv {
  REQUESTS: AnalyticsEngineDataset;
  ENVIRONMENT: string;
  /** The zone with the probe's names (README). Not one of ours: net-fetch refuses those. */
  PROBE_ZONE: string;
  // secrets
  CF_ACCOUNT_ID: string;
  CF_ANALYTICS_TOKEN: string;
  ALERT_WEBHOOK_URL: string;
}

/** As in wrangler.toml. */
export const PROBE_CRON = '23 4 * * *';
const WINDOW_MS = 5 * 60_000;

export default {
  async scheduled({ scheduledTime, cron }, env) {
    if (cron === PROBE_CRON) {
      const found = await probeReport(env.PROBE_ZONE);
      if (found.length > 0) await notify(env, found);
      return;
    }
    // The window before the last one: the newest numbers aren't all in yet.
    const to = Math.floor(scheduledTime / WINDOW_MS) * WINDOW_MS - WINDOW_MS;
    const from = to - WINDOW_MS;
    let numbers: Numbers[];
    try {
      numbers = await readNumbers(need(env, 'CF_ACCOUNT_ID'), need(env, 'CF_ANALYTICS_TOKEN'), new Date(from), new Date(to));
    } catch (error) {
      logFailure('analytics', error);
      return notify(env, ['I could not read how the Workers are doing, so I would miss an outage.']);
    }
    // One account holds both environments. Names tell them apart, so a new Worker is watched from its first request.
    const ours = numbers.filter(({ script }) => script.endsWith('-staging') === (env.ENVIRONMENT === 'staging'));
    for (const { script, requests, errors, p99Ms } of ours) env.REQUESTS.writeDataPoint({ indexes: [script], blobs: [script], doubles: [requests, errors, p99Ms, from] });
    const found = ours.flatMap(breaches);
    if (found.length > 0) await notify(env, found);
  },
} satisfies ExportedHandler<AlertsEnv>;

async function notify(env: AlertsEnv, lines: string[]): Promise<void> {
  try {
    const answer = await fetch(need(env, 'ALERT_WEBHOOK_URL'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: [`immediately.run ${env.ENVIRONMENT}`, ...lines].join('\n') }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!answer.ok) throw new Error(`the webhook answered ${answer.status}`);
  } catch (error) {
    // Its address is a secret, and an error of `fetch` may quote it.
    logFailure('notify', error);
    throw new Error('the notification was not sent');
  }
}
