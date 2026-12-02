# Soundverse Music API

A self-serve developer API for AI music generation:
- accounts and API keys
- plan limits and metering that hold under concurrency
- async generation jobs on a real model (fal.ai), with a mock for tests
- signed webhooks
- a dashboard, OpenAPI docs and a five-minute quickstart

**New here? Start with the [Quickstart](QUICKSTART.md):** your first song in five minutes, copy-paste, bash or PowerShell.

## The one command

```bash
docker compose up --build            # API, worker, Postgres, Redis, S3 storage
docker compose run --rm test         # the whole test suite, in a container, against the same services
```

The app container applies database migrations on start, and the `worker` container runs generation jobs and sends webhooks. To run more workers, use `docker compose up --scale worker=3`; they share the queue safely.

| What | Where |
| --- | --- |
| Health | http://localhost:3000/health |
| API docs (browsable) | http://localhost:3000/docs |
| OpenAPI spec | http://localhost:3000/openapi.json, also committed as [docs/openapi.json](docs/openapi.json) |
| Dashboard (usage, keys, audit log) | http://localhost:3000/dashboard |
| Storage console (RustFS) | http://localhost:9001 (rustfsadmin / rustfsadmin) |

Real music is off until you add a fal.ai key to `.env` (see [Music models](#music-models)). Until then, live keys use the mock model, and the job's `model` field says so.

## Demo in one command

```bash
npm install                    # once, on your machine
npx tsx examples/demo.ts       # walks through the demo, pausing between parts
```

The script, [examples/demo.ts](examples/demo.ts), runs against the stack from `docker compose up` and shows four things:
1. **Sign-up to first song:** paste the key from the dashboard, then generate, retry with the same Idempotency-Key, poll, and download `song.wav`.
2. **A key revocation:** you revoke a key in the dashboard, and its very next request gets 401.
3. **Scenario 4:** a Starter account fires 20 requests at once; 3 are accepted and 17 get 429.
4. **A webhook:** an SSRF URL is refused, a signed webhook arrives and is verified, and a replay is rejected.

The webhook part needs `WEBHOOK_ALLOW_PRIVATE_URLS=true` in `.env` (local only) so the worker can call your machine. To run one part, pass `song`, `revoke`, `burst` or `webhook`.

## For reviewers: testing the running system

Everything below works against `docker compose up` with no music-provider key. Live keys then use the mock model, and the job's `model` field says so.

**Get an account on any plan, with a live key** (the admin token is the docker-compose default):
```bash
B=http://localhost:3000
curl -s -X POST $B/v1/accounts -H 'content-type: application/json' \
  -d '{"email":"reviewer1@example.com","password":"a-long-password"}'          # -> account.id, a test key
docker compose logs app | grep verify-email                                   # open the newest link: verifies the email
curl -s -X PATCH $B/v1/admin/accounts/<account.id>/plan -H 'x-admin-token: local-dev-admin-token-change-me' \
  -H 'content-type: application/json' -d '{"plan":"starter"}'                 # or "growth"
curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' \
  -d '{"email":"reviewer1@example.com","password":"a-long-password","mode":"live"}'   # -> a live key
```

**Settings in `.env`** (then run `docker compose up -d` again):

| Setting | Default | Why you might change it |
| --- | --- | --- |
| `AUTH_RATE_LIMIT_PER_MINUTE` | 10 | Sign-ups and logins per IP per minute. Raise it to create many test accounts from one machine; otherwise you'll get 429 on sign-up |
| `MOCK_FAILURE_RATE` | 0 | 0 to 1. Set it to 1 to see scenario 7 (retries, then `failed` and a refund) |
| `MOCK_LATENCY_MS` / `PROVIDER_TIMEOUT_MS` | 3000 / 120000 | Set the latency above the timeout to see `provider_timeout` |
| `MAX_ATTEMPTS` | 3 | How many times a job is tried |
| `WEBHOOK_ALLOW_PRIVATE_URLS` | false | Set it to true to receive webhooks on your own machine (`http://host.docker.internal:<port>/...`). Metadata addresses stay blocked |

Rate limits and parallel limits are **per account** (Sandbox: 60 requests an hour, 1 job at a time). A test that fires many requests from one Sandbox account gets 429 quickly, which is correct behaviour. Use a Starter or Growth account for load.

Each scenario's expected behaviour, and the test that proves it, is in [DECISIONS.md](DECISIONS.md#behaviour-for-each-acceptance-scenario).

## Status

What works, what's partial and what's missing, measured against the brief. Each "Works" line has tests. Run them with the command above.

| Brief item | Status | Notes |
| --- | --- | --- |
| **Must 1:** Accounts (sign up, verify email, log in, dashboard) | Works | The verification link goes to the server log, which the brief allows. The dashboard is minimal: usage, keys (list, revoke), audit log |
| **Must 2:** API keys (create once, list, revoke, rotate, test/live, scopes) | Works | Five scopes. Rotation keeps the old key working for a grace period. Keys are created and rotated with the API, not the dashboard |
| **Must 3:** Async generations on a real model, expiring URLs | Works, **partial for the real model** | The fal.ai adapter (Stable Audio 2.5, Eleven Music) is tested against a fake fal server built from fal's docs, but has **not yet run against the real fal API** (no paid key during the build). Live keys use the mock until `FAL_KEY` is set |
| **Must 4:** Limits and metering under concurrency, error body, rate-limit headers, append-only ledger | Works | Scenarios 4, 5, 12, 13 and 14 tested with simultaneous requests. Overage is recorded but not invoiced |
| **Must 5:** Idempotency-Key on POSTs | Works | Every POST that creates or changes something. Sign-up and login excluded (DECISIONS #25) |
| **Must 6:** Signed webhooks with retries | Works | At least once, 12 attempts over about 48 h, SSRF-guarded |
| **Must 7:** OpenAPI spec and quickstart | Works | Spec generated from the code. A test runs the quickstart's bash version; the PowerShell version was run by hand on Windows |
| **Must 8:** Tests, including concurrent ones | Works | 188 tests on real Postgres, Redis and S3 |
| **Should:** Usage view per key and per day | Works | In the dashboard and in `GET /v1/usage` |
| **Should:** Audit log | Works | `GET /v1/audit_events` and the dashboard. Append-only in the database |
| **Should:** Provider failover | Works | Only to models whose license terms cover the job, plus a circuit breaker. Tested with fakes |
| **Should:** Team members with roles | **Missing** | Not built. One owner per account (DECISIONS, "What I chose not to build") |
| **Could:** SDK, Stripe overage, admin view, MCP server | **Missing**, except admin | Plan changes exist as an admin API endpoint, not a UI |
| Deployment | **Missing** | Optional in the brief. Runs locally with Docker |

**The top three problems I know about:**
1. **The real model has never been called.** The fal adapter follows fal's documented queue API and is tested against a fake. Until one paid run, its first real request is the riskiest line in the system.
2. **Rate limiting fails open, and invalid keys aren't rate limited.** If Redis is down there are no request limits. Credits still hold, because they're in Postgres. A flood of bad keys costs one database lookup each.
3. **Webhook delivery can be slowed by slow receivers, and webhook secrets are stored unencrypted.** A few endpoints that hang for 10 seconds each can delay everyone's deliveries, and a database leak would expose the secrets.

More: [SECURITY.md](SECURITY.md) (threat model), [DECISIONS.md](DECISIONS.md) (decisions, assumptions, the behaviour for each scenario), [AI_USAGE.md](AI_USAGE.md) (how AI was used and where it went wrong, plus known gaps).

## Architecture

```
            HTTPS (Bearer key)                          Postgres: the source of truth
client ───────────────────────► API (Fastify)  ──────►  accounts, api_keys, plans
  ▲                              │  auth + scopes       usage_periods + credit_ledger (append-only)
  │                              │  rate limit ──► Redis generations (= the job queue)
  │                              │  limits + charge     webhook_events / deliveries (outbox)
  │                              │  (one transaction)   idempotency_keys, audit_events (append-only)
  │                              ▼
  │                         Worker (same image)  ◄── claims jobs and deliveries: FOR UPDATE SKIP LOCKED + lease
  │                              │
  │                              ├──► music provider: fal.ai (Stable Audio 2.5 → Eleven Music) or mock
  │                              ├──► S3 storage (RustFS / MinIO): audio, presigned URLs that expire
  └────── signed webhook ◄───────┘    (SSRF guard on every connection)
```

- **Auth** (`src/auth`, `src/keys`): hashed API keys with scopes and test/live modes. Every route declares the scope it needs.
- **Metering** (`src/billing`): plans live in the database. A charge is one conditional update on the account's monthly row plus a ledger row, in the same transaction that creates the job, with the account row locked.
- **Jobs** (`src/jobs`): the `generations` table is the queue. Workers lease jobs, and fenced writes stop a late worker from overwriting a canceled or re-leased job.
- **Providers** (`src/providers`): one interface, `generate()`. Each model declares its licenses, max duration and vocals. A new model is one file plus a line in `services.ts`.
- **Webhooks** (`src/webhooks`): an outbox written in the job's final transaction, sent by the worker with retries and signatures.

## Run the API on your machine (faster for development)

```bash
npm install
cp .env.example .env
docker compose up -d postgres redis rustfs   # just the dependencies
npm run db:migrate                          # create tables
npm run dev                                 # API on http://localhost:3000, restarts on save
```

## Try the API

```bash
# 1. Sign up. The response contains your first API key (sk_test_...). It is shown only once.
curl -X POST http://localhost:3000/v1/accounts \
  -H "content-type: application/json" \
  -d '{"email":"you@example.com","password":"a-long-password"}'

# 2. Use the key
curl http://localhost:3000/v1/me -H "authorization: Bearer sk_test_..."

# 3. Create a narrower key, list keys, revoke one
curl -X POST http://localhost:3000/v1/keys -H "authorization: Bearer sk_test_..." \
  -H "content-type: application/json" -d '{"name":"CI","scopes":["generations:write"]}'
curl http://localhost:3000/v1/keys -H "authorization: Bearer sk_test_..."
curl -X DELETE http://localhost:3000/v1/keys/<key id> -H "authorization: Bearer sk_test_..."

# 4. Verify your email: the link is printed in the server log
#    (docker compose logs app | grep verify-email), then open it in a browser.

# 5. Get a live key (needs a paid plan and a verified email, plus your password)
curl -X POST http://localhost:3000/v1/auth/login -H "content-type: application/json" \
  -d '{"email":"you@example.com","password":"a-long-password","mode":"live"}'

# 6. Rotate a key: you get a new one, and the old one keeps working for 24 hours
curl -X POST http://localhost:3000/v1/keys/<key id>/rotate -H "authorization: Bearer sk_test_..."
```

### Accounts

- Sign-up (`POST /v1/accounts`) returns the account and a first test key with every scope, so you can call the API straight away.
- **Email verification:** a one-time link (valid 24 hours) is "emailed" by printing it to the server log, as the brief allows. Open it, or `GET /v1/auth/verify-email?token=...`. **Test keys work without verifying. Live keys need a verified email.** `POST /v1/auth/resend-verification {"email": ...}` sends a new link, and always answers the same, so it can't reveal which emails are registered.
- `GET /v1/me` shows the account (including `email_verified` and `plan`) and the key in use.

### API keys

- Keys look like `sk_test_...` or `sk_live_...`. Only a SHA-256 hash is stored; the full key is returned once, at creation.
- Send keys as `Authorization: Bearer <key>`.
- Scopes: `generations:write`, `generations:read`, `usage:read`, `webhooks:manage`, `keys:manage`.
- A key can only create keys with scopes it already has. A test key cannot create a live key; the first live key comes from logging in with your password.
- Revoked keys stop working immediately.
- **Rotation (scenario 3):** `POST /v1/keys/{id}/rotate` returns `new_key` (the secret, shown once) and `old_key`. The old key keeps working until `old_key.expires_at`, which is 24 hours by default; set it with `{"expires_in_seconds": N}`, up to 7 days. Deploy the new key in that window and no request ever fails. `{"expires_in_seconds": 0}` stops the old key at once, for a leaked key. A key can be rotated once (a second try is `409 key_already_rotated`); after that, rotate the new key.
- **Audit log:** `GET /v1/audit_events` (scope `keys:manage`) lists who created, rotated or revoked which key, and also logins, email verification, plan changes and webhook endpoint changes. Each entry has the acting key, IP and request id, newest first, paginated with `?cursor=`. Postgres rejects any UPDATE, DELETE or TRUNCATE on it.

### Idempotency

Every authenticated `POST` accepts an `Idempotency-Key` header: `/v1/generations`, `/v1/generations/{id}/cancel`, `/v1/keys`, `/v1/keys/{id}/rotate` and `/v1/webhook_endpoints`.
- A retry with the same key returns the first response, with `Idempotent-Replayed: true`, and does nothing again. That holds even when the retry arrives while the first request is still running.
- The same key with a different method, path or body gets `422 idempotency_key_reused`.
- Keys are remembered for 24 hours.
- If the first request failed, nothing was saved, and a retry runs normally.
- **Secrets are never stored, not even for this.** A replayed key creation or rotation returns the key's id with `"key": null`, and a replayed webhook endpoint has `"secret": null`. If you lost the secret, revoke that key and create another.
- Sign-up and login don't take the header. A repeated sign-up gets `409 email_taken`, and a repeated login just creates another key.

### Plans, allowance and rate limits

Plans live in the `plans` table (seeded by migration `0003`), so plans and an account's plan can change without a deploy.

| Limit | Sandbox | Starter | Growth |
| --- | --- | --- | --- |
| Monthly allowance (credits) | 0, test keys only | 200 | 2,000 |
| Parallel generations | 1 | 3 | 10 |
| Requests per hour | 60 | 300 | 2,000 |
| Requests per day | 500 | 3,000 | 30,000 |
| Licenses | royalty_free | royalty_free, sync | royalty_free, sync, full_ownership |
| Beyond allowance | n/a | hard stop (402) | allowed, recorded as overage |

- Cost per generation: royalty_free 1, sync 6, full_ownership 14, multiplied by each started 60 seconds of audio.
- The allowance is per calendar month (UTC), resets on the 1st, and does not roll over. Test keys never use allowance.
- New accounts start on Sandbox. To change a plan: `PATCH /v1/admin/accounts/{id}/plan` with header `x-admin-token: $ADMIN_TOKEN` and body `{"plan":"starter"}`.
- `GET /v1/usage` returns the plan, the period, allowance used and remaining, overage, and usage per day and per key. `GET /v1/usage/ledger` lists every charge and refund, newest first.
- Every charge is one conditional `UPDATE` on the account's monthly usage row plus an append-only ledger row, in one transaction, so concurrent requests can't overspend. Postgres rejects any UPDATE, DELETE or TRUNCATE on `credit_ledger`.
- Rate limits are per account (all keys share them), hourly and daily, counted in Redis. Responses carry `X-RateLimit-Limit-Hour`, `X-RateLimit-Remaining-Hour`, `X-RateLimit-Limit-Day`, `X-RateLimit-Remaining-Day`, plus `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` for the tightest window, and `Retry-After` on 429. Sign-up and login are limited per IP (`AUTH_RATE_LIMIT_PER_MINUTE`, default 10).
- If Redis is down, requests are allowed without rate limiting, and `/health` reports `"status": "degraded"`.

### Generations

```bash
curl -X POST http://localhost:3000/v1/generations \
  -H "authorization: Bearer sk_test_..." -H "content-type: application/json" \
  -H "idempotency-key: my-retry-key-1" \
  -d '{"prompt":"uplifting acoustic pop for a travel vlog","duration_sec":30,"license":"royalty_free"}'
# 202 {"id":"gen_...","status":"queued",...}

curl http://localhost:3000/v1/generations/gen_... -H "authorization: Bearer sk_test_..."
# when done: "status":"succeeded","output":{"audio_url":"http://localhost:9000/...","expires_at":"...","format":"wav"}
```

- `POST /v1/generations` returns `202` at once, `GET /v1/generations/{id}` gets status and result, `GET /v1/generations?status=&limit=&cursor=` lists jobs, and `POST /v1/generations/{id}/cancel` cancels.
- States: `queued → running → succeeded | failed | canceled`.
- **Parallel limit:** a request beyond the plan's parallel generations gets `429 rate_limit_error / parallel_limit_reached`. It is rejected, not queued.
- **Credits** are charged when the job is created, and refunded automatically if it fails or is canceled.
- **Idempotency-Key:** a retry with the same key and body returns the original response, and never creates or bills a second job. See [Idempotency](#idempotency).
- **Worker:** a separate process (`node dist/worker.js`, the `worker` service in compose). The `generations` table is the queue. Workers claim jobs with `FOR UPDATE SKIP LOCKED` and hold a lease, so jobs survive worker restarts and several workers can run at once.
- **Models:** test keys always use the mock (configurable `MOCK_LATENCY_MS`, `MOCK_FAILURE_RATE`), never a paid model. Live keys use the models in `LIVE_PROVIDERS`; see [Music models](#music-models).

### Music models

Live keys call real models through [fal.ai](https://fal.ai) (one API key, several models):

| `LIVE_PROVIDERS` name | Model | Cost on fal | Longest | Vocals | Licenses we sell on it |
| --- | --- | --- | --- | --- | --- |
| `fal-stable-audio` | Stable Audio 2.5 (`fal-ai/stable-audio-25/text-to-audio`) | $0.20 per song | 190 s | no | royalty_free, sync, full_ownership |
| `fal-eleven-music` | Eleven Music (`fal-ai/elevenlabs/music`) | $0.80 per started minute | 300 s (our API max) | yes | royalty_free only |
| `mock` (default) | `soundverse/mock-sine-1` | free | 300 s | yes | all (it's ours) |

- **To turn on real models**, put these in `.env` (never in a committed file), then run `docker compose up -d`:
  ```
  LIVE_PROVIDERS=fal-stable-audio,fal-eleven-music
  FAL_KEY=<your key from https://fal.ai/dashboard/keys>
  ```
  The app refuses to start if a fal model is listed without `FAL_KEY`.
- **Which licenses a model can back comes from that model's own terms** (DECISIONS #27). Eleven Music's terms exclude film, TV and radio below Enterprise, so it never makes a `sync` or `full_ownership` song.
- **Failover:** models are tried in the order listed. If one errors or times out, the next one that can legally make the same job is tried in the same attempt. A model that fails 3 times in a row moves to the back of the line for 60 s. The job's `model` field always says which model made the audio. A job that only one model can make doesn't fail over; it retries that model (DECISIONS #28).
- **Asking for something no model can make** (for example a sync song with vocals) gets `422 no_model_for_request` before any credits are charged.
- **Spend guard:** `FAL_MAX_DURATION_SEC` (default 60) refuses longer live songs with a 422, to keep a demo under the brief's USD 10. Sixty seconds costs $0.20 on Stable Audio and $0.80 on Eleven Music.
- **Audio** is stored in S3-compatible storage. `audio_url` is a signed URL that expires after `AUDIO_URL_TTL_SECONDS` (default 1 hour), and is re-signed on every read.

### Webhooks

Register a URL and get told when a job finishes, instead of polling.

```bash
curl -X POST http://localhost:3000/v1/webhook_endpoints \
  -H "authorization: Bearer sk_test_..." -H "content-type: application/json" \
  -d '{"url":"https://example.com/webhooks"}'
# 201 {"id":"we_...","url":"...","mode":"test","events":[...],"secret":"whsec_..."}   <- secret shown once
```

- `POST`, `GET` and `DELETE /v1/webhook_endpoints` (scope `webhooks:manage`), plus `GET /v1/webhook_endpoints/{id}/deliveries` to see each attempt and its error. At most 10 endpoints per account.
- **Events:** `generation.succeeded`, `generation.failed` and `generation.canceled`. Pick some with `"events": [...]`, or get all three by default. Test jobs go to endpoints made with a test key, and live jobs to ones made with a live key.
- **Body:** `{"id":"evt_...","object":"event","type":"generation.succeeded","created_at":"...","data":{"object":{ ...the generation... }}}`. The event `id` is the same on every retry, so use it to ignore duplicates.
- **Signature:** the `Soundverse-Signature: t=<unix seconds>,v1=<hex>` header, where `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. Reject signatures that don't match, or whose `t` is more than 5 minutes old. `verifySignature()` in `src/webhooks/signature.ts` does both.
- **Retries:** any answer other than 2xx, or no answer within 10 s, is retried after 30 s, 1 m, 2 m, 5 m, 10 m, 30 m, 1 h, 3 h, 6 h, 12 h and 24 h. That's 12 attempts over about two days, and then the delivery is marked `failed`. Redirects are not followed.
- **Allowed URLs:** `http(s)` URLs on the public internet only. Loopback, private networks and cloud metadata addresses (`169.254.169.254`) get `422 webhook_url_forbidden`. They're checked when the endpoint is registered, and again on the exact address used for each delivery.

**Try it locally:** add `WEBHOOK_ALLOW_PRIVATE_URLS=true` to `.env` and restart with `docker compose up -d`. Register `http://host.docker.internal:4242/webhooks`, then run the receiver with the secret:

```bash
WEBHOOK_SECRET=whsec_... npx tsx examples/webhook-receiver.ts
# PowerShell: $env:WEBHOOK_SECRET="whsec_..."; npx tsx examples/webhook-receiver.ts
# VERIFIED generation.succeeded evt_...: gen_... is succeeded
```

### Errors

Every error has one shape, and its `request_id` matches the `x-request-id` response header:

```json
{ "error": { "type": "rate_limit_error", "code": "hourly_rate_limit_exceeded", "message": "...", "request_id": "req_..." } }
```

Types: `invalid_request_error` (400/404/409), `authentication_error` (401), `billing_error` (402), `permission_error` (403), `rate_limit_error` (429), `api_error` (500).

### Dashboard

Open http://localhost:3000/dashboard. You can **create an account there** (it shows your first test key once, then logs you in), or log in with an existing email and password. It shows:

- **Usage this month:** credits used and remaining, per day and per API key, and the latest ledger entries. It reads the same append-only ledger as `GET /v1/usage`.
- **API keys:** name, prefix, mode, scopes, created, last used and status. You can revoke a key (two clicks). The full secret is never shown: it only exists in the response that created the key.
- **Audit log:** who created, rotated or revoked which key, and when.

Logging in gives the page a short-lived session token (8 hours). It can read and revoke, but it can't start generations or create useful keys, it doesn't count against your plan's rate limit, and logging out ends it at once. See DECISIONS.md #29.

## Tests

Tests run against real Postgres (in a separate `soundverse_test` database that is created automatically), Redis and S3 storage (RustFS, bucket `audio-test`):

```bash
docker compose run --rm test                  # everything in containers, nothing to install

# or, on your machine (faster while developing):
docker compose up -d postgres redis rustfs
npm test
```

Where to find each acceptance scenario's test: [DECISIONS.md, "Behaviour for each acceptance scenario"](DECISIONS.md#behaviour-for-each-acceptance-scenario).

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the API with auto-reload |
| `npm test` | Run the Vitest test suite |
| `npm run typecheck` | Check TypeScript types |
| `npm run db:generate` | Write a new SQL migration after editing `src/db/schema.ts` |
| `npm run db:migrate` | Apply pending migrations |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run openapi` | Write the OpenAPI spec to `docs/openapi.json` (a test fails if it's out of date) |

## Layout

```
src/
  server.ts        starts the HTTP server
  app.ts           builds the Fastify app (used by server and tests)
  config.ts        reads and validates environment variables
  routes/health.ts GET /health
  db/              Drizzle schema, connection, migration runner
  lib/errors.ts    one error format for the whole API
  auth/            sign-up, login, email verification, password hashing, API key check (requireAuth)
  keys/            key generation, scopes, key management routes
  billing/         plans, pricing, monthly allowance, ledger, usage routes
  admin/           plan changes (operator only)
  lib/rate-limit.ts, lib/redis.ts   Redis rate limiting
  jobs/            generations API, service, worker (Postgres queue with leases)
  providers/       model interface, which model may make which job, failover order, mock, fal.ai adapter
  storage/         S3 storage and signed URLs
  worker.ts        worker process entry point (jobs + webhook sender)
  lib/loops.ts     the polling loop both workers use
  webhooks/        endpoints API, SSRF guard (url-guard.ts), signing, outbox + sender
  audit/           audit log: recordAudit() and GET /v1/audit_events
  lib/idempotency.ts  Idempotency-Key handling shared by every POST
  lib/housekeeping.ts hourly clean-up of expired idempotency keys and tokens
  dashboard/       dashboard login/logout and serving the page
  docs/            OpenAPI spec setup (/openapi.json, /docs) and export
dashboard/         the dashboard page: index.html, app.js, style.css (no build step)
docs/openapi.json  the OpenAPI spec, generated by `npm run openapi`
drizzle/           generated SQL migrations
examples/          demo.ts: the video demo in one command; webhook-receiver.ts: verifies signatures, ignores duplicates
scripts/           export-openapi.ts
QUICKSTART.md      first song in five minutes (a test runs its bash version)
test/              Vitest tests
```
