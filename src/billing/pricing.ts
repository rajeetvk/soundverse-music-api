// Credit cost per generation, from the brief.
export const LICENSES = ['royalty_free', 'sync', 'full_ownership'] as const;
export type License = (typeof LICENSES)[number];

export const CREDITS_PER_LICENSE: Record<License, number> = {
  royalty_free: 1,
  sync: 6,
  full_ownership: 14,
};

// One generation covers up to 60 seconds; each started 60 seconds costs the
// same again. 30s -> 1x, 60s -> 1x, 61s -> 2x, 150s -> 3x.
export function creditsFor(license: License, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error('durationSec must be a positive number');
  }
  return CREDITS_PER_LICENSE[license] * Math.ceil(durationSec / 60);
}
