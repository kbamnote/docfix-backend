/** First-run bootstrap: npm run create-admin -- owner@example.com  (prints a one-time password). */
import { randomBytes } from 'node:crypto';
import { createPool, one, withTx } from './pool.js';
import { revokeAllSessions } from '../services/sessions.js';
import { hashPassword } from '../services/identity.js';

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !email.includes('@')) { console.error('Usage: npm run create-admin -- you@example.com'); process.exit(1); }
const db = createPool();
const password = randomBytes(12).toString('base64url');
const passwordHash = await hashPassword(password);
await withTx(db, async (tx) => {
  const existing = await one<{ id: string }>(tx, 'SELECT id FROM users WHERE email = $1', [email]);
  const id = existing?.id ?? (await one<{ id: string }>(tx, 'INSERT INTO users(email) VALUES ($1) RETURNING id', [email]))!.id;
  await tx.query(`INSERT INTO password_credentials(user_id, password_hash) VALUES ($1,$2)
    ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, failed_attempts = 0, locked_until = NULL`, [id, passwordHash]);
  if (existing) await revokeAllSessions(tx, id);
  await tx.query(`INSERT INTO user_roles(user_id, role) VALUES ($1,'super_admin'),($1,'customer') ON CONFLICT DO NOTHING`, [id]);
  await tx.query(`INSERT INTO audit_logs(actor_id, action, entity, entity_id) VALUES ($1::uuid,'admin.bootstrap','user',$1::text)`, [id]);
});
console.log(`Super admin ready: ${email}\nOne-time password: ${password}\nSign in and change it. This password is not stored anywhere else.`);
await db.end();
