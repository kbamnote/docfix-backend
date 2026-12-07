import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/pool.js';
import { many, one } from '../db/pool.js';
import { can, type Permission, type Role } from '../domain/rbac.js';
import { AppError } from '../services/core.js';

export interface AuthUser { id: string; roles: Role[]; promoterId: string | null; mfa: boolean; sessionId: string | null }

declare module 'fastify' {
  interface FastifyRequest { user?: AuthUser }
}

const key = () => {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be set (≥ 32 chars)');
  return new TextEncoder().encode(s);
};

/**
 * Issues an access token. The identity provider (phone OTP / Google sign-in) is not wired yet;
 * whichever is chosen will call this after verifying the user. Roles are NOT in the token: they are
 * loaded from the database on every request, so removing a role takes effect immediately.
 */
export async function issueToken(userId: string, ttl = '1h', mfa = false, sessionId?: string) {
  return new SignJWT({ ...(mfa ? { amr: ['pwd', 'otp'] } : {}), ...(sessionId ? { sid: sessionId, jti: randomUUID() } : {}) }).setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setIssuedAt().setExpirationTime(ttl).setIssuer('docfix-api').sign(key());
}

export function authenticate(db: Db) {
  return async (req: FastifyRequest) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) throw new AppError(401, 'unauthenticated', 'Sign in required');
    let sub: string | undefined;
    let mfa = false;
    let sessionId: string | null = null;
    try {
      const { payload } = await jwtVerify(h.slice(7), key(), { issuer: 'docfix-api', algorithms: ['HS256'] });
      sub = payload.sub;
      sessionId = typeof payload.sid === 'string' ? payload.sid : null;
      mfa = Array.isArray(payload.amr) && payload.amr.includes('otp');
    } catch {
      throw new AppError(401, 'invalid_token', 'Session expired or invalid');
    }
    const u = await one<{ id: string; status: string; session_valid: boolean }>(db, `SELECT u.id, u.status,
      CASE WHEN $2::uuid IS NULL THEN u.auth_version = 0 ELSE EXISTS (
        SELECT 1 FROM auth_sessions s WHERE s.id = $2 AND s.user_id = u.id AND s.auth_version = u.auth_version
          AND s.revoked_at IS NULL AND s.expires_at > now()
      ) END AS session_valid FROM users u WHERE u.id = $1`, [sub, sessionId]);
    if (!u || u.status !== 'active') throw new AppError(401, 'inactive', 'Account not active');
    if (!u.session_valid) throw new AppError(401, 'invalid_token', 'Session expired or invalid');
    const roles = (await many<{ role: Role }>(db, 'SELECT role FROM user_roles WHERE user_id = $1', [u.id])).map((r) => r.role);
    if (!roles.includes('customer')) roles.push('customer');
    const pr = await one<{ id: string }>(db, `SELECT id FROM promoters WHERE user_id = $1 AND status = 'approved'`, [u.id]);
    req.user = { id: u.id, roles, promoterId: pr?.id ?? null, mfa, sessionId };
  };
}

/** Actions that move money, change who can do what, or control AI spend need a session signed in with two-factor. */
export const SENSITIVE: Permission[] = ['payouts.approve', 'payouts.mark_paid', 'commission_programs.approve', 'users.manage', 'settings.manage', 'ai.manage', 'content.publish', 'content.telegram', 'content.meta', 'content.youtube', 'seo.manage', 'notifications.manage', 'exams.verify', 'budget.manage', 'expenses.manage', 'campaigns.assign', 'promoter_scripts.manage'];
export const mfaEnforced = () => process.env.MFA_ENFORCE === 'true' || (process.env.NODE_ENV === 'production' && process.env.MFA_ENFORCE !== 'false');

export const requirePerm = (perm: Permission) => async (req: FastifyRequest, _reply: FastifyReply) => {
  if (!req.user) throw new AppError(401, 'unauthenticated', 'Sign in required');
  if (!can(req.user.roles, perm)) throw new AppError(403, 'forbidden', `Missing permission ${perm}`);
  if (SENSITIVE.includes(perm) && mfaEnforced() && !req.user.mfa) {
    throw new AppError(403, 'mfa_required', 'Turn on two-factor sign-in and sign in again to do this');
  }
};
