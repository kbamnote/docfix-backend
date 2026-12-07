import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, createSign, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db/pool.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let db: Db, url: string, app: FastifyInstance, drop: () => Promise<void>;
// A local P-256 key pair stands in for Google's AdMob verifier key; the verification code path is identical.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KEY_ID = '3335741209';
const keys = async () => new Map<string, KeyObject>([[KEY_ID, publicKey]]);

beforeAll(async () => { ({ db, url, drop } = await freshDb()); app = await makeApp(db, { admobKeys: keys }); });
afterAll(async () => { await app.close(); await drop(); });

function ssvQuery(userId: string, tx = randomBytes(8).toString('hex'), signer = privateKey) {
  const msg = `ad_network=5450213213286189855&ad_unit=1234567890&reward_amount=1&reward_item=credit&timestamp=${Date.now()}&transaction_id=${tx}&user_id=${userId}`;
  const sig = createSign('SHA256').update(msg).sign(signer).toString('base64url');
  return `${msg}&signature=${sig}&key_id=${KEY_ID}`;
}
const ssv = (q: string) => app.inject({ method: 'GET', url: `/v1/admob/ssv?${q}` });

describe('AdMob rewarded ads (server-side verification)', () => {
  it('grants credits only for signed callbacks, once per transaction, up to the daily cap', async () => {
    const u = await makeUser(db);
    const q = ssvQuery(u.id, 'tx-1');
    expect((await ssv(q)).json()).toEqual({ granted: true, credits: 1 });
    expect((await ssv(q)).json()).toMatchObject({ granted: false, duplicate: true }); // replay
    for (let i = 0; i < 4; i++) await ssv(ssvQuery(u.id));
    expect((await ssv(ssvQuery(u.id))).json()).toMatchObject({ granted: false, reason: 'daily cap reached' });
    const bal = (await app.inject({ method: 'GET', url: '/v1/me/entitlement', headers: u.h })).json().credits;
    expect(bal).toBe(5);
  });
  it('rejects tampered, unsigned and foreign-key callbacks', async () => {
    const u = await makeUser(db);
    const good = ssvQuery(u.id);
    expect((await ssv(good.replace('reward_amount=1', 'reward_amount=99'))).statusCode).toBe(400);
    expect((await ssv(good.split('&signature=')[0])).statusCode).toBe(400);
    const { privateKey: other } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    expect((await ssv(ssvQuery(u.id, 'tx-x', other))).statusCode).toBe(400);
    expect((await ssv(good.replace(`key_id=${KEY_ID}`, 'key_id=999'))).statusCode).toBe(400);
    // A client cannot grant itself credits: there is no client-callable reward endpoint.
    expect((await app.inject({ method: 'POST', url: '/v1/me/rewards', headers: u.h, payload: { credits: 10 } })).statusCode).toBe(404);
  });
});

describe('sign-in', () => {
  it('device sign-in: same secret → same account; secrets are stored hashed', async () => {
    const secret = randomBytes(32).toString('base64url');
    const a = (await app.inject({ method: 'POST', url: '/v1/auth/device', payload: { device_secret: secret, platform: 'android' } })).json();
    const b = (await app.inject({ method: 'POST', url: '/v1/auth/device', payload: { device_secret: secret, platform: 'android' } })).json();
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, user_id: a.user_id });
    const stored = (await db.query('SELECT secret_hash FROM device_credentials WHERE user_id = $1', [a.user_id])).rows[0].secret_hash;
    expect(stored).not.toContain(secret);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/device', payload: { device_secret: 'short', platform: 'android' } })).statusCode).toBe(400);
    const me = (await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${a.access_token}` } })).json();
    expect(me.roles).toEqual(['customer']);
  });

  it('email sign-up/login, wrong password lockout, password change', async () => {
    const email = `owner${Date.now()}@example.com`;
    expect((await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'short' } })).json().error).toBe('weak_password');
    const s = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'correct horse battery' } });
    expect(s.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email, password: 'correct horse battery' } })).statusCode).toBe(409);
    const login = (pw: string) => app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: email.toUpperCase(), password: pw } });
    expect((await login('correct horse battery')).statusCode).toBe(200);
    for (let i = 0; i < 5; i++) expect((await login('wrong password!!')).statusCode).toBe(401);
    expect((await login('correct horse battery')).statusCode).toBe(423); // locked even with the right password
    await db.query('UPDATE password_credentials SET locked_until = NULL');
    const tok = (await login('correct horse battery')).json().access_token;
    const h = { authorization: `Bearer ${tok}` };
    expect((await app.inject({ method: 'POST', url: '/v1/me/password', headers: h, payload: { current_password: 'nope nope nope', new_password: 'a new long password' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/me/password', headers: h, payload: { current_password: 'correct horse battery', new_password: 'a new long password' } })).statusCode).toBe(200);
    expect((await login('a new long password')).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'nobody@example.com', password: 'whatever123' } })).statusCode).toBe(401);
  });

  it('rejects forged, expired and suspended-account tokens', async () => {
    const u = await makeUser(db);
    const { SignJWT } = await import('jose');
    const forged = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(u.id).setIssuer('docfix-api').setExpirationTime('1h').sign(new TextEncoder().encode('x'.repeat(40)));
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${forged}` } })).statusCode).toBe(401);
    const { issueToken } = await import('../src/lib/auth.js');
    const expired = await issueToken(u.id, '-1s');
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${expired}` } })).statusCode).toBe(401);
    await db.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [u.id]);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: u.h })).statusCode).toBe(401);
  });

  it('role changes take effect immediately and cannot lock out the last action-taker', async () => {
    const admin = await makeUser(db, ['super_admin']);
    const staff = await makeUser(db);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/support/tickets', headers: staff.h })).statusCode).toBe(403);
    await app.inject({ method: 'POST', url: `/v1/admin/users/${staff.id}/roles`, headers: admin.h, payload: { role: 'support_executive', action: 'grant' } });
    expect((await app.inject({ method: 'GET', url: '/v1/admin/support/tickets', headers: staff.h })).statusCode).toBe(200); // same token
    expect((await app.inject({ method: 'GET', url: '/v1/admin/overview', headers: staff.h })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/v1/admin/users/${admin.id}/roles`, headers: admin.h, payload: { role: 'super_admin', action: 'revoke' } })).json().error).toBe('self_lockout');
    expect((await app.inject({ method: 'POST', url: `/v1/admin/users/${staff.id}/roles`, headers: admin.h, payload: { role: 'partner', action: 'grant' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/v1/admin/users/${admin.id}/roles`, headers: staff.h, payload: { role: 'super_admin', action: 'grant' } })).statusCode).toBe(403);
  });
});

describe('analytics events', () => {
  const ev = (o = {}) => ({ event_id: randomUUID(), name: 'website_tool_completed', platform: 'web', occurred_at: new Date().toISOString(), props: { tool: 'merge-pdf' }, ...o });
  it('deduplicates by event id and rejects unknown events and personal data', async () => {
    const e = ev();
    expect((await app.inject({ method: 'POST', url: '/v1/events', payload: e })).json()).toEqual({ stored: true, duplicate: false });
    expect((await app.inject({ method: 'POST', url: '/v1/events', payload: e })).json()).toEqual({ stored: false, duplicate: true });
    expect((await app.inject({ method: 'POST', url: '/v1/events', payload: ev({ name: 'made_up' }) })).statusCode).toBe(400);
    for (const k of ['file_name', 'email', 'ocr_text', 'phone']) {
      expect((await app.inject({ method: 'POST', url: '/v1/events', payload: ev({ props: { [k]: 'x' } }) })).json().error).toBe('pii_rejected');
    }
  });
});

describe('support tickets', () => {
  it('creates tickets and refuses card numbers in descriptions', async () => {
    expect((await app.inject({ method: 'POST', url: '/v1/support/tickets', payload: { category: 'refund', description: 'My card 4111 1111 1111 1111 was charged twice' } })).json().error).toBe('sensitive_data');
    const t = await app.inject({ method: 'POST', url: '/v1/support/tickets', payload: { category: 'bug', description: 'Merge PDF fails on my phone', contact_email: 'a@b.co' } });
    expect(t.json().ticket_id).toBeGreaterThan(0);
    const sup = await makeUser(db, ['support_executive']);
    const upd = await app.inject({ method: 'PATCH', url: `/v1/admin/support/tickets/${t.json().ticket_id}`, headers: sup.h, payload: { status: 'in_progress' } });
    expect(upd.statusCode).toBe(200);
  });
});

describe('database integrity', () => {
  it('audit log is append-only', async () => {
    await expect(db.query(`UPDATE audit_logs SET action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(db.query(`DELETE FROM audit_logs`)).rejects.toThrow(/append-only/);
  });
  it('payouts enforce maker-checker and positive amounts at the database level too', async () => {
    const u = await makeUser(db);
    const pr = (await db.query(`INSERT INTO promoters(kind,user_id,code,business_name,owner_name,category,city,state) VALUES ('partner',$1,'PDBTEST1','x','y','z','c','s') RETURNING id`, [u.id])).rows[0];
    await expect(db.query(`INSERT INTO payouts(promoter_id, amount_minor, created_by, approved_by) VALUES ($1, 100, $2, $2)`, [pr.id, u.id])).rejects.toThrow();
    await expect(db.query(`INSERT INTO payouts(promoter_id, amount_minor, created_by) VALUES ($1, -5, $2)`, [pr.id, u.id])).rejects.toThrow();
  });
  it('migrations roll back and re-apply cleanly', async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      // Run against a scratch schema copy: down then up on a separate fresh DB would be equivalent;
      // here we verify the latest migration's down/up round-trip on this DB after the suite used it.
      const users = (await c.query(`SELECT count(*)::int n FROM users`)).rows[0].n;
      expect(await migrateDown(c)).toBe('018_search_performance');
      expect(await migrateDown(c)).toBe('017_youtube_publications');
      expect(await migrateDown(c)).toBe('016_meta_publications');
      expect(await migrateDown(c)).toBe('015_telegram_publications');
      expect(await migrateDown(c)).toBe('014_promoter_programs');
      expect(await migrateDown(c)).toBe('013_business_reports');
      expect(await migrateDown(c)).toBe('012_marketing_budget');
      expect(await migrateDown(c)).toBe('011_growth_reporting');
      expect(await migrateDown(c)).toBe('010_exam_requirements');
      expect(await migrateDown(c)).toBe('009_retention_notifications');
      expect(await migrateDown(c)).toBe('008_manual_publications');
      expect(await migrateDown(c)).toBe('007_content_calendar');
      expect(await migrateDown(c)).toBe('006_content_library');
      expect(await migrateDown(c)).toBe('005_account_privacy');
      expect(await migrateDown(c)).toBe('004_auth_sessions');
      expect((await c.query("SELECT to_regclass('auth_sessions') AS t")).rows[0].t).toBeNull();
      expect(await migrateDown(c)).toBe('003_phase3_foundation');
      expect((await c.query(`SELECT to_regclass('ai_usage') AS t`)).rows[0].t).toBeNull();
      expect(await migrateDown(c)).toBe('002_auth');
      expect((await c.query(`SELECT to_regclass('device_credentials') AS t`)).rows[0].t).toBeNull();
      expect((await c.query(`SELECT count(*)::int n FROM users`)).rows[0].n).toBe(users); // 001 data untouched
      expect(await migrateUp(c)).toEqual(['002_auth', '003_phase3_foundation', '004_auth_sessions', '005_account_privacy', '006_content_library', '007_content_calendar', '008_manual_publications', '009_retention_notifications', '010_exam_requirements', '011_growth_reporting', '012_marketing_budget', '013_business_reports', '014_promoter_programs', '015_telegram_publications', '016_meta_publications', '017_youtube_publications', '018_search_performance']);
      expect(await migrateUp(c)).toEqual([]); // idempotent
    } finally { await c.end(); }
  });
});

describe('CORS', () => {
  it('allows only configured origins', async () => {
    const a = await makeApp(db, { webOrigins: 'https://docfix.ai' });
    const ok = await a.inject({ method: 'OPTIONS', url: '/v1/events', headers: { origin: 'https://docfix.ai', 'access-control-request-method': 'POST' } });
    expect(ok.headers['access-control-allow-origin']).toBe('https://docfix.ai');
    const bad = await a.inject({ method: 'OPTIONS', url: '/v1/events', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
    await a.close();
  });
});
