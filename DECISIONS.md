# Decisions

The brief is deliberately incomplete in places. This file has four short sections first, as the brief asks: the most important decisions, the behaviour chosen for each acceptance scenario, the assumptions made where the brief was unclear, and what was not built. After that comes the full decision log (#1 to #31), in the order the decisions were made. The short sections link into it.

## The 8 most important decisions

| # | Decision | Options considered | Trade-off | What would change it |
| --- | --- | --- | --- | --- |
| 1 | **Postgres is the only source of truth for money, limits and jobs** (log #1, #12, #17) | Redis counters; a queue service (pg-boss, BullMQ); Postgres | One hot row per account per month, and polling workers instead of push | One account charging hundreds of times a second, or thousands of jobs a second |
| 2 | **Charge when the job is created, in the same transaction as the limit checks; refund on failure or cancel** (log #11, #6, #10) | Charge on success; reserve then settle | Credits are "in use" while a job runs | Customers wanting to pay only for successes, at the cost of possible overspend |
| 3 | **At the parallel limit, reject with 429; don't queue** (log #10) | Queue the extra requests; reject | Clients must retry | Customers needing burst submission. Then queue per account and charge on start |
| 4 | **Each model declares which licenses its terms allow, and failover never crosses them** (log #27, #28) | Pick the best model and ignore terms; one model only; failover to anything | Fewer models can serve sync and full_ownership | A model with an enterprise license that covers sync and resale |
| 5 | **Webhooks go through a transactional outbox, at least once, Stripe-style signatures** (log #17, #18, #19) | Send inline; Redis queue | Up to 500 ms later than inline; receivers must dedupe on event id | Very high delivery volume, where a dedicated queue is worth it |
| 6 | **SSRF is checked at the moment of connecting, not just at registration** (log #20) | Check the URL once; an egress proxy | Code has to own a DNS lookup | Running behind an egress proxy that enforces the same rules |
| 7 | **Rotation means overlap: the old key keeps working for a grace period** (log #23) | Swap at once; overlap | A leaked key works until the grace ends (unless rotated with 0) | Nothing yet. 0 seconds already covers the leak case |
| 8 | **One idempotency helper for every POST, stored in the same transaction, secrets redacted** (log #14, #25) | Per-route handling; Redis cache | Only successful responses are replayed | A need to replay errors exactly, as Stripe does |

## Behaviour for each acceptance scenario

| # | Scenario | Behaviour | Test |
| --- | --- | --- | --- |
| 1 | Key secret never retrievable again | Only a SHA-256 hash is stored. List, audit and dashboard show the prefix. An idempotent replay returns `"key": null`. A test searches every table and every key-showing response for the secret | `keys.test.ts` "Scenario 1" |
| 2 | Revoked key fails on its very next request | No caching: every request checks `revoked_at` in the same query that finds the key. A revoked key can't replay an earlier idempotent response either | `keys.test.ts` "Scenario 2" |
| 3 | Rotate with no failed requests | The new key works at once, and the old one keeps working for 24 h by default (0 to 7 days). Two rotations at once give one new key | `account-polish.test.ts` "scenario 3" |
| 4 | Starter fires 20 at the same instant | Exactly 3 accepted (202), 17 get `429 parallel_limit_reached`. Nothing charged for the 17 | `generations.test.ts` "Scenario 4" |
| 5 | 5 credits left, 10 royalty_free at once | Exactly 5 accepted, 5 get `402 allowance_exhausted`. Usage ends at exactly 200 | `billing.test.ts` "Scenario 5" |
| 6 | Same Idempotency-Key 3 times (2nd during the 1st), then a different body | One job, one charge; the 2nd waits on the 1st and gets the same response. A different body gets `422 idempotency_key_reused` | `generations.test.ts` "Scenario 6" |
| 7 | Model times out or errors halfway | Retried with backoff (3 attempts). Within an attempt, it fails over to another model whose terms cover the license, if one is configured. Then `failed` with `provider_timeout` or `provider_error`, and the credits are refunded | `generations.test.ts` "Scenario 7", `providers.test.ts` |
| 8 | Account B asks for account A's job | `404 generation_not_found`, the same as a job that doesn't exist. B can't see it, list it or cancel it, and the job is untouched | `generations.test.ts` "Scenario 8" |
| 9 | Developer runs the whole quickstart with a test key | The test runs the bash blocks of QUICKSTART.md as written against a real server and downloads the song | `dashboard-and-docs.test.ts` "quickstart" |
| 10a | Webhook endpoint down 10 minutes | Retried at 30 s, 1 m, 2 m, 5 m, 10 m...; delivered on the attempt after it recovers, same event id | `webhooks.test.ts` "scenario 10a" |
| 10b | Captured payload re-sent a day later | Its timestamp is a day old, so `verifySignature()` rejects it (5-minute tolerance), and changing the timestamp breaks the HMAC | `webhooks.test.ts` "scenario 10b" |
| 11 | Webhook URL `http://169.254.169.254/...` | `422 webhook_url_forbidden` at registration, checked again when connecting (DNS rebinding). Encoded and IPv6-wrapped forms too | `webhooks.test.ts` "scenario 11" |
| 12 | Growth with 1,500 used is downgraded to Starter | Usage is kept, no clawback. Starter's 200 applies at once, so remaining is 0 and live jobs get 402 until next month. Starter's licenses apply at once | `billing.test.ts` "Scenario 12" |
| 13 | Starter requests full_ownership | `403 license_not_in_plan`, nothing charged, in test mode too | `billing.test.ts`, `generations.test.ts` "Scenario 13" |
| 14 | Polling every second at the parallel limit | Polling never touches the parallel limit, credits or the job. It counts toward the hourly rate limit, so after about 5 minutes at 1 per second a Starter account gets 429 with `Retry-After` | `generations.test.ts` "Scenario 14" |

## Assumptions where the brief was unclear

- **"Monthly"** means the calendar month in UTC, not the sign-up anniversary (log #2).
- **Growth overage is uncapped**, and has no price per credit yet. A cap or a price would be contract terms (log #4).
- **Sandbox can't hold live keys at all** (`live_mode_allowed = false`), since its allowance is 0 (log #4).
- **Duration:** 1 to 300 seconds per request. Cost is the license price times each started 60 seconds, as the brief says.
- **Limits apply to the account,** so test-key requests count toward rate limits and parallel jobs. Only credits are live-only (log #7, #10).
- **The plan's license list applies in test mode too,** so an integration built on test keys behaves the same in live (log #5).
- **A downgrade never resets or claws back usage;** an upgrade applies at once (log #3).
- **Rate-limit windows start at the first request,** not at the top of the hour (log #7).
- **Live keys need a verified email** and a plan that allows live mode. Sign-up and test keys don't (log #22).
- **Webhook endpoints belong to a mode:** test keys only see test events (log #21).
- **Idempotency keys last 24 hours,** and only successful responses are saved (log #25).
- **Sign-up and login don't take an Idempotency-Key.** There's no account to scope them to, and repeating them is harmless (log #25).
- **Dashboard browsing doesn't count toward the API rate limit** (log #29).
- **The music model:** fal.ai's Stable Audio 2.5 first, then Eleven Music for royalty_free only. Without `FAL_KEY`, live keys use the mock and the job's `model` field says so (log #27).

## What I chose not to build

- **Team members and roles** (a Should). Each account has one owner. The audit log already records which key or login did what, which is the base roles would build on.
- **Could-haves:** an SDK, Stripe overage billing, an MCP server. The admin plan change exists as an API endpoint (`PATCH /v1/admin/accounts/{id}/plan`), not a UI.
- **Real email sending.** The verification link goes to the server log, which the brief allows.
- **A public deployment** (optional in the brief).
- **Smaller items, listed in AI_USAGE.md "Known gaps":**
  - automatic disabling of webhook endpoints that fail for days
  - webhook secret rotation, and encryption of webhook secrets at rest
  - a per-IP limit on requests with invalid keys
  - creating keys from the dashboard

# Decision log

## 1. Postgres as the source of truth for money and limits

- **Options:** Postgres; Redis counters for credits; a separate billing service.
- **Choice:** Postgres. Each charge is one conditional `UPDATE` on the account's monthly usage row, plus an append-only ledger insert, in one transaction.
- **Why:** the row lock serializes concurrent charges for one account, and Postgres re-checks the `WHERE` against the latest row. That makes "never overspend" a database guarantee I can explain and test. Different accounts don't block each other.
- **Trade-off:** one hot row per account per month. That's fine unless a single account makes hundreds of charges per second.
- **Would change if:** one account's charge rate became a bottleneck. Then I'd pre-reserve credits in batches.

## 2. Allowance per calendar month (UTC), computed from the current plan at charge time

- The period is `YYYY-MM` in UTC. A new month is a new usage row starting at 0, which gives no rollover without any reset job.
- The allowance isn't copied into the usage row. It's read from the account's plan *inside* the charging statement, so plan changes apply to the next charge.
- **Assumption:** "monthly" means calendar month. Anniversary billing (from the sign-up day) would need a `period_start` per account.

## 3. Plan changes mid-month (scenario 12: Growth with 1,500 used is downgraded to Starter)

- **Behaviour:** usage this month is kept (1,500), with no reset and no clawback. Starter's allowance of 200 applies immediately, so remaining is 0 and live generations get `402 allowance_exhausted` until next month. Starter's license list applies at once too, so `full_ownership` gives 403. Test mode keeps working. Next month starts at 0 with Starter's 200.
- **Why:** finance never refunds credits already used, and a downgrade can't be a way to reset usage. The customer keeps everything they generated.
- **Upgrades** apply immediately the same way. Growth with 150 used gets 1,850 remaining.

## 4. Beyond the allowance

- **Starter:** hard stop, `402 billing_error / allowance_exhausted`. A request is only accepted if its *whole* cost fits. There are no partial charges.
- **Growth:** allowed. The part of a charge beyond 2,000 is recorded as `overage_credits` on the ledger entry and the usage row. That's what finance bills. Overage isn't capped (assumption: a cap would be a contract term).
- **Sandbox:** allowance 0 and `live_mode_allowed = false`. Live keys can't be created or obtained (403 `live_mode_not_in_plan`), and a live charge is refused the same way.

## 5. License not in plan (scenario 13: Starter requests full_ownership)

- **Behaviour:** `403 permission_error / license_not_in_plan`. The message lists the licenses the plan has. Nothing is charged. This is checked in test mode too, so an integration built against test keys behaves the same in live.
- **Why 403 and not 402:** paying more credits wouldn't help. The plan doesn't include the right.

## 6. Concurrent requests at the allowance (scenario 5: 5 credits left, 10 parallel royalty_free)

- **Behaviour:** exactly 5 succeed and 5 get `402 allowance_exhausted`. Usage ends at exactly 200. Tested in `test/billing.test.ts`, and the test was shown to fail against a naive implementation.

## 7. Rate limits: per account, hourly and daily, in Redis, failing open

- **Options:** Postgres counters; Redis; in-memory per process.
- **Choice:** Redis `INCR` with `EXPIRE NX`, one counter per account per window. It's atomic across API servers and costs one round trip per request.
- **Windows** start at the first request (not calendar-aligned). This avoids burst resets at the top of the hour. The trade-off is up to 2x the limit across two back-to-back windows.
- **Every authenticated request counts**, including rejected ones, and including test-key requests (limits apply to the account).
- **Redis down:** requests are allowed (fail open), logged, and `/health` reports `degraded`. Availability wins over strictness for rate limits. Money is never enforced in Redis.
- **Sign-up and login** are limited per IP (10 per minute by default) to slow password guessing.

## 8. One error shape with request ids

- `{ error: { type, code, message, request_id } }` everywhere, including 404s for unknown routes and validation errors. `type` is coarse (what kind of problem) and `code` is exact (which rule).
- Request ids are generated by the server (`req_` + 24 hex) and returned in `x-request-id`. Client-sent ids are ignored, so ids in our logs can't be forged.

## 9. Plans stored in the database, changed through an admin endpoint

- The `plans` table holds every limit. `PATCH /v1/admin/accounts/{id}/plan` (behind `ADMIN_TOKEN`) changes an account's plan, and editing a `plans` row changes a plan's limits. Neither needs a deploy.
- **Not built:** an admin UI, or an audit trail of plan changes (they are logged).

## 10. At the parallel limit: reject, don't queue (scenarios 4 and 14)

- **Options:** queue extra requests until a slot frees up, or reject them.
- **Choice:** reject with `429 rate_limit_error / parallel_limit_reached` (the error the brief's example shows). No job is created and nothing is charged.
- **Why:** a queued request would hold the customer's credits for an unknown wait, and the client couldn't tell "accepted" from "accepted but stuck". A 429 is honest and easy to retry.
- **How it holds under concurrency:** job creation locks the account's row (`SELECT ... FOR UPDATE`), counts `queued + running` jobs, then inserts. Scenario 4 (Starter fires 20 at once) accepts exactly 3. With the lock removed, the same test accepts 10, which shows the lock is what does it.
- Test-key jobs count toward the parallel limit too (limits apply to the account).
- **Scenario 14 (polling a running job every second at the parallel limit):** polling never touches the parallel limit, credits or the job. Each poll is an ordinary request and counts toward the hourly and daily rate limits, like any other. At 1 poll per second, a Starter account (300 per hour) gets 429s with `Retry-After` after about 5 minutes. The jobs keep running and can be read again after the window. The docs recommend webhooks or polling with backoff.
- **Would change if:** customers needed burst submission. Then I'd accept into a per-account waiting queue and charge only on start.

## 11. Charge at creation, refund on failure or cancel

- Credits are charged in the same transaction that creates the job, so an accepted job is always paid for, and the allowance check is atomic with the parallel check.
- If the job fails (after retries) or is canceled, the credits are refunded in the same transaction that sets the final status. The ledger shows both entries.
- **Trade-off:** credits are "in use" while a job runs. The alternative (charge on success) would let a customer start more jobs than they can pay for.

## 12. The jobs table is the queue (Postgres, not pg-boss or Redis)

- **Options:** pg-boss, BullMQ (Redis), or the `generations` table itself.
- **Choice:** the table. A worker claims the oldest ready job with `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED)` and sets a **lease** (provider timeout + 30 s).
- **Why:** creating a job and queuing it are one row in one transaction, so they can never disagree (no "charged but never queued"). Jobs survive restarts because they're just rows. `SKIP LOCKED` lets many workers poll without taking the same job. A crashed worker's job is retaken when its lease runs out.
- **Fencing:** every write a worker makes is conditioned on `status = 'running' AND attempts = <its attempt>`. If the job was canceled, or the lease expired and another worker took over, the late write changes nothing. A test breaks the fence and shows a canceled job flipping to succeeded.
- **Would change if:** throughput reached thousands of jobs per second, where a dedicated queue would be cheaper.

## 13. Provider failures and retries (scenario 7)

- A timeout (`PROVIDER_TIMEOUT_MS`, enforced with `AbortSignal.timeout`) or a retryable error puts the job back in the queue with backoff (2 s, 4 s...), up to `MAX_ATTEMPTS` (3). After that the job is `failed` with `provider_timeout` or `provider_error`, and the credits are refunded.
- A job interrupted by worker crashes more than `MAX_ATTEMPTS` times also fails and is refunded.
- **No automatic fallback to a different model** in part 4, because a different model can have different license terms. *Superseded in part 7 by #28:* failover now exists, but only to models whose terms cover the job's license.

## 14. Idempotency (scenario 6)

- `Idempotency-Key` on `POST /v1/generations`, scoped per account. The key, a hash of the body, and the response are stored **in the same transaction** that creates the job.
- A retry that arrives while the first request is still in its transaction waits on the key's row, then gets the same response (with `Idempotent-Replayed: true`). It never gets a second job. A later retry gets the same response too. The same key with a different body gets `422 idempotency_key_reused`.
- Rejected requests (402, 403, 429) roll back, so their key is not stored, and a retry after the cause is fixed works.
- The replay returns the original `202` body (status `queued`). Clients should then `GET` the job for its current state.
- *Superseded in part 6 by #25:* keys now expire after 24 hours, and every POST that creates or changes something accepts the header.

## 15. Audio storage and expiring URLs

- Audio goes to private S3-compatible storage (`generations/<account>/<job>.<ext>`). `audio_url` is a presigned GET URL valid for `AUDIO_URL_TTL_SECONDS` (1 hour), signed fresh on every read.
- URLs are signed for `S3_PUBLIC_ENDPOINT` (what a browser can reach), not the internal Docker hostname. A signature is only valid for the host it was made for.

## 16. Test keys never call a paid model

- Test keys always use the mock provider, whatever `LIVE_PROVIDERS` says, and are never charged. The mock has configurable latency and failure rate, fails "halfway" (after half the latency), and returns a real WAV file.

## 17. Webhooks: an outbox in Postgres, sent by the worker

- **Options:** send the webhook inline when a job finishes; push it onto a Redis queue; or write it to a table in the same transaction as the job's status change (a "transactional outbox") and have workers send from there.
- **Choice:** the outbox. `webhook_events` (one row per job outcome) and `webhook_deliveries` (one row per event × endpoint) are written in the same transaction that marks the job `succeeded`, `failed` or `canceled`. The worker process runs a second set of loops that claim due deliveries with `FOR UPDATE SKIP LOCKED` and a lease, exactly like jobs.
- **Trade-off:** sending is a little later than inline (up to the 500 ms poll). In exchange, a crash can never leave a finished job whose webhook was never queued. Postgres is still the only queue to explain.
- **Delivery is at-least-once, not exactly-once.** If a worker dies after the receiver got the request but before we recorded it, the lease runs out and it's sent again. Receivers dedupe on the event `id`, which is stable across retries. No webhook system can promise exactly-once over HTTP. We say "at least once" and give the receiver the tool.
- **Would change my mind:** thousands of deliveries a second. Then a dedicated queue would be worth the extra moving part.

## 18. Webhook retries (scenario 10a: endpoint down for 10 minutes)

- Any non-2xx answer, timeout (10 s) or connection error is retried after 30 s, 1 m, 2 m, 5 m, 10 m, 30 m, 1 h, 3 h, 6 h, 12 h and 24 h. That's 12 attempts over about 48 hours, then `failed`.
- **Scenario 10a:** attempts at 0, 0.5, 1.5, 3.5 and 8.5 minutes fail. The 6th attempt, at 18.5 minutes, succeeds. The receiver gets the same event id each time and acts once. There's a test that simulates the clock.
- Each attempt is **signed again with a fresh timestamp**, and the audio URL inside is freshly signed. So a retry a day later still verifies and still has a working link.
- 4xx answers are retried too, because a receiver mid-deploy often returns 404. Not built: no jitter, and endpoints that fail for days aren't automatically disabled. Both would come next.

## 19. Webhook signatures and replay (scenario 10b: a captured payload re-sent a day later)

- `Soundverse-Signature: t=<unix>,v1=HMAC-SHA256(secret, "<t>.<raw body>")`, the same scheme Stripe uses, so developers already know it.
- **Scenario 10b:** the replayed payload's `t` is a day old. A receiver following our docs (or `verifySignature()`) rejects anything older than 5 minutes, and changing `t` breaks the HMAC. A replay *within* 5 minutes is caught by the event-id dedupe. Both are shown in `examples/webhook-receiver.ts` and tested.
- **Assumption:** the replay protection is the receiver's to enforce. We can't stop someone from POSTing to a customer's server, only make it detectable. We make that one function call.
- One secret per endpoint (`whsec_...`), shown once at creation like API keys. To rotate it, register a new endpoint and delete the old one.

## 20. SSRF (scenario 11: http://169.254.169.254/latest/meta-data/)

- **Behaviour:** `422 webhook_url_forbidden` at registration. The same check runs again at delivery.
- **What's blocked:** link-local (all of 169.254/16, which includes the AWS/GCP/Azure metadata service), `0.0.0.0/8`, loopback, the private networks (10/8, 172.16/12, 192.168/16, 100.64/10), multicast, reserved ranges, IPv6 loopback, link-local and unique-local, and AWS's IPv6 metadata address. Also any IPv4 address wrapped in IPv6 (`::ffff:169.254.169.254`, NAT64), and the encoded spellings (`http://2852039166/`, hex), which the URL parser normalizes before the check. Non-http(s) schemes and `user:pass@` URLs are invalid.
- **DNS rebinding:** a hostname can resolve to a public address at registration and to 169.254.169.254 a minute later. So the real check is inside the HTTP client's DNS `lookup`: the address we check is the address we connect to. If *any* address a name resolves to is internal, the whole name is refused. There's a test with a resolver that changes its answer.
- **Redirects are never followed** (a 302 to the metadata address is just a failed attempt).
- **Development:** `WEBHOOK_ALLOW_PRIVATE_URLS=true` allows loopback and private ranges so you can receive webhooks on your laptop. Metadata and link-local stay blocked even then. It's off by default, including in `docker-compose.yml`.
- **Not covered:** an egress proxy or network policy would be the stronger, belt-and-braces layer in production. In code, this is as far as an app can go.

## 21. Webhook endpoints belong to a mode

- An endpoint created with a test key only receives test-job events, and the same for live. A test key can't list or delete live endpoints (404).
- **Why:** test keys end up in CI logs and docs. A leaked test key shouldn't be able to silence or read production webhooks. The same rule stops a test key from creating live keys.

## 22. Email verification gates live keys, not sign-up

- **Options:** block everything until the email is verified; block nothing; or block only what costs money.
- **Choice:** block only live keys. A new account gets a test key at once and can run the whole quickstart (scenario 9) without waiting for an email. Logging in with `mode: live` or creating a live key needs both a plan that allows live mode and a verified email (`403 email_not_verified`).
- **Why:** verification exists to stop someone running up a bill under an address they don't own. Test keys can't spend anything.
- **How:** the link is printed to the server log (allowed by the brief) through a `Mailer` interface, so a real email service is a one-file swap. The token is 32 random bytes; only its SHA-256 hash is stored. It works once (`UPDATE ... WHERE used_at IS NULL`, safe even for a double click) and expires after 24 hours. Resend always answers `202` with the same text, so it can't reveal which emails are registered.
- **Assumption:** accounts created before this migration are unverified, and use resend to verify. It's local data only.

## 23. Key rotation: overlap, not swap (scenario 3)

- **Behaviour:** `POST /v1/keys/{id}/rotate` creates a new key with the same name, mode and scopes, and gives the old key an `expires_at`, 24 hours later by default (up to 7 days, or `0` for "now"). During that window both keys work. Authentication rejects a key whose `expires_at` has passed, with no clean-up job needed.
- **Why:** "no failed requests" means the old key can't stop before every server has the new one. A swap (revoke the old one, issue a new one) fails every request in flight during the deploy.
- **Concurrency:** the old key's row is locked (`FOR UPDATE`) during the rotation, so two rotations at once give one new key and one `409 key_already_rotated`, never two replacement keys.
- **Escalation rules are shared with key creation:** a test key can't rotate a live key, and a key can't rotate a key that has scopes it lacks.

## 24. Audit log

- An append-only `audit_events` table: Postgres triggers reject UPDATE, DELETE and TRUNCATE, like the credit ledger. It's written in the same transaction as the change it describes, so there's never a key change without its entry, or an entry for a change that rolled back.
- **What's recorded:**
  - key created, rotated and revoked (the brief's Should)
  - sign-up, login, email verification
  - admin plan changes, with from/to
  - webhook endpoints created and deleted
- **Each entry:** actor type (`api_key`, `password`, `admin`, `email_link`), the acting key's id, IP, and the request id that's also in the `x-request-id` header.
- **Read with:** `GET /v1/audit_events`, which needs `keys:manage`: whoever can manage keys can see who managed them.

## 25. One Idempotency-Key implementation for every POST

- `withIdempotency()` (in `src/lib/idempotency.ts`) wraps a handler in a transaction that first claims the key. The generations endpoint from part 4 now uses it too, so there's one implementation to trust.
- The fingerprint is method + path + body, so reusing a key on a different endpoint is caught as well.
- Keys live for 24 hours. A newer request takes over an expired key in the same `INSERT ... ON CONFLICT DO UPDATE ... WHERE created_at < now() - 24h`, and the worker deletes old rows hourly.
- **Only successful responses are saved.** If the request failed, its transaction rolled back, nothing happened, and a retry runs again. That's simpler than Stripe, which also replays errors. The difference shows only if a retry would now succeed where the first try failed, which is what a client wants anyway.
- **Secrets are redacted before saving** (scenario 1: "never retrievable... from the database"). A replayed key creation returns `"key": null`.
- **Not covered:** sign-up and login. They have no account to scope the key to before they run, and their repeats are harmless (`409 email_taken`, or one more key).

## 26. One naming style for the whole API

- Parts 2 and 3 returned keys and accounts in camelCase (`apiKey`, `createdAt`), while generations, usage and webhooks used snake_case. Everything is now snake_case, with an `object` field, before the OpenAPI spec freezes it. That's a breaking change for anyone who used part 2's responses, which is acceptable before a first release.

## 27. Real models: fal.ai, with each model's license terms deciding what we sell on it

- **Options:**
  - ElevenLabs direct
  - MiniMax via fal
  - Google Lyria
  - Stable Audio via fal
  - several of these through one gateway
- **Choice:** fal.ai as the gateway, with Stable Audio 2.5 first and Eleven Music as the failover.
- **Why fal:** one key reaches several models, so failover needs no second vendor. The queue API is asynchronous like ours, so a long generation doesn't hold a connection open. Its API terms explicitly allow building a product on top for your own end users, as long as you don't expose fal's API to them directly. We don't.
- **Why Stable Audio first:**
  - It's a flat $0.20 per song (about 50 songs for the USD 10 budget).
  - It's made for instrumental production music.
  - Stability's Community License says the customer owns what they generate and doesn't restrict where it's used. That's the only one of the candidates whose terms can back all three of our licenses, including `sync` and `full_ownership`.
- **Why Eleven Music is limited to `royalty_free`:**
  - Its terms exclude film, TV and radio on every plan below Enterprise, so it can't back `sync`.
  - They don't transfer ownership, so it can't back `full_ownership`.
  - It's still worth having: it can sing, and it's a different model, so its outages don't coincide with Stable Audio's.
- **MiniMax Music** needs lyrics or a reference song, which doesn't fit an instrumental-by-default API.
- **Assumptions to flag, which a real launch would need legal review on:**
  - Stability's Community License covers organisations under USD 1M revenue; above that, Stability requires an Enterprise license.
  - ElevenLabs' terms treat offering its models to third parties as "resale", which needs their written authorisation. Generating output inside our own product is allowed, but whether a pass-through generation API counts is a judgement call I'd confirm with them before selling Eleven Music output to customers.
  - The adapter has been tested only against a fake fal server, because I had no API key while building it. See the status table.
- **Would change my mind:** an Enterprise agreement with ElevenLabs (it would then back every license), or a model with better quality per dollar under clean terms.

## 28. Failover that never changes what the customer bought

- **The risk the brief names:** a silent fallback to a different model can change the rights a customer thinks they bought.
- **Rule:** every model declares which licenses its terms allow, its longest duration and whether it can sing. Only models that can legally make *this* job are candidates. A `sync` job will never be made by Eleven Music, even if Stable Audio is down. It retries Stable Audio with backoff instead, then fails and is refunded.
- **Not silent:** the job records the model expected at creation. On success the worker overwrites it with the model that actually made the audio, so `GET /v1/generations/{id}` and the webhook both show it.
- **What counts as "down":** timeouts, connection errors, 429 and 5xx. Those move on to the next model within the same attempt. A refused request (401 bad key, 422 bad input) doesn't fail over: another model would refuse it too, or our setup is broken. The job fails at once and is refunded.
- **Circuit breaker:** 3 failures in a row move a model to the back for 60 s, so a dead model doesn't make every job wait for its timeout. It's kept in memory per worker, which is good enough here; a shared breaker in Redis would be the next step.
- **Paying twice:** if the model succeeds but saving the audio fails, we don't try another model (that would pay a second time). The job is retried later. Caching the audio before upload would avoid even that.
- **Spend guard:** `FAL_MAX_DURATION_SEC` caps live song length (default 60 s). A longer request gets a 422 before any charge.

## 29. Dashboard login: a short-lived, read-mostly key

- **What it is.** Logging in to the dashboard (`POST /v1/dashboard/sessions`, email and password) creates a row in `api_keys` with `kind = 'dashboard'`. It expires after 8 hours and has the scopes `usage:read`, `keys:manage` and `generations:read`. The page sends it as a normal Bearer key, so revocation, expiry, scope checks and hashing all come from code that's already tested. A separate session system would have meant a second way in to secure.
- **Why not reuse `POST /v1/auth/login`?** That creates a full-power key on every login, which would pile up in the key list, and the dashboard's own requests would use up the customer's API rate limit.
- **What it can't do.** It has no `generations:write`, so it can't spend credits. Because a key can't grant scopes it lacks (part 2), it can't create a key that generates either. It can't be rotated into an API key. It's hidden from `GET /v1/keys`, because it isn't a key a developer manages.
- **Its own rate limit** (600 requests an hour per session) instead of the account's API limit. Browsing your usage page shouldn't make your integration hit `429`.
- **Storage in the browser.** The token sits in `sessionStorage` (gone when the tab closes). The risk is cross-site scripting, so the page loads only its own script under a strict Content-Security-Policy (no inline or third-party code, no framing). It also writes API data with `textContent`, never as HTML; a test checks the script for HTML-writing calls. An HttpOnly cookie would also hide the token from scripts, but it brings CSRF protection and a second auth path, which is too much for a minimal dashboard.
- **Sign-up works in the dashboard; other key creation stays in the API.** The sign-up form calls the same `POST /v1/accounts` as the quickstart and shows the first test key once. It's only put on the page, never saved in the browser, and cleared when dismissed. Creating more keys stays in the API: each secret shown in a browser is one more place for it to leak.

## 30. The OpenAPI spec is generated from the code

- The spec comes from the same Zod schemas that validate requests and filter responses (`@fastify/swagger` with `fastify-type-provider-zod`). A field can't be in the API but missing from the docs, or the other way round.
- It's served live at `/openapi.json` (and browsable at `/docs`), and also committed as `docs/openapi.json` so a reviewer can read it without running anything. A test fails if the committed copy is out of date.
- Every operation also lists a `default` response with the standard error body, because any route can return 401, 429 or 500.
- The admin route (operator token, not an API key) is left out of the public spec.

## 31. The quickstart is tested by running it

- Scenario 9 says "a developer runs the whole quickstart with a test key". The test does exactly that: it takes the bash blocks from `QUICKSTART.md`, runs them with `bash` against a real server, and checks that `song.wav` downloads. It changes only the port and the email. If someone edits the quickstart and breaks it, the test fails.
- The PowerShell version isn't run by the tests (there's no PowerShell in the test environment). It makes the same requests, and it was run by hand on Windows before submission.

