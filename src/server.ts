import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { buildApp } from './app.js';

const config = loadConfig();
const database = createDb(config.DATABASE_URL);
const app = buildApp({ logLevel: config.LOG_LEVEL, pingDb: database.ping });

// Close connections cleanly on Ctrl+C or `docker compose down`.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await database.close();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
