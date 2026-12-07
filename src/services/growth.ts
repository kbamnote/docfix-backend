import { one, many, withTx, type Db, type Tx } from '../db/pool.js';
import { generateCode, newlyReachedTiers, normaliseCode, scoreReferral, type ReferralRules, type Tier } from '../domain/referral.js';
import { promoWindow, type EntitlementRow } from '../domain/entitlements.js';
import { verifySsv, type KeyFetcher } from '../domain/admobSsv.js';
import { AppError, audit, setting } from './core.js';
import { lockActiveAccount } from './account.js';
import { recordActivationCommission } from './commissions.js';

export async function ensureReferralCode(db: Db, userId: string): Promise<string> {
  return withTx(db, async (tx) => {
    await lockActiveAccount(tx, userId);
    return allocateReferralCode(tx, userId);
  });
}
async function allocateReferralCode(db: Tx, userId: string): Promise<string> {
  const existing = await one<{ code: string }>(db, 'SELECT code FROM referral_codes WHERE user_id = $1', [userId]);
  if (existing) return existing.code;
  for (let i = 0; i < 5; i++) {
    const code = generateCode(8);
    const r = await db.query('INSERT INTO referral_codes(user_id, code) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING code', [userId, code]);
    if (r.rowCount) return code;
    const again = await one<{ code: string }>(db, 'SELECT code FROM referral_codes WHERE user_id = $1', [userId]);
    if (again) return again.code;
  }
  throw new AppError(500, 'code_generation_failed', 'Could not allocate a referral code');
}

export interface AttributionInput {
  ref?: string; partner?: string;
  utm?: Record<string, string>;
  /** confirmed = from install referrer/deep link; self_reported = user typed the code. */
  confidence: 'confirmed' | 'self_reported';
}

/**
 * First-touch attribution, set once per user. Must be submitted before the user's first successful operation,
 * so codes can't be attached after the fact to claim existing users.
 */
export async function attributeUser(db: Db, userId: string, input: AttributionInput) {
  return withTx(db, async (tx) => {
    await lockActiveAccount(tx, userId);
    const user = await one<{ first_success_at: Date | null; created_at: Date }>(tx, 'SELECT first_success_at, created_at FROM users WHERE id = $1', [userId]);
    if (!user) throw new AppError(404, 'not_found', 'User not found');
    if (user.first_success_at) throw new AppError(409, 'too_late', 'Codes can only be added before your first tool use');
    if (await one(tx, 'SELECT 1 FROM user_attributions WHERE user_id = $1', [userId])) return { status: 'already_attributed' as const };
    const utm = input.utm ?? {};
    const campaign = utm.utm_campaign ? await one<{ id: string; promoter_id: string | null }>(tx, 'SELECT id,promoter_id FROM campaigns WHERE utm_campaign = $1 FOR SHARE', [utm.utm_campaign]) : null;

    const ref = input.ref ? normaliseCode(input.ref) : null;
    if (ref) {
      const owner = await one<{ user_id: string }>(tx, 'SELECT user_id FROM referral_codes WHERE code = $1', [ref]);
      if (!owner) throw new AppError(404, 'invalid_code', 'Referral code not found');
      if (owner.user_id === userId) throw new AppError(400, 'self_referral', 'You cannot use your own referral code');
      await tx.query(`INSERT INTO user_attributions(user_id, source, referrer_user_id, campaign_id, utm, confidence) VALUES ($1,'referral',$2,$3,$4,$5)`,
        [userId, owner.user_id, campaign?.id ?? null, utm, input.confidence]);
      await tx.query('INSERT INTO referral_events(referrer_id, referred_id) VALUES ($1,$2)', [owner.user_id, userId]);
      return { status: 'attributed' as const, source: 'referral' as const };
    }
    const pcode = input.partner ? normaliseCode(input.partner) : null;
    if (pcode) {
      const pr = await one<{ id: string; kind: string; user_id: string }>(tx, `SELECT p.id, p.kind, p.user_id FROM promoters p JOIN users u ON u.id = p.user_id WHERE p.code = $1 AND p.status = 'approved' AND u.status <> 'deleted'`, [pcode]);
      if (!pr) throw new AppError(404, 'invalid_code', 'Partner code not found');
      if (pr.user_id === userId) throw new AppError(400, 'self_referral', 'Promoters cannot attribute themselves');
      const campaignId = campaign && (!campaign.promoter_id || campaign.promoter_id === pr.id) ? campaign.id : null;
      await tx.query(`INSERT INTO user_attributions(user_id, source, promoter_id, campaign_id, utm, confidence) VALUES ($1,$2,$3,$4,$5,$6)`,
        [userId, pr.kind, pr.id, campaignId, utm, input.confidence]);
      return { status: 'attributed' as const, source: pr.kind as 'partner' | 'affiliate' };
    }
    await tx.query(`INSERT INTO user_attributions(user_id, source, campaign_id, utm, confidence) VALUES ($1,$2,$3,$4,$5)`,
      [userId, campaign ? 'campaign' : 'organic', campaign?.id ?? null, utm, campaign ? input.confidence : 'unavailable']);
    return { status: 'attributed' as const, source: campaign ? ('campaign' as const) : ('organic' as const) };
  });
}

/**
 * Server-side record of a successful tool operation. The first one activates the user, which
 * qualifies a pending referral (after fraud checks) and verifies a promoter activation.
 */
export async function recordToolSuccess(db: Db, userId: string, tool: string, now = new Date()) {
  return withTx(db, async (tx) => {
    const u = await one<{ first_success_at: Date | null; created_at: Date; status: string }>(tx,
      'SELECT first_success_at, created_at, status FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!u) throw new AppError(404, 'not_found', 'User not found');
    if (u.status !== 'active') throw new AppError(403, 'inactive', 'Account is not active');
    await tx.query(`INSERT INTO growth_daily_activity(user_id,day)
      SELECT user_id, ($2::timestamptz AT TIME ZONE 'UTC')::date FROM growth_analytics_consent
      WHERE user_id=$1 AND enabled ON CONFLICT DO NOTHING`, [userId, now]);
    if (u.first_success_at) {
      await tx.query(`UPDATE users SET last_activity_at=$2 WHERE id=$1
        AND coalesce(last_activity_at,first_success_at) < $2::timestamptz - interval '1 hour'`, [userId, now]);
      return { firstSuccess: false };
    }
    await tx.query('UPDATE users SET first_success_at = $2, last_activity_at = $2 WHERE id = $1', [userId, now]);
    await audit(tx, userId, 'user.activated', 'user', userId, { tool });

    const attr = await one<{ source: string; promoter_id: string | null }>(tx, 'SELECT source, promoter_id FROM user_attributions WHERE user_id = $1', [userId]);
    if (attr?.promoter_id) {
      const ins = await tx.query('INSERT INTO promoter_activations(user_id, promoter_id, verified_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, attr.promoter_id, now]);
      if (ins.rowCount) await recordActivationCommission(tx, attr.promoter_id, userId);
    }
    const referral = await qualifyReferral(tx, userId, u.created_at, now);
    return { firstSuccess: true, referral };
  });
}

async function qualifyReferral(tx: Tx, referredId: string, signupAt: Date, now: Date) {
  const ev = await one<{ id: string; referrer_id: string; status: string }>(tx, `SELECT id, referrer_id, status FROM referral_events WHERE referred_id = $1 FOR UPDATE`, [referredId]);
  if (!ev || ev.status !== 'pending') return null;
  const rules = await setting<ReferralRules>(tx, 'referral_rules');
  const referrer = await one<{ status: string }>(tx, 'SELECT status FROM users WHERE id = $1', [ev.referrer_id]);
  const today = await one<{ n: number }>(tx,
    `SELECT count(*)::int AS n FROM referral_events WHERE referrer_id = $1 AND status = 'qualified' AND qualified_at >= date_trunc('day', $2::timestamptz)`, [ev.referrer_id, now]);
  const risk = scoreReferral({
    referredAccountAgeMinutes: (now.getTime() - new Date(signupAt).getTime()) / 60000,
    referrerQualifiedToday: today?.n ?? 0,
    referrerSuspended: referrer?.status !== 'active',
    sameContactDomainBurst: false,
    referredWasPreviouslyUser: false,
  }, rules);

  if (risk.reject) {
    await tx.query(`UPDATE referral_events SET status = 'rejected', risk_score = $2, risk_reasons = $3 WHERE id = $1`, [ev.id, risk.score, risk.reasons]);
    return { status: 'rejected', reasons: risk.reasons };
  }
  if (risk.score >= rules.review_score_threshold) {
    await tx.query(`UPDATE referral_events SET status = 'under_review', risk_score = $2, risk_reasons = $3 WHERE id = $1`, [ev.id, risk.score, risk.reasons]);
    await tx.query(`INSERT INTO fraud_cases(subject, subject_ref, score, reasons) VALUES ('referral',$1,$2,$3) ON CONFLICT DO NOTHING`, [ev.id, risk.score, risk.reasons]);
    return { status: 'under_review', reasons: risk.reasons };
  }
  await tx.query(`UPDATE referral_events SET status = 'qualified', qualified_at = $2, risk_score = $3, risk_reasons = $4 WHERE id = $1`, [ev.id, now, risk.score, risk.reasons]);
  const granted = await grantTierRewards(tx, ev.referrer_id, now);
  return { status: 'qualified', granted };
}

/** Grants each milestone once (unique constraint). Exposed for manual-review approval too. */
export async function grantTierRewards(tx: Tx, referrerId: string, now = new Date()) {
  const tiers = await setting<Tier[]>(tx, 'referral_tiers');
  const rules = await setting<ReferralRules>(tx, 'referral_rules');
  const count = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM referral_events WHERE referrer_id = $1 AND status = 'qualified'`, [referrerId]))!.n;
  const already = await many<{ tier_count: number }>(tx, 'SELECT tier_count FROM referral_rewards WHERE user_id = $1', [referrerId]);
  const highestGranted = Math.max(0, ...already.map((a) => a.tier_count));
  const granted: Tier[] = [];
  for (const t of newlyReachedTiers(tiers, highestGranted, count)) {
    const expires = new Date(now.getTime() + rules.reward_expiry_days * 86_400_000);
    const reward = await one<{ id: string }>(tx,
      `INSERT INTO referral_rewards(user_id, tier_count, reward_type, amount, expires_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [referrerId, t.count, t.type, t.amount, t.type === 'credits' ? expires : null]);
    if (!reward) continue;
    if (t.type === 'credits') {
      await tx.query(`INSERT INTO credit_ledger(user_id, delta, reason, ref) VALUES ($1,$2,'referral_reward',$3)`, [referrerId, t.amount, reward.id]);
    } else {
      const rows = await many<EntitlementRow>(tx,
        `SELECT e.plan_id, p.tier, e.source, e.status, e.starts_at, e.expires_at, e.grace_until, e.will_renew FROM entitlements e JOIN subscription_plans p ON p.id = e.plan_id WHERE e.user_id = $1`, [referrerId]);
      const w = promoWindow(rows, t.amount, now);
      await tx.query(`INSERT INTO entitlements(user_id, plan_id, source, source_ref, starts_at, expires_at) VALUES ($1,'pro','promo_referral',$2,$3,$4)`,
        [referrerId, reward.id, w.startsAt, w.expiresAt]);
    }
    await audit(tx, null, 'referral.reward', 'user', referrerId, { tier: t.count, type: t.type, amount: t.amount });
    granted.push(t);
  }
  return granted;
}

/** Reverse a referral found to be fraudulent: removes its credits/promo time if a milestone depended on it. */
export async function reverseReferral(db: Db, actorId: string, referralEventId: string, reason: string) {
  return withTx(db, async (tx) => {
    const ev = await one<{ referrer_id: string; status: string }>(tx, 'SELECT referrer_id, status FROM referral_events WHERE id = $1 FOR UPDATE', [referralEventId]);
    if (!ev) throw new AppError(404, 'not_found', 'Referral not found');
    if (ev.status !== 'qualified') throw new AppError(409, 'bad_state', `Referral is ${ev.status}`);
    await tx.query(`UPDATE referral_events SET status = 'reversed' WHERE id = $1`, [referralEventId]);
    const count = (await one<{ n: number }>(tx, `SELECT count(*)::int AS n FROM referral_events WHERE referrer_id = $1 AND status = 'qualified'`, [ev.referrer_id]))!.n;
    const toReverse = await many<{ id: string; reward_type: string; amount: number }>(tx,
      `SELECT id, reward_type, amount FROM referral_rewards WHERE user_id = $1 AND tier_count > $2 AND status = 'granted'`, [ev.referrer_id, count]);
    for (const r of toReverse) {
      await tx.query(`UPDATE referral_rewards SET status = 'reversed' WHERE id = $1`, [r.id]);
      if (r.reward_type === 'credits') await tx.query(`INSERT INTO credit_ledger(user_id, delta, reason, ref) VALUES ($1,$2,'reversal',$3) ON CONFLICT DO NOTHING`, [ev.referrer_id, -r.amount, r.id]);
      else await tx.query(`UPDATE entitlements SET status = 'revoked', updated_at = now() WHERE source = 'promo_referral' AND source_ref = $1`, [r.id]);
    }
    await audit(tx, actorId, 'referral.reverse', 'referral_event', referralEventId, { reason, rewardsReversed: toReverse.length });
    return { rewardsReversed: toReverse.length };
  });
}

export async function approveReviewedReferral(db: Db, actorId: string, referralEventId: string) {
  return withTx(db, async (tx) => {
    const ev = await one<{ referrer_id: string; status: string }>(tx, 'SELECT referrer_id, status FROM referral_events WHERE id = $1 FOR UPDATE', [referralEventId]);
    if (ev?.status !== 'under_review') throw new AppError(409, 'bad_state', 'Referral is not under review');
    await tx.query(`UPDATE referral_events SET status = 'qualified', qualified_at = now() WHERE id = $1`, [referralEventId]);
    await tx.query(`UPDATE fraud_cases SET status = 'cleared', reviewed_by = $2 WHERE subject = 'referral' AND subject_ref = $1`, [referralEventId, actorId]);
    await audit(tx, actorId, 'referral.approve_review', 'referral_event', referralEventId);
    return grantTierRewards(tx, ev.referrer_id);
  });
}

export async function creditBalance(db: Db | Tx, userId: string): Promise<number> {
  return (await one<{ n: number }>(db, 'SELECT coalesce(sum(delta),0)::int AS n FROM credit_ledger WHERE user_id = $1', [userId]))!.n;
}

/** AdMob SSV callback → verified, idempotent (transaction_id), capped credit grant. Paid users get none (no ads). */
export async function handleAdReward(db: Db, rawQuery: string, keys: KeyFetcher) {
  const p = await verifySsv(rawQuery, keys);
  return withTx(db, async (tx) => {
    const cfg = await setting<{ daily_cap_per_user: number; credits_per_reward: number }>(tx, 'ad_rewards');
    const user = await one<{ id: string; status: string }>(tx, 'SELECT id, status FROM users WHERE id::text = $1', [p.userId]);
    const reject = async (reason: string) => {
      const r = await tx.query(`INSERT INTO ad_reward_events(transaction_id, user_id, ad_unit, reward_item, reward_amount, granted, reject_reason)
        VALUES ($1,$2,$3,$4,0,false,$5) ON CONFLICT DO NOTHING`, [p.transactionId, user!.id, p.adUnit, p.rewardItem, reason]);
      return { granted: false, reason, duplicate: r.rowCount === 0 };
    };
    if (!user) throw new AppError(404, 'unknown_user', 'Unknown user in SSV callback');
    if (await one(tx, 'SELECT 1 FROM ad_reward_events WHERE transaction_id = $1', [p.transactionId])) return { granted: false, duplicate: true };
    if (user.status !== 'active') return reject('user not active');
    const today = (await one<{ n: number }>(tx,
      `SELECT count(*)::int AS n FROM ad_reward_events WHERE user_id = $1 AND granted AND created_at >= date_trunc('day', now())`, [user.id]))!.n;
    if (today >= cfg.daily_cap_per_user) return reject('daily cap reached');
    await tx.query(`INSERT INTO ad_reward_events(transaction_id, user_id, ad_unit, reward_item, reward_amount, granted) VALUES ($1,$2,$3,$4,$5,true)`,
      [p.transactionId, user.id, p.adUnit, p.rewardItem, cfg.credits_per_reward]);
    await tx.query(`INSERT INTO credit_ledger(user_id, delta, reason, ref) VALUES ($1,$2,'rewarded_ad',$3)`, [user.id, cfg.credits_per_reward, p.transactionId]);
    return { granted: true, credits: cfg.credits_per_reward };
  });
}
