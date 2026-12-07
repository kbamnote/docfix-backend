import { applyBps, assertMinor } from './money.js';

export interface Program {
  percent_bps: number;
  recurring: boolean;
  recurring_months: number | null;
  fixed_per_activation_minor: number;
  status: 'draft' | 'active' | 'ended';
  valid_from: Date | null;
  valid_to: Date | null;
}

export interface PurchaseForCommission {
  kind: 'initial' | 'renewal' | 'product_change' | 'one_time' | 'refund';
  gross_minor: number;
  tax_minor: number;
  platform_fee_minor: number;
  net_minor: number;
  occurred_at: Date;
  environment: 'sandbox' | 'production';
}

export type CommissionDecision =
  | { eligible: true; amountMinor: number; netMinor: number; bps: number }
  | { eligible: false; reason: string };

/**
 * Commission on eligible net revenue (gross − tax − platform fee).
 * Sandbox purchases, inactive programs and out-of-window renewals earn nothing.
 */
export function subscriptionCommission(p: Program | null, tx: PurchaseForCommission, attributedAt: Date): CommissionDecision {
  if (!p || p.status !== 'active') return { eligible: false, reason: 'no active approved program' };
  if (tx.environment !== 'production') return { eligible: false, reason: 'sandbox transaction' };
  if (tx.kind === 'refund') return { eligible: false, reason: 'refunds are handled as reversals' };
  if (p.valid_from && tx.occurred_at < p.valid_from) return { eligible: false, reason: 'before program start' };
  if (p.valid_to && tx.occurred_at > p.valid_to) return { eligible: false, reason: 'after program end' };
  if (tx.kind === 'renewal') {
    if (!p.recurring) return { eligible: false, reason: 'program is not recurring' };
    if (p.recurring_months !== null && monthsBetween(attributedAt, tx.occurred_at) >= p.recurring_months) {
      return { eligible: false, reason: 'recurring window ended' };
    }
  }
  if (p.percent_bps === 0) return { eligible: false, reason: 'program has no revenue share' };
  assertMinor(tx.net_minor);
  if (tx.net_minor !== tx.gross_minor - tx.tax_minor - tx.platform_fee_minor) throw new Error('net does not reconcile with gross − tax − fee');
  const amount = applyBps(Math.max(0, tx.net_minor), p.percent_bps);
  if (amount === 0) return { eligible: false, reason: 'zero commission' };
  return { eligible: true, amountMinor: amount, netMinor: tx.net_minor, bps: p.percent_bps };
}

export function monthsBetween(a: Date, b: Date) {
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) - (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
}

/** Payable now: approved, past holding period, not already in a payout. Reversals net against it. */
export function payableBalance(entries: { amount_minor: number; status: string; payout_id: string | null; eligible_after: Date }[], now = new Date()) {
  return entries
    .filter((e) => e.status === 'approved' && e.payout_id === null && e.eligible_after <= now)
    .reduce((s, e) => s + e.amount_minor, 0);
}
