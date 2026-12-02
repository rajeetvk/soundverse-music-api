// The whole demo in one command, for the video:
//
//   npx tsx examples/demo.ts
//
// It walks through the brief's four demo moments, pausing between them so you
// can talk:
//   1. sign-up to first song (paste the key from the dashboard, or sign up here)
//   2. a key revocation taking effect (you revoke it in the dashboard)
//   3. scenario 4: a Starter account fires 20 requests at the same instant
//   4. a webhook arriving and being verified (plus an SSRF attempt and a replay)
//
// Run one part only:   npx tsx examples/demo.ts webhook   (song | revoke | burst | webhook)
// song, revoke and webhook ask for a key, so you can rerun them on your own account.
// burst always makes its own Starter account, so your plan is never changed.
// Needs the stack running (docker compose up -d) and, for the webhook part,
// WEBHOOK_ALLOW_PRIVATE_URLS=true in .env so the worker may call your machine.
import http from 'node:http';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { SIGNATURE_HEADER, verifySignature, WebhookVerificationError } from '../src/webhooks/signature.js';

const BASE = process.env.DEMO_BASE_URL ?? 'http://localhost:3000';
const ADMIN_TOKEN = process.env.DEMO_ADMIN_TOKEN ?? 'local-dev-admin-token-change-me'; // the docker-compose default
// How the worker (inside Docker) reaches this script on your machine.
const WEBHOOK_HOST = process.env.DEMO_WEBHOOK_HOST ?? 'host.docker.internal';
const WEBHOOK_PORT = Number(process.env.DEMO_WEBHOOK_PORT ?? 4242);
const AUTO = process.argv.includes('--auto'); // no pauses (used to test this script)
const only = process.argv.slice(2).find((a) => !a.startsWith('--'));

const rl = createInterface({ input: process.stdin, output: process.stdout });
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

function title(text: string) {
  console.log(`\n${bold('━━━ ' + text + ' ' + '━'.repeat(Math.max(0, 60 - text.length)))}`);
}
async function pause(message = 'Press Enter to continue') {
  if (AUTO) return;
  await rl.question(dim(`\n${message}... `));
}
async function ask(question: string) {
  if (AUTO) return '';
  return (await rl.question(question)).trim();
}

// One HTTP call, printed the way you'd explain it: METHOD path -> status.
async function call(method: string, path: string, opts: { key?: string; body?: unknown; headers?: Record<string, string>; quiet?: boolean } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const data = await res.json().catch(() => null);
  if (!opts.quiet) {
    const color = res.ok ? green : red;
    const detail = res.ok ? '' : `  ${data?.error?.code}: ${data?.error?.message}`;
    console.log(`  ${method.padEnd(6)} ${path}  →  ${color(String(res.status))}${detail}`);
  }
  return { status: res.status, data, headers: res.headers };
}

async function signUp(email = `demo-${Date.now()}@example.com`) {
  const res = await call('POST', '/v1/accounts', { body: { email, password: 'a-long-password' } });
  if (res.status !== 201) throw new Error(`sign-up failed: ${res.data?.error?.message}`);
  return { accountId: res.data.account.id as string, key: res.data.api_key.key as string, email };
}

async function waitForJob(key: string, id: string) {
  for (let i = 0; i < 120; i++) {
    const res = await call('GET', `/v1/generations/${id}`, { key, quiet: true });
    process.stdout.write(`\r  status: ${res.data.status.padEnd(10)}`);
    if (!['queued', 'running'].includes(res.data.status)) {
      process.stdout.write('\n');
      return res.data;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('job did not finish in 2 minutes: is the worker running? (docker compose ps)');
}

// Use your own account's key, or press Enter for a fresh account.
async function getKey(): Promise<string> {
  const pasted = AUTO ? '' : await ask('Paste an API key from your account (or press Enter to sign up a new account here): ');
  if (pasted) return pasted;
  const acc = await signUp();
  console.log(`  New account ${acc.email}  ${dim('(password: a-long-password, for the dashboard)')}`);
  return acc.key;
}

// ── 1. Sign-up to first song ───────────────────────────────────────────────
async function songDemo(): Promise<string> {
  title('1. Sign-up to first song');
  const key = await getKey();
  console.log(`  Key: ${key.slice(0, 12)}…  ${dim('(shown once at sign-up; the server only stores its hash)')}`);

  console.log(`\n  Start a generation. It returns 202 at once; a worker makes the song in the background.`);
  const idem = `demo-${randomUUID()}`;
  const job = await call('POST', '/v1/generations', {
    key,
    headers: { 'idempotency-key': idem },
    body: { prompt: 'uplifting acoustic pop for a travel vlog', duration_sec: 30 },
  });
  console.log(`  job ${job.data.id}: ${job.data.status}, ${job.data.credits_charged} credits (test keys are free)`);

  console.log(`\n  Retry the same request with the same Idempotency-Key: same job, no second charge.`);
  const retry = await call('POST', '/v1/generations', {
    key,
    headers: { 'idempotency-key': idem },
    body: { prompt: 'uplifting acoustic pop for a travel vlog', duration_sec: 30 },
  });
  console.log(`  job ${retry.data.id} ${retry.data.id === job.data.id ? green('(same job)') : red('(DIFFERENT job!)')}`);

  console.log(`\n  Poll until it's done:`);
  const done = await waitForJob(key, job.data.id);
  if (done.status !== 'succeeded') throw new Error(`job ${done.status}: ${done.error?.message}`);
  console.log(`  model: ${done.model}`);
  console.log(`  audio_url expires at ${done.output.expires_at} ${dim('(a signed link; fetch the job again for a fresh one)')}`);
  const audio = await fetch(done.output.audio_url);
  await writeFile('song.wav', Buffer.from(await audio.arrayBuffer()));
  console.log(green(`  Saved song.wav (${(Number(audio.headers.get('content-length')) / 1024).toFixed(0)} KB). Open it to listen.`));
  return key;
}

// ── 2. Key revocation ──────────────────────────────────────────────────────
async function revokeDemo(key: string) {
  title('2. A key revocation taking effect');
  const created = await call('POST', '/v1/keys', { key, body: { name: 'demo key (revoke me)' } });
  const second = created.data.key as string;
  console.log(`  Created "${created.data.name}" (${created.data.prefix}…). Using it:`);
  await call('GET', '/v1/me', { key: second });

  if (AUTO) {
    await call('DELETE', `/v1/keys/${created.data.id}`, { key });
  } else {
    console.log(`\n  Now open ${BASE}/dashboard, find "demo key (revoke me)" and click Revoke twice.`);
    console.log(`  ${dim("Only that one: the other key is still used in step 4.")}`);
    for (;;) {
      await pause('Press Enter once you have revoked it');
      const check = await call('GET', '/v1/me', { key: second, quiet: true });
      if (check.status === 401) break;
      console.log(`  Still works (${check.status}). Revoke it in the dashboard first.`);
    }
  }
  console.log(`\n  The very next request with that key:`);
  await call('GET', '/v1/me', { key: second });
  console.log(`  ${dim('No cache: every request checks revocation in the same query that finds the key.')}`);
}

// ── 3. Scenario 4 ──────────────────────────────────────────────────────────
async function burstDemo() {
  title('3. Scenario 4: a Starter account fires 20 requests at the same instant');
  const acc = await signUp();
  const plan = await call('PATCH', `/v1/admin/accounts/${acc.accountId}/plan`, {
    headers: { 'x-admin-token': ADMIN_TOKEN },
    body: { plan: 'starter' },
  });
  if (plan.status !== 200) throw new Error('could not change the plan: is ADMIN_TOKEN the docker-compose default?');
  console.log(`  Starter allows 3 generations running at once. Firing 20 at the same moment…`);

  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      call('POST', '/v1/generations', { key: acc.key, body: { prompt: 'burst test', duration_sec: 10 }, quiet: true }),
    ),
  );
  const tally = new Map<string, number>();
  for (const r of results) {
    const label = r.status === 202 ? '202 accepted' : `${r.status} ${r.data?.error?.code}`;
    tally.set(label, (tally.get(label) ?? 0) + 1);
  }
  for (const [label, n] of tally) console.log(`  ${String(n).padStart(2)} × ${label.startsWith('202') ? green(label) : red(label)}`);
  console.log(`  ${dim('Nothing was charged for the rejected ones, and no job was created. (Limits apply to the account, test keys included.)')}`);
  console.log(`  ${dim('Job creation locks the account row, counts running jobs and inserts in one transaction.')}`);
}

// ── 4. Webhooks ────────────────────────────────────────────────────────────
async function webhookDemo(key?: string) {
  title('4. A webhook arriving and being verified');
  key ??= (await signUp()).key;

  console.log(`  First, an attacker's URL pointing at the cloud metadata service (scenario 11):`);
  await call('POST', '/v1/webhook_endpoints', { key, body: { url: 'http://169.254.169.254/latest/meta-data/' } });

  const url = `http://${WEBHOOK_HOST}:${WEBHOOK_PORT}/webhooks`;
  console.log(`\n  Now a real receiver, running inside this script at ${url}:`);
  // Running again on the same account: remove the receiver from last time, so
  // its old secret doesn't send a second (unverifiable) copy of each event.
  const existing = await call('GET', '/v1/webhook_endpoints', { key, quiet: true });
  for (const old of existing.data?.data ?? []) {
    if (old.url === url) await call('DELETE', `/v1/webhook_endpoints/${old.id}`, { key, quiet: true });
  }
  const ep = await call('POST', '/v1/webhook_endpoints', { key, body: { url } });
  if (ep.status === 401) {
    console.log(red(`  This account's key no longer works. Was it the one revoked in step 2? Run just this part: npx tsx examples/demo.ts webhook`));
    return;
  }
  if (ep.status !== 201) {
    console.log(red(`  Set WEBHOOK_ALLOW_PRIVATE_URLS=true in .env and run "docker compose up -d" (local testing only).`));
    return;
  }
  const secret = ep.data.secret as string;
  console.log(`  Secret ${secret.slice(0, 10)}… ${dim('(shown once; used to check every signature)')}`);

  let captured: { body: string; header: string } | undefined;
  const arrived = new Promise<void>((resolve) => {
    const server = http
      .createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const header = String(req.headers[SIGNATURE_HEADER] ?? '');
          try {
            verifySignature({ payload: raw, header, secret });
          } catch (err) {
            console.log(red(`  REJECTED: ${(err as Error).message}`));
            res.writeHead(400).end();
            return;
          }
          const event = JSON.parse(raw);
          console.log(green(`\n  ✔ VERIFIED ${event.type} ${event.id}`));
          console.log(`    ${SIGNATURE_HEADER}: ${header.slice(0, 40)}…`);
          console.log(`    job ${event.data.object.id} is ${event.data.object.status}`);
          res.writeHead(200).end();
          captured = { body: raw, header };
          server.close();
          resolve();
        });
      })
      .listen(WEBHOOK_PORT);
  });

  console.log(`\n  Start a generation and wait for its webhook:`);
  await call('POST', '/v1/generations', { key, body: { prompt: 'webhook demo', duration_sec: 10 } });
  const timeout = new Promise<void>((_, reject) =>
    setTimeout(() => reject(new Error('no webhook within 60 s: check the worker logs (docker compose logs worker)')), 60_000),
  );
  await Promise.race([arrived, timeout]);

  console.log(`\n  An attacker who captured that payload re-sends it a day later (scenario 10b):`);
  const dayLater = Math.floor(Date.now() / 1000) + 86_400;
  try {
    verifySignature({ payload: captured!.body, header: captured!.header, secret, now: dayLater });
    console.log(red('  accepted (should not happen)'));
  } catch (err) {
    if (!(err instanceof WebhookVerificationError)) throw err;
    console.log(green(`  ✔ rejected: ${err.message}`));
  }
  console.log(`  And with the timestamp changed to look fresh:`);
  const forged = captured!.header.replace(/t=\d+/, `t=${dayLater}`);
  try {
    verifySignature({ payload: captured!.body, header: forged, secret, now: dayLater });
    console.log(red('  accepted (should not happen)'));
  } catch (err) {
    if (!(err instanceof WebhookVerificationError)) throw err;
    console.log(green(`  ✔ rejected: ${err.message}`));
  }
}

async function main() {
  const health = await fetch(`${BASE}/health`).then((r) => r.json()).catch(() => null);
  if (health?.status !== 'ok') {
    console.log(red(`The API isn't answering at ${BASE}. Start it with: docker compose up -d`));
    process.exit(1);
  }
  let key: string | undefined;
  if (!only || only === 'song') {
    key = await songDemo();
    await pause();
  }
  if (!only || only === 'revoke') {
    key ??= await getKey();
    await revokeDemo(key);
    await pause();
  }
  if (!only || only === 'burst') {
    await burstDemo();
    await pause();
  }
  if (!only || only === 'webhook') await webhookDemo(key ?? (await getKey()));
  console.log(`\n${bold('Done.')}`);
  rl.close();
}

main().catch((err) => {
  console.error(red(`\n${err.message}`));
  rl.close();
  process.exit(1);
});
