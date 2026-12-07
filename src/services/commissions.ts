import { one, many, withTx, type Db, type Tx } from '../db/pool.js';
import { subscriptionCommission, type Program, type PurchaseForCommission } from '../domain/commission.js';
import { AppError, audit, setting } from './core.js';

interface CommissionRules { holding_days: number; min_payout_minor: number }
const DAY = 86_400_000;

/** Called inside the billing transaction for each new purchase. */
export async function recordSubscriptionCommission(tx: Tx, purchaseTxId: string) {
  const p = await one<PurchaseForCommission & { user_id: string; currency: string }>(tx, 'SELECT * FROM purchase_transactions WHERE id = $1', [purchaseTxId]);
  if (!p) return null;
  const attr = await one<{ promoter_id: string | null; created_at: Date }>(tx,
    `SELECT a.promoter_id, a.created_at FROM user_attributions a JOIN promoters pr ON pr.id = a.promoter_id
      WHERE a.user_id = $1 AND a.confidence IN ('confirmed','self_reported') AND pr.status = 'approved'`, [p.user_id]);
  if (!attr?.promoter_id) return null;
  const program = await one<Program & { id: string }>(tx, `SELECT * FROM commission_programs WHERE promoter_id = $1 AND status = 'active'`, [attr.promoter_id]);
  const d = subscriptionCommission(program, p, attr.created_at);
  if (!d.eligible) return null;
  const rules = await setting<CommissionRules>(tx, 'commission_rules');
  return one(tx,
    `INSERT INTO commission_ledger(promoter_id, program_id, purchase_tx_id, kind, gross_minor, tax_minor, platform_fee_minor, net_minor,
        percent_bps, amount_minor, currency, status, eligible_after)
     VALUES ($1,$2,$3,'subscription',$4,$5,$6,$7,$8,$9,$10,'pending',$11)
     ON CONFLICT (purchase_tx_id, kind) DO NOTHING RETURNING id, amount_minor`,
    [attr.promoter_id, program!.id, purchaseTxId, p.gross_minor, p.tax_minor, p.platform_fee_minor, d.netMinor, d.bps, d.amountMinor,
      p.currency, new Date(new Date(p.occurred_at).getTime() + rules.holding_days * DAY)]);
}

/** Fixed reward per verified activation (if the promoter's approved program has one). */
export async function recordActivationCommission(tx: Tx, promoterId: string, userId: string) {
  const program = await one<{ id: string; fixed_per_activation_minor: number }>(tx,
    `SELECT id, fixed_per_activation_minor FROM commission_programs WHERE promoter_id = $1 AND status = 'active'`, [promoterId]);
  if (!program || program.fixed_per_activation_minor <= 0) return null;
  const rules = await setting<CommissionRules>(tx, 'commission_rules');
  return one(tx,
    `INSERT INTO commission_ledger(promoter_id, program_id, activation_user_id, kind, gross_minor, tax_minor, platform_fee_minor, net_minor,
        percent_bps, amount_minor, status, eligible_after)
     VALUES ($1,$2,$3,'activation',0,0,0,0,0,$4,'pending',$5)
     ON CONFLICT (activation_user_id, kind) DO NOTHING RETURNING id`,
    [promoterId, program.id, userId, program.fixed_per_activation_minor, new Date(Date.now() + rules.holding_days * DAY)]);
}

/**
 * Refund/fraud reversal. Unpaid entries are marked reversed. Entries already paid (or locked in a payout)
 * get a negative offsetting entry that nets against the promoter's next payout.
 */
export async function reverseCommissionsForTx(tx: Tx, purchaseTxId: string, reason: string) {
  const entries = await many<{ id: string; status: string; payout_id: string | null; amount_minor: number; promoter_id: string; program_id: string; currency: string }>(tx,
    `SELECT * FROM commission_ledger WHERE purchase_tx_id = $1 AND kind = 'subscription' FOR UPDATE`, [purchaseTxId]);
  for (const c of entries) {
    if (c.status === 'reversed' || c.status === 'rejected') continue;
    if (c.status === 'paid' || c.payout_id) {
      await tx.query(
        `INSERT INTO commission_ledger(promoter_id, program_id, kind, gross_minor, tax_minor, platform_fee_minor, net_minor, percent_bps,
            amount_minor, currency, status, eligible_after, reverses_id)
         VALUES ($1,$2,'reversal',0,0,0,0,0,$3,$4,'approved',now(),$5) ON CONFLICT (reverses_id) DO NOTHING`,
        [c.promoter_id, c.program_id, -c.amount_minor, c.currency, c.id]);
    } else {
      await tx.query(`UPDATE commission_ledger SET status = 'reversed', updated_at = now() WHERE id = $1`, [c.id]);
    }
    await audit(tx, null, 'commission.reverse', 'commission', c.id, { reason });
  }
}

/** Finance approves pending entries whose holding period has passed. Manual action, audited. */
export async function approveEligibleCommissions(db: Db, actorId: string, promoterId?: string) {
  return withTx(db, async (tx) => {
    const r = await tx.query(
      `UPDATE commission_ledger SET status = 'approved', updated_at = now()
        WHERE status = 'pending' AND eligible_after <= now() AND ($1::uuid IS NULL OR promoter_id = $1) RETURNING id`, [promoterId ?? null]);
    await audit(tx, actorId, 'commission.approve_eligible', 'commission', null, { count: r.rowCount, promoterId });
    return r.rowCount ?? 0;
  });
}

/** Creates a payout record (does NOT move money). Locks the entries so they can't be paid twice. */
export async function createPayout(db: Db, actorId: string, promoterId: string) {
  return withTx(db, async (tx) => {
    const promoter = await one<{ status: string }>(tx, 'SELECT status FROM promoters WHERE id = $1', [promoterId]);
    if (promoter?.status !== 'approved') throw new AppError(409, 'promoter_not_approved', 'Promoter is not approved');
    const payoutDetails = await one(tx, 'SELECT 1 FROM promoter_payout_details WHERE promoter_id = $1', [promoterId]);
    if (!payoutDetails) throw new AppError(409, 'no_payout_details', 'Promoter has no verified payout details');
    const entries = await many<{ id: string; amount_minor: number }>(tx,
      `SELECT id, amount_minor FROM commission_ledger WHERE promoter_id = $1 AND status = 'approved' AND payout_id IS NULL AND eligible_after <= now() FOR UPDATE`, [promoterId]);
    const total = entries.reduce((s, e) => s + e.amount_minor, 0);
    const rules = await setting<CommissionRules>(tx, 'commission_rules');
    if (total < rules.min_payout_minor) throw new AppError(409, 'below_threshold', `Payable balance ${total} is below minimum ${rules.min_payout_minor}`);
    const payout = await one<{ id: string }>(tx,
      `INSERT INTO payouts(promoter_id, amount_minor, created_by) VALUES ($1,$2,$3) RETURNING id`, [promoterId, total, actorId]).catch((e) => {
      if ((e as { code?: string }).code === '23505') throw new AppError(409, 'open_payout_exists', 'An open payout already exists for this promoter');
      throw e;
    });
    await tx.query('UPDATE commission_ledger SET payout_id = $1, updated_at = now() WHERE id = ANY($2::uuid[])', [payout!.id, entries.map((e) => e.id)]);
    await audit(tx, actorId, 'payout.create', 'payout', payout!.id, { promoterId, amount_minor: total, entries: entries.length });
    return { id: payout!.id, amountMinor: total, entries: entries.length };
  });
}

/** Maker-checker: the approver must be a different person from the creator (also enforced by DB CHECK). */
export async function approvePayout(db: Db, actorId: string, payoutId: string) {
  return withTx(db, async (tx) => {
    const p = await one<{ status: string; created_by: string }>(tx, 'SELECT status, created_by FROM payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (!p) throw new AppError(404, 'not_found', 'Payout not found');
    if (p.status !== 'pending_approval') throw new AppError(409, 'bad_state', `Payout is ${p.status}`);
    if (p.created_by === actorId) throw new AppError(403, 'maker_checker', 'A payout must be approved by a different person than its creator');
    await tx.query(`UPDATE payouts SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1`, [payoutId, actorId]);
    await audit(tx, actorId, 'payout.approve', 'payout', payoutId);
  });
}

/** Records that money was sent outside the system (bank/UPI reference). Only approved payouts. */
export async function markPayoutPaid(db: Db, actorId: string, payoutId: string, reference: string) {
  if (!/^[A-Za-z0-9\-_/]{4,64}$/.test(reference)) throw new AppError(400, 'bad_reference', 'Enter the bank/UPI transaction reference');
  return withTx(db, async (tx) => {
    const p = await one<{ status: string }>(tx, 'SELECT status FROM payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (!p) throw new AppError(404, 'not_found', 'Payout not found');
    if (p.status !== 'approved') throw new AppError(409, 'bad_state', 'Only approved payouts can be marked paid');
    await tx.query(`UPDATE payouts SET status = 'paid', paid_reference = $2, paid_at = now() WHERE id = $1`, [payoutId, reference]);
    await tx.query(`UPDATE commission_ledger SET status = 'paid', updated_at = now() WHERE payout_id = $1`, [payoutId]);
    await audit(tx, actorId, 'payout.mark_paid', 'payout', payoutId, { reference });
  });
}

export async function cancelPayout(db: Db, actorId: string, payoutId: string) {
  return withTx(db, async (tx) => {
    const p = await one<{ status: string }>(tx, 'SELECT status FROM payouts WHERE id = $1 FOR UPDATE', [payoutId]);
    if (!p || !['pending_approval', 'approved'].includes(p.status)) throw new AppError(409, 'bad_state', 'Payout cannot be cancelled');
    await tx.query(`UPDATE payouts SET status = 'cancelled' WHERE id = $1`, [payoutId]);
    await tx.query(`UPDATE commission_ledger SET payout_id = NULL, updated_at = now() WHERE payout_id = $1`, [payoutId]);
    await audit(tx, actorId, 'payout.cancel', 'payout', payoutId);
  });
}
