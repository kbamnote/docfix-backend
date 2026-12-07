import { createHash, randomBytes } from 'node:crypto';
import { one, type Queryable } from '../db/pool.js';
import { issueToken } from '../lib/auth.js';
import { AppError } from './core.js';

type Session = { id: string; user_id: string; auth_version: number; mfa: boolean; expires_at: Date };

const secret = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const expiresIn = 3600;

async function tokens(session: Session, refreshToken: string) {
  return {
    user_id: session.user_id,
    access_token: await issueToken(session.user_id, '1h', session.mfa, session.id),
    expires_in: expiresIn,
    refresh_token: refreshToken,
    refresh_expires_at: session.expires_at.toISOString(),
    mfa: session.mfa,
  };
}

export async function createSession(db: Queryable, userId: string, mfa = false, expectedVersion?: number) {
  const refreshToken = secret();
  const session = await one<Session>(db, `INSERT INTO auth_sessions(user_id, auth_version, refresh_hash, mfa, expires_at)
    SELECT id, auth_version, $2, $3, now() + interval '30 days' FROM users
    WHERE id = $1 AND status = 'active' AND ($4::integer IS NULL OR auth_version = $4)
    RETURNING id, user_id, auth_version, mfa, expires_at`, [userId, hash(refreshToken), mfa, expectedVersion ?? null]);
  if (!session) throw new AppError(401, 'invalid_token', 'Sign in again');
  return tokens(session, refreshToken);
}

export async function rotateSession(db: Queryable, current: string) {
  const next = secret();
  const session = await one<Session>(db, `UPDATE auth_sessions s SET refresh_hash = $2
    FROM users u WHERE s.refresh_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
      AND u.id = s.user_id AND u.status = 'active' AND u.auth_version = s.auth_version
    RETURNING s.id, s.user_id, s.auth_version, s.mfa, s.expires_at`, [hash(current), hash(next)]);
  if (!session) throw new AppError(401, 'invalid_refresh_token', 'Sign in again');
  return tokens(session, next);
}

export async function revokeAllSessions(db: Queryable, userId: string) {
  await db.query('UPDATE users SET auth_version = auth_version + 1 WHERE id = $1', [userId]);
}
