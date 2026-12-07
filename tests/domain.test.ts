import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { applyBps, decimalToMinor, splitGross, assertMinor } from '../src/domain/money.js';
import { subscriptionCommission, monthsBetween, payableBalance, type Program } from '../src/domain/commission.js';
import { resolveEntitlement, promoWindow, type EntitlementRow } from '../src/domain/entitlements.js';
import { newlyReachedTiers, normaliseCode, scoreReferral, generateCode } from '../src/domain/referral.js';
import { buildCampaignUrl, qrTarget } from '../src/domain/campaign.js';
import { simulate, scenario, type SimInput } from '../src/domain/simulator.js';
import { mapRcEvent, rcAmounts, verifyRevenueCatAuth, type RcEvent } from '../src/domain/revenuecat.js';
import { verifyRazorpaySignature } from '../src/domain/razorpay.js';
import { can } from '../src/domain/rbac.js';

describe('money (integer paise only)', () => {
  it('converts provider decimals exactly', () => {
    expect(decimalToMinor(149)).toBe(14900);
    expect(decimalToMinor('999.00')).toBe(99900);
    expect(decimalToMinor(0.1 + 0.2)).toBe(30); // float noise does not leak in
    expect(decimalToMinor('12.345')).toBe(1235); // half-up
    expect(decimalToMinor('-149')).toBe(-14900);
    expect(() => decimalToMinor('abc')).toThrow();
  });
  it('applies basis points with integer floor', () => {
    expect(applyBps(10000, 1500)).toBe(1500);
    expect(applyBps(10001, 1500)).toBe(1500);
    expect(applyBps(9_000_000_000_000, 2500)).toBe(2_250_000_000_000);
    expect(() => applyBps(10.5, 100)).toThrow();
  });
  it('splits gross into tax + fee + net that always reconcile', () => {
    for (const g of [14900, 99900, 29900, 199900, 1, 7]) {
      const s = splitGross(g, 0.1525, 0.15);
      expect(s.tax + s.platformFee + s.net).toBe(g);
      expect([s.tax, s.platformFee, s.net].every(Number.isInteger)).toBe(true);
    }
  });
  it('rejects non-integer ledger values', () => expect(() => assertMinor(1.5)).toThrow());
});

const prog = (o: Partial<Program> = {}): Program => ({
  percent_bps: 1500, recurring: false, recurring_months: null, fixed_per_activation_minor: 0, status: 'active', valid_from: null, valid_to: null, ...o,
});
const tx = (o = {}) => ({ kind: 'initial' as const, gross_minor: 14900, tax_minor: 2272, platform_fee_minor: 1894, net_minor: 10734, occurred_at: new Date('2026-12-15'), environment: 'production' as const, ...o });

describe('commission rules', () => {
  it('pays a % of eligible net revenue', () => {
    expect(subscriptionCommission(prog(), tx(), new Date('2026-12-01'))).toEqual({ eligible: true, amountMinor: 1610, netMinor: 10734, bps: 1500 });
  });
  it('pays nothing without an active approved program', () => {
    expect(subscriptionCommission(null, tx(), new Date()).eligible).toBe(false);
    expect(subscriptionCommission(prog({ status: 'draft' }), tx(), new Date()).eligible).toBe(false);
  });
  it('never pays on sandbox purchases', () => {
    expect(subscriptionCommission(prog(), tx({ environment: 'sandbox' }), new Date())).toMatchObject({ eligible: false, reason: 'sandbox transaction' });
  });
  it('pays renewals only for recurring programs within the window', () => {
    const at = new Date('2026-01-10');
    expect(subscriptionCommission(prog(), tx({ kind: 'renewal' }), at).eligible).toBe(false);
    expect(subscriptionCommission(prog({ recurring: true, recurring_months: 12 }), tx({ kind: 'renewal', occurred_at: new Date('2026-12-09') }), at).eligible).toBe(true);
    expect(subscriptionCommission(prog({ recurring: true, recurring_months: 12 }), tx({ kind: 'renewal', occurred_at: new Date('2027-01-10') }), at).eligible).toBe(false);
  });
  it('refuses to compute on unreconciled amounts', () => {
    expect(() => subscriptionCommission(prog(), tx({ net_minor: 9999 }), new Date())).toThrow(/reconcile/);
  });
  it('counts months correctly', () => {
    expect(monthsBetween(new Date('2026-01-31'), new Date('2026-02-28'))).toBe(0);
    expect(monthsBetween(new Date('2026-01-15'), new Date('2027-01-15'))).toBe(12);
  });
  it('payable balance = approved, unlocked, past holding, net of reversals', () => {
    const now = new Date('2027-01-01');
    const past = new Date('2026-12-01');
    expect(payableBalance([
      { amount_minor: 1000, status: 'approved', payout_id: null, eligible_after: past },
      { amount_minor: -300, status: 'approved', payout_id: null, eligible_after: past },
      { amount_minor: 500, status: 'pending', payout_id: null, eligible_after: past },
      { amount_minor: 700, status: 'approved', payout_id: 'x', eligible_after: past },
      { amount_minor: 900, status: 'approved', payout_id: null, eligible_after: new Date('2027-02-01') },
    ], now)).toBe(700);
  });
});

const now = new Date('2026-12-01T00:00:00Z');
const d = (days: number) => new Date(now.getTime() + days * 86400_000);
const ent = (o: Partial<EntitlementRow>): EntitlementRow => ({ plan_id: 'pro', tier: 1, source: 'store', status: 'active', starts_at: d(-10), expires_at: d(20), grace_until: null, will_renew: true, ...o });

describe('entitlements', () => {
  it('defaults to free', () => expect(resolveEntitlement([], now)).toMatchObject({ planId: 'free', paid: false }));
  it('picks the highest valid tier', () => {
    expect(resolveEntitlement([ent({}), ent({ plan_id: 'business', tier: 2, expires_at: d(5) })], now).planId).toBe('business');
  });
  it('honours store billing grace periods', () => {
    const r = resolveEntitlement([ent({ status: 'billing_issue', expires_at: d(-1), grace_until: d(2) })], now);
    expect(r).toMatchObject({ planId: 'pro', inGracePeriod: true });
    expect(resolveEntitlement([ent({ status: 'billing_issue', expires_at: d(-3), grace_until: d(-1) })], now).planId).toBe('free');
  });
  it('drops refunded, revoked and expired rows', () => {
    for (const status of ['refunded', 'revoked', 'expired'] as const) expect(resolveEntitlement([ent({ status })], now).planId).toBe('free');
  });
  it('prefers paid over promo at the same tier', () => {
    expect(resolveEntitlement([ent({ source: 'promo_referral', expires_at: d(60) }), ent({})], now).source).toBe('store');
  });
  it('promo days start after paid time, so they never overlap a subscription', () => {
    const w = promoWindow([ent({ expires_at: d(20) })], 7, now);
    expect(w.startsAt).toEqual(d(20));
    expect(w.expiresAt).toEqual(d(27));
    expect(promoWindow([], 3, now).startsAt).toEqual(now);
  });
});

describe('referral rules', () => {
  const tiers = [{ count: 1, type: 'credits' as const, amount: 5 }, { count: 3, type: 'pro_days' as const, amount: 3 }, { count: 5, type: 'pro_days' as const, amount: 7 }];
  it('finds newly reached milestones only', () => {
    expect(newlyReachedTiers(tiers, 0, 1).map((t) => t.count)).toEqual([1]);
    expect(newlyReachedTiers(tiers, 1, 2)).toEqual([]);
    expect(newlyReachedTiers(tiers, 1, 5).map((t) => t.count)).toEqual([3, 5]);
  });
  it('normalises typed codes', () => {
    expect(normaliseCode(' ab12-cd34 ')).toBe('AB12CD34');
    expect(normaliseCode('x')).toBeNull();
    expect(normaliseCode("'; DROP")).toBeNull();
    expect(generateCode()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });
  const rules = { max_qualified_per_referrer_per_day: 10, review_score_threshold: 50, reward_expiry_days: 90 };
  const sig = { referredAccountAgeMinutes: 60, referrerQualifiedToday: 0, referrerSuspended: false, sameContactDomainBurst: false, referredWasPreviouslyUser: false };
  it('scores risk without fingerprinting', () => {
    expect(scoreReferral(sig, rules).score).toBe(0);
    expect(scoreReferral({ ...sig, referredAccountAgeMinutes: 1 }, rules).score).toBe(30);
    expect(scoreReferral({ ...sig, referrerQualifiedToday: 10 }, rules).score).toBeGreaterThanOrEqual(50);
    expect(scoreReferral({ ...sig, referrerSuspended: true }, rules).reject).toBe(true);
  });
});

describe('campaign URLs', () => {
  it('builds slugged UTM links that the website attribution accepts', () => {
    const u = new URL(buildCampaignUrl({ baseUrl: 'https://docfix.ai', path: '/resize-image-to-20kb', utm_source: 'Print Shop', utm_medium: 'QR', utm_campaign: 'Nagpur Pilot Dec', partner: 'pab12cd' }));
    expect(u.pathname).toBe('/resize-image-to-20kb');
    expect(u.searchParams.get('utm_campaign')).toBe('nagpur_pilot_dec');
    expect(u.searchParams.get('partner')).toBe('PAB12CD');
    for (const [, v] of u.searchParams) expect(v).toMatch(/^[A-Za-z0-9_\-.]{1,64}$/);
  });
  it('makes short QR targets', () => expect(qrTarget('https://docfix.ai', 'pab12cd')).toBe('https://docfix.ai/r/PAB12CD'));
});

const sim: SimInput = {
  monthlyActiveUsers: 10000, paidConversionPct: 2, yearlyShareOfPaidPct: 50, monthlyPriceMinor: 14900, yearlyPriceMinor: 99900,
  adRevenuePerFreeMauMinor: 300, monthlyChurnPct: 8, refundRatePct: 0, platformFeePct: 15, gstPct: 18, aiCostPerPaidUserMinor: 1000,
  infraMonthlyMinor: 200000, marketingMonthlyMinor: 1000000, staffMonthlyMinor: 0, promoterCommissionPct: 0, newPayingUsersPerMonth: 50,
};
describe('simulator (hypothetical)', () => {
  it('normalises yearly plans to monthly revenue', () => {
    const r = simulate(sim);
    expect(r.payingUsers).toBe(200);
    expect(r.subscriptionGrossMrrMinor).toBe(100 * 14900 + Math.round((100 * 99900) / 12));
    expect(r.adRevenueMinor).toBe(9800 * 300);
    expect(r.arrMinor).toBe(r.subscriptionNetMrrMinor * 12);
    expect(r.operatingProfitMinor).toBe(r.contributionMarginMinor - r.fixedCostsMinor);
  });
  it('removes GST and store fee before counting net', () => {
    const r = simulate(sim);
    expect(r.subscriptionNetMrrMinor).toBe(Math.round((r.subscriptionGrossMrrMinor / 1.18) * 0.85));
  });
  it('handles zero paying users without dividing by zero', () => {
    const r = simulate({ ...sim, paidConversionPct: 0 });
    expect(r.breakEvenPayingUsers).toBeNull();
    expect(r.paybackMonths).toBeNull();
  });
  it('orders scenarios conservative < moderate < optimistic', () => {
    const [c, m, o] = (['conservative', 'moderate', 'optimistic'] as const).map((n) => scenario(sim, n).totalNetRevenueMinor);
    expect(c).toBeLessThan(m);
    expect(m).toBeLessThan(o);
  });
});

describe('billing providers', () => {
  const e = (o: Partial<RcEvent>): RcEvent => ({ id: '1', type: 'INITIAL_PURCHASE', app_user_id: 'u', product_id: 'p', environment: 'PRODUCTION', event_timestamp_ms: 0, ...o });
  it('maps RevenueCat events', () => {
    expect(mapRcEvent(e({})).kind).toBe('grant');
    expect(mapRcEvent(e({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' }))).toEqual({ kind: 'set_renewal', willRenew: false });
    expect(mapRcEvent(e({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT' })).kind).toBe('refund');
    expect(mapRcEvent(e({ type: 'PRODUCT_CHANGE' })).kind).toBe('ignore');
    expect(mapRcEvent(e({ type: 'SOMETHING_NEW' })).kind).toBe('ignore');
  });
  it('reconciles RevenueCat amounts', () => {
    const a = rcAmounts(e({ price_in_purchased_currency: 149, tax_percentage: 0.1525, commission_percentage: 0.15 }));
    expect(a.gross).toBe(14900);
    expect(a.tax + a.platformFee + a.net).toBe(14900);
  });
  it('verifies webhook secrets in constant time', () => {
    expect(verifyRevenueCatAuth('Bearer s3cret', 's3cret')).toBe(true);
    expect(verifyRevenueCatAuth('Bearer wrong!', 's3cret')).toBe(false);
    expect(verifyRevenueCatAuth('Bearer s3cret', undefined)).toBe(false);
    const body = '{"event":"payment.captured"}';
    const sig = createHmac('sha256', 'k').update(body).digest('hex');
    expect(verifyRazorpaySignature(body, sig, 'k')).toBe(true);
    expect(verifyRazorpaySignature(body + ' ', sig, 'k')).toBe(false);
  });
});

describe('RBAC matrix', () => {
  it('separates duties', () => {
    expect(can(['marketing_manager'], 'payouts.create')).toBe(false);
    expect(can(['finance_manager'], 'campaigns.manage')).toBe(false);
    expect(can(['support_executive'], 'revenue.read')).toBe(false);
    expect(can(['content_creator'], 'content.manage')).toBe(true);
    expect(can(['partner'], 'promoters.read')).toBe(false);
    expect(can(['customer'], 'self.promoter')).toBe(false);
  });
});
