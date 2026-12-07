import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { one, withTx, type Db } from '../db/pool.js';
import { AppError, audit } from './core.js';
import { revokeAllSessions } from './sessions.js';
import { checkLoginTotp } from './mfa.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const N = 16384, R = 8, P = 1, LEN = 32;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const dk = await scrypt(pw, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${dk.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const dk = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length, { N: +n, r: +r, p: +p });
  return timingSafeEqual(dk, expected);
}

export function validatePasswordStrength(pw: string) {
  if (pw.length < 10) throw new AppError(400, 'weak_password', 'Use at least 10 characters');
  if (pw.length > 200) throw new AppError(400, 'weak_password', 'Password is too long');
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Device sign-in: same secret → same user. First use creates the account. */
export async function deviceSignIn(db: Db, secret: string, platform: 'android' | 'ios' | 'web') {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(secret)) throw new AppError(400, 'bad_secret', 'Device secret must be ≥ 256 bits, base64url');
  const h = sha256(secret);
  return withTx(db, async (tx) => {
    const found = await one<{ user_id: string; status: string }>(tx,
      'SELECT d.user_id, u.status FROM device_credentials d JOIN users u ON u.id = d.user_id WHERE d.secret_hash = $1', [h]);
    if (found) {
      if (found.status !== 'active') throw new AppError(403, 'inactive', 'Account is not active');
      await tx.query('UPDATE device_credentials SET last_used_at = now() WHERE secret_hash = $1', [h]);
      return { userId: found.user_id, created: false };
    }
    const u = await one<{ id: string }>(tx, 'INSERT INTO users DEFAULT VALUES RETURNING id');
    await tx.query(`INSERT INTO user_roles(user_id, role) VALUES ($1,'customer')`, [u!.id]);
    await tx.query('INSERT INTO device_credentials(secret_hash, user_id, platform) VALUES ($1,$2,$3)', [h, u!.id, platform]);
    await audit(tx, u!.id, 'user.create_device', 'user', u!.id, { platform });
    return { userId: u!.id, created: true };
  });
}

export async function signUpWithEmail(db: Db, email: string, password: string, displayName?: string) {
  validatePasswordStrength(password);
  const e = email.trim().toLowerCase();
  const hash = await hashPassword(password);
  return withTx(db, async (tx) => {
    if (await one(tx, 'SELECT 1 FROM users WHERE email = $1', [e])) throw new AppError(409, 'email_taken', 'An account with this email already exists');
    const u = await one<{ id: string }>(tx, 'INSERT INTO users(email, display_name) VALUES ($1,$2) RETURNING id', [e, displayName ?? null]);
    await tx.query(`INSERT INTO user_roles(user_id, role) VALUES ($1,'customer')`, [u!.id]);
    await tx.query('INSERT INTO password_credentials(user_id, password_hash) VALUES ($1,$2)', [u!.id, hash]);
    await audit(tx, u!.id, 'user.signup_email', 'user', u!.id);
    return { userId: u!.id };
  });
}

const MAX_FAILS = 5, LOCK_MINUTES = 15;

/** Constant-ish response for unknown emails; lockout after repeated failures. */
export async function emailSignIn(db: Db, email: string, password: string, totp?: string) {
  const e = email.trim().toLowerCase();
  const row = await one<{ id: string; status: string; auth_version: number; password_hash: string; failed_attempts: number; locked_until: Date | null }>(db,
    `SELECT u.id, u.status, u.auth_version, c.password_hash, c.failed_attempts, c.locked_until FROM users u JOIN password_credentials c ON c.user_id = u.id WHERE u.email = $1`, [e]);
  const fail = new AppError(401, 'bad_credentials', 'Email or password is incorrect');
  if (!row) { await hashPassword(password); throw fail; } // similar timing for unknown emails
  if (row.locked_until && row.locked_until > new Date()) throw new AppError(423, 'locked', 'Too many attempts. Try again later.');
  if (!(await verifyPassword(password, row.password_hash))) {
    const fails = row.failed_attempts + 1;
    if (fails >= MAX_FAILS) {
      await db.query(`UPDATE password_credentials SET failed_attempts = 0, locked_until = now() + make_interval(mins => $2) WHERE user_id = $1`, [row.id, LOCK_MINUTES]);
    } else {
      await db.query('UPDATE password_credentials SET failed_attempts = $2 WHERE user_id = $1', [row.id, fails]);
    }
    await audit(db, row.id, 'auth.failed', 'user', row.id, { fails });
    throw fail;
  }
  if (row.status !== 'active') throw new AppError(403, 'inactive', 'Account is not active');
  const t = await checkLoginTotp(db, row.id, totp);
  if (t === 'required') throw new AppError(401, 'mfa_required', 'Enter the 6-digit code from your authenticator app');
  if (t === 'bad') {
    await audit(db, row.id, 'auth.mfa_failed', 'user', row.id);
    throw new AppError(401, 'bad_mfa_code', 'That code is not correct');
  }
  await db.query('UPDATE password_credentials SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1', [row.id]);
  return { userId: row.id, mfa: t === 'ok', authVersion: row.auth_version };
}

export async function changePassword(db: Db, userId: string, current: string, next: string) {
  validatePasswordStrength(next);
  const row = await one<{ password_hash: string }>(db, 'SELECT password_hash FROM password_credentials WHERE user_id = $1', [userId]);
  if (!row || !(await verifyPassword(current, row.password_hash))) throw new AppError(401, 'bad_credentials', 'Current password is incorrect');
  const nextHash = await hashPassword(next);
  await withTx(db, async (tx) => {
    const result = await tx.query('UPDATE password_credentials SET password_hash = $2, updated_at = now() WHERE user_id = $1 AND password_hash = $3',
      [userId, nextHash, row.password_hash]);
    if (!result.rowCount) throw new AppError(401, 'bad_credentials', 'Current password changed');
    await revokeAllSessions(tx, userId);
    await audit(tx, userId, 'auth.password_changed', 'user', userId);
  });
}
