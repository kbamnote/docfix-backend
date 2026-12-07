import { many, one, withTx, type Db, type Tx } from '../db/pool.js';
import { AppError, audit } from './core.js';

export async function lockActiveAccount(tx: Tx, userId: string) {
  const account = await one<{ status: string }>(tx, 'SELECT status FROM users WHERE id = $1 FOR SHARE', [userId]);
  if (account?.status !== 'active') throw new AppError(401, 'inactive', 'Account is not active');
}

export async function exportAccount(db: Db, userId: string) {
  return withTx(db, async (tx) => {
    await lockActiveAccount(tx, userId);
    const params = [userId];
    const account = await one(tx, `SELECT id, email, phone, display_name, country, timezone, status, first_success_at, created_at
      FROM users WHERE id = $1`, params);
    const promoter = await one(tx, `SELECT p.kind, p.code, p.business_name, p.owner_name, p.category, p.city, p.state, p.country,
      p.address, p.gstin, p.channel_url, p.status, p.created_at, d.method AS payout_method, d.details_masked
      FROM promoters p LEFT JOIN promoter_payout_details d ON d.promoter_id = p.id WHERE p.user_id = $1`, params);
    const permissions = await many(tx, 'SELECT role FROM user_roles WHERE user_id = $1 ORDER BY role', params);
    return {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      account,
      roles: permissions.map((row) => row.role),
      devices: await many(tx, 'SELECT platform, created_at, last_used_at FROM device_credentials WHERE user_id = $1 ORDER BY created_at', params),
      entitlements: await many(tx, `SELECT plan_id, source, starts_at, expires_at, grace_until, will_renew, status
        FROM entitlements WHERE user_id = $1 ORDER BY starts_at, id`, params),
      purchases: await many(tx, `SELECT provider, store, transaction_id, product_id, kind, environment, currency,
        gross_minor, tax_minor, platform_fee_minor, net_minor, occurred_at
        FROM purchase_transactions WHERE user_id = $1 ORDER BY occurred_at, id`, params),
      credits: await many(tx, 'SELECT delta, reason, created_at FROM credit_ledger WHERE user_id = $1 ORDER BY created_at, id', params),
      ad_rewards: await many(tx, `SELECT reward_item, reward_amount, granted, created_at FROM ad_reward_events
        WHERE user_id = $1 ORDER BY created_at, transaction_id`, params),
      attribution: await one(tx, 'SELECT source, confidence, created_at FROM user_attributions WHERE user_id = $1', params),
      referral_code: (await one<{ code: string }>(tx, 'SELECT code FROM referral_codes WHERE user_id = $1', params))?.code ?? null,
      referrals: await many(tx, `SELECT CASE WHEN referrer_id = $1 THEN 'outbound' ELSE 'inbound' END AS direction,
        status, created_at, qualified_at FROM referral_events WHERE referrer_id = $1 OR referred_id = $1 ORDER BY created_at, id`, params),
      referral_rewards: await many(tx, `SELECT tier_count, reward_type, amount, status, expires_at, created_at
        FROM referral_rewards WHERE user_id = $1 ORDER BY tier_count`, params),
      analytics: await many(tx, `SELECT name, platform, occurred_at FROM analytics_events WHERE user_id = $1 ORDER BY occurred_at, event_id`, params),
      support_tickets: await many(tx, `SELECT id, contact_email, category, description, status, created_at, updated_at
        FROM support_tickets WHERE user_id = $1 ORDER BY id`, params),
      analytics_consent: await one(tx, 'SELECT enabled,updated_at FROM growth_analytics_consent WHERE user_id=$1', params),
      tool_active_days: (await many<{ day: string }>(tx, `SELECT to_char(day,'YYYY-MM-DD') AS day
        FROM growth_daily_activity WHERE user_id=$1 ORDER BY day`, params)).map((row) => row.day),
      notification_preferences: await many(tx, `SELECT channel, enabled, timezone, quiet_start, quiet_end, weekly_cap, confirmed_at
        FROM notification_preferences WHERE user_id=$1 ORDER BY channel`, params),
      notification_consent: await many(tx, 'SELECT channel,decision,source,recorded_at FROM notification_consents WHERE user_id=$1 ORDER BY id', params),
      promoter,
      commissions: promoter ? await many(tx, `SELECT c.kind, c.amount_minor, c.currency, c.status, c.eligible_after, c.created_at
        FROM commission_ledger c JOIN promoters p ON p.id = c.promoter_id WHERE p.user_id = $1 ORDER BY c.created_at, c.id`, params) : [],
      payouts: promoter ? await many(tx, `SELECT t.amount_minor, t.currency, t.status, t.created_at, t.paid_at
        FROM payouts t JOIN promoters p ON p.id = t.promoter_id WHERE p.user_id = $1 ORDER BY t.created_at, t.id`, params) : [],
    };
  });
}

export async function deleteAccount(db: Db, userId: string, mfa: boolean) {
  return withTx(db, async (tx) => {
    const account = await one<{ status: string; mfa_enabled: boolean }>(tx, `SELECT u.status,
      EXISTS (SELECT 1 FROM password_credentials c WHERE c.user_id = u.id AND c.totp_enabled_at IS NOT NULL) AS mfa_enabled
      FROM users u WHERE u.id = $1 FOR UPDATE OF u`, [userId]);
    // A concurrent request may have authenticated before the first deletion committed.
    if (account?.status === 'deleted') return;
    if (account?.status !== 'active') throw new AppError(401, 'inactive', 'Account is not active');
    if (account.mfa_enabled && !mfa) throw new AppError(403, 'mfa_required', 'Sign in with two-factor authentication to delete your account');
    const params = [userId];
    if (await one(tx, "SELECT 1 FROM user_roles WHERE user_id = $1 AND role = 'super_admin'", params)
      && !await one(tx, `SELECT 1 FROM user_roles r JOIN users u ON u.id = r.user_id
        WHERE r.user_id <> $1 AND r.role = 'super_admin' AND u.status = 'active' LIMIT 1`, params)) {
      throw new AppError(409, 'last_super_admin', 'Assign another active super admin before deleting this account');
    }

    await tx.query(`UPDATE users SET status = 'deleted', deleted_at = now(), email = NULL, phone = NULL,
      display_name = NULL, country = '', timezone = 'UTC', auth_version = auth_version + 1 WHERE id = $1`, params);
    await tx.query('DELETE FROM growth_daily_activity WHERE user_id = $1', params);
    await tx.query('DELETE FROM growth_analytics_consent WHERE user_id = $1', params);
    await tx.query('DELETE FROM notification_preferences WHERE user_id = $1', params);
    await tx.query("UPDATE notification_deliveries SET status='suppressed',result_code='inactive_account' WHERE user_id=$1 AND status='pending'", params);
    await tx.query('DELETE FROM auth_sessions WHERE user_id = $1', params);
    await tx.query('DELETE FROM password_credentials WHERE user_id = $1', params);
    await tx.query('DELETE FROM device_credentials WHERE user_id = $1', params);
    await tx.query('DELETE FROM user_roles WHERE user_id = $1', params);
    await tx.query('DELETE FROM referral_codes WHERE user_id = $1', params);
    await tx.query(`UPDATE promoters SET business_name = 'Deleted account', owner_name = '', category = '', city = '',
      state = '', country = '', address = NULL, gstin = NULL, channel_url = NULL WHERE user_id = $1`, params);
    await tx.query("UPDATE user_attributions SET utm = '{}' WHERE user_id = $1", params);
    await tx.query("UPDATE analytics_events SET user_id = NULL, anon_id = NULL, props = '{}' WHERE user_id = $1", params);
    await tx.query(`UPDATE support_tickets SET user_id = NULL, contact_email = NULL, description = '[Account data removed]',
      resolution_notes = NULL, status = 'closed', updated_at = now() WHERE user_id = $1`, params);
    await audit(tx, userId, 'account.deleted', 'user', userId);
  });
}
