import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RedisClient } from './redis.js';
import { ApiError } from './errors.js';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

// Counts requests per key in a 60-second window stored in Redis.
// INCR is atomic, so two API servers counting at the same time never lose a hit.
// The window starts at the first request (EXPIRE ... NX only sets the timer once).
export function createRateLimiter(redis: RedisClient, prefix = 'rl') {
  return async function hit(key: string, limit: number, windowSeconds = 60): Promise<RateLimitResult> {
    const redisKey = `${prefix}:${key}`;
    const results = await redis
      .multi()
      .incr(redisKey)
      .expire(redisKey, windowSeconds, 'NX')
      .pttl(redisKey)
      .exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    const ttlMs = Number(results?.[2]?.[1] ?? windowSeconds * 1000);
    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      resetSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
    };
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;

// Checks a limit, sets the standard headers, and throws 429 when it's exceeded.
// If Redis is down we let the request through ("fail open") and log it:
// a broken rate limiter shouldn't take the whole API offline.
export async function enforceRateLimit(
  limiter: RateLimiter,
  request: FastifyRequest,
  reply: FastifyReply,
  key: string,
  limit: number,
) {
  let result: RateLimitResult;
  try {
    result = await limiter(key, limit);
  } catch (err) {
    request.log.warn({ err }, 'rate limiter unavailable, allowing request');
    return;
  }

  reply.header('x-ratelimit-limit', result.limit);
  reply.header('x-ratelimit-remaining', result.remaining);
  reply.header('x-ratelimit-reset', result.resetSeconds);

  if (!result.allowed) {
    reply.header('retry-after', result.resetSeconds);
    throw new ApiError(429, 'rate_limited', `Too many requests. Try again in ${result.resetSeconds} seconds`);
  }
}
