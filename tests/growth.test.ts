import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db/pool.js';
import { freshDb, makeApp, makeUser, rcEvent, rcHeaders, releaseHolding } from './helpers.js';

let db: Db, app: FastifyInstance, drop: () => Promise<void>;
beforeAll(async () => { ({ db, drop } = await freshDb()); app = await makeApp(db); });
afterAll(async () => { await app.close(); await drop(); });

type H = Record<string, string>;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, h: H, payload?: object) => app.inject({ method, url, headers: h, payload });
const hourAgo = () => new Date(Date.now() - 3600_000);

/** A referred user who signs up, enters the code, then succeeds with a tool. */
async function referredSignup(code: string) {
  const u = await makeUser(db, [], { createdAt: hourAgo() });
  const a = await call('POST', '/v1/me/attribution', u.h, { ref: code, confidence: 'confirmed' });
  expect(a.statusCode).toBe(200);
  const s = await call('POST', '/v1/me/tool-success', u.h, { tool: 'resize-image-to-20kb' });
  return { u, success: s.json() };
}

describe('referral program', () => {
  it('gives every user a code, link and QR target', async () => {
    const r = await makeUser(db);
    const me = (await call('GET', '/v1/me/referral', r.h)).json();
    expect(me.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(me.url).toContain(`ref=${me.code}`);
    expect(me.qr_url).toBe(`https://docfix.test/r/${me.code}`);
    expect((await call('GET', '/v1/me/referral', r.h)).json().code).toBe(me.code); // stable
  });

  it('qualifies only after a successful tool operation, then grants tier rewards', async () => {
    const r = await makeUser(db);
    const code = (await call('GET', '/v1/me/referral', r.h)).json().code;

    const pending = await makeUser(db, [], { createdAt: hourAgo() });
    await call('POST', '/v1/me/attribution', pending.h, { ref: code, confidence: 'confirmed' });
    let me = (await call('GET', '/v1/me/referral', r.h)).json();
    expect(me).toMatchObject({ pending: 1, successful: 0 });

    await call('POST', '/v1/me/tool-success', pending.h, { tool: 'merge-pdf' });
    me = (await call('GET', '/v1/me/referral', r.h)).json();
    expect(me).toMatchObject({ pending: 0, successful: 1 });
    expect((await call('GET', '/v1/me/entitlement', r.h)).json().credits).toBe(5); // tier 1: 5 credits

    // A second success by the same referred user changes nothing.
    await call('POST', '/v1/me/tool-success', pending.h, { tool: 'merge-pdf' });
    expect((await call('GET', '/v1/me/entitlement', r.h)).json().credits).toBe(5);

    await referredSignup(code);
    await referredSignup(code); // 3rd qualified → 3 days of promotional Pro
    const e = (await call('GET', '/v1/me/entitlement', r.h)).json();
    expect(e).toMatchObject({ planId: 'pro', source: 'promo_referral', paid: false });
    expect(Math.round((new Date(e.expiresAt).getTime() - Date.now()) / 86400_000)).toBe(3);
  });

  it('promotional Pro is queued after an active paid subscription instead of overlapping it', async () => {
    const r = await makeUser(db);
    await app.inject({ method: 'POST', url: '/v1/webhooks/revenuecat', headers: rcHeaders,
      payload: { event: rcEvent({ app_user_id: r.id, original_transaction_id: 'GPA.promo-1', expiration_at_ms: Date.now() + 10 * 86400_000 }) } });
    const code = (await call('GET', '/v1/me/referral', r.h)).json().code;
    for (let i = 0; i < 3; i++) await referredSignup(code);
    const e = (await call('GET', '/v1/me/entitlement', r.h)).json();
    expect(e).toMatchObject({ source: 'store', paid: true }); // the paid subscription stays in charge
    const promo = (await db.query(`SELECT starts_at, expires_at FROM entitlements WHERE user_id = $1 AND source = 'promo_referral'`, [r.id])).rows[0];
    expect(Math.round((new Date(promo.starts_at).getTime() - Date.now()) / 86400_000)).toBe(10);
  });

  it('blocks self-referral, unknown codes, double attribution and late attribution', async () => {
    const r = await makeUser(db);
    const code = (await call('GET', '/v1/me/referral', r.h)).json().code;
    expect((await call('POST', '/v1/me/attribution', r.h, { ref: code, confidence: 'self_reported' })).json().error).toBe('self_referral');

    const u = await makeUser(db, [], { createdAt: hourAgo() });
    expect((await call('POST', '/v1/me/attribution', u.h, { ref: 'ZZZZZZZZ', confidence: 'self_reported' })).statusCode).toBe(404);
    await call('POST', '/v1/me/attribution', u.h, { ref: code, confidence: 'self_reported' });
    const other = await makeUser(db);
    const code2 = (await call('GET', '/v1/me/referral', other.h)).json().code;
    expect((await call('POST', '/v1/me/attribution', u.h, { ref: code2, confidence: 'self_reported' })).json().status).toBe('already_attributed');

    const late = await makeUser(db);
    await call('POST', '/v1/me/tool-success', late.h, { tool: 'jpg-to-pdf' });
    expect((await call('POST', '/v1/me/attribution', late.h, { ref: code, confidence: 'self_reported' })).json().error).toBe('too_late');
  });

  it('sends suspicious referrals to manual review, and reversal claws back rewards', async () => {
    const admin = await makeUser(db, ['super_admin']);
    const r = await makeUser(db);
    const code = (await call('GET', '/v1/me/referral', r.h)).json().code;
    await db.query(`UPDATE app_settings SET value = jsonb_set(value, '{max_qualified_per_referrer_per_day}', '1') WHERE key = 'referral_rules'`);
    try {
      const first = await referredSignup(code);
      expect(first.success.referral.status).toBe('qualified');
      const second = await referredSignup(code);
      expect(second.success.referral.status).toBe('under_review');
      const cases = (await call('GET', '/v1/admin/fraud-cases', admin.h)).json();
      expect(cases.some((c: { subject: string }) => c.subject === 'referral')).toBe(true);

      const reviewId = (await db.query(`SELECT id FROM referral_events WHERE referred_id = $1`, [second.u.id])).rows[0].id;
      expect((await call('POST', `/v1/admin/referrals/${reviewId}/approve`, admin.h)).statusCode).toBe(200);

      // Reverse the first referral: count falls below tier 1 → the 5 credits are reversed.
      const firstId = (await db.query(`SELECT id FROM referral_events WHERE referred_id = $1`, [first.u.id])).rows[0].id;
      const secondId = reviewId;
      await call('POST', `/v1/admin/referrals/${firstId}/reverse`, admin.h, { reason: 'duplicate person' });
      expect((await call('GET', '/v1/me/entitlement', r.h)).json().credits).toBe(5); // still 1 qualified → tier 1 kept
      await call('POST', `/v1/admin/referrals/${secondId}/reverse`, admin.h, { reason: 'duplicate person' });
      expect((await call('GET', '/v1/me/entitlement', r.h)).json().credits).toBe(0);
      const audit = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE action = 'referral.reverse'`)).rows[0].n;
      expect(audit).toBe(2);
    } finally {
      await db.query(`UPDATE app_settings SET value = jsonb_set(value, '{max_qualified_per_referrer_per_day}', '10') WHERE key = 'referral_rules'`);
    }
  });

  it('a customer cannot trigger reviews or reversals', async () => {
    const c = await makeUser(db);
    expect((await call('POST', '/v1/admin/referrals/00000000-0000-0000-0000-000000000000/reverse', c.h, { reason: 'x x x' })).statusCode).toBe(403);
  });
});

describe('partner program, commissions and payouts', () => {
  async function approvedPartner(admin: { h: H }) {
    const owner = await makeUser(db);
    const reg = await call('POST', '/v1/promoters/register', owner.h, {
      kind: 'partner', business_name: 'Shree Xerox', owner_name: 'Ravi', category: 'printing_shop', city: 'Nagpur', state: 'Maharashtra',
    });
    expect(reg.statusCode).toBe(200);
    const { id, code } = reg.json();
    expect((await call('GET', '/v1/promoters/application', owner.h)).json().application).toMatchObject({ status: 'pending', code });
    expect(code).toMatch(/^P[A-Z2-9]{6}$/);
    expect((await call('GET', '/v1/promoters/me', owner.h)).statusCode).toBe(403); // not approved yet
    expect((await call('POST', `/v1/admin/promoters/${id}/status`, admin.h, { status: 'approved' })).statusCode).toBe(200);
    return { owner, id, code };
  }

  it('end-to-end: QR attribution → activation → paid subscription → commission → refund reversal → payout with maker-checker', async () => {
    const marketing = await makeUser(db, ['marketing_manager']);
    const finance = await makeUser(db, ['finance_manager']);
    const admin = await makeUser(db, ['super_admin']);
    const p = await approvedPartner(marketing);

    // Program: 20% of net, plus ₹10 per verified activation. Created as draft; inactive until approved.
    const prog = await call('POST', `/v1/admin/promoters/${p.id}/programs`, finance.h, { percent_bps: 2000, recurring: true, recurring_months: 12, fixed_per_activation_minor: 1000 });
    expect(prog.statusCode).toBe(200);
    expect((await call('POST', `/v1/admin/programs/${prog.json().id}/approve`, finance.h)).statusCode).toBe(403); // finance cannot approve programs
    expect((await call('POST', `/v1/admin/programs/${prog.json().id}/approve`, admin.h)).statusCode).toBe(200);

    // Customers arriving via the partner's QR.
    const customers = [];
    for (let i = 0; i < 4; i++) {
      const c = await makeUser(db, [], { createdAt: hourAgo() });
      await call('POST', '/v1/me/attribution', c.h, { partner: p.code, utm: { utm_source: 'partner', utm_medium: 'qr' }, confidence: 'confirmed' });
      await call('POST', '/v1/me/tool-success', c.h, { tool: 'resize-image-to-20kb' });
      customers.push(c);
    }
    // Two buy Pro monthly; one buys yearly; the 4th never pays.
    const purchases = [
      rcEvent({ app_user_id: customers[0].id, original_transaction_id: 'GPA.p-0', transaction_id: 'GPA.p-0.0' }),
      rcEvent({ app_user_id: customers[1].id, original_transaction_id: 'GPA.p-1', transaction_id: 'GPA.p-1.0' }),
      rcEvent({ app_user_id: customers[2].id, original_transaction_id: 'GPA.p-2', transaction_id: 'GPA.p-2.0', product_id: 'docfix_pro_yearly', price_in_purchased_currency: 999 }),
    ];
    for (const e of purchases) await app.inject({ method: 'POST', url: '/v1/webhooks/revenuecat', headers: rcHeaders, payload: { event: e } });

    const dash = (await call('GET', '/v1/promoters/me', p.owner.h)).json();
    expect(dash).toMatchObject({ referred_users: 4, referred_confirmed: 4, verified_activations: 4, paid_subscribers: 3 });
    expect(JSON.stringify(dash)).not.toContain(customers[0].id); // promoters never see customer identities

    // Expected commission is computed from what was actually stored: 20% of each net, floored.
    const nets = (await db.query(`SELECT net_minor FROM purchase_transactions WHERE user_id = ANY($1) ORDER BY occurred_at`, [customers.map((c) => c.id)])).rows.map((r) => r.net_minor as number);
    const expectedSubs = nets.reduce((s, n) => s + Math.floor((n * 2000) / 10000), 0);
    const ledger = (await db.query(`SELECT kind, amount_minor, status FROM commission_ledger WHERE promoter_id = $1`, [p.id])).rows;
    expect(ledger.filter((l) => l.kind === 'activation').reduce((s, l) => s + l.amount_minor, 0)).toBe(4 * 1000);
    expect(ledger.filter((l) => l.kind === 'subscription').reduce((s, l) => s + l.amount_minor, 0)).toBe(expectedSubs);
    expect(ledger.every((l) => l.status === 'pending')).toBe(true);

    // Customer 1 is refunded inside the holding period → their commission is reversed, never paid.
    await app.inject({ method: 'POST', url: '/v1/webhooks/revenuecat', headers: rcHeaders,
      payload: { event: rcEvent({ app_user_id: customers[1].id, type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', original_transaction_id: 'GPA.p-1', transaction_id: 'GPA.p-1.0' }) } });

    // Before holding period: nothing approvable, payout refused.
    expect((await call('POST', '/v1/admin/commissions/approve-eligible', finance.h, {})).json().approved).toBe(0);
    await call('PUT', `/v1/admin/promoters/${p.id}/payout-details`, finance.h, { method: 'upi', details_masked: 'UPI ****@okhdfc' });
    expect((await call('POST', '/v1/admin/payouts', finance.h, { promoter_id: p.id })).json().error).toBe('below_threshold');

    await releaseHolding(db);
    expect((await call('POST', '/v1/admin/commissions/approve-eligible', finance.h, {})).json().approved).toBe(6); // 4 activations + 2 subs (the refunded sub was reversed)
    const expectedPayable = 4 * 1000 + Math.floor((nets[0] * 2000) / 10000) + Math.floor((nets[2] * 2000) / 10000);

    // Threshold (₹500 default) is above this balance → lower it for the pilot, as an admin would.
    await db.query(`UPDATE app_settings SET value = jsonb_set(value, '{min_payout_minor}', '1000') WHERE key = 'commission_rules'`);
    const payout = await call('POST', '/v1/admin/payouts', finance.h, { promoter_id: p.id });
    expect(payout.json()).toMatchObject({ amountMinor: expectedPayable });
    const pid = payout.json().id;

    expect((await call('POST', '/v1/admin/payouts', finance.h, { promoter_id: p.id })).json().error).toMatch(/open_payout_exists|below_threshold/); // no double payout
    expect((await call('POST', `/v1/admin/payouts/${pid}/approve`, finance.h)).json().error).toBe('maker_checker'); // creator can't approve
    expect((await call('POST', `/v1/admin/payouts/${pid}/mark-paid`, admin.h, { reference: 'UTR123456' })).json().error).toBe('bad_state'); // not approved yet
    expect((await call('POST', `/v1/admin/payouts/${pid}/approve`, admin.h)).statusCode).toBe(200);
    expect((await call('POST', `/v1/admin/payouts/${pid}/mark-paid`, admin.h, { reference: 'UTR123456' })).statusCode).toBe(200);

    let d2 = (await call('GET', '/v1/promoters/me', p.owner.h)).json();
    expect(d2.commissions_minor.paid).toBe(expectedPayable);

    // Refund AFTER payment → negative offsetting entry, nets against the next payout.
    await app.inject({ method: 'POST', url: '/v1/webhooks/revenuecat', headers: rcHeaders,
      payload: { event: rcEvent({ app_user_id: customers[0].id, type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', original_transaction_id: 'GPA.p-0', transaction_id: 'GPA.p-0.0' }) } });
    d2 = (await call('GET', '/v1/promoters/me', p.owner.h)).json();
    expect(d2.commissions_minor.approved).toBe(-Math.floor((nets[0] * 2000) / 10000));
    expect(d2.commissions_minor.paid).toBe(expectedPayable); // history is never rewritten
  });

  it('isolates partners from each other and from admin data', async () => {
    const admin = await makeUser(db, ['super_admin']);
    const a = await approvedPartner(admin);
    await approvedPartner(admin);
    const mine = (await call('GET', '/v1/promoters/me', a.owner.h)).json();
    expect(mine.promoter.id).toBe(a.id);
    for (const url of ['/v1/admin/promoters', '/v1/admin/payouts', '/v1/admin/overview', '/v1/admin/audit', '/v1/admin/fraud-cases', '/v1/admin/campaigns']) {
      expect((await call('GET', url, a.owner.h)).statusCode).toBe(403);
    }
  });

  it('suspending a partner removes portal access and stops new attributions', async () => {
    const admin = await makeUser(db, ['super_admin']);
    const p = await approvedPartner(admin);
    await call('POST', `/v1/admin/promoters/${p.id}/status`, admin.h, { status: 'suspended' });
    expect((await call('GET', '/v1/promoters/me', p.owner.h)).statusCode).toBe(403);
    const c = await makeUser(db);
    expect((await call('POST', '/v1/me/attribution', c.h, { partner: p.code, confidence: 'confirmed' })).statusCode).toBe(404);
  });

  it('sandbox purchases earn no commission', async () => {
    const admin = await makeUser(db, ['super_admin']);
    const fin = await makeUser(db, ['finance_manager']);
    const p = await approvedPartner(admin);
    const prog = (await call('POST', `/v1/admin/promoters/${p.id}/programs`, fin.h, { percent_bps: 1500, recurring: false, fixed_per_activation_minor: 0 })).json();
    await call('POST', `/v1/admin/programs/${prog.id}/approve`, admin.h);
    const c = await makeUser(db, [], { createdAt: hourAgo() });
    await call('POST', '/v1/me/attribution', c.h, { partner: p.code, confidence: 'confirmed' });
    await app.inject({ method: 'POST', url: '/v1/webhooks/revenuecat', headers: rcHeaders, payload: { event: rcEvent({ app_user_id: c.id, environment: 'SANDBOX', original_transaction_id: 'GPA.sbx' }) } });
    expect((await db.query('SELECT count(*)::int n FROM commission_ledger WHERE promoter_id = $1', [p.id])).rows[0].n).toBe(0);
  });
});
