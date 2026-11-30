import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { createServices } from './services.js';
import { startWorker } from './jobs/worker.js';

// The worker process: runs generation jobs. Start as many as you like; they
// share the queue safely (see claimNextJob).
const config = loadConfig();
const database = createDb(config.DATABASE_URL);
const { storage, providers } = createServices(config);

const worker = startWorker(
  {
    db: database.db,
    storage,
    providers,
    providerTimeoutMs: config.PROVIDER_TIMEOUT_MS,
    maxAttempts: config.MAX_ATTEMPTS,
    log: (msg, extra) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra })),
  },
  { concurrency: config.WORKER_CONCURRENCY },
);
console.log(`worker started with concurrency ${config.WORKER_CONCURRENCY}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    console.log('worker stopping: finishing jobs in hand');
    await worker.stop();
    await database.close();
    process.exit(0);
  });
}
