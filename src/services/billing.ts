import { withTx, one, many, type Db, type Tx } from '../db/pool.js';
import { mapRcEvent, rcAmounts, rcEnvironment, type RcEvent } from '../domain/revenuecat.js';
import { resolveEntitlement, type EntitlementRow } from '../domain/entitlements.js';
import { audit, isUuid } from './core.js';
import { recordSubscriptionCommission, reverseCommissionsForTx } from './commissions.js';

export type WebhookResult = { status: 'processed' | 'duplicate' | 'ignored' | 'unknown_user'; detail?: string };

/** Idempotent: the same RevenueCat event id is processed at most once (unique constraint + same transaction). */
export async function processRevenueCatEvent(db: Db, e: RcEvent): Promise<WebhookResult> {
  return withTx(db, async (tx) => {
    const userId = isUuid(e.app_user_id) ? e.app_user_id : null;
    const user = userId ? await one(tx, 'SELECT id FROM users WHERE id = $1', [userId]) : null;
    const ins = await tx.query(
      `INSERT INTO billing_events(provider, external_id, event_type, environment, user_id, payload)
       VALUES ('revenuecat',$1,$2,$3,$4,$5) ON CONFLICT (provider, external_id) DO NOTHING RETURNING id`,
      [e.id, e.type, rcEnvironment(e), user ? userId : null, e],
    );
    if (ins.rowCount === 0) return { status: 'duplicate' };
    if (!user) return { status: 'unknown_user', detail: 'app_user_id is not a DocFix user id; stored for review' };

    const action = mapRcEvent(e);
    if (action.kind === 'ignore') return { status: 'ignored', detail: action.reason };
    const ref = e.original_transaction_id ?? e.transaction_id ?? e.id;

    if (action.kind === 'grant') {
      const product = await one<{ plan_id: string; period: string }>(tx, 'SELECT plan_id, period FROM store_products WHERE product_id = $1', [e.product_id]);
      if (!product) return { status: 'ignored', detail: `unknown product ${e.product_id}` };
      const expires = e.expiration_at_ms ? new Date(e.expiration_at_ms) : null;
      await tx.query(
        `INSERT INTO entitlements(user_id, plan_id, source, source_ref, starts_at, expires_at, grace_until, will_renew, status)
         VALUES ($1,$2,'store',$3,$4,$5,NULL,$6,'active')
         ON CONFLICT (source, source_ref) WHERE source IN ('store','web')
         DO UPDATE SET plan_id = EXCLUDED.plan_id, expires_at = EXCLUDED.expires_at, grace_until = NULL,
                       will_renew = EXCLUDED.will_renew, status = 'active', updated_at = now()`,
        [userId, product.plan_id, ref, new Date(e.purchased_at_ms ?? e.event_timestamp_ms), expires, action.willRenew],
      );
      const amt = rcAmounts(e);
      const txRow = await one<{ id: string }>(tx,
        `INSERT INTO purchase_transactions(user_id, provider, store, transaction_id, original_transaction_id, product_id, kind, environment,
            currency, gross_minor, tax_minor, platform_fee_minor, net_minor, period_months, occurred_at)
         VALUES ($1,'revenuecat',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (provider, transaction_id, kind) DO NOTHING RETURNING id`,
        [userId, e.store ?? null, e.transaction_id ?? e.id, e.original_transaction_id ?? null, e.product_id, action.txKind, rcEnvironment(e),
          e.currency ?? 'INR', amt.gross, amt.tax, amt.platformFee, amt.net, product.period === 'yearly' ? 12 : product.period === 'monthly' ? 1 : null,
          new Date(e.purchased_at_ms ?? e.event_timestamp_ms)]);
      if (txRow) await recordSubscriptionCommission(tx, txRow.id);
    } else if (action.kind === 'set_renewal') {
      await tx.query(`UPDATE entitlements SET will_renew = $3, updated_at = now() WHERE user_id = $1 AND source = 'store' AND source_ref = $2`, [userId, ref, action.willRenew]);
    } else if (action.kind === 'billing_issue') {
      const grace = e.grace_period_expiration_at_ms ? new Date(e.grace_period_expiration_at_ms) : null;
      await tx.query(`UPDATE entitlements SET status = 'billing_issue', grace_until = $3, updated_at = now() WHERE user_id = $1 AND source = 'store' AND source_ref = $2`, [userId, ref, grace]);
    } else if (action.kind === 'expire') {
      await tx.query(`UPDATE entitlements SET status = 'expired', will_renew = false, updated_at = now() WHERE user_id = $1 AND source = 'store' AND source_ref = $2`, [userId, ref]);
    } else if (action.kind === 'refund') {
      await handleRefund(tx, userId!, e, ref);
    }
    await audit(tx, null, `billing.${e.type.toLowerCase()}`, 'user', userId, { event_id: e.id, product: e.product_id, env: rcEnvironment(e) });
    return { status: 'processed' };
  });
}

async function handleRefund(tx: Tx, userId: string, e: RcEvent, ref: string) {
  await tx.query(`UPDATE entitlements SET status = 'refunded', will_renew = false, updated_at = now() WHERE user_id = $1 AND source = 'store' AND source_ref = $2`, [userId, ref]);
  // The refunded transaction: the specific one if given, otherwise the latest charge on this subscription.
  const original = await one<{ id: string; gross_minor: number; tax_minor: number; platform_fee_minor: number; net_minor: number; currency: string; product_id: string; environment: string }>(tx,
    `SELECT * FROM purchase_transactions WHERE user_id = $1 AND kind <> 'refund'
       AND (transaction_id = $2 OR original_transaction_id = $3 OR transaction_id = $3)
     ORDER BY occurred_at DESC LIMIT 1`, [userId, e.transaction_id ?? '', ref]);
  if (!original) return;
  await tx.query(
    `INSERT INTO purchase_transactions(user_id, provider, store, transaction_id, original_transaction_id, product_id, kind, environment, currency,
        gross_minor, tax_minor, platform_fee_minor, net_minor, occurred_at)
     VALUES ($1,'revenuecat',$2,$3,$4,$5,'refund',$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
    [userId, e.store ?? null, e.transaction_id ?? original.id, ref, original.product_id, original.environment, original.currency,
      -original.gross_minor, -original.tax_minor, -original.platform_fee_minor, -original.net_minor, new Date(e.event_timestamp_ms)]);
  await reverseCommissionsForTx(tx, original.id, 'refund');
}

export async function effectiveEntitlement(db: Db | Tx, userId: string, now = new Date()) {
  const rows = await many<EntitlementRow>(db,
    `SELECT e.plan_id, p.tier, e.source, e.status, e.starts_at, e.expires_at, e.grace_until, e.will_renew
       FROM entitlements e JOIN subscription_plans p ON p.id = e.plan_id WHERE e.user_id = $1`, [userId]);
  const eff = resolveEntitlement(rows, now);
  const plan = await one(db, 'SELECT * FROM subscription_plans WHERE id = $1', [eff.planId]);
  return { ...eff, limits: plan };
}
