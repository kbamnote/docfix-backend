import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { many, one, withTx, type Db, type Tx } from '../db/pool.js';
import { isUuid, AppError, audit } from './core.js';
import type { NotificationChannel } from '../domain/notification-policy.js';

export type LinkPurpose = 'confirm' | 'unsubscribe';
const HOUR = 3_600_000;
type Preferences = {
  enabled: boolean; timezone: string; quiet_start: number | null; quiet_end: number | null; weekly_cap: number;
};
type ExistingPreferences = Preferences & { consent_version: string | null; confirmed_at: Date | null; requested_at: Date | null };

function sign(value: string) {
  const key = process.env.NOTIFICATION_LINK_SECRET;
  if (!key || Buffer.byteLength(key) < 32) throw new AppError(503, 'notification_links_unavailable', 'Email notification links are unavailable');
  return createHmac('sha256', key).update(value).digest();
}

export function destinationDigest(email: string) {
  return sign('notification:destination:email:' + email.trim().toLowerCase()).toString('hex');
}

export function notificationToken(purpose: LinkPurpose, userId: string, version: string, until: number) {
  const body = Buffer.from([purpose, userId, version, until].join(':')).toString('base64url');
  return body + '.' + sign('notification:link:' + body).toString('base64url');
}

function readToken(purpose: LinkPurpose, token: string, now: Date) {
  const [body, signature] = token.split('.');
  if (!body || !signature) throw new AppError(400, 'invalid_notification_link', 'This notification link is invalid or expired');
  const expected = sign('notification:link:' + body);
  const actual = Buffer.from(signature, 'base64url');
  const invalid = new AppError(400, 'invalid_notification_link', 'This notification link is invalid or expired');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid;
  const [kind, userId, version, until] = Buffer.from(body, 'base64url').toString('utf8').split(':');
  if (kind !== purpose || !isUuid(userId) || !isUuid(version) || !Number.isSafeInteger(Number(until)) || Number(until) < now.getTime()) throw invalid;
  return { userId, version };
}

async function activeUser(tx: Tx, id: string) {
  const user = await one<{ email: string | null }>(tx, "SELECT email FROM users WHERE id=$1 AND status='active' FOR SHARE", [id]);
  if (!user) throw new AppError(401, 'inactive', 'Account is not active');
  return user;
}

export function listNotificationPreferences(db: Db, userId: string) {
  return many(db, `SELECT channel, enabled, timezone, quiet_start, quiet_end, weekly_cap,
    confirmed_at, requested_at FROM notification_preferences WHERE user_id=$1 ORDER BY channel`, [userId]);
}

export async function saveNotificationPreferences(db: Db, userId: string, channel: NotificationChannel, input: Preferences & { resend_confirmation?: boolean }, now = new Date()) {
  return withTx(db, async (tx) => {
    const user = await activeUser(tx, userId);
    const old = await one<ExistingPreferences>(tx, 'SELECT * FROM notification_preferences WHERE user_id=$1 AND channel=$2 FOR UPDATE', [userId, channel]);
    const email = channel === 'email';
    const newOptIn = input.enabled && !old?.enabled;
    const resend = input.enabled && email && !old?.confirmed_at && input.resend_confirmation;
    const request = email && (newOptIn || resend);
    const version = input.enabled ? (newOptIn || resend ? randomUUID() : old?.consent_version) : null;
    const requestedAt = request ? now : old?.requested_at ?? null;
    const confirmedAt = input.enabled ? (email ? old?.confirmed_at ?? null : old?.confirmed_at ?? now) : null;

    if (request) {
      if (!user.email) throw new AppError(400, 'email_required', 'Add an account email first');
      const blocked = await one(tx, "SELECT 1 FROM notification_suppressions WHERE channel='email' AND destination_digest=$1 AND reason='operator'", [destinationDigest(user.email)]);
      if (blocked) throw new AppError(409, 'email_suppressed', 'This address is suppressed');
      if (old?.requested_at && now.getTime() - old.requested_at.getTime() < HOUR) {
        throw new AppError(429, 'confirmation_cooldown', 'Wait one hour before requesting another confirmation');
      }
    }

    await tx.query(`INSERT INTO notification_preferences
      (user_id,channel,enabled,timezone,quiet_start,quiet_end,weekly_cap,consent_version,confirmed_at,requested_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (user_id,channel) DO UPDATE SET enabled=EXCLUDED.enabled,timezone=EXCLUDED.timezone,
        quiet_start=EXCLUDED.quiet_start,quiet_end=EXCLUDED.quiet_end,weekly_cap=EXCLUDED.weekly_cap,
        consent_version=EXCLUDED.consent_version,confirmed_at=EXCLUDED.confirmed_at,requested_at=EXCLUDED.requested_at,
        updated_at=EXCLUDED.updated_at`,
    [userId, channel, input.enabled, input.timezone, input.quiet_start, input.quiet_end, input.weekly_cap, version ?? null, confirmedAt, requestedAt, now]);

    if (request) {
      // The confirmation message is queued and uses the account address, never an address supplied in the request.
      await tx.query(`INSERT INTO notification_deliveries(user_id,channel,event_key,kind,consent_version,created_at,next_attempt_at)
        VALUES ($1,'email',$2,'confirmation',$3,$4,$4)`, [userId, 'confirmation:' + version, version, now]);
    }
    const action = request ? 'requested' : newOptIn ? 'granted' : old?.enabled && !input.enabled ? 'revoked' : null;
    if (action) await tx.query(`INSERT INTO notification_consents(user_id,channel,decision,source,recorded_at)
      VALUES ($1,$2,$3,'preferences',$4)`, [userId, channel, action, now]);
    return { enabled: input.enabled, confirmed_at: confirmedAt, requested_at: requestedAt };
  });
}

export async function applyNotificationLink(db: Db, purpose: LinkPurpose, token: string, now = new Date()) {
  const { userId, version } = readToken(purpose, token, now);
  return withTx(db, async (tx) => {
    const user = await activeUser(tx, userId);
    if (!user.email) throw new AppError(400, 'invalid_notification_link', 'This notification link is invalid or expired');
    const digest = destinationDigest(user.email);
    const pref = await one<{ confirmed_at: Date | null }>(tx, `SELECT confirmed_at FROM notification_preferences
      WHERE user_id=$1 AND channel='email' AND enabled AND consent_version=$2 FOR UPDATE`, [userId, version]);
    if (!pref) return { ok: true };
    if (purpose === 'confirm') {
      if (pref.confirmed_at) return { ok: true };
      if (await one(tx, "SELECT 1 FROM notification_suppressions WHERE channel='email' AND destination_digest=$1 AND reason='operator'", [digest])) {
        throw new AppError(409, 'email_suppressed', 'This address is suppressed');
      }
      await tx.query("DELETE FROM notification_suppressions WHERE channel='email' AND destination_digest=$1 AND reason='unsubscribe'", [digest]);
      await tx.query("UPDATE notification_preferences SET confirmed_at=$2,updated_at=$2 WHERE user_id=$1 AND channel='email'", [userId, now]);
      await tx.query("INSERT INTO notification_consents(user_id,channel,decision,source,recorded_at) VALUES ($1,'email','granted','confirmation',$2)", [userId, now]);
    } else {
      await tx.query(`INSERT INTO notification_suppressions(channel,destination_digest,reason)
        VALUES ('email',$1,'unsubscribe') ON CONFLICT DO NOTHING`, [digest]);
      await tx.query(`UPDATE notification_preferences SET enabled=false,consent_version=NULL,confirmed_at=NULL,updated_at=$2
        WHERE user_id=$1 AND channel='email'`, [userId, now]);
      await tx.query("INSERT INTO notification_consents(user_id,channel,decision,source,recorded_at) VALUES ($1,'email','revoked','unsubscribe',$2)", [userId, now]);
    }
    return { ok: true };
  });
}

export async function suppressNotificationEmail(db: Db, actor: string, email: string) {
  return withTx(db, async (tx) => {
    await tx.query('SELECT 1 FROM users WHERE email=$1 FOR UPDATE', [email.trim().toLowerCase()]);
    await tx.query(`INSERT INTO notification_suppressions(channel,destination_digest,reason,created_by) VALUES ('email',$1,'operator',$2)
      ON CONFLICT (channel,destination_digest) DO UPDATE SET reason='operator',created_by=EXCLUDED.created_by`, [destinationDigest(email), actor]);
    await audit(tx, actor, 'notifications.suppress', 'notification_email', null);
    return { ok: true };
  });
}
