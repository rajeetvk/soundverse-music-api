# Security: threat model

**What we protect:**
- customers' API keys
- their credits, which are money
- their generated audio
- their webhook secrets
- our own infrastructure (cloud metadata, internal network) from being reached through us
- the bill from the music model

**Who we assume attacks:**
- a customer trying to get more than they paid for
- someone holding a leaked key
- one customer trying to reach another's data
- anyone on the internet sending crafted requests or webhook URLs

## What we protect against

| Threat | Protection | Where |
| --- | --- | --- |
| **Stolen database leaks usable keys** | Only a SHA-256 hash of each key is stored. The secret is shown once and is never in any table, log or idempotency record. A test searches every table for it | `src/keys/keygen.ts`, `test/keys.test.ts` (scenario 1) |
| **A leaked key keeps working** | Revocation takes effect on the very next request (no cache). Rotation with `expires_in_seconds: 0` kills the old key at once | `src/auth/authenticate.ts` |
| **A leaked low-power key escalates** | A key can't create a key with scopes it lacks, and a test key can't create a live key. Live keys need the password and a verified email | `src/keys/routes.ts` (`assertCanMint`) |
| **Password guessing; finding which emails have accounts** | scrypt hashes; sign-up and login limited per IP; the same error and the same timing for an unknown email or a wrong password | `src/auth/credentials.ts` |
| **Customer gets free capacity through races** | Credits, parallel jobs and the license check run in one transaction that locks the account row. Tested with 10 and 20 simultaneous requests (scenarios 4 and 5) | `src/billing/allowance.ts`, `src/jobs/service.ts` |
| **Retries bill twice** | `Idempotency-Key` on every POST, saved in the same transaction as the work | `src/lib/idempotency.ts` |
| **Tampering with the money trail** | The credit ledger and audit log are append-only. Database triggers reject `UPDATE` and `DELETE` | `drizzle/0004_*`, `drizzle/0008_*` |
| **Account B reads account A's data** | Every query filters by the authenticated account. Another account's job is `404`, exactly like a missing one, so ids can't be probed (scenario 8) | `src/jobs/service.ts` |
| **SSRF through webhook URLs** (scenario 11) | Private, loopback, link-local (cloud metadata), CGNAT and reserved ranges are refused, including IPv4 wrapped in IPv6 and numeric spellings. The check is inside the HTTP client's DNS lookup, so DNS rebinding can't swap the address after the check. Redirects are not followed | `src/webhooks/url-guard.ts` |
| **Forged or replayed webhooks** (scenario 10b) | HMAC-SHA256 over timestamp and body, a 5-minute tolerance, a constant-time compare, and a stable event id to dedupe | `src/webhooks/signature.ts` |
| **Audio URLs shared forever** | Private bucket; presigned URLs that expire after 1 hour | `src/storage/s3.ts` |
| **Surprise model bill** | Test keys never call a paid model. `FAL_MAX_DURATION_SEC` caps a live song's length. A request no model can serve is refused before any charge. Failover never switches to a model whose terms don't cover the license sold | `src/providers/` |
| **Cross-site scripting in the dashboard steals its token** | A strict Content-Security-Policy (only our own script, no inline, no framing). API data is written with `textContent`, never as HTML (a test checks). The dashboard token can't generate, expires in 8 hours, and logout revokes it | `dashboard/app.js`, `src/dashboard/routes.ts` |
| **Malformed or oversized input** | Every body, query and header is validated with Zod. Responses go through schemas, so internal fields (hashes) can't leak by accident. Prototype-pollution keys are rejected by the JSON parser | `src/app.ts` |
| **Secrets in the repo** | Environment variables only; `.env` is gitignored; `.env.example` has no real values | `.gitignore` |

## What we did not protect against, and why

- **Webhook secrets are stored in plain text.** We need the secret itself to sign each delivery, so it can't be hashed. Encrypting it with a key from the environment would protect against a database-only leak. That's the next step.
- **Denial of service.** There are rate limits per account and per IP for login, but nothing at the network edge. Requests with invalid keys aren't rate limited, and each one costs one indexed lookup. In production a CDN or WAF does this.
- **Rate limiting fails open.** If Redis is down, limits aren't enforced. This is a deliberate choice of availability over strictness. Money limits are in Postgres and still hold.
- **The dashboard token is readable by scripts on the page** (`sessionStorage`). An HttpOnly cookie would hide it, but needs CSRF protection and a second auth path. The CSP and the token's narrow scope limit the damage.
- **No HTTPS in the local setup.** TLS belongs to the load balancer in a deployment. Behind one, Fastify's `trustProxy` must be enabled, or the per-IP login limit sees one IP for everyone.
- **Verification emails go to the server log.** There's no per-address limit on resends beyond the per-IP limit. That matters once real email is sent.
- **Admin access is one shared token** (`ADMIN_TOKEN`, compared in constant time). Real operators would need individual accounts, roles and an audit trail. Plan changes are audited, but not by person.
- **No team roles.** Each account has one owner, so there's no least privilege inside a company yet. Scoped keys partly cover it.
- **Supply chain.** Dependencies are pinned by `package-lock.json` but not audited beyond `npm audit`.
- **Webhook receivers can be slow on purpose.** Each send has a 10-second timeout, but enough slow endpoints could delay others' deliveries. A per-endpoint concurrency cap would fix this.

Found something? Open a private security advisory on the repository rather than a public issue.
