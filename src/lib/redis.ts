import { Redis } from 'ioredis';

export function createRedis(url: string) {
  const redis = new Redis(url, {
    lazyConnect: true, // connect when we call connect(), so startup can wait for it
    maxRetriesPerRequest: 1, // fail fast instead of hanging a request while Redis is down
    enableOfflineQueue: false, // same: don't queue commands while disconnected
  });
  // Same lesson as the Postgres pool: without a listener, a connection error
  // is an unhandled 'error' event and crashes the process.
  redis.on('error', (err) => console.error('redis error:', err.message));
  return redis;
}

export type RedisClient = ReturnType<typeof createRedis>;
