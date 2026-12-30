// analytics.ts — the numbers of every Worker on the account, from Cloudflare's GraphQL API.
import type { Numbers } from './rules';

const LIMIT = 1000;
const QUERY = `query ($account: string!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: ${LIMIT}, filter: { datetime_geq: $from, datetime_lt: $to }) {
        dimensions { scriptName }
        sum { requests errors }
        quantiles { wallTimeP99 }
      }
    }
  }
}`;

interface Row {
  dimensions: { scriptName: string };
  sum: { requests: number; errors: number };
  quantiles: { wallTimeP99: number };
}
interface Reply {
  data?: { viewer?: { accounts?: { workersInvocationsAdaptive?: Row[] }[] } };
  errors?: unknown[] | null;
}

/** Throws when the answer isn't complete: a gap must not look like a quiet five minutes. */
export async function readNumbers(account: string, token: string, from: Date, to: Date): Promise<Numbers[]> {
  const answer = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { account, from: from.toISOString(), to: to.toISOString() } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!answer.ok) throw new Error(`the analytics API answered ${answer.status}`);
  const { data, errors } = (await answer.json()) as Reply;
  const rows = data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (errors?.length || !rows || rows.length >= LIMIT) throw new Error('the analytics API gave no complete answer');
  return rows.map(({ dimensions, sum, quantiles }) => {
    // Cloudflare counts wall time in microseconds.
    const numbers = { script: dimensions.scriptName, requests: sum.requests, errors: sum.errors, p99Ms: quantiles.wallTimeP99 / 1000 };
    if (![numbers.requests, numbers.errors, numbers.p99Ms].every(Number.isFinite)) throw new Error('the analytics API left a number out');
    return numbers;
  });
}
