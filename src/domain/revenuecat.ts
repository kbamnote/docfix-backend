import { timingSafeEqual } from 'node:crypto';
import { decimalToMinor, splitGross } from './money.js';

/**
 * RevenueCat webhook mapping. RevenueCat authenticates webhooks with a static Authorization header
 * value configured in its dashboard; we compare it in constant time. Purchases are already verified
 * by RevenueCat against Google Play / App Store before these events are sent.
 */
export function verifyRevenueCatAuth(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface RcEvent {
  id: string;
  type: string;
  app_user_id: string;
  original_app_user_id?: string;
  product_id: string;
  new_product_id?: string;
  period_type?: string;
  purchased_at_ms?: number;
  expiration_at_ms?: number | null;
  grace_period_expiration_at_ms?: number | null;
  environment: 'SANDBOX' | 'PRODUCTION';
  store?: string;
  transaction_id?: string;
  original_transaction_id?: string;
  price_in_purchased_currency?: number;
  currency?: string;
  tax_percentage?: number;
  commission_percentage?: number;
  cancel_reason?: string;
  event_timestamp_ms: number;
}

export type BillingAction =
  | { kind: 'grant'; txKind: 'initial' | 'renewal' | 'one_time'; willRenew: boolean }
  | { kind: 'set_renewal'; willRenew: boolean }
  | { kind: 'billing_issue' }
  | { kind: 'expire' }
  | { kind: 'refund' }
  | { kind: 'ignore'; reason: string };

/** Decide what a RevenueCat event means for entitlements and the revenue ledger. */
export function mapRcEvent(e: RcEvent): BillingAction {
  switch (e.type) {
    case 'INITIAL_PURCHASE': return { kind: 'grant', txKind: 'initial', willRenew: true };
    case 'RENEWAL': return { kind: 'grant', txKind: 'renewal', willRenew: true };
    // Informational: the following RENEWAL/INITIAL_PURCHASE carries the new product and price.
    // Recording revenue here would double-count it.
    case 'PRODUCT_CHANGE': return { kind: 'ignore', reason: 'product change is applied by the next renewal event' };
    case 'NON_RENEWING_PURCHASE': return { kind: 'grant', txKind: 'one_time', willRenew: false };
    case 'UNCANCELLATION': return { kind: 'set_renewal', willRenew: true };
    case 'CANCELLATION':
      // RevenueCat reports refunds as CANCELLATION with cancel_reason CUSTOMER_SUPPORT.
      return e.cancel_reason === 'CUSTOMER_SUPPORT' ? { kind: 'refund' } : { kind: 'set_renewal', willRenew: false };
    case 'BILLING_ISSUE': return { kind: 'billing_issue' };
    case 'EXPIRATION': return { kind: 'expire' };
    case 'TEST': return { kind: 'ignore', reason: 'test event' };
    default: return { kind: 'ignore', reason: `unhandled type ${e.type}` };
  }
}

/** Revenue amounts for the ledger. Store fee and tax come from RevenueCat's reported percentages. */
export function rcAmounts(e: RcEvent) {
  const gross = decimalToMinor(e.price_in_purchased_currency ?? 0);
  return splitGross(gross, e.tax_percentage ?? 0, e.commission_percentage ?? 0);
}

export const rcEnvironment = (e: RcEvent) => (e.environment === 'PRODUCTION' ? 'production' : 'sandbox');
