/**
 * Entitlement resolution. A user's effective plan is the highest tier among currently valid entitlements.
 * Promotional grants are separate rows: they never shorten, replace or modify a paid subscription.
 */
export interface EntitlementRow {
  plan_id: string;
  tier: number;
  source: 'store' | 'web' | 'promo_referral' | 'promo_partner' | 'admin_grant';
  status: 'active' | 'billing_issue' | 'expired' | 'refunded' | 'revoked';
  starts_at: Date;
  expires_at: Date | null;
  grace_until: Date | null;
  will_renew: boolean;
}

export interface Effective {
  planId: string;
  tier: number;
  source: EntitlementRow['source'] | 'default';
  expiresAt: Date | null;
  inGracePeriod: boolean;
  willRenew: boolean;
  paid: boolean;
}

export function isValidAt(e: EntitlementRow, now: Date): { valid: boolean; grace: boolean } {
  if (e.status === 'refunded' || e.status === 'revoked' || e.status === 'expired') return { valid: false, grace: false };
  if (e.starts_at > now) return { valid: false, grace: false };
  if (e.expires_at === null || e.expires_at > now) return { valid: true, grace: false };
  if (e.grace_until && e.grace_until > now) return { valid: true, grace: true }; // store billing grace period
  return { valid: false, grace: false };
}

export function resolveEntitlement(rows: EntitlementRow[], now = new Date()): Effective {
  let best: (EntitlementRow & { grace: boolean }) | null = null;
  for (const r of rows) {
    const v = isValidAt(r, now);
    if (!v.valid) continue;
    const better =
      !best ||
      r.tier > best.tier ||
      (r.tier === best.tier && isPaid(r) && !isPaid(best)) ||
      (r.tier === best.tier && isPaid(r) === isPaid(best) && laterExpiry(r.expires_at, best.expires_at));
    if (better) best = { ...r, grace: v.grace };
  }
  if (!best) return { planId: 'free', tier: 0, source: 'default', expiresAt: null, inGracePeriod: false, willRenew: false, paid: false };
  return {
    planId: best.plan_id, tier: best.tier, source: best.source, expiresAt: best.expires_at,
    inGracePeriod: best.grace, willRenew: best.will_renew, paid: isPaid(best),
  };
}

const isPaid = (r: EntitlementRow) => r.source === 'store' || r.source === 'web';
const laterExpiry = (a: Date | null, b: Date | null) => (a === null ? b !== null : b !== null && a > b);

/**
 * Promo days start after any currently active paid period ends, so a promo reward
 * never overlaps with time the user already paid for.
 */
export function promoWindow(rows: EntitlementRow[], days: number, now = new Date()): { startsAt: Date; expiresAt: Date } {
  let start = now;
  for (const r of rows) {
    if (!isValidAt(r, now).valid || !r.expires_at) continue;
    if ((r.source === 'promo_referral' || r.source === 'promo_partner' || isPaid(r)) && r.expires_at > start) start = r.expires_at;
  }
  return { startsAt: start, expiresAt: new Date(start.getTime() + days * 86_400_000) };
}
