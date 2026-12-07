import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerRateLimiter } from '../src/lib/rate-limit.js';

const redisUrl = process.env.TEST_REDIS_URL;
const remoteAddress = () => {
  // Fastify groups IPv6 clients by /64. Vary the network prefix, not the interface ID.
  const [third, fourth] = randomBytes(4).toString('hex').match(/.{4}/g)!;
  return '2001:db8:' + third + ':' + fourth + '::1';
};

async function makeApp(url?: string) {
  const app = Fastify();
  await registerRateLimiter(app, url);
  app.get('/default', async () => ({ ok: true }));
  app.post('/limited', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async () => ({ ok: true }));
  return app;
}

function request(app: FastifyInstance, ip: string) {
  return app.inject({ method: 'POST', url: '/limited', remoteAddress: ip });
}

describe('rate-limit stores', () => {
  it('uses independent in-memory limits for single-instance configurations', async () => {
    const first = await makeApp();
    const second = await makeApp();
    try {
      const ip = remoteAddress();
      for (let i = 0; i < 10; i++) expect((await request(first, ip)).statusCode).toBe(200);
      expect((await request(first, ip)).statusCode).toBe(429);
      expect((await request(second, ip)).statusCode).toBe(200);
      const global = await first.inject({ url: '/default', remoteAddress: ip });
      expect(global.headers['x-ratelimit-limit']).toBe('120');
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it('rejects startup when configured Redis is unavailable', async () => {
    const broken = createServer((socket) => socket.destroy());
    broken.listen(0, '127.0.0.1');
    await once(broken, 'listening');
    const address = broken.address();
    if (!address || typeof address === 'string') throw new Error('Missing TCP test address');
    const app = await makeApp('redis://127.0.0.1:' + address.port);
    try {
      await expect(app.ready()).rejects.toThrow('Could not connect to Redis for rate limiting');
    } finally {
      await app.close();
      broken.close();
    }
  });

  it.skipIf(!redisUrl)('shares route limits across two instances and isolates other addresses', async () => {
    const first = await makeApp(redisUrl);
    const second = await makeApp(redisUrl);
    try {
      await Promise.all([first.ready(), second.ready()]);
      const ip = remoteAddress();
      const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => request(i % 2 ? first : second, ip)));
      expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(10);
      const rejected = responses.filter((response) => response.statusCode === 429);
      expect(rejected).toHaveLength(2);
      expect(Number(rejected[0].headers['retry-after'])).toBeGreaterThan(0);
      expect((await request(second, remoteAddress())).statusCode).toBe(200);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });
});
