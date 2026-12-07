import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db/pool.js';
import { freshDb, makeApp, makeUser, rcEvent, rcHeaders } from './helpers.js';

let db: Db, app: FastifyInstance, drop: () => Promise<void>;
beforeAll(async () => { ({ db, drop } = await freshDb()); app = await makeApp(db); });
afterAll(async () => { await app.close(); await drop(); });

const hook = (event: object, headers: Record<string, string> = rcHeaders) => app.inject({ method: 'POST', url: '/v1/webhooks/revenuecat', headers, payload: { event } });
const ent = async (h: Record<string, string>) => (await app.inject({ method: 'GET', url: '/v1/me/entitlement', headers: h })).json();
const DAY = 86400_000;

describe('RevenueCat webhook security', () => {
  it('rejects missing or wrong authorization', async () => {
    const u = await makeUser(db);
    expect((await hook(rcEvent({ app_user_id: u.id }), { 'content-type': 'application/json' })).statusCode).toBe(401);
    expect((await hook(rcEvent({ app_user_id: u.id }), { ...rcHeaders, authorization: 'Bearer nope' })).statusCode).toBe(401);
    expect((await db.query('SELECT count(*)::int n FROM billing_events')).rows[0].n).toBe(0);
  });
});

describe('subscription lifecycle', () => {
  it('purchase → renewal → cancel → billing issue (grace) → expiry', async () => {
    const u = await makeUser(db);
    expect((await ent(u.h)).planId).toBe('free');

    const buy = rcEvent({ app_user_id: u.id, original_transaction_id: 'GPA.life-1', expiration_at_ms: Date.now() + 30 * DAY });
    expect((await hook(buy)).json()).toEqual({ status: 'processed' });
    let e = await ent(u.h);
    expect(e).toMatchObject({ planId: 'pro', paid: true, willRenew: true });
    expect(e.limits.ads_enabled).toBe(false);

    // Same event delivered twice (RevenueCat retries) → no double revenue.
    expect((await hook(buy)).json()).toEqual({ status: 'duplicate' });
    const txs = (await db.query('SELECT kind, gross_minor, tax_minor, platform_fee_minor, net_minor FROM purchase_transactions WHERE user_id = $1', [u.id])).rows;
    expect(txs).toHaveLength(1);
    expect(txs[0].gross_minor).toBe(14900);
    expect(txs[0].tax_minor + txs[0].platform_fee_minor + txs[0].net_minor).toBe(14900);

    await hook(rcEvent({ app_user_id: u.id, type: 'RENEWAL', original_transaction_id: 'GPA.life-1', expiration_at_ms: Date.now() + 60 * DAY }));
    e = await ent(u.h);
    expect(new Date(e.expiresAt).getTime()).toBeGreaterThan(Date.now() + 55 * DAY);
    expect((await db.query(`SELECT count(*)::int n FROM entitlements WHERE user_id = $1`, [u.id])).rows[0].n).toBe(1); // updated, not duplicated

    // Cancel = stop auto-renew; access continues until the paid period ends.
    await hook(rcEvent({ app_user_id: u.id, type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', original_transaction_id: 'GPA.life-1' }));
    e = await ent(u.h);
    expect(e).toMatchObject({ planId: 'pro', willRenew: false });

    await hook(rcEvent({ app_user_id: u.id, type: 'UNCANCELLATION', original_transaction_id: 'GPA.life-1' }));
    expect((await ent(u.h)).willRenew).toBe(true);

    // Billing issue after the period ended, inside the store grace period → still Pro.
    await db.query(`UPDATE entitlements SET expires_at = now() - interval '1 hour' WHERE user_id = $1`, [u.id]);
    await hook(rcEvent({ app_user_id: u.id, type: 'BILLING_ISSUE', original_transaction_id: 'GPA.life-1', grace_period_expiration_at_ms: Date.now() + 3 * DAY }));
    expect(await ent(u.h)).toMatchObject({ planId: 'pro', inGracePeriod: true });

    await hook(rcEvent({ app_user_id: u.id, type: 'EXPIRATION', original_transaction_id: 'GPA.life-1' }));
    expect((await ent(u.h)).planId).toBe('free');
  });

  it('upgrade to Business applies on the following purchase event; PRODUCT_CHANGE itself records no revenue', async () => {
    const u = await makeUser(db);
    await hook(rcEvent({ app_user_id: u.id, original_transaction_id: 'GPA.up-1' }));
    expect((await hook(rcEvent({ app_user_id: u.id, type: 'PRODUCT_CHANGE', new_product_id: 'docfix_business_monthly', original_transaction_id: 'GPA.up-1' }))).json().status).toBe('ignored');
    await hook(rcEvent({ app_user_id: u.id, type: 'RENEWAL', product_id: 'docfix_business_monthly', price_in_purchased_currency: 299, original_transaction_id: 'GPA.up-1' }));
    expect((await ent(u.h)).planId).toBe('business');
    expect((await db.query('SELECT count(*)::int n FROM purchase_transactions WHERE user_id = $1', [u.id])).rows[0].n).toBe(2);
  });

  it('yearly plans are stored with period_months = 12 for MRR normalisation', async () => {
    const u = await makeUser(db);
    await hook(rcEvent({ app_user_id: u.id, product_id: 'docfix_pro_yearly', price_in_purchased_currency: 999, original_transaction_id: 'GPA.y-1', expiration_at_ms: Date.now() + 365 * DAY }));
    const t = (await db.query('SELECT period_months, gross_minor FROM purchase_transactions WHERE user_id = $1', [u.id])).rows[0];
    expect(t).toEqual({ period_months: 12, gross_minor: 99900 });
  });

  it('refund revokes access immediately and books a negative transaction', async () => {
    const u = await makeUser(db);
    const buy = rcEvent({ app_user_id: u.id, original_transaction_id: 'GPA.ref-1', transaction_id: 'GPA.ref-1.0' });
    await hook(buy);
    await hook(rcEvent({ app_user_id: u.id, type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', original_transaction_id: 'GPA.ref-1', transaction_id: 'GPA.ref-1.0' }));
    expect((await ent(u.h)).planId).toBe('free');
    const rows = (await db.query('SELECT kind, net_minor FROM purchase_transactions WHERE user_id = $1 ORDER BY kind', [u.id])).rows;
    expect(rows.map((r) => r.kind)).toEqual(['initial', 'refund']);
    expect(rows[0].net_minor + rows[1].net_minor).toBe(0);
  });

  it('restore / cross-device: entitlement belongs to the account, not the device', async () => {
    const u = await makeUser(db);
    await hook(rcEvent({ app_user_id: u.id, original_transaction_id: 'GPA.x-1' }));
    const { issueToken } = await import('../src/lib/auth.js');
    const second = { authorization: `Bearer ${await issueToken(u.id)}` }; // another device, same account
    expect((await ent(second)).planId).toBe('pro');
  });

  it('stores events for unknown users for review without granting anything', async () => {
    const r = await hook(rcEvent({ app_user_id: '$RCAnonymousID:abc' }));
    expect(r.json().status).toBe('unknown_user');
    expect((await db.query(`SELECT count(*)::int n FROM billing_events WHERE user_id IS NULL`)).rows[0].n).toBe(1);
  });

  it('labels sandbox purchases and keeps them out of revenue totals', async () => {
    const admin = await makeUser(db, ['super_admin']);
    const before = (await app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.h })).json().net_revenue_minor;
    const u = await makeUser(db);
    await hook(rcEvent({ app_user_id: u.id, environment: 'SANDBOX', original_transaction_id: 'GPA.sb-1' }));
    expect((await ent(u.h)).planId).toBe('pro'); // testers still get access
    const after = (await app.inject({ method: 'GET', url: '/v1/admin/overview', headers: admin.h })).json();
    expect(after.net_revenue_minor).toBe(before);
    expect(after.sources.ad_revenue).toMatch(/unavailable/);
  });
});

describe('Razorpay webhook', () => {
  const { createHmac } = require('node:crypto') as typeof import('node:crypto');
  const send = (body: string, sig: string, id?: string) => app.inject({
    method: 'POST', url: '/v1/webhooks/razorpay', payload: body,
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, ...(id ? { 'x-razorpay-event-id': id } : {}) },
  });
  it('verifies signatures and stays idempotent even without an event id header', async () => {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', amount: 14900 } } } });
    const sig = createHmac('sha256', 'rzp_test_secret').update(body).digest('hex');
    expect((await send(body, 'bad')).statusCode).toBe(401);
    expect((await send(body, sig)).json().status).toBe('recorded');
    expect((await send(body, sig)).json().status).toBe('duplicate');
    expect((await send(body, sig, 'evt_1')).json().status).toBe('recorded');
    expect((await send(body, sig, 'evt_1')).json().status).toBe('duplicate');
  });
});
