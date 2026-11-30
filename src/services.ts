import type { Config } from './config.js';
import { createProviders } from './providers/index.js';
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
  const providers = createProviders({
    liveProvider: config.LIVE_PROVIDER,
    mock: { latencyMs: config.MOCK_LATENCY_MS, failureRate: config.MOCK_FAILURE_RATE },
  });
  return { storage, providers };
}
