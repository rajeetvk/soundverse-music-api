import type { Config } from './config.js';
import { createProviders } from './providers/index.js';
import { createMockProvider } from './providers/mock.js';
import { createFalProvider, FAL_MODELS } from './providers/fal.js';
import type { MusicProvider } from './providers/types.js';
import { createStorage } from './storage/s3.js';

// Builds the storage and provider objects from config. Shared by the API
// server and the worker so both are set up the same way.
export function createServices(config: Config) {
  const storage = createStorage({
    endpoint: config.S3_ENDPOINT,
    publicEndpoint: config.S3_PUBLIC_ENDPOINT,
    region: config.S3_REGION,
    bucket: config.S3_BUCKET,
    accessKey: config.S3_ACCESS_KEY,
    secretKey: config.S3_SECRET_KEY,
  });
  const mock = createMockProvider({ latencyMs: config.MOCK_LATENCY_MS, failureRate: config.MOCK_FAILURE_RATE });
  const live: MusicProvider[] = config.LIVE_PROVIDERS.map((name) =>
    name === 'mock'
      ? mock
      : createFalProvider({
          apiKey: config.FAL_KEY!, // loadConfig refuses to start without it
          spec: FAL_MODELS[name],
          baseUrl: config.FAL_BASE_URL,
          maxDurationSec: config.FAL_MAX_DURATION_SEC,
        }),
  );
  const providers = createProviders({ test: mock, live });
  return { storage, providers };
}
