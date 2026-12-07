import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { issueToken } from '../src/lib/auth.js';
import { unseal } from '../src/domain/totp.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => { fixture = await freshDb(); });
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => { await fixture?.drop(); });
const secret = 'fixture_meta_token_123456789';
const asset = 'https://assets.example.test';

async function setup(platform: 'facebook' | 'instagram', send: typeof fetch) {
  vi.stubEnv('MFA_ENFORCE', 'true');
  vi.stubEnv('MFA_ENC_KEY', Buffer.alloc(32, 11).toString('base64'));
  vi.stubEnv('META_ASSET_ORIGIN', asset);
  const db = fixture.db;
  await db.query("UPDATE app_settings SET value=to_jsonb('ai_assisted'::text) WHERE key='automation_mode'");
  const owner = await makeUser(db, ['super_admin']);
  const user = await makeUser(db, ['content_creator']);
  const headers = { authorization: 'Bearer ' + await issueToken(owner.id, '1h', true) };
  const item = (await db.query(`INSERT INTO content_items(format,platform,language,tool_slugs,title,body,source,status,created_by)
    VALUES ('caption',$2,'en',ARRAY['merge-pdf'],'Merge PDF','Merge files in your browser.','human','draft',$1) RETURNING id`, [owner.id, platform])).rows[0];
  const app = await makeApp(db, { metaFetch: send });
  const destination = '/v1/admin/meta/destinations/' + platform;
  const url = '/v1/admin/content/' + item.id + '/meta';
  return { app, db, item, headers, owner, user, destination, url };
}

it('encrypts the token, enforces exact Facebook approval and never resends an ambiguous delivery', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: 80001 } }, { status: 400, headers: { 'retry-after': '90' } }))
    .mockRejectedValueOnce(new Error('ambiguous: ' + secret));
  const f = await setup('facebook', send);
  try {
    const save = (headers = f.headers) => f.app.inject({ method: 'PUT', url: f.destination, headers,
      payload: { account_id: '1234', access_token: secret } });
    const payload = { version: 1, platform: 'facebook', account_id: '1234', image_url: null, confirmed: true };
    const post = (overrides: Record<string, unknown> = {}) => f.app.inject({
      method: 'POST', url: f.url, headers: f.headers, payload: { ...payload, ...overrides },
    });
    expect((await save({ authorization: f.owner.h.authorization })).json().error).toBe('mfa_required');
    const saved = await save();
    expect(saved.json()).toEqual({ platform: 'facebook', account_id: '1234' });
    const row = (await f.db.query("SELECT access_token_enc FROM meta_destinations WHERE platform='facebook'")).rows[0];
    expect(row.access_token_enc).not.toContain(secret);
    expect(unseal(row.access_token_enc)).toBe(secret);
    expect((await f.app.inject({ url: f.url, headers: f.user.h })).statusCode).toBe(403);
    expect((await post()).json().error).toBe('meta_mode_disabled');
    await f.db.query("UPDATE app_settings SET value=to_jsonb('semi_automatic'::text) WHERE key='automation_mode'");
    expect((await post()).json().error).toBe('content_not_approved');
    await f.db.query("UPDATE content_items SET status='approved' WHERE id=$1", [f.item.id]);
    expect((await post({ account_id: '9999' })).json().error).toBe('meta_destination_changed');
    expect((await post({ confirmed: false })).statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const throttle = (await post()).json();
    expect(throttle).toMatchObject({ status: 'retryable', attempts: 1 });
    expect(Date.parse(throttle.retry_at) - Date.now()).toBeGreaterThan(80_000);
    await f.db.query("UPDATE meta_publications SET retry_at=now()-interval '1 second' WHERE content_id=$1", [f.item.id]);
    const failures = await Promise.all([post(), post()]);
    expect(failures.some((response) => response.json().status === 'uncertain')).toBe(true);
    expect((await post()).json()).toMatchObject({ status: 'uncertain', attempts: 2 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(String(send.mock.calls[0][0])).toBe('https://graph.facebook.com/v27.0/1234/feed');
    expect(String(send.mock.calls[0][1]?.body)).toBe('message=Merge+PDF%0A%0AMerge+files+in+your+browser.');
    const history = await f.app.inject({ url: f.url, headers: f.headers });
    expect(history.body).not.toContain(secret);
    expect((await f.db.query("SELECT action FROM audit_logs WHERE entity_id=$1 AND action LIKE 'meta.%' ORDER BY id", [f.item.id]))
      .rows.map((record) => record.action)).toEqual(['meta.attempt_started', 'meta.retryable', 'meta.attempt_started', 'meta.uncertain']);
  } finally { await f.app.close(); }
});

it('prepares an Instagram image, waits for readiness and publishes the same container once', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: '4567' }))
    .mockResolvedValueOnce(Response.json({ status_code: 'IN_PROGRESS' }))
    .mockResolvedValueOnce(Response.json({ status_code: 'FINISHED' }))
    .mockResolvedValueOnce(Response.json({ id: '7890' }))
    .mockResolvedValueOnce(Response.json({ permalink: 'https://www.instagram.com/p/docfix7890/' }));
  const f = await setup('instagram', send);
  try {
    await f.db.query("UPDATE app_settings SET value=to_jsonb('advanced'::text) WHERE key='automation_mode'");
    await f.db.query("UPDATE content_items SET status='approved' WHERE id=$1", [f.item.id]);
    expect((await f.app.inject({ method: 'PUT', url: f.destination, headers: f.headers,
      payload: { account_id: '3333', access_token: secret } })).statusCode).toBe(200);
    const image = asset + '/approved.jpg';
    const post = (image_url = image) => f.app.inject({ method: 'POST', url: f.url, headers: f.headers,
      payload: { platform: 'instagram', version: 1, account_id: '3333', image_url, confirmed: true } });
    expect((await post('https://wrong.example.test/approved.jpg')).json().error).toBe('meta_image_required');
    const initial = await post();
    expect(initial.statusCode,initial.body).toBe(200);
    expect(initial.json()).toMatchObject({ status: 'waiting', attempts: 1, container_id: '4567' });
    expect((await post(asset + '/another.jpg')).json().error).toBe('meta_media_changed');
    expect((await post()).json().attempts).toBe(1);
    const ready = () => f.db.query("UPDATE meta_publications SET retry_at=now()-interval '1 second' WHERE content_id=$1", [f.item.id]);
    await ready();
    expect((await post()).json()).toMatchObject({ status: 'retryable', attempts: 2 });
    await ready();
    expect((await post()).json()).toMatchObject({
      status: 'published', remote_id: '7890', attempts: 3, post_url: 'https://www.instagram.com/p/docfix7890/',
    });
    expect((await post()).json().status).toBe('published');
    expect(send.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/v27.0/3333/media', '/v27.0/4567', '/v27.0/4567', '/v27.0/3333/media_publish', '/v27.0/7890',
    ]);
    expect(String(send.mock.calls[3][1]?.body)).toBe('creation_id=4567');
  } finally { await f.app.close(); }
});
