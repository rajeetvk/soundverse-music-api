# AI usage

This project was built with an AI coding assistant (Claude). I set the stack and the scope, built the project one part at a time, and read, ran and reviewed each part before merging it. This file records how the assistant was used, and every place it got something wrong.

## How AI was used

| Area | What the assistant did | What I did |
| --- | --- | --- |
| Architecture | Proposed the stack (Fastify, Drizzle, Postgres, Redis, pg-boss, S3) and a 7-part plan | Chose the stack and the order, and kept each part small enough to explain |
| Code | Wrote the first draft of each part | Read every file, asked for explanations, ran it locally, requested changes |
| Tests | Wrote Vitest tests, including the failure cases | Checked that the tests prove the requirement, not just the happy path |
| Debugging | Read my error output and proposed fixes | Ran the fixes on my Windows machine and reported back what happened |
| Review | Reviewed its own code once a part was done (the section below) | Decided which findings to fix now and which to leave as known gaps |

**Tools:** Claude (Anthropic) as the coding assistant, in a cloud sandbox with a terminal, a real Postgres, Redis and S3, and a headless browser for the dashboard check. Nothing else generated code.

**Delegated to the assistant:**
- first drafts of every file
- tests
- reading library docs and the music providers' terms
- driving the end-to-end runs in the sandbox

**Kept for me:**
- scope and the order of the parts
- every judgment call in DECISIONS.md (I chose between the options it laid out)
- running each part on my own Windows machine, and merging

**Reviewed line by line,** because a mistake there costs money or leaks data:

| Area | Files |
| --- | --- |
| Charging and refunds | `src/billing/allowance.ts` |
| Limits on job creation | `src/jobs/service.ts` |
| The worker's claim and fenced writes | `src/jobs/worker.ts` |
| Authentication | `src/auth/authenticate.ts` |
| Key creation and rotation | `src/keys/service.ts`, `src/keys/routes.ts` |
| Idempotency | `src/lib/idempotency.ts` |
| SSRF guard and webhook signatures | `src/webhooks/url-guard.ts`, `src/webhooks/signature.ts` |
| The append-only triggers | `drizzle/0004_*.sql`, `drizzle/0008_*.sql` |

For the rest I read the structure and the tests, and relied on the tests failing when the code is broken on purpose. Each part below lists those mutation checks.

## Where the AI went wrong

### Part 1: foundation

1. **The server crashed when Postgres restarted.** The first version created a `pg.Pool` without an `'error'` listener. When Postgres dropped an idle connection, Node treated it as an unhandled error and the whole API process exited. *Caught by:* stopping Postgres during a manual test, which killed the server instead of returning 503. *Fix:* `pool.on('error', ...)` in `src/db/client.ts`. Now `/health` returns 503 while the database is down and 200 once it's back.

2. **It used a Docker image that no longer exists.** The compose file used `minio/minio:latest`. MinIO no longer publishes that image on Docker Hub, so `docker compose up` failed on my machine with "pull access denied". The assistant's knowledge was out of date, and it couldn't run Docker in its own environment, so it couldn't catch this before I ran it. *Fix:* switched to RustFS (`rustfs/rustfs:1.0.7`), which is S3-compatible and uses the same ports, and pinned the version.

3. **It claimed something had been tested before it had.** The PR description said the compose setup was "run on Windows with Docker Desktop" before I had confirmed `/health` worked. It turned out to be true a minute later, but the claim came before the evidence. *Lesson:* only write "tested" for things that have actually been run.

4. **Windows instructions didn't work as written.** The first run instructions used `curl`, which in PowerShell is an alias for `Invoke-WebRequest` and fails with these arguments. Later, an example that sent JSON with `curl.exe` used quote escaping that PowerShell doesn't handle well. *Fix:* use `curl.exe` for simple GETs, and `Invoke-RestMethod` for JSON requests.

### Part 2: accounts and API keys

5. **The first design made live keys impossible to get.** Sign-up only issued test keys, and the rule "a test key cannot create a live key" blocked the only other path, so no account could ever get a live key. *Caught by:* the assistant, reasoning about the rule before committing. *Fix:* `POST /v1/auth/login` takes `mode: "live"`, so the first live key needs the password, which is a stronger proof than a test key.

6. **Test files weren't type-checked.** `tsconfig.json` only included `src/`, so `npm run typecheck` ignored `test/`. A type error in a test would only show up at runtime. *Fix:* `tsconfig.json` now covers `src` and `test`, and a separate `tsconfig.build.json` compiles only `src` for the Docker image.

Found in the self-review after part 2 was done (all fixed, each with a test):

7. **Unknown routes returned a different error shape.** Every error was meant to look like `{ "error": { "code", "message" } }`, but `GET /does-not-exist` returned Fastify's default `{ "message", "error", "statusCode" }`. Error handling was added, but not-found handling was missed. *Fix:* `setNotFoundHandler` in `src/app.ts`.

8. **Lowercase `bearer` was rejected.** The auth check required exactly `Bearer `. HTTP treats the scheme name as case-insensitive, so `authorization: bearer sk_...` gave a 401 for a valid key. *Fix:* case-insensitive match in `src/auth/authenticate.ts`.

9. **Duplicate scopes were stored.** `scopes: ["usage:read", "usage:read"]` was saved as-is. It was harmless, but it's messy data. *Fix:* the request schema removes duplicates.

10. **The database didn't enforce key mode.** `mode: 'test' | 'live'` was only a TypeScript type. Postgres would have accepted `'prod'` from any other code path or a manual insert. *Fix:* a `CHECK` constraint (migration `0002`). Postgres now rejects any other value, which I verified with a raw SQL insert.

11. **Sign-up wasn't atomic.** The account and its first key were two separate inserts. If the second failed, you'd get an account with no key. *Fix:* both now run in one `db.transaction`.

### The biggest one: building from a summary instead of the brief

16. **The assistant never read the assignment brief.** The brief was uploaded as a PDF, but parts 1 to 3 were built from a short summary of it. The first version of part 3 invented its own "free" and "pro" plans with a per-minute rate limit and a simple credit balance. *Caught by:* a second review pass that compared the PR against the brief's exact plans table. The assistant then read the full brief. *What had drifted:*
    - **Plans:** the brief has Sandbox, Starter and Growth with specific limits, not free and pro. The brief also requires plans to be changeable without a deploy, and they were hard-coded.
    - **Rate limits:** the brief asks for requests per hour and per day. We had per minute.
    - **Credits:** credits must be priced per license (1, 6 or 14) times each started 60 seconds. The allowance must reset monthly with no rollover. Starter hard-stops and Growth allows billed overage. We had one flat balance granted once at sign-up.
    - **Sandbox:** it is "test keys only". Nothing enforced that.
    - **Errors:** every error must be `{error: {type, code, message, request_id}}`. Ours had no `type` and no `request_id`.
    - **Musts from parts 1 and 2 that were missed:** email verification, a minimal dashboard, key rotation, and the audit log ("should"). Email verification, key rotation and the audit log were built in part 6; the dashboard comes in part 8.

    *Fix:* part 3 was rebuilt against the brief, and its acceptance scenarios 5, 12 and 13 are tests (see `DECISIONS.md` for the behaviour chosen in each). *Lesson:* read the source document, not a summary, and check every requirement off against it before calling a part done.

### Part 3: plans, allowance and rate limits

12. **The ledger's foreign key contradicted "append-only".** The first draft used `ON DELETE CASCADE` from accounts to the ledger, like API keys. Deleting an account would have erased its billing history, or, once the trigger existed, failed with a confusing error. *Caught by:* the assistant, while writing the trigger. *Fix:* no cascade.

13. **The append-only trigger missed TRUNCATE.** Row triggers don't fire on `TRUNCATE`. *Fix:* a separate statement-level trigger.

14. **A double refund subtracted twice.** The first `refundGeneration` updated the usage row, then inserted the refund row and relied on the unique index to stop a second refund. A second refund subtracted again before the insert could fail. It was only stopped by the `credits_used >= 0` CHECK, with a crash instead of a no-op, and with a larger balance it would have silently gone through. *Caught by:* the "refunds once" test. *Fix:* lock the usage row, check for an existing refund, then update. There's a test with 3 racing refunds.

15. **The first rate-limit design would have made tests flaky.** Calendar-aligned windows reset mid-test at a boundary. *Fix:* each window starts at its first request (`EXPIRE ... NX`).

How the concurrency tests were checked: I temporarily swapped the conditional `UPDATE` for a naive "read usage, check in JavaScript, then write" version. Scenario 5 (5 credits left, 10 parallel requests) then failed, with all 10 succeeding. The real version passes. So the test catches the race it's meant to catch.

### Part 4: generation jobs

17. **Two tests didn't test what their names said.** The first "canceled while running stays canceled" test ran a hand-written `UPDATE` instead of the real worker, so it proved nothing about the worker's code. The first worker-restart test claimed "no other worker takes a leased job" but never tried to claim it. *Caught by:* self-review, reading each test against its title. *Fix:* the cancel test now cancels from inside a running provider call and lets the real worker finish. The lease test now polls the queue and checks the job is skipped. To prove they matter, I removed the fence from the worker's final write, and the cancel test failed (the job flipped to `succeeded`). I removed the account lock from job creation, and scenario 4 accepted 10 jobs instead of 3.

18. **A URL-expiry check that can't run everywhere.** The sandbox the assistant tested in uses `moto_server` for S3, which doesn't enforce presigned URL expiry. An expired URL still returned 200. Rather than claim expiry was tested, the expiry test is skipped only when `TEST_S3_IS_MOTO=1`, and runs against RustFS (which does enforce it) on a normal `docker compose` setup. *Verified:* on my Windows machine with RustFS, all 66 tests pass, including "stop working after they expire".

19. **Signed URLs would have pointed at a host the browser can't reach.** Inside Docker, the app reaches storage at `http://rustfs:9000`, and a presigned URL is only valid for the host it was signed for. *Caught by:* the assistant during design. *Fix:* sign with `S3_PUBLIC_ENDPOINT` (`http://localhost:9000`).

### Part 5: webhooks

20. **Two test assertions that couldn't fail.** The first draft of the redirect test set `hitMetadata = false` and asserted it stayed false, but nothing ever set it to true. The scenario-10 test had a `filter` that compared each item with itself. Both always passed. *Caught by:* self-review, the same "does this line actually check anything?" pass as #17. *Fix:* deleted them. The redirect test now checks what really proves the redirect wasn't followed: the attempt is recorded as a `302` failure.

21. **A test that broke because the test database is shared.** The "failed job sends generation.failed" test ran the worker up to 50 times but never put its own job at the front of the queue. Jobs left behind by other test files used up all 50 turns, and the event never appeared. This is the same mistake as the generation tests had before they got `runUntilDone`. *Caught by:* the test failing on the first run. *Fix:* move our job to the front each turn, like the other helpers do.

22. **The example receiver read `PORT`,** the same variable the API server uses. Started from the same shell, it tried to take the API's port and crashed. *Caught by:* the end-to-end run (server, worker and receiver together). *Fix:* it reads `RECEIVER_PORT`.

23. **An error message that read badly:** "169.254.169.254 resolves to 169.254.169.254". *Caught by:* the end-to-end run. *Fix:* IP-literal URLs get their own wording.

24. **A design choice I almost got wrong: allowing private URLs in docker-compose by default.** It would make the local demo work with no setup. But reviewers run `docker compose up` and then attack it, and `http://127.0.0.1:5432` being accepted would look like (and be) an SSRF hole. *Decision:* off by default everywhere. You opt in with one line in `.env`, and metadata addresses stay blocked even then.

How the webhook tests were checked (by breaking the code on purpose):
- Removing the delivery-time check (both the pre-check and the DNS `lookup` hook) made the DNS rebinding test fail.
- Removing only the pre-check left it passing, which proves the `lookup` hook alone is what stops rebinding.
- Removing `FOR UPDATE SKIP LOCKED` from the delivery claim made "many senders at once: every delivery is sent exactly once" fail with duplicate sends.
- Removing the IPv4-in-IPv6 unwrapping made the NAT64 case (`64:ff9b::a9fe:a9fe`) get through.

An end-to-end run caught what the unit tests can't:
- The receiver was down for the first attempt (`ECONNREFUSED`).
- The worker logged "will retry in 30 s", and the second attempt arrived and verified.
- A forged signature got `400`.

### Part 6: email verification, rotation, audit log, idempotency everywhere

25. **The public API mixed two naming styles for three parts.** Key and account responses used camelCase (`apiKey`, `createdAt`), while everything built later used snake_case (`created_at`, `credits_charged`). Nobody noticed because each part's tests only checked their own part. *Caught by:* self-review while adding `expires_at` to keys. *Fix:* all snake_case, before the OpenAPI spec is written (DECISIONS #26).

26. **Idempotency would have stored API key secrets in the database.** Extending the Idempotency-Key code to `POST /v1/keys` the obvious way saves the response body for replays, and that body contains the full key. That breaks scenario 1 ("never retrievable... from the database") through a side door. *Caught by:* the assistant while designing the shared helper. *Fix:* a `redact` step before saving, and tests that search the `idempotency_keys` rows for the secret. Removing the redaction makes them fail.

27. **The ledger's append-only test would pass for any error.** `rejects.toThrow()` with no message only checks that *something* failed: a typo in the column name would pass too. *Caught by:* the new audit-log test failing on the same pattern, because Drizzle wraps Postgres's message. *Fix:* both tests now check the trigger's own message (`... is append-only`).

28. **Rotation rejected a request with no body.** `curl -X POST .../rotate` with nothing else got `400 validation_error: expected object, received null`. With no body, Fastify passes `null`, and Zod's `.default()` only fills in `undefined`. Every test sent `{}`, so all of them passed. *Caught by:* the end-to-end run with real curl. *Fix:* treat `null` as `{}`, plus a test that sends no body. Putting the old code back makes that test fail.

29. **PowerShell couldn't rotate a key.** `Invoke-RestMethod -Method Post` with no body labels the empty body `application/x-www-form-urlencoded`, and Fastify refused it with `415 Unsupported Media Type`. This is a second version of #28: my tests and my curl run both sent JSON or no label at all. *Caught by:* me, running the explainer's steps on Windows. *Fix:* an empty body is accepted under any label (and an empty `application/json` body too). A non-empty body that isn't JSON still gets `415`, now with code `unsupported_media_type` in the normal error shape. Tests send exactly what PowerShell sends, and they fail without the fix.

30. **My test database disappeared mid-part.** The cloud sandbox was recycled, so Postgres, Redis and the fake S3 had to be set up again. Not a code bug, but it's why "it passed earlier" is never evidence. Every claim in this file comes from a run after the last change.

How the new tests were checked (by breaking the code on purpose; each one failed the test named):
- Without the row lock in rotation, "two rotations at once" made two replacement keys.
- Without the `expires_at` check in authentication, the old key kept working after the grace period.
- Without the secret redaction, "the secret is never stored" failed.
- Without `used_at IS NULL`, a verification link worked twice.

### Part 7: real music model

31. **The license question was nearly skipped.** The quick path was "pick the best-sounding model, call it". Reading ElevenLabs' music terms showed that every plan below Enterprise excludes film/TV/radio, and that offering their models to third parties counts as resale. Selling a `sync` license on that output would have sold rights we don't have. That's exactly the brief's warning. *Caught by:* reading the terms before writing code, because the brief says they matter. *Fix:* each model declares the licenses its terms allow, and failover only uses models that cover the job's license (DECISIONS #27, #28). There are tests for both, and removing the check makes four of them fail.

32. **The first worker draft would have paid twice on a storage error.** Storing the audio sat inside the same `try` as the model call, so an S3 failure looked like a model failure and failed over to the next model, generating (and paying for) the song again. *Caught by:* self-review of the loop. *Fix:* only the model call is in the failover loop. A storage failure retries the job later, with a test that counts model calls.

33. **`FAL_KEY=` (empty) would have stopped the app from starting.** docker compose passes an empty string for an unset variable, and the config rule "at least 1 character, optional" rejects `""`. Every grader without a fal key would have hit it on `docker compose up`. *Caught by:* re-reading the compose file against the config schema. *Fix:* an empty value counts as unset, with a test.

34. **Not tested against the real fal API.** I had no API key while building this, so the adapter is tested against a fake fal server written from fal's documentation (queue submit, status, result, cancel). If fal's real responses differ from the docs, it shows up on the first live run. *To verify:* the README's "turn on real models" steps with a real key. One 20-second song costs $0.20.

How the new tests were checked (by breaking the code on purpose; each one failed tests):
- Ignoring license terms in `canServe` failed 4 tests.
- Failing over on refused requests failed 1 test.
- Following a result URL to any host failed 1 test.
- Failing over after a storage error failed 1 test.

### Part 8: dashboard, OpenAPI spec, quickstart

35. **The four generation endpoints had no response schemas, from part 4 until now.** Earlier parts said "every response goes through a schema", but the routes at the heart of the API didn't have one. Nothing leaked, because `toPublicGeneration()` builds each field by hand. But the spec would have documented `POST /v1/generations` with no job shape at all. *Caught by:* listing every operation's documented responses after the first spec export. *Fix:* one `generationSchema` used by all four routes, plus a test that the spec documents the job's fields.

36. **31 MB of Python install files were committed in part 4.** To start the fake S3 server, the assistant downloaded moto's `.whl` files into the repository folder, and they went into the part 4 commit. Afterwards `git status` was clean, so nothing looked wrong. *Caught by:* listing the folder at the start of this part. *Fix:* deleted, and `*.whl` added to `.gitignore`. They're still in the git history (removing them means rewriting `main`, which is your call, not mine).

37. **The quickstart's wait loop spun for two minutes on any error.** It only stopped on `succeeded` or `failed`, so a wrong key printed `Status: null` sixty times. *Caught by:* a mutation check: breaking the quickstart on purpose made the test hang for 60 seconds instead of failing at once. *Fix:* stop on anything that isn't `queued` or `running`, then print the response (which shows the error).

38. **The first dashboard idea reused `POST /v1/auth/login`.** That would have created a new full-power key on every dashboard visit, and browsing would have used up the customer's API rate limit. *Caught by:* reading the login code before wiring the page to it. *Fix:* a separate dashboard session that can't generate, with its own rate limit (DECISIONS #29).

39. **The PowerShell quickstart is checked by hand, not by a test.** There's no PowerShell in the sandbox, so the test runs the bash version. *Verified:* before submission I pasted every PowerShell block on Windows, and `song.wav` downloaded.

How the new tests were checked (by breaking the code on purpose; each one failed the tests named):
- Putting dashboard requests back on the account's rate limit failed "browsing the dashboard doesn't use the account's API rate limit".
- Removing the `kind` filters failed "hidden from the key list" and "can revoke an API key".
- Letting "log out" revoke any key failed "log out with a real API key is refused".
- Breaking one command in QUICKSTART.md failed the quickstart test in under a second (after the fix in #37).

The dashboard was also driven in a real browser (Playwright):
- A wrong password showed the error.
- Usage, per-key credits, the ledger, keys and the audit log all showed up.
- A key named `<b>CI key</b>` appeared as plain text.
- Revoke needed two clicks.
- Logging out cleared the token.
- `/docs` listed every operation.

### Part 9: final review before submission

40. **DECISIONS.md contradicted itself.** Entry #13 (part 4) still said "no automatic fallback to a different model", and #14 said "idempotency keys never expire". Both were fixed in later parts (#28, #25), but the old text stayed. A grader reading #13 would think failover doesn't exist, or that I didn't know it did. *Caught by:* re-reading the whole file against the code for the status table. *Fix:* both entries now say what superseded them.

41. **Scenario 1 was only tested in pieces.** The pieces were the hash in the database, the list without secrets, the redacted idempotency replay and the dashboard token, each in a different file. No single test proved "never retrievable from the API, the dashboard or the database". *Fix:* one test creates, uses and rotates a key, then searches every key-showing response and **every row of every table** for the secret. Removing the idempotency redaction makes it fail.

42. **The one-command test run wasn't run here as a container.** `docker compose run --rm test` is new in this part. Building its image needs Alpine's package mirror (for bash, curl and jq), which the sandbox's network blocks. What *was* checked with the real `docker compose up --build`:
    - the app, the worker, Postgres, Redis and RustFS all start
    - `/health` is ok
    - the quickstart's bash commands, run as written, download the song
    - all 188 tests pass from the host against those same containers

    *Verified afterwards:* on my Windows machine, `docker compose run --rm test` passed all 188 tests (after the line-ending fix in #44).

43. **A webhook test depended on an empty queue.** "Many senders at once" ran exactly 5 rounds of 12 senders and expected all 6 of its deliveries to be sent. The queue is shared, though. After the sandbox sat idle for an hour, older runs' retries came due and used up those rounds, so the test failed once in the full suite. It passed on its own. *Caught by:* the final full run. *Fix:* keep sending until its deliveries arrive (bounded), then one extra round so a duplicate would still show. Removing `SKIP LOCKED` still makes it fail.

44. **The quickstart test failed on Windows.** Git on Windows checks files out with CRLF line endings, so the test's search for code blocks starting with "```bash" plus a newline found none. Even if it had found them, bash can't run lines ending in `\r`. All my runs were on Linux, so nothing showed it. *Caught by:* you, running `docker compose run --rm test` on Windows: 187 of 188 passed. *Fix:* the test turns CRLF into LF before reading the blocks, and a `.gitattributes` file keeps text files LF on every checkout. The fix was checked by converting QUICKSTART.md to CRLF: the test failed the same way, and passes after the fix.

45. **Settings in `.env` were silently ignored under Docker.** `.env.example` lists `AUTH_RATE_LIMIT_PER_MINUTE`, `MOCK_FAILURE_RATE`, `MOCK_LATENCY_MS`, `PROVIDER_TIMEOUT_MS` and `MAX_ATTEMPTS`, but `docker-compose.yml` never passed them to the containers. A reviewer who raised the sign-up limit to create many test accounts, or set a failure rate to try scenario 7, would have seen no change. *Caught by:* re-reading the brief's "we will attack your system with our own requests" and walking through what a reviewer would need. *Fix:* compose passes them through, and the README has a "For reviewers" section. Checked on the real Docker stack: the values reach the container, 15 sign-ups in a row succeed with the raised limit, and `MOCK_FAILURE_RATE=1` fails a live job and refunds it.

46. **The demo script blamed the wrong setting when step 4 failed.** If the key used in step 4 had been revoked in step 2, the webhook step got 401 but told you to set `WEBHOOK_ALLOW_PRIVATE_URLS`, which was not the problem. The script also made an account without showing its password, so you couldn't log into the dashboard for step 2. *Caught by:* you, in a practice run on Windows. *Fix:* step 2 now says to revoke only the demo key, a 401 in step 4 says what happened and how to rerun that part, and the sign-up line shows the password.

47. **Running one part of the demo always used a new account.** `demo.ts webhook` signed up a fresh account, so you couldn't rerun it on the account you'd shown in the video. Rerunning it on one account would also have left the old receiver registered, and its old secret would have produced a REJECTED line. *Caught by:* you asking to run it again on the same account. *Fix:* the revoke and webhook parts ask for a key (Enter still signs up), and the webhook part removes its own earlier receiver first. Checked by running the webhook part twice on one account: both runs verified, with no REJECTED line, and the full `--auto` run still passes.

## Known gaps, by design for now

These aren't bugs, but a reviewer should know about them:

- **Verification emails go to the log, not a mailbox** (allowed by the brief). There's no per-address limit on resends beyond the per-IP limit, so someone could ask for many links to a victim's address. That only matters once real email is wired up.
- **`last_used_at` is written on every authenticated request.** That's fine at this scale. At high traffic it should be throttled, for example to once a minute per key.
- **`request.auth` is typed as always present**, even on routes without `requireAuth`. It's safe today because only protected routes read it.
- **No limit on keys per account.** Each login creates a new key.
- **No team members or roles** (a Should in the brief). Each account has one owner.
- **The dashboard only lists and revokes keys.** Create and rotate them with the API (DECISIONS #29). Its usage numbers are live mode only, because test mode is free.
- **The dashboard token is readable by scripts on the page** (`sessionStorage`). Cross-site scripting is blocked by the Content-Security-Policy and `textContent`, but an HttpOnly cookie would be stronger.
- **Real models are off by default.** Live keys use the mock until `LIVE_PROVIDERS` and `FAL_KEY` are set in `.env`. A grader needs their own fal key to see a real model. The `model` field always says which one made the audio.
- **Overage is recorded but not invoiced.** `overage_credits` per period is what finance would bill. There's no price per overage credit and no Stripe yet.
- **Requests with invalid keys aren't rate limited.** The limit is per account, and an invalid key has no account. A flood of bad keys still costs one indexed database lookup each. A per-IP limit on failed auth would close this.
- **Rate-limit windows can allow a short burst of up to 2x the limit.** That's 60 requests at the end of one window plus 60 at the start of the next. A sliding window or token bucket would smooth this out.
- **The client IP comes from the connection.** Behind a load balancer, Fastify's `trustProxy` must be enabled, or every user shares one IP for the sign-up/login limit.
- **Rate limiting fails open.** If Redis is down, limits aren't enforced. This is a deliberate trade-off (availability over strictness), and `/health` reports `degraded`.
- **Sign-up and login don't take an Idempotency-Key** (see DECISIONS #25).
- **Webhook secrets are stored in plain text.** We need the secret itself to sign deliveries, so it can't be hashed like an API key. Encrypting it with a key from the environment would protect it against a database leak alone.
- **Slow webhook receivers can delay other accounts' webhooks.** Each send can take up to 10 s, and the sender has 2 loops by default. Ten endpoints that never answer could hold up everyone's deliveries. A per-endpoint concurrency cap, or a shorter timeout after repeated failures, would fix this.
- **Webhook delivery is at least once.** A receiver must dedupe on the event id. See DECISIONS #17.
- **Canceling a running job doesn't stop the provider call.** The result is discarded and the credits refunded, but the model's cost is still spent.
- **If the S3 upload fails after the model succeeded,** the retry calls the model again (cost). Caching the audio before upload would avoid this.
- **Polling counts toward the hourly rate limit.** See DECISIONS.md #10.
