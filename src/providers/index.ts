import type { KeyMode } from '../keys/keygen.js';
import { createMockProvider, type MockOptions } from './mock.js';
import type { MusicProvider } from './types.js';

export interface ProviderConfig {
  liveProvider: 'mock';
  mock: MockOptions;
}

// Test keys always get the mock (they must never call a paid model).
// Live keys get the configured provider. There is no automatic fallback to a
// different model: a silent swap could change the rights a customer bought.
export function createProviders(config: ProviderConfig) {
  const mock = createMockProvider(config.mock);
  const live: MusicProvider = config.liveProvider === 'mock' ? mock : mock;
  return {
    forMode(mode: KeyMode): MusicProvider {
      return mode === 'test' ? mock : live;
    },
  };
}

export type Providers = ReturnType<typeof createProviders>;
