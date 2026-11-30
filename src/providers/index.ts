import type { License } from '../billing/pricing.js';
import type { KeyMode } from '../keys/keygen.js';
import type { MusicProvider } from './types.js';

export interface JobNeeds {
  license: License;
  durationSec: number;
  instrumental: boolean;
}

// Can this model make this job? Checked when the job is created (so the
// customer gets a clear 422 and is never charged for something we can't
// make) and again by the worker when it picks a model.
export function canServe(p: MusicProvider, needs: JobNeeds): boolean {
  return (
    p.capabilities.licenses.includes(needs.license) &&
    needs.durationSec <= p.capabilities.maxDurationSec &&
    (needs.instrumental || p.capabilities.vocals)
  );
}

export interface ProvidersConfig {
  // Test keys: always this (the mock). They must never call a paid model.
  test: MusicProvider;
  // Live keys: tried in this order. The first one that can serve the job is
  // used, and the next ones are the failover.
  live: MusicProvider[];
  // Circuit breaker: after `failureThreshold` failures in a row, a model is
  // tried last (not first) for `coolDownMs`, so a dead model doesn't make
  // every job wait for its timeout first.
  failureThreshold?: number;
  coolDownMs?: number;
  now?: () => number;
}

export function createProviders(config: ProvidersConfig) {
  const threshold = config.failureThreshold ?? 3;
  const coolDownMs = config.coolDownMs ?? 60_000;
  const now = config.now ?? Date.now;
  const health = new Map<string, { failures: number; openUntil: number }>();

  const isOpen = (model: string) => (health.get(model)?.openUntil ?? 0) > now();

  return {
    // Which models may make this job, best first.
    //
    // Failover never changes what the customer bought: only models whose
    // terms cover the job's license (and length, and vocals) are on the list.
    // A job whose license only one model can back gets no failover; it waits
    // and retries that model instead, and the `model` field on the job always
    // says which model actually made the audio.
    candidates(mode: KeyMode, needs: JobNeeds): MusicProvider[] {
      const pool = mode === 'test' ? [config.test] : config.live;
      const eligible = pool.filter((p) => canServe(p, needs));
      // healthy first, keeping configured order; tripped breakers go last
      return [...eligible.filter((p) => !isOpen(p.model)), ...eligible.filter((p) => isOpen(p.model))];
    },

    // Longest possible chain, so the worker's lease covers trying them all.
    maxChain: Math.max(1, config.live.length),

    recordSuccess(model: string) {
      health.delete(model);
    },
    recordFailure(model: string) {
      const h = health.get(model) ?? { failures: 0, openUntil: 0 };
      h.failures += 1;
      if (h.failures >= threshold) {
        h.openUntil = now() + coolDownMs;
        h.failures = 0;
      }
      health.set(model, h);
    },
    isOpen,
  };
}

export type Providers = ReturnType<typeof createProviders>;
