import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RedisClient } from './redis.js';
import { ApiError } from './errors.js';

export interface Window {
  name: string; // 'hour' | 'day' | 'minute'
  seconds: number;
  limit: number;
}

export interface WindowResult extends Window {
  count: number;
  remaining: number;
  resetSeconds: number;
}

// Counts requests per key in one or more windows, all in one Redis round trip.
// INCR is atomic, so several API servers counting at once never lose a hit.
// Each window starts at its first request (EXPIRE ... NX only sets the timer once).
export function createRateLimiter(redis: RedisClient, prefix = 'rl') {
  return async function hit(key: string, windows: Window[]): Promise<WindowResult[]> {
    const tx = redis.multi();
    for (const w of windows) {
      const k = `${prefix}:${key}:${w.name}`;
      tx.incr(k).expire(k, w.seconds, 'NX').pttl(k);
    }
    const results = (await tx.exec()) ?? [];
    return windows.map((w, i) => {
      const count = Number(results[i * 3]?.[1] ?? 0);
      const ttlMs = Number(results[i * 3 + 2]?.[1] ?? w.seconds * 1000);
      return {
        ...w,
        count,
        remaining: Math.max(0, w.limit - count),
        resetSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
      };
    });
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;

// Checks every window, sets headers, and throws 429 if any window is over.
// Headers (one pair per window, plus the tightest one as the plain names):
//   X-RateLimit-Limit-Hour / X-RateLimit-Remaining-Hour
//   X-RateLimit-Limit-Day  / X-RateLimit-Remaining-Day
//   X-RateLimit-Limit / X-RateLimit-Remaining / X-RateLimit-Reset (tightest window)
//   Retry-After (on 429)
// If Redis is down we let the request through ("fail open") and log it:
// a broken rate limiter shouldn't take the whole API offline.
export async function enforceRateLimit(
  limiter: RateLimiter,
  request: FastifyRequest,
  reply: FastifyReply,
  key: string,
  windows: Window[],
) {
  let results: WindowResult[];
  try {
    results = await limiter(key, windows);
  } catch (err) {
    request.log.warn({ err }, 'rate limiter unavailable, allowing request');
    return;
  }

  for (const r of results) {
    const suffix = r.name[0]!.toUpperCase() + r.name.slice(1);
    reply.header(`x-ratelimit-limit-${suffix.toLowerCase()}`, r.limit);
    reply.header(`x-ratelimit-remaining-${suffix.toLowerCase()}`, r.remaining);
  }

  const blocked = results.filter((r) => r.count > r.limit);
  // The window that matters most: a blocking one with the longest wait, else the one with least room left.
  const tightest = blocked.length
    ? blocked.reduce((a, b) => (b.resetSeconds > a.resetSeconds ? b : a))
    : results.reduce((a, b) => (b.remaining < a.remaining ? b : a));
  reply.header('x-ratelimit-limit', tightest.limit);
  reply.header('x-ratelimit-remaining', tightest.remaining);
  reply.header('x-ratelimit-reset', tightest.resetSeconds);

  if (blocked.length) {
    reply.header('retry-after', tightest.resetSeconds);
    throw new ApiError(
      429,
      tightest.name === 'day' ? 'daily_rate_limit_exceeded' : tightest.name === 'hour' ? 'hourly_rate_limit_exceeded' : 'rate_limit_exceeded',
      `Too many requests (${tightest.limit} per ${tightest.name}). Try again in ${tightest.resetSeconds} seconds`,
    );
  }
}
