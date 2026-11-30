# Soundverse Music API

Self-serve developer API for AI music generation. Work in progress: this is the foundation (part 1).

## Stack

TypeScript, Fastify, Postgres (Drizzle ORM), Redis, RustFS (S3-compatible storage, drop-in for MinIO), Vitest, Docker Compose.

## Run everything with Docker

```bash
docker compose up --build
curl http://localhost:3000/health
# {"status":"ok","db":"ok"}
```

The app container applies database migrations on start, and the `worker` container runs generation jobs. The storage console (RustFS) is at http://localhost:9001 (rustfsadmin / rustfsadmin).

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
- **Providers:** test keys always use the mock provider (configurable `MOCK_LATENCY_MS`, `MOCK_FAILURE_RATE`). Live keys use `LIVE_PROVIDER`, which is currently only `mock`. A real model is coming; see the status table.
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

## Tests

Tests run against real Postgres (in a separate `soundverse_test` database that is created automatically), Redis and S3 storage (RustFS, bucket `audio-test`):

```bash
docker compose up -d postgres redis rustfs
npm test
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the API with auto-reload |
| `npm test` | Run the Vitest test suite |
| `npm run typecheck` | Check TypeScript types |
| `npm run db:generate` | Write a new SQL migration after editing `src/db/schema.ts` |
| `npm run db:migrate` | Apply pending migrations |
| `npm run build` / `npm start` | Compile to `dist/` and run it |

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
  providers/       music provider interface + mock provider
  storage/         S3 storage and signed URLs
  worker.ts        worker process entry point (jobs + webhook sender)
  lib/loops.ts     the polling loop both workers use
  webhooks/        endpoints API, SSRF guard (url-guard.ts), signing, outbox + sender
  audit/           audit log: recordAudit() and GET /v1/audit_events
  lib/idempotency.ts  Idempotency-Key handling shared by every POST
  lib/housekeeping.ts hourly clean-up of expired idempotency keys and tokens
drizzle/           generated SQL migrations
examples/          webhook-receiver.ts: verifies signatures, ignores duplicates
test/              Vitest tests
```
