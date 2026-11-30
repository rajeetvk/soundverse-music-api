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

The app container applies database migrations on start. The storage console (RustFS) is at http://localhost:9001 (rustfsadmin / rustfsadmin).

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

# 4. Get a live key (requires your password)
curl -X POST http://localhost:3000/v1/auth/login -H "content-type: application/json" \
  -d '{"email":"you@example.com","password":"a-long-password","mode":"live"}'
```

### API keys

- Keys look like `sk_test_...` or `sk_live_...`. Only a SHA-256 hash is stored; the full key is returned once, at creation.
- Send keys as `Authorization: Bearer <key>`.
- Scopes: `generations:write`, `generations:read`, `usage:read`, `webhooks:manage`, `keys:manage`.
- A key can only create keys with scopes it already has. A test key cannot create a live key; the first live key comes from logging in with your password.
- Revoked keys stop working immediately.

### Plans, credits and rate limits

| Plan | Credits on sign-up | Requests per minute | Concurrent jobs |
| --- | --- | --- | --- |
| free | 100 | 60 | 2 |
| pro | 2000 | 600 | 10 |

- `GET /v1/usage` shows your plan and credit balance. `GET /v1/usage/ledger` shows every credit change, newest first (`?limit=20&before=<id>` to page).
- Credits are spent by live-mode generations (part 4). Test mode is free.
- Every credit change is one transaction: a conditional balance update plus an append-only ledger row. The balance can't go below zero, even with many requests at once (see `test/credits.test.ts`). Postgres rejects any UPDATE, DELETE or TRUNCATE on `credit_ledger`.
- Rate limits are counted per account in Redis. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`, and a 429 response also has `Retry-After`. Sign-up and login are limited per IP (`AUTH_RATE_LIMIT_PER_MINUTE`, default 10).
- If Redis is down, requests are allowed without rate limiting, and `/health` reports `"status": "degraded"`.

## Tests

Tests run against a real Postgres (in a separate `soundverse_test` database that is created automatically) and Redis:

```bash
docker compose up -d postgres redis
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
  auth/            sign-up, login, password hashing, API key check (requireAuth)
  keys/            key generation, scopes, key management routes
  billing/         plans, credit ledger, usage routes
  lib/rate-limit.ts, lib/redis.ts   Redis rate limiting
  jobs/ providers/ webhooks/   coming next
drizzle/           generated SQL migrations
test/              Vitest tests
```
