import { many, one, withTx, type Db, type Tx } from '../db/pool.js';
import { nextAllowedMinute } from '../domain/notification-policy.js';
import { destinationDigest, notificationToken } from './notification-preferences.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LOCK = 80919353;
const templates = {
  confirmation: ['Confirm DocFix email updates', 'Confirm that you want to receive optional DocFix email updates.'],
  new: ['Getting started with DocFix', 'Try a browser tool with a sample file and download the result.'],
  activated: ['Try another DocFix tool', 'Explore the image and PDF tools when you need another format or page layout.'],
  inactive_7: ['Need to prepare a file?', 'The DocFix browser tools can help with image size and PDF pages.'],
  inactive_15: ['A reminder from DocFix', 'Check file size and dimensions before submitting documents.'],
  inactive_30: ['Revisit your DocFix tools', 'When you need them, the DocFix photo and PDF tools are available in your browser.'],
  premium: ['Your DocFix plan', 'Open DocFix to check the tools and limits available on your plan.'],
  referral: ['A DocFix referral update', 'Open your account to view the status of your referral rewards.'],
  partner: ['Your DocFix partner account', 'Visit the partner portal for your materials and account status.'],
} satisfies Record<string, [string, string]>;
type Kind = keyof typeof templates;

export interface NotificationEmail {
  idempotencyKey: string;
  to: string;
  subject: string;
  text: string;
  unsubscribe?: string;
  attachment?: { filename: string; content: string };
}
export type EmailAdapter = (message: NotificationEmail) => Promise<
  { accepted: true; providerId: string } | { accepted: false; retryable: boolean; code: string }
>;

export function resendEmailAdapter(apiKey: string, from: string, send: typeof fetch = fetch): EmailAdapter {
  return async (message) => {
    try {
      const response = await send('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + apiKey,
          'content-type': 'application/json',
          'idempotency-key': message.idempotencyKey,
        },
        body: JSON.stringify({
          from, to: [message.to], subject: message.subject, text: message.text,
          ...(message.attachment ? { attachments: [message.attachment] } : {}),
          ...(message.unsubscribe ? { headers: {
            'List-Unsubscribe': '<' + message.unsubscribe + '>',
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          } } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return { accepted: false, retryable: response.status === 429 || response.status >= 500, code: 'provider_' + response.status };
      const result = await response.json() as { id?: string };
      return typeof result.id === 'string'
        ? { accepted: true, providerId: result.id }
        : { accepted: false, retryable: true, code: 'provider_invalid_receipt' };
    } catch {
      return { accepted: false, retryable: true, code: 'provider_unreachable' };
    }
  };
}

export async function planEmailNotifications(db: Db, now: Date) {
  const { rowCount } = await db.query(`WITH eligible AS (
    SELECT u.id, u.created_at, u.first_success_at, coalesce(u.last_activity_at,u.first_success_at,u.created_at) AS activity,
      p.consent_version, p.confirmed_at
    FROM users u JOIN notification_preferences p ON p.user_id=u.id
    WHERE u.status='active' AND u.email IS NOT NULL AND p.channel='email' AND p.enabled AND p.confirmed_at IS NOT NULL
      AND p.consent_version IS NOT NULL
  ), candidates AS (
    SELECT id, consent_version, 'new' AS kind, 'new' AS event_key FROM eligible
      WHERE created_at >= $1::timestamptz - interval '7 days'
    UNION ALL
    SELECT id, consent_version, 'activated','activated' FROM eligible
      WHERE first_success_at >= $1::timestamptz - interval '7 days'
    UNION ALL
    SELECT e.id, e.consent_version, 'inactive_' || t.days, 'inactive:' || t.days || ':' || extract(epoch from e.activity)::text
      FROM eligible e CROSS JOIN (VALUES (7),(15),(30)) t(days)
      WHERE e.activity <= $1::timestamptz - t.days * interval '1 day'
        AND e.activity > $1::timestamptz - (t.days+4) * interval '1 day'
    UNION ALL
    SELECT e.id, e.consent_version, 'premium','premium:' || t.id::text
      FROM eligible e JOIN entitlements t ON t.user_id=e.id JOIN subscription_plans p ON p.id=t.plan_id
      WHERE t.source IN ('store','web') AND t.status='active' AND p.tier>0 AND t.starts_at <= $1
        AND (t.expires_at IS NULL OR t.expires_at > $1) AND t.starts_at >= $1::timestamptz - interval '7 days'
    UNION ALL
    SELECT e.id, e.consent_version, 'referral','referral:' || r.id::text
      FROM eligible e JOIN referral_rewards r ON r.user_id=e.id WHERE r.status='granted' AND r.created_at >= $1::timestamptz - interval '7 days'
    UNION ALL
    SELECT e.id, e.consent_version, 'partner','partner:' || p.id::text
      FROM eligible e JOIN promoters p ON p.user_id=e.id WHERE p.status='approved' AND p.approved_at >= $1::timestamptz - interval '7 days'
  )
  INSERT INTO notification_deliveries(user_id,channel,event_key,kind,consent_version,next_attempt_at,created_at)
    SELECT id,'email',event_key,kind,consent_version,$1,$1 FROM candidates ON CONFLICT DO NOTHING`, [now]);
  return rowCount ?? 0;
}

type Delivery = {
  id: string; user_id: string; consent_version: string; event_key: string; kind: Kind; attempts: number;
  created_at: Date; first_attempt_at: Date;
};

async function evaluateEmail(tx: Tx, delivery: Delivery, now: Date) {
  const user = await one<{ email: string }>(tx, `SELECT email FROM users
    WHERE id=$1 AND status='active' AND email IS NOT NULL FOR SHARE`, [delivery.user_id]);
  if (!user) return { code: 'inactive_account' } as const;
  const prefs = await one<{ confirmed_at: Date | null; timezone: string; quiet_start: number | null; quiet_end: number | null; weekly_cap: number }>(
    tx, `SELECT confirmed_at, timezone, quiet_start, quiet_end, weekly_cap FROM notification_preferences
      WHERE user_id=$1 AND channel='email' AND enabled AND consent_version=$2 FOR SHARE`, [delivery.user_id, delivery.consent_version]);
  if (!prefs) return { code: 'no_consent' } as const;
  const confirmation = delivery.kind === 'confirmation';
  const suppression = await one(tx, `SELECT 1 FROM notification_suppressions WHERE channel='email' AND destination_digest=$1
    AND (NOT $2::boolean OR reason='operator')`, [destinationDigest(user.email), confirmation]);
  if (suppression) return { code: 'suppressed_address' } as const;
  if (confirmation) {
    if (prefs.confirmed_at || now.getTime() >= delivery.created_at.getTime() + DAY) return { code: 'confirmation_closed' } as const;
    return { email: user.email } as const;
  }
  if (!prefs.confirmed_at) return { code: 'no_consent' } as const;
  if (delivery.kind.startsWith('inactive_') && !await one(tx, `SELECT 1 FROM users WHERE id=$1
    AND extract(epoch FROM coalesce(last_activity_at,first_success_at,created_at))::text=split_part($2,':',3)`,
  [delivery.user_id, delivery.event_key])) return { code: 'activity_resumed' } as const;
  if (delivery.kind === 'referral' && !await one(tx, `SELECT 1 FROM referral_rewards WHERE user_id=$1
    AND id::text=split_part($2,':',2) AND status='granted'`, [delivery.user_id, delivery.event_key])) {
    return { code: 'workflow_changed' } as const;
  }
  if (delivery.kind === 'partner' && !await one(tx, `SELECT 1 FROM promoters WHERE user_id=$1
    AND id::text=split_part($2,':',2) AND status='approved'`, [delivery.user_id, delivery.event_key])) {
    return { code: 'workflow_changed' } as const;
  }
  if (delivery.kind === 'premium' && !await one(tx, `SELECT 1 FROM entitlements WHERE user_id=$1
    AND id::text=split_part($2,':',2) AND status='active' AND (expires_at IS NULL OR expires_at>$3)`, [delivery.user_id, delivery.event_key, now])) {
    return { code: 'workflow_changed' } as const;
  }
  if (now.getTime() > delivery.created_at.getTime() + 7 * DAY) return { code: 'workflow_expired' } as const;
  const quietEnd = nextAllowedMinute(now, prefs.timezone, prefs.quiet_start, prefs.quiet_end);
  const sent = await many<{ accepted_at: Date }>(tx, `SELECT accepted_at FROM notification_deliveries
    WHERE user_id=$1 AND channel='email' AND kind<>'confirmation' AND status='accepted'
      AND accepted_at > $2::timestamptz - interval '7 days'
    ORDER BY accepted_at DESC LIMIT $3`, [delivery.user_id, now, prefs.weekly_cap]);
  const weeklyReset = sent.length >= prefs.weekly_cap ? sent[sent.length - 1].accepted_at.getTime() + 7 * DAY : 0;
  const next = Math.max(quietEnd.getTime(), weeklyReset);
  return next > now.getTime() ? { defer: new Date(next) } as const : { email: user.email } as const;
}

function link(base: string, purpose: 'confirm' | 'unsubscribe', delivery: Delivery) {
  const url = new URL('/v1/notifications/' + purpose, base);
  const expiry = purpose === 'confirm' ? delivery.created_at.getTime() + DAY : 253402300799999;
  url.searchParams.set('token', notificationToken(purpose, delivery.user_id, delivery.consent_version, expiry));
  return url.href;
}

async function dispatch(db: Db, id: string, adapter: EmailAdapter, base: string, now: Date) {
  // Persist the start of the provider's retry window before making a network call.
  const delivery = await one<Delivery>(db, `UPDATE notification_deliveries SET
    first_attempt_at=coalesce(first_attempt_at,$2), next_attempt_at=$2::timestamptz + interval '5 minutes'
    WHERE id=$1 AND status='pending' AND next_attempt_at<=$2 RETURNING * `, [id, now]);
  if (!delivery) return;

  await withTx(db, async (tx) => {
    const permitted = await evaluateEmail(tx, delivery, now);
    if (permitted.code) {
      await tx.query("UPDATE notification_deliveries SET status='suppressed',result_code=$2 WHERE id=$1", [id, permitted.code]);
      return;
    }
    if (permitted.defer) {
      await tx.query('UPDATE notification_deliveries SET first_attempt_at=CASE WHEN attempts=0 THEN NULL ELSE first_attempt_at END, next_attempt_at=$2 WHERE id=$1', [id, permitted.defer]);
      return;
    }
    if (delivery.attempts >= 4 || now.getTime() >= delivery.first_attempt_at.getTime() + 23 * HOUR) {
      await tx.query("UPDATE notification_deliveries SET status='failed',result_code='retry_expired' WHERE id=$1", [id]);
      return;
    }

    const [subject, intro] = templates[delivery.kind];
    const confirmation = delivery.kind === 'confirmation';
    const action = link(base, confirmation ? 'confirm' : 'unsubscribe', delivery);
    const result = await adapter({
      idempotencyKey: 'docfix-notification/' + id, to: permitted.email,
      subject, text: intro + '\n\n' + (confirmation ? 'Confirm: ' : 'Unsubscribe: ') + action,
      ...(confirmation ? {} : { unsubscribe: action }),
    });
    const attempts = delivery.attempts + 1;
    if (result.accepted) {
      await tx.query(`UPDATE notification_deliveries SET status='accepted',accepted_at=$2,provider_id=$3,
        attempts=$4,result_code=NULL WHERE id=$1`, [id, now, result.providerId, attempts]);
      return;
    }
    const retry = result.retryable && attempts < 4;
    await tx.query(`UPDATE notification_deliveries SET status=$2,result_code=$3,attempts=$4,next_attempt_at=$5 WHERE id=$1`,
      [id, retry ? 'pending' : 'failed', result.code, attempts, new Date(now.getTime() + attempts * 15 * 60_000)]);
  }, 0);
}

export async function runNotificationBatch(db: Db, adapter: EmailAdapter, base: string, clock = () => new Date()) {
  const connection = await db.connect();
  let locked = false;
  try {
    locked = (await one<{ locked: boolean }>(connection, 'SELECT pg_try_advisory_lock($1) AS locked', [LOCK]))?.locked ?? false;
    if (!locked) return { planned: 0, checked: 0, busy: true };
    const now = clock();
    const planned = await planEmailNotifications(db, now);
    const pending = await many<{ id: string }>(db, `SELECT id FROM notification_deliveries WHERE channel='email'
      AND status='pending' AND next_attempt_at<=$1 ORDER BY next_attempt_at,id LIMIT 50`, [now]);
    for (const { id } of pending) await dispatch(db, id, adapter, base, clock());
    return { planned, checked: pending.length, busy: false };
  } finally {
    if (locked) await connection.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    connection.release();
  }
}
