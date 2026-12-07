import { randomInt } from 'node:crypto';

export interface Tier { count: number; type: 'credits' | 'pro_days'; amount: number }
export interface ReferralRules { max_qualified_per_referrer_per_day: number; review_score_threshold: number; reward_expiry_days: number }

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid misreading on printed cards
export function generateCode(len = 8): string {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

export function normaliseCode(input: string): string | null {
  const c = input.trim().toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z0-9]{4,16}$/.test(c) ? c : null;
}

/** Milestones newly reached when qualified count goes from `before` to `after`. */
export function newlyReachedTiers(tiers: Tier[], before: number, after: number): Tier[] {
  return tiers.filter((t) => t.count > before && t.count <= after).sort((a, b) => a.count - b.count);
}

export interface RiskSignals {
  referredAccountAgeMinutes: number;     // time from signup to first success
  referrerQualifiedToday: number;
  referrerSuspended: boolean;
  sameContactDomainBurst: boolean;       // many referred accounts with near-identical contact details in a short window
  referredWasPreviouslyUser: boolean;    // re-registration after deletion
}

/**
 * Privacy-preserving risk score: uses only our own account data. No device fingerprinting.
 * ≥ review threshold → manual review instead of automatic reward.
 */
export function scoreReferral(s: RiskSignals, rules: ReferralRules): { score: number; reasons: string[]; reject: boolean } {
  const reasons: string[] = [];
  let score = 0;
  if (s.referrerSuspended) return { score: 100, reasons: ['referrer suspended'], reject: true };
  if (s.referredWasPreviouslyUser) return { score: 100, reasons: ['referred person had an earlier account'], reject: true };
  if (s.referredAccountAgeMinutes < 2) { score += 30; reasons.push('activation within 2 minutes of signup'); }
  if (s.referrerQualifiedToday >= rules.max_qualified_per_referrer_per_day) { score += 50; reasons.push('daily referral limit reached'); }
  if (s.sameContactDomainBurst) { score += 40; reasons.push('burst of similar accounts'); }
  return { score, reasons, reject: false };
}
