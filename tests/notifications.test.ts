import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { nextAllowedMinute, validTimeZone } from '../src/domain/notification-policy.js';
import { destinationDigest, saveNotificationPreferences } from '../src/services/notification-preferences.js';
import { planEmailNotifications, resendEmailAdapter, runNotificationBatch, type NotificationEmail } from '../src/services/notification-worker.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
let app: FastifyInstance;
const base = 'https://docfix.example.test';
const savedPrefs = { enabled: true, timezone: 'Asia/Kolkata', quiet_start: null, quiet_end: null, weekly_cap: 1 };

beforeAll(async () => {
  process.env.NOTIFICATION_LINK_SECRET = randomBytes(32).toString('hex');
  fixture = await freshDb();
  app = await makeApp(fixture.db);
});
afterAll(async () => {
  await app?.close();
  await fixture?.drop();
});

it('uses local quiet hours across midnight and a daylight saving jump', () => {
  expect(validTimeZone('Asia/Kolkata')).toBe(true);
  expect(validTimeZone('+05:30')).toBe(false);
  expect(nextAllowedMinute(new Date('2028-03-12T06:30:00Z'), 'America/New_York', 60, 150).toISOString()).toBe('2028-03-12T07:00:00.000Z');
  expect(nextAllowedMinute(new Date('2028-02-03T19:00:00Z'), 'Asia/Kolkata', 1320, 420).toISOString()).toBe('2028-02-04T01:30:00.000Z');
});

it('checks the mailbox, defers at the weekly cap, and processes signed one-click unsubscribe', async () => {
  const recipient = await makeUser(fixture.db);
  const email = 'notice@example.test';
  await fixture.db.query('UPDATE users SET email=$2,first_success_at=now() WHERE id=$1', [recipient.id, email]);
  const update = (payload = savedPrefs) => app.inject({ method: 'PUT', url: '/v1/me/notifications/email', headers: recipient.h, payload });
  expect((await update({ ...savedPrefs, timezone: 'invalid/timezone' })).statusCode).toBe(400);
  expect((await update()).json()).toMatchObject({ enabled: true, confirmed_at: null });
  expect(await planEmailNotifications(fixture.db, new Date())).toBe(0);
  const messages: NotificationEmail[] = [];
  const batch = (time = new Date()) => runNotificationBatch(fixture.db, async (message) => {
    messages.push(message);
    return { accepted: true, providerId: 'test-' + messages.length };
  }, base, () => time);
  await batch();
  expect(messages).toHaveLength(1);
  expect(messages[0].to).toBe(email);
  const confirm = new URL(messages[0].text.match(/https:\/\/\S+/)![0]);
  const path = confirm.pathname + confirm.search;
  expect((await app.inject({ url: path })).headers['referrer-policy']).toBe('no-referrer');
  expect(await planEmailNotifications(fixture.db, new Date())).toBe(0);
  expect((await app.inject({ method: 'POST', url: path, headers: { accept: 'text/html' } })).statusCode).toBe(200);
  expect((await app.inject({ url: '/v1/me/notifications', headers: recipient.h })).json().preferences[0].confirmed_at).toEqual(expect.any(String));
  await batch();
  expect(messages).toHaveLength(2);
  const jobs = await fixture.db.query("SELECT kind,status FROM notification_deliveries WHERE user_id=$1 AND kind<>'confirmation' ORDER BY kind", [recipient.id]);
  expect(jobs.rows.map((row) => row.status).sort()).toEqual(['accepted', 'pending']);
  const unsub = new URL(messages[1].unsubscribe!);
  const unsubscribePath = unsub.pathname + unsub.search;
  expect((await app.inject({ url: unsubscribePath })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: unsubscribePath, headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'List-Unsubscribe=One-Click' })).statusCode).toBe(200);
  await batch(new Date(Date.now() + 8 * 86400_000));
  expect(messages).toHaveLength(2);
  const suppression = await fixture.db.query('SELECT destination_digest, reason FROM notification_suppressions WHERE reason=$1', ['unsubscribe']);
  expect(suppression.rows).toEqual([{ destination_digest: destinationDigest(email), reason: 'unsubscribe' }]);
  const decisions = await fixture.db.query('SELECT decision FROM notification_consents WHERE user_id=$1 ORDER BY id', [recipient.id]);
  expect(decisions.rows.map((row) => row.decision)).toEqual(['requested', 'granted', 'revoked']);
});

it('retries temporary provider errors with the same key and omits recipients from delivery logs', async () => {
  const user = await makeUser(fixture.db);
  await fixture.db.query("UPDATE users SET email='retry@example.test' WHERE id=$1", [user.id]);
  const now = new Date();
  await saveNotificationPreferences(fixture.db, user.id, 'email', savedPrefs, now);
  const keys: string[] = [];
  const send = resendEmailAdapter('test-key', 'test@example.test', async (_url, init) => {
    keys.push(new Headers(init?.headers).get('idempotency-key')!);
    return keys.length === 1 ? new Response('', { status: 503 }) : Response.json({ id: 'test-receipt' });
  });
  await runNotificationBatch(fixture.db, send, base, () => now);
  expect(keys).toHaveLength(1);
  await runNotificationBatch(fixture.db, send, base, () => new Date(now.getTime() + 16 * 60_000));
  expect(keys).toEqual([keys[0], keys[0]]);
  const log = (await fixture.db.query("SELECT status,attempts,provider_id FROM notification_deliveries WHERE user_id=$1", [user.id])).rows;
  expect(log).toEqual([{ status: 'accepted', attempts: 2, provider_id: 'test-receipt' }]);
});

it('plans each workflow once from current lifecycle records', async () => {
  const now = new Date('2028-04-30T12:00:00Z');
  const day = 86400_000;
  const account = async (index: number, age: number) => {
    const user = await makeUser(fixture.db);
    const created = new Date(now.getTime() - age * day);
    await fixture.db.query('UPDATE users SET email=$2,created_at=$3 WHERE id=$1', [user.id, 'workflow' + index + '@example.test', created]);
    await fixture.db.query("INSERT INTO notification_preferences(user_id,channel,enabled,confirmed_at,consent_version) VALUES ($1,'email',true,$2,$3)",
      [user.id, now, randomUUID()]);
    return user.id;
  };
  const recent = await account(0, 2);
  await account(7, 8);
  await account(15, 15);
  await account(30, 30);
  await fixture.db.query('UPDATE users SET first_success_at=$2 WHERE id=$1', [recent, now]);
  await fixture.db.query("INSERT INTO entitlements(user_id,plan_id,source,starts_at) VALUES ($1,'pro','store',$2)", [recent, now]);
  await fixture.db.query("INSERT INTO referral_rewards(user_id,tier_count,reward_type,amount,created_at) VALUES ($1,1,'credits',10,$2)", [recent, now]);
  await fixture.db.query("INSERT INTO promoters(user_id,kind,code,business_name,owner_name,category,city,state,status,approved_at) VALUES ($1,'partner','PWORKFLOW','Fixture','Owner','other','Test city','Test state','approved',$2)", [recent, now]);
  expect(await planEmailNotifications(fixture.db, now)).toBe(8);
  expect(await planEmailNotifications(fixture.db, now)).toBe(0);
  const rows = (await fixture.db.query('SELECT kind FROM notification_deliveries WHERE created_at=$1 ORDER BY kind', [now])).rows;
  expect(rows.map(({ kind }) => kind)).toEqual(['activated', 'inactive_15', 'inactive_30', 'inactive_7', 'new', 'partner', 'premium', 'referral']);
});
