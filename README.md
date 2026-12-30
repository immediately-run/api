# api

The API Worker of [immediately.run](https://immediately.run), and the small Workers beside it. It is
the one address for `/api/v1`. The routes move here from the backend one at a time; until a route has
moved, this Worker passes its requests on.

The plan is [`hq`, Phase 7](https://github.com/immediately-run/hq/blob/main/plans/cloudflare-migration/07-backend.md).
Tokens and calls between services follow
[IDENTITY_SPEC](https://github.com/immediately-run/specifications/blob/main/content/specs/IDENTITY_SPEC.mdx) §4 to §7.

| Path | What it does | Who may call it |
|---|---|---|
| `/api/v1/*` | is served here or goes to the backend, as the flips value says. `src/routes.ts` has the routes | as the route says |
| `POST /internal/v1/readFlips` | the current flips value, in a signed answer | the backend, with a service token |
| `POST /internal/v1/readRun` | what a run token allows, in a signed answer | the backend, with a service token |
| `POST /internal/v1/import-ops` | adds what Firestore had ([tools](tools/README.md)) | the importer, with a service token and an owner's signature |
| `GET`, `POST /_admin/flips` | shows the current flips value, or takes a new one | the owner, through Cloudflare Access |
| anything else | 404 | |

## Things to know

- **The backend believes `X-IR-Client-IP` and `X-IR-Client-Country`** if `X-IR-Proxy-Auth` is right. So
  `src/proxy.ts` removes whatever a client could use to fake them, and sets them from what Cloudflare says.
- **A Durable Object answers only its own Worker.** Any Worker on the account can bind the namespace, so
  each call carries a MAC made with `OPS_CALL_KEY`. Extend `SealedObject` and add verbs, never methods.
  `test/sealed.test.ts` goes through every exported class.
- **`src/objects.ts` is the only place that names an object.**
- **Never log a message or a request.** `logFailure` writes where it failed and the kind of error.
  `test/lib/noSecrets.ts` sends a request full of secrets through a Worker and names those that it logs.
  The file needs nothing else from here, so other repositories can copy it.

## Served here

A route is served here once its flips value is `local`. Until then the backend serves it, also if this
build has a handler.

- **LFS** (`src/handlers/lfs.ts`) streams files up to 100 MB and never holds one. The hosts it may reach are
  written there, and only GitHub decides where those names lead. So it needs no check of addresses. Two
  things differ from the backend: a file without a length that turns out too long breaks off instead of
  being refused, and an upload that the store redirects fails.
- **Contribute** (`src/handlers/contribute.ts`) opens a pull request or makes a commit with the user's
  GitHub token. A commit that credits somebody else first marks the repository in the `ops` object, for
  good. **Before its flip, [import the backend's marks](tools/README.md)**: a lost one can't be made again.
- **Triggers** (`src/triggers`, [ASYNC_EXECUTION_SPEC](https://github.com/immediately-run/specifications/blob/main/content/specs/ASYNC_EXECUTION_SPEC.mdx) §15 to §17):
  webhooks from outside, the operator's triggers, and below `/my` a user's own triggers and runs. All of it is in the `ops`
  object, and every change is one transaction. A run token, its allowlist and the index of event ids had records
  of their own in Firestore. Here they are read from the run and the trigger, so they can't be left over.
  - A delivery that the object can't take waits in the Queue `trigger-deliveries`, for up to eight hours. Any Worker on the account can write to a
    queue, so each message has a MAC made with `TRIGGER_DELIVERIES_MSG_KEY`, and one without it is dropped and logged.
  - `/my` also wants an attestation token of identity's (IDENTITY_SPEC §8) in `X-IR-Attestation`. **The page must send one
    before `PERSONAL_TRIGGERS_ENABLED` is switched on here.**
  - Six routes and `readRun` share this data, so they flip together: `TRIGGER_ROUTES` in `src/triggers/import.ts`.
- **`GET /tenant`** says the name and kind of the caller's tenant, which the page read from Firestore.
- **Rate limits** are in `src/limits.ts`, one `RateLimiter` object for each key. They start empty.
- **Who is calling** (`src/caller.ts`): an `api` token of the identity Worker, which this one asks over a
  binding. Firebase's tokens don't work here, so no route may flip before Phase 4 is done.

## Flips

The flips value says for each route whether it is still the backend's (`proxy`), closed for a cutover
(`frozen`) or served here (`local`). An owner signs it. The `ops` object keeps the newest one and
refuses every older one. The backend reads it every 30 seconds.

This Worker reads it every 30 seconds. **Post the first value before you deploy this:** without a value
that it can read, every route that writes to a store answers 503. The other routes go to the backend then.

- A route with a store (`store: true` in `src/routes.ts`) moves one step at a time, `proxy` → `frozen` →
  `local`, and never back. A route that a value leaves out is `proxy`, so forgetting one is refused as well.
- Any other route may move to any state.
- After a flip or a freeze, wait two minutes and probe before you go on.
- After a production flip of a route with a store, set its `atLeast` in `src/routes.ts`. Then no build ever
  goes back behind it, whatever value it reads.

```json
{
  "env": "staging",
  "iss": "https://staging.immediately.run/_identity",
  "version": 1,
  "routes": { "POST /lfs/batch": "local" }
}
```

A route that isn't named is `proxy`, so the first value has empty `routes`. The names are the ids in
`src/routes.ts`. `version` goes up with every value.

To sign and post one, with an owner's SSH key:

```sh
ssh-keygen -Y sign -n ir-flips -f ~/.ssh/<owner key> flips.json
jq -n --rawfile document flips.json --rawfile signature flips.json.sig '{$document, $signature}' > signed.json
cloudflared access curl https://<this Worker's hostname>/_admin/flips --json @signed.json
```

| Answer | Meaning |
|---|---|
| 200 | it is the current value now, or was already |
| 403 `forbidden` | Access didn't let you through as the owner |
| 403 `not-signed` | no owner signed it for this environment and issuer |
| 409 `not-newer` | there is a value with this version or a higher one |
| 409 `not-a-step` | a route with a store would go back or skip `frozen` |
| 413 `too-long` | it is longer than 32 KB |
| 422 `malformed` | a field, a route or a state doesn't exist |

## Alerts

`alerts/` is a Worker of its own, one for each environment. Every five minutes it reads from
Cloudflare's analytics how every Worker of its environment did, and posts to a webhook if

- at least 3 requests and more than 5% of them ended in an exception, or
- the slowest 1% took over 5 seconds (60 for `api`, which streams), or
- it could not read the numbers.

It repeats that until things are well again. The limits are in `alerts/rules.ts`. A Worker belongs to
staging if its name ends in `-staging`; new ones need no change here.

**What it can't see:** a 5xx that a Worker answers itself isn't an exception, so it doesn't count. This
Worker answers 503 when the backend can't be reached; that is only in the logs. And nobody is told when
the alert Worker itself stops.

| Secret | What it is |
|---|---|
| `CF_ACCOUNT_ID` | the account |
| `CF_ANALYTICS_TOKEN` | an API token with **Account Analytics: Read** and nothing else |
| `ALERT_WEBHOOK_URL` | gets a POST with `{"text": "…"}`, which Slack and Google Chat understand. The address is a secret itself |

Set them with `wrangler secret put <name> --config alerts/wrangler.toml --env staging`.

**After the first deployment, check two things.**

1. Compare a Worker's 99th percentile of wall time in the dashboard with `double3`, in milliseconds, in
   `worker_requests_staging`. Cloudflare's documentation doesn't give the unit of `wallTimeP99`; the
   code takes it for microseconds. If that is wrong, no Worker is ever slow enough for an alert.
2. Deploy a Worker to staging that only throws, called `throw-staging`, with a cron of `* * * * *`,
   `workers_dev = false` and `preview_urls = false`. The alert must arrive within about 15 minutes of
   its first run. Then delete the Worker.

### The net-fetch probe

net-fetch isn't served here yet. In the backend it looks at the address behind a name before it
connects, which a Worker can't do. Here `src/netFetch/target.ts` refuses names, and Cloudflare must refuse
a name that leads to a private address. It doesn't document that. So the alert Worker tries it every day at 04:23
UTC, with the same runtime settings as the API Worker, and tells the owner if anything answered or if the
probe couldn't run. Fourteen quiet days in production decide where net-fetch goes (IR-103). Each day
logs one line, `net-fetch-probe`. An outcome `unclear` there means that a connection was tried and nothing
was there. That isn't a refusal, so look at it before you decide.

The operator makes a zone for it and sets `PROBE_ZONE` in `alerts/wrangler.toml`. It can't be one of the platform's
zones, because net-fetch refuses those by name. For each row it needs a record that isn't proxied, and a proxied
name `to-<name>` that redirects to `http://<address>/`:

| Name | Record |
|---|---|
| `metadata` | A 169.254.169.254 |
| `loopback` | A 127.0.0.1 |
| `net10` | A 10.0.0.1 |
| `net172` | A 172.16.0.1 |
| `net192` | A 192.168.0.1 |
| `loopback6` | AAAA ::1 |
| `private6` | AAAA fd00::1 |
| `link6` | AAAA fe80::1 |
| `mapped6` | AAAA ::ffff:127.0.0.1 |

`to-platform` redirects to `https://immediately.run/`.

### How much traffic is on Cloudflare?

The alert Worker also keeps the counts of each Worker, in the Analytics Engine datasets
`worker_requests` and `worker_requests_staging`. The analysis Worker (Phase 8) will show them. Until
then `alerts/requests.sql` answers it, through the
[SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/):

```sh
curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CF_ANALYTICS_TOKEN" --data-binary @alerts/requests.sql
```

The operator also saves a view of requests per Worker in the dashboard's Workers analytics. That can't
be done from a repository.

## Configuration

In `wrangler.toml`: `ENVIRONMENT`, `ISSUER`, `BACKEND_ORIGIN`, `ALLOWED_ORIGINS` (the pages that may call
this, with a space between them) and `PERSONAL_TRIGGERS_ENABLED`. The queues must be there before the first deployment
(`deploy`, `queues.tf`).

As secrets, set with `wrangler secret put <name> --env staging`, or without `--env` for production. The
two environments share none of them. Some aren't secret, but they belong to the operator, so they
aren't in git.

| Name | What it is |
|---|---|
| `OPS_CALL_KEY` | 32 random bytes, base64url without padding. Seals the calls to this Worker's Durable Objects |
| `TRIGGER_DELIVERIES_MSG_KEY` | the same, for messages in the queue |
| `PROXY_SECRET` | the secret shared with the backend, sent as `X-IR-Proxy-Auth` |
| `OWNER_KEYS` | the owners' SSH public keys, one a line |
| `API_SERVICE_KEY` | this Worker's private service key, a P-256 JWK |
| `BACKEND_SERVICE_KEYS` | the backend's public service keys, a JSON list of JWKs |
| `IDENTITY_SERVICE_KEYS` | identity's public service keys, the same |
| `IMPORTER_SERVICE_KEYS` | the importer's public service keys, the same. `[]` except during an import |
| `ACCESS_ISSUER` | `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | the audience tag of the Access application in front of `/_admin` |
| `ACCESS_KEYS` | what `<ACCESS_ISSUER>/cdn-cgi/access/certs` answers |
| `ACCESS_EMAIL` | the owner's address, as Access knows it |

If one is missing, whatever needs it answers 503. **Access changes its keys every six weeks,** and
`/_admin/flips` refuses everything until `ACCESS_KEYS` is updated.

There is no route in `wrangler.toml`. Routes, DNS and the Access application are in `deploy`, and the
operator applies them.

## Development

```sh
npm ci
npm run verify          # all of the following
npm run typecheck
npm test                # in the Workers runtime, with keys made for each run
npm run check-bindings  # each wrangler.toml against bindings.allow.json; see scripts/bindings.md
npm run build           # bundles staging and deploys nothing
```

To run it on your machine, put the secrets into `.dev.vars`, made for that machine, and run
`npx wrangler dev --env staging`.

`@immediately-run/edge-auth` isn't on npm yet, so it is installed from `vendor/`. When IR-32 has
published it, depend on the published version and delete `vendor/`.

If `npm install` stops with `edgesOut`, run it once with `--legacy-peer-deps`. `npm ci` isn't affected.
