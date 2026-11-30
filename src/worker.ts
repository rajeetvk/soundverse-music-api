import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { createServices } from './services.js';
import { startWorker } from './jobs/worker.js';
import { startDeliveryWorker } from './webhooks/delivery.js';
import { createUrlGuard } from './webhooks/url-guard.js';
import { purgeExpired } from './lib/housekeeping.js';

// The worker process: runs generation jobs and sends webhooks. Start as many as you like; they
// share the queue safely (see claimNextJob).
const config = loadConfig();
const database = createDb(config.DATABASE_URL);
const { storage, providers } = createServices(config);

const log = (msg: string, extra?: object) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra }));

const worker = startWorker(
  {
    db: database.db,
    storage,
    providers,
    providerTimeoutMs: config.PROVIDER_TIMEOUT_MS,
    maxAttempts: config.MAX_ATTEMPTS,
    log,
  },
  { concurrency: config.WORKER_CONCURRENCY },
);
const webhooks = startDeliveryWorker(
  {
    db: database.db,
    storage,
    urlTtlSeconds: config.AUDIO_URL_TTL_SECONDS,
    guard: createUrlGuard({ allowPrivate: config.WEBHOOK_ALLOW_PRIVATE_URLS }),
    timeoutMs: config.WEBHOOK_TIMEOUT_MS,
    log,
  },
  { concurrency: config.WEBHOOK_CONCURRENCY },
);
// Hourly clean-up of expired idempotency keys and old verification tokens.
const housekeeping = setInterval(() => {
  purgeExpired(database.db).then(
    (n) => log('housekeeping', n),
    (err: Error) => log('housekeeping failed', { err: err.message }),
  );
}, 3600_000);

console.log(
  `worker started: ${config.WORKER_CONCURRENCY} generation loops, ${config.WEBHOOK_CONCURRENCY} webhook loops`,
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    console.log('worker stopping: finishing jobs in hand');
    clearInterval(housekeeping);
    await Promise.all([worker.stop(), webhooks.stop()]);
    await database.close();
    process.exit(0);
  });
}
