import { buildApp } from './app.js';
import { createPool } from './db/pool.js';

const required = ['DATABASE_URL', 'JWT_SECRET'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing env: ${missing.join(', ')}. See .env.example`);
  process.exit(1);
}

const app = await buildApp({ db: createPool(), logger: true });
await app.listen({ port: Number(process.env.PORT ?? 4000), host: '0.0.0.0' });
