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

## Known gaps, by design for now

These aren't bugs, but a reviewer should know about them:

- **No rate limit on login or sign-up yet**, so passwords can be brute-forced. Redis rate limiting comes in part 3.
- **No email verification.** Anyone can sign up with any email address.
- **`last_used_at` is written on every authenticated request.** That's fine at this scale. At high traffic it should be throttled, for example to once a minute per key.
- **`request.auth` is typed as always present**, even on routes without `requireAuth`. It's safe today because only protected routes read it.
- **No limit on keys per account.** Each login creates a new key.
