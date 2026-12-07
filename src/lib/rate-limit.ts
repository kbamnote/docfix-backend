import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';

export async function registerRateLimiter(app: FastifyInstance, redisUrl?: string) {
  const options = { max: 120, timeWindow: '1 minute' };
  if (!redisUrl) {
    await app.register(rateLimit, options);
    return;
  }

  const url = URL.parse(redisUrl);
  if (!url?.hostname || !['redis:', 'rediss:'].includes(url.protocol)) {
    throw new Error('REDIS_URL must be a redis:// or rediss:// URL');
  }

  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    connectTimeout: 3000,
    commandTimeout: 1000,
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) => Math.min(attempt * 250, 3000),
  });
  redis.on('error', () => app.log.warn('Redis rate-limit connection error'));
  app.addHook('onReady', async () => {
    try {
      await redis.connect();
    } catch {
      redis.disconnect();
      throw new Error('Could not connect to Redis for rate limiting');
    }
  });
  app.addHook('onClose', async () => { redis.disconnect(); });
  await app.register(rateLimit, {
    ...options,
    redis,
    nameSpace: 'docfix-api-rate-limit:',
    skipOnError: false,
  });
}
