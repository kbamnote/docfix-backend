import { one, type Db } from '../db/pool.js';
import { newTotpSecret, otpauthUrl, seal, unseal, verifyTotp } from '../domain/totp.js';
import { AppError, audit } from './core.js';

/** Step 1: create a secret (not active until confirmed with a valid code). */
export async function startTotpSetup(db: Db, userId: string) {
  const row = await one<{ email: string; enabled: Date | null }>(db,
    'SELECT u.email, c.totp_enabled_at AS enabled FROM users u JOIN password_credentials c ON c.user_id = u.id WHERE u.id = $1', [userId]);
  if (!row) throw new AppError(400, 'no_password_account', 'Two-factor needs an email + password account');
  if (row.enabled) throw new AppError(409, 'already_enabled', 'Two-factor is already on');
  const secret = newTotpSecret();
  await db.query('UPDATE password_credentials SET totp_secret_enc = $2 WHERE user_id = $1', [userId, seal(secret)]);
  return { secret, otpauth_url: otpauthUrl(secret, row.email) };
}

/** Step 2: confirm with a code from the authenticator app. */
export async function confirmTotp(db: Db, userId: string, code: string) {
  const row = await one<{ s: string | null; enabled: Date | null }>(db, 'SELECT totp_secret_enc AS s, totp_enabled_at AS enabled FROM password_credentials WHERE user_id = $1', [userId]);
  if (!row?.s) throw new AppError(400, 'no_setup', 'Start two-factor setup first');
  if (row.enabled) throw new AppError(409, 'already_enabled', 'Two-factor is already on');
  const step = verifyTotp(unseal(row.s), code);
  if (step === null) throw new AppError(400, 'bad_code', 'That code is not correct. Check the time on your phone.');
  await db.query('UPDATE password_credentials SET totp_enabled_at = now(), totp_last_step = $2 WHERE user_id = $1', [userId, step]);
  await audit(db, userId, 'auth.mfa_enabled', 'user', userId);
}

/** Used during login. Returns true when the code is valid and not a replay. */
export async function checkLoginTotp(db: Db, userId: string, code: string | undefined): Promise<'not_enabled' | 'ok' | 'required' | 'bad'> {
  const row = await one<{ s: string | null; enabled: Date | null; last: number | null }>(db,
    'SELECT totp_secret_enc AS s, totp_enabled_at AS enabled, totp_last_step AS last FROM password_credentials WHERE user_id = $1', [userId]);
  if (!row?.enabled || !row.s) return 'not_enabled';
  if (!code) return 'required';
  const step = verifyTotp(unseal(row.s), code, Date.now(), row.last);
  if (step === null) return 'bad';
  const r = await db.query('UPDATE password_credentials SET totp_last_step = $2 WHERE user_id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)', [userId, step]);
  return r.rowCount ? 'ok' : 'bad'; // concurrent replay of the same code
}
