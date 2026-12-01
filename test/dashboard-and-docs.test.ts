import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import { compileErrors, validate } from '@readme/openapi-parser';
import { accounts, apiKeys, generations } from '../src/db/schema.js';
import { processNextJob } from '../src/jobs/worker.js';
import { DASHBOARD_REQUESTS_PER_HOUR } from '../src/auth/authenticate.js';
import { exportOpenApi } from '../src/docs/export.js';
import { bearer, createTestContext, signUp } from './helpers.js';

const ctx = await createTestContext();
const { app, database, workerDeps } = ctx;
const db = database.db;
afterAll(() => ctx.close());

const PASSWORD = 'correct-horse'; // what signUp() uses

async function dashboardLogin(email: string, password = PASSWORD) {
  return app.inject({ method: 'POST', url: '/v1/dashboard/sessions', payload: { email, password } });
}

async function newSession() {
  const acc = await signUp(app);
  const res = await dashboardLogin(acc.email);
  expect(res.statusCode).toBe(201);
  return { ...acc, token: res.json().token as string };
}

const get = (url: string, key: string) => app.inject({ method: 'GET', url, headers: bearer(key) });

describe('dashboard sessions', () => {
  it('wrong password: 401, and no session is created', async () => {
    const acc = await signUp(app);
    const res = await dashboardLogin(acc.email, 'wrong-password');
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('invalid_credentials');
    const rows = await db.select().from(apiKeys).where(and(eq(apiKeys.accountId, acc.accountId), eq(apiKeys.kind, 'dashboard')));
    expect(rows).toHaveLength(0);
  });

  it('a session can read usage, keys and the audit log', async () => {
    const s = await newSession();
    for (const url of ['/v1/me', '/v1/usage', '/v1/usage/ledger', '/v1/keys', '/v1/audit_events']) {
      expect((await get(url, s.token)).statusCode, url).toBe(200);
    }
    const audit = (await get('/v1/audit_events?action=dashboard.login', s.token)).json();
    expect(audit.data).toHaveLength(1);
    expect(audit.data[0].actor_type).toBe('password');
  });

  it('expires after 8 hours', async () => {
    const before = Date.now();
    const acc = await signUp(app);
    const { expires_at } = (await dashboardLogin(acc.email)).json();
    const hours = (Date.parse(expires_at) - before) / 3_600_000;
    expect(hours).toBeGreaterThan(7.99);
    expect(hours).toBeLessThan(8.01);
  });

  it('cannot start generations, so it can never spend credits', async () => {
    const s = await newSession();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: bearer(s.token),
      payload: { prompt: 'x' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toContain('generations:write');
  });

  it('cannot mint a key that generates (it cannot grant a scope it lacks)', async () => {
    const s = await newSession();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: bearer(s.token),
      payload: { name: 'sneaky', scopes: ['generations:write'] },
    });
    expect(res.statusCode).toBe(403);
  });

  it('is hidden from the key list and cannot be rotated into an API key', async () => {
    const s = await newSession();
    const keys = (await get('/v1/keys', s.token)).json().data;
    expect(keys.map((k: { name: string }) => k.name)).not.toContain('Dashboard session');
    expect(keys).toHaveLength(1); // only the sign-up key

    const me = (await get('/v1/me', s.token)).json();
    const res = await app.inject({ method: 'POST', url: `/v1/keys/${me.key.id}/rotate`, headers: bearer(s.token) });
    expect(res.statusCode).toBe(404);
  });

  it('can revoke an API key, which then fails on its very next request', async () => {
    const s = await newSession();
    const apiKey = (await get('/v1/keys', s.token)).json().data[0];
    const res = await app.inject({ method: 'DELETE', url: `/v1/keys/${apiKey.id}`, headers: bearer(s.token) });
    expect(res.statusCode).toBe(200);
    expect((await get('/v1/me', s.key)).statusCode).toBe(401);
  });

  it("browsing the dashboard doesn't use the account's API rate limit", async () => {
    const s = await newSession();
    const remaining = async () => Number((await get('/v1/me', s.key)).headers['x-ratelimit-remaining-hour']);

    const first = await remaining();
    const dash = await get('/v1/usage', s.token);
    await get('/v1/keys', s.token);
    await get('/v1/audit_events', s.token);
    expect(dash.headers['x-ratelimit-limit-hour']).toBe(String(DASHBOARD_REQUESTS_PER_HOUR));
    // Only the API key's own request counted.
    expect(await remaining()).toBe(first - 1);
  });

  it('an expired session gets 401', async () => {
    const s = await newSession();
    await db
      .update(apiKeys)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(and(eq(apiKeys.accountId, s.accountId), eq(apiKeys.kind, 'dashboard')));
    expect((await get('/v1/usage', s.token)).statusCode).toBe(401);
  });

  it('log out ends the session at once', async () => {
    const s = await newSession();
    const res = await app.inject({ method: 'DELETE', url: '/v1/dashboard/sessions/current', headers: bearer(s.token) });
    expect(res.statusCode).toBe(200);
    expect((await get('/v1/usage', s.token)).statusCode).toBe(401);
  });

  it('"log out" with a real API key is refused, and the key keeps working', async () => {
    const acc = await signUp(app);
    const res = await app.inject({ method: 'DELETE', url: '/v1/dashboard/sessions/current', headers: bearer(acc.key) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('not_a_dashboard_session');
    expect((await get('/v1/me', acc.key)).statusCode).toBe(200);
  });

  it('the token is stored only as a hash, like every key (scenario 1)', async () => {
    const s = await newSession();
    const rows = await db.select().from(apiKeys).where(eq(apiKeys.accountId, s.accountId));
    expect(JSON.stringify(rows)).not.toContain(s.token);
    expect(JSON.stringify(rows)).not.toContain(s.key);
  });
});

describe('dashboard page', () => {
  it('is served with a strict Content-Security-Policy', async () => {
    const res = await app.inject({ method: 'GET', url: '/dashboard' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(res.body).toContain('<script src="/dashboard/app.js"');

    const js = await app.inject({ method: 'GET', url: '/dashboard/app.js' });
    expect(js.headers['content-type']).toContain('javascript');
    // Sign-up is on the page too, and the key it shows is never saved in the browser.
    expect(res.body).toContain('id="signup-form"');
    expect(js.body).toContain("api('POST', '/v1/accounts'");
    expect(js.body).not.toMatch(/(sessionStorage|localStorage)\.setItem\([^)]*api_key/);
  });

  it('never writes API data as HTML (so a key named "<script>" stays text)', async () => {
    const js = await readFile(new URL('../dashboard/app.js', import.meta.url), 'utf8');
    // Strip comments, then check no code uses an HTML-parsing sink.
    const code = js.replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});

describe('OpenAPI spec', () => {
  let spec: Awaited<ReturnType<typeof exportOpenApi>>;
  beforeAll(async () => {
    spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
  });

  it('is a valid OpenAPI 3.1 document', async () => {
    const result = await validate(structuredClone(spec) as never);
    if (!result.valid) throw new Error(compileErrors(result));
    expect((spec as { openapi: string }).openapi).toBe('3.1.0');
  });

  it("covers the brief's API contract", () => {
    const contract: [string, string][] = [
      ['post', '/v1/generations'],
      ['get', '/v1/generations/{id}'],
      ['get', '/v1/generations'],
      ['post', '/v1/generations/{id}/cancel'],
      ['get', '/v1/usage'],
      ['post', '/v1/webhook_endpoints'],
      ['get', '/v1/webhook_endpoints'],
      ['delete', '/v1/webhook_endpoints/{id}'],
    ];
    for (const [method, path] of contract) {
      expect(spec.paths?.[path]?.[method as 'get'], `${method} ${path}`).toBeDefined();
    }
  });

  it('documents the job shape, Idempotency-Key, auth and the error body', () => {
    const create = spec.paths!['/v1/generations']!.post!;
    const job = (create.responses!['202'] as { content: Record<string, { schema: { properties: object } }> }).content[
      'application/json'
    ]!.schema;
    expect(Object.keys(job.properties)).toEqual(expect.arrayContaining(['id', 'status', 'output', 'credits_charged']));
    expect(create.parameters).toContainEqual(expect.objectContaining({ in: 'header', name: 'idempotency-key' }));
    expect(create.responses!['default']).toBeDefined();
    expect(spec.security).toEqual([{ bearerAuth: [] }]);
    // Sign-up needs no key.
    expect(spec.paths!['/v1/accounts']!.post!.security).toEqual([]);
  });

  it('leaves out the admin route and the dashboard files', () => {
    const paths = Object.keys(spec.paths ?? {});
    expect(paths.some((p) => p.startsWith('/v1/admin'))).toBe(false);
    expect(paths.some((p) => p.startsWith('/dashboard'))).toBe(false);
  });

  it('docs/openapi.json is up to date (run `npm run openapi` if this fails)', async () => {
    const committed = JSON.parse(await readFile(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
    expect(committed).toEqual(JSON.parse(JSON.stringify(await exportOpenApi())));
  });

  it('serves the browsable docs page', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('swagger');
  });
});

describe('quickstart (scenario 9)', () => {
  // Runs the bash commands from QUICKSTART.md, exactly as written, against a
  // real HTTP server. Only two things change: the address (a random port
  // instead of 3000) and the email (so this test can find its own job).
  it('a developer runs the whole quickstart with a test key and gets a song', async () => {
    // On Windows, git may check files out with CRLF line endings. bash can't
    // run commands that end in \r, so normalize before extracting the blocks.
    const markdown = (await readFile(new URL('../QUICKSTART.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
    const blocks = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThanOrEqual(4);

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const email = `quickstart-${Date.now()}@example.com`;
    const script = blocks
      .join('\n')
      .replaceAll('http://localhost:3000', base)
      .replace('dev-$RANDOM$RANDOM@example.com', email);
    expect(script).toContain(email);

    // A worker for this test's jobs only (other test files share the queue).
    let running = true;
    const worker = (async () => {
      while (running) {
        const mine = await db
          .select({ id: generations.id })
          .from(generations)
          .innerJoin(accounts, eq(accounts.id, generations.accountId))
          .where(and(eq(accounts.email, email), inArray(generations.status, ['queued', 'running'])));
        if (mine.length > 0) {
          await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, mine[0]!.id));
          await processNextJob(workerDeps);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    })();

    const cwd = await mkdtemp(join(tmpdir(), 'quickstart-'));
    try {
      const { stdout } = await promisify(execFile)('bash', ['-euo', 'pipefail', '-c', script], { cwd, timeout: 60_000 });
      expect(stdout).toMatch(/Your key: sk_test_/);
      expect(stdout).toContain('Status: succeeded');
      const song = await stat(join(cwd, 'song.wav'));
      expect(song.size).toBeGreaterThan(1000);
      const header = (await readFile(join(cwd, 'song.wav'))).subarray(0, 4).toString();
      expect(header).toBe('RIFF');
    } finally {
      running = false;
      await worker;
    }
  }, 90_000);
});
