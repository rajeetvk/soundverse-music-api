import { buildApp } from '../app.js';
import { createDb } from '../db/client.js';
import { createRedis } from '../lib/redis.js';
import { createStorage } from '../storage/s3.js';
import { createProviders } from '../providers/index.js';
import { createMockProvider } from '../providers/mock.js';

// Builds the app (without connecting to anything) and returns its OpenAPI spec.
// Used by `npm run openapi` and by the test that checks docs/openapi.json is current.
export async function exportOpenApi() {
  const mock = createMockProvider({ latencyMs: 0, failureRate: 0 });
  const database = createDb('postgres://unused@localhost:1/unused'); // never queried
  const app = buildApp({
    database,
    redis: createRedis('redis://localhost:1'), // never connected
    storage: createStorage({ endpoint: 'http://localhost:1', region: 'us-east-1', bucket: 'x', accessKey: 'x', secretKey: 'x' }),
    providers: createProviders({ test: mock, live: [mock] }),
    logLevel: 'silent',
  });
  await app.ready();
  const spec = app.swagger();
  await app.close();
  await database.close();
  return spec;
}
