import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
let app: FastifyInstance;

beforeAll(async () => {
  fixture = await freshDb();
  app = await makeApp(fixture.db, { webOrigins: 'https://docfix.test' });
});
afterAll(async () => {
  await app?.close();
  await fixture?.drop();
});

const password = 'a long privacy test password';
const headers = (token: string) => ({ authorization: 'Bearer ' + token });
const remove = (token: string, confirm = true) =>
  app.inject({ method: 'DELETE', url: '/v1/me', payload: { confirm }, headers: headers(token) });
const signup = async (email: string) => {
  const response = await app.inject({
    method: 'POST', url: '/v1/auth/signup', payload: { email, password, display_name: 'Test account' },
  });
  expect(response.statusCode).toBe(200);
  return response.json();
};

describe('self-service account privacy', () => {
  it('exports only caller records with a no-store attachment and excludes private credentials and counterparty identifiers', async () => {
    const alice = await signup('alice-privacy@example.test');
    const bob = await signup('bob-privacy@example.test');
    const db = fixture.db;
    await db.query("INSERT INTO referral_events(referrer_id, referred_id) VALUES ($1,$2)", [alice.user_id, bob.user_id]);
    await db.query("INSERT INTO support_tickets(user_id,contact_email,category,description) VALUES ($1,$2,'account',$3),($4,$5,'account',$6)",
      [alice.user_id, 'alice-privacy@example.test', 'Alice support ticket', bob.user_id, 'bob-privacy@example.test', 'Bob support ticket']);
    expect((await app.inject({ url: '/v1/me/export' })).statusCode).toBe(401);
    const response = await app.inject({ url: '/v1/me/export?user_id=' + bob.user_id, headers: headers(alice.access_token) });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-disposition']).toBe('attachment; filename="docfix-account.json"');
    expect(response.json()).toMatchObject({
      schema_version: 1,
      account: { id: alice.user_id, email: 'alice-privacy@example.test' },
      support_tickets: [{ description: 'Alice support ticket' }],
      referrals: [{ direction: 'outbound', status: 'pending' }],
    });
    expect(response.body).not.toContain(bob.user_id);
    expect(response.body).not.toMatch(/Bob support ticket|bob-privacy|password_hash|secret_hash|refresh_hash|totp_secret/);
  });

  it('anonymises the account and personal records while preserving billing, payout, and audit history', async () => {
    const email = 'delete-privacy@example.test';
    const account = await signup(email);
    const id = account.user_id;
    const db = fixture.db;
    await db.query("UPDATE users SET phone = 'phone-to-remove' WHERE id = $1", [id]);
    await db.query("INSERT INTO device_credentials(user_id, secret_hash, platform) VALUES ($1,$2,'android')", [id, 'a'.repeat(64)]);
    await db.query("INSERT INTO referral_codes(user_id, code) VALUES ($1,'ACCOUNT1')", [id]);
    const promoter = (await db.query(
      "INSERT INTO promoters(user_id,kind,code,business_name,owner_name,category,city,state,address,status) VALUES ($1,'partner','PPRIVACY','Private Shop','Private Name','printing_shop','Nagpur','Maharashtra','Private Address','approved') RETURNING id", [id],
    )).rows[0].id;
    await db.query("INSERT INTO promoter_payout_details(promoter_id,method,details_masked) VALUES ($1,'bank','***1234')", [promoter]);
    await db.query("INSERT INTO payouts(promoter_id,amount_minor,created_by,status,paid_reference) VALUES ($1,10000,$2,'paid','TEST-UTR')", [promoter, id]);
    await db.query("INSERT INTO purchase_transactions(user_id,provider,transaction_id,product_id,kind,environment,currency,gross_minor,net_minor,occurred_at) VALUES ($1,'revenuecat','PRIVACY-TEST-TX','docfix_pro_monthly','initial','sandbox','INR',14900,14900,now())", [id]);
    await db.query("INSERT INTO analytics_events(event_id,name,user_id,anon_id,platform,props,occurred_at) VALUES ($1,'website_tool_completed',$2,'client','web','{\"data\":\"private\"}',now())", [randomUUID(), id]);
    await db.query("INSERT INTO support_tickets(user_id,contact_email,category,description,resolution_notes) VALUES ($1,$2,'account','Please remove my details','private note')", [id, email]);
    expect((await remove(account.access_token, false)).statusCode).toBe(400);
    expect((await remove(account.access_token)).statusCode).toBe(204);
    expect((await app.inject({ url: '/v1/me/export', headers: headers(account.access_token) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/refresh', payload: { refresh_token: account.refresh_token } })).statusCode).toBe(401);
    expect((await db.query('SELECT status, email, phone, display_name, deleted_at FROM users WHERE id = $1', [id])).rows[0])
      .toEqual({ status: 'deleted', email: null, phone: null, display_name: null, deleted_at: expect.any(Date) });
    for (const table of ['password_credentials', 'device_credentials', 'auth_sessions', 'user_roles', 'referral_codes']) {
      expect((await db.query('SELECT count(*) AS n FROM ' + table + ' WHERE user_id = $1', [id])).rows[0].n).toBe(0);
    }
    expect((await db.query("SELECT user_id,contact_email,resolution_notes,status FROM support_tickets WHERE description = '[Account data removed]'")).rows)
      .toContainEqual({ user_id: null, contact_email: null, resolution_notes: null, status: 'closed' });
    expect((await db.query("SELECT user_id,anon_id,props FROM analytics_events WHERE name = 'website_tool_completed'")).rows)
      .toContainEqual({ user_id: null, anon_id: null, props: {} });
    expect((await db.query("SELECT net_minor FROM purchase_transactions WHERE user_id = $1", [id])).rows[0].net_minor).toBe(14900);
    expect((await db.query("SELECT amount_minor, paid_reference FROM payouts WHERE promoter_id = $1", [promoter])).rows[0])
      .toEqual({ amount_minor: 10000, paid_reference: 'TEST-UTR' });
    expect((await db.query("SELECT business_name, owner_name, address FROM promoters WHERE id = $1", [promoter])).rows[0])
      .toEqual({ business_name: 'Deleted account', owner_name: '', address: null });
    const events = await db.query('SELECT action FROM audit_logs WHERE actor_id = $1 ORDER BY id', [id]);
    expect(events.rows.map((row) => row.action)).toEqual(['user.signup_email', 'account.deleted']);
    const other = await signup(email);
    expect(other.user_id).not.toBe(id);
    const attribution = await app.inject({ method: 'POST', url: '/v1/me/attribution', headers: headers(other.access_token),
      payload: { partner: 'PPRIVACY', confidence: 'self_reported' } });
    expect(attribution.json().error).toBe('invalid_code');
  });

  it('allows a device-only account to delete itself and protects the last super admin and MFA accounts', async () => {
    const device = { device_secret: randomBytes(32).toString('base64url'), platform: 'android' };
    const signIn = () => app.inject({ method: 'POST', url: '/v1/auth/device', payload: device });
    const first = (await signIn()).json();
    expect((await remove(first.access_token)).statusCode).toBe(204);
    expect((await signIn()).json().user_id).not.toBe(first.user_id);

    const last = await makeUser(fixture.db, ['super_admin']);
    expect((await remove(last.token)).json().error).toBe('last_super_admin');
    const mfa = await signup('mfa-privacy@example.test');
    await fixture.db.query('UPDATE password_credentials SET totp_enabled_at = now() WHERE user_id = $1', [mfa.user_id]);
    expect((await remove(mfa.access_token)).json().error).toBe('mfa_required');

    const cors = await app.inject({ method: 'OPTIONS', url: '/v1/me', headers: {
      origin: 'https://docfix.test', 'access-control-request-method': 'DELETE', 'access-control-request-headers': 'authorization,content-type',
    } });
    expect(cors.headers['access-control-allow-methods']).toContain('DELETE');
  });
});
