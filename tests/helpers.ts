import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPool, type Db } from '../src/db/pool.js';
import { migrateUp } from '../src/db/migrate.js';
import { buildApp, type AppOptions } from '../src/app.js';
import { issueToken } from '../src/lib/auth.js';
import type { FastifyInstance } from 'fastify';

process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-123';
process.env.REVENUECAT_WEBHOOK_SECRET = 'rc_test_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_test_secret';
const ADMIN_URL = process.env.TEST_PG_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp/pg';

/** Fresh, fully migrated database per test file. Dropped in teardown. */
export async function freshDb(): Promise<{ db: Db; url: string; drop: () => Promise<void> }> {
  const name = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const testUrl = new URL(ADMIN_URL);
  testUrl.pathname = '/' + name;
  const url = testUrl.toString();
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await migrateUp(c);
  await c.end();
  const db = createPool(url);
  return {
    db, url,
    drop: async () => { await db.end(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); },
  };
}

export async function makeApp(db: Db, extra: Partial<AppOptions> = {}): Promise<FastifyInstance> {
  return buildApp({ db, siteUrl: 'https://docfix.test', ...extra });
}

export async function makeUser(db: Db, roles: string[] = [], opts: { createdAt?: Date } = {}) {
  const u = (await db.query('INSERT INTO users(created_at) VALUES (coalesce($1, now())) RETURNING id', [opts.createdAt ?? null])).rows[0];
  for (const r of ['customer', ...roles]) await db.query('INSERT INTO user_roles(user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING', [u.id, r]);
  const token = await issueToken(u.id);
  return { id: u.id as string, token, h: { authorization: `Bearer ${token}` } as Record<string, string> };
}

export const rcEvent = (o: Record<string, unknown>) => ({
  id: randomUUID(), type: 'INITIAL_PURCHASE', product_id: 'docfix_pro_monthly', environment: 'PRODUCTION', store: 'PLAY_STORE',
  transaction_id: `GPA.${randomBytes(4).toString('hex')}`, original_transaction_id: 'GPA.orig-1', price_in_purchased_currency: 149,
  currency: 'INR', tax_percentage: 0.1525, commission_percentage: 0.15, event_timestamp_ms: Date.now(),
  purchased_at_ms: Date.now(), expiration_at_ms: Date.now() + 30 * 86400_000, ...o,
});

export const rcHeaders = { authorization: 'Bearer rc_test_secret', 'content-type': 'application/json' };

/** Simulate the passage of the refund holding period without sleeping. */
export const releaseHolding = (db: Db) => db.query(`UPDATE commission_ledger SET eligible_after = now() - interval '1 second'`);
