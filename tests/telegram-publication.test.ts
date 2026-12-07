import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { issueToken } from '../src/lib/auth.js';
import { createMockProvider } from '../src/services/ai.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => { fixture = await freshDb(); });
afterAll(async () => { await fixture?.drop(); });

it('requires 2FA, automation mode and a fresh approval, then safely retries only a confirmed rate limit', async () => {
  const token = '123456789:fixture_secret_that_is_not_a_bot_token';
  vi.stubEnv('TELEGRAM_BOT_TOKEN', token);
  vi.stubEnv('TELEGRAM_CHANNEL', '@docfix_test_channel');
  vi.stubEnv('MFA_ENFORCE', 'true');
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: false, error_code: 429, parameters: { retry_after: 90 } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 23, chat: { username: 'docfix_test_channel' } } }));
  const db = fixture.db;
  const app = await makeApp(db, { telegramFetch: send });
  try {
    const owner = await makeUser(db, ['super_admin']);
    const member = await makeUser(db, ['content_creator']);
    const h = { authorization: 'Bearer ' + await issueToken(owner.id, '1h', true) };
    const { id } = (await db.query(`
      INSERT INTO content_items(format,platform,language,tool_slugs,title,body,hashtags,source,status,created_by)
      VALUES ('telegram','telegram','en',ARRAY['merge-pdf'],'Merge PDF','Combine PDF files in your browser.',ARRAY['DocFix'],'human','draft',$1)
      RETURNING id`, [owner.id])).rows[0];
    const url = '/v1/admin/content/' + id + '/telegram';
    const post = (headers: Record<string, string> = h, version = 1) => app.inject({ method: 'POST', url, headers, payload: { version }, remoteAddress: version === 1 ? '127.0.0.1' : '127.0.0.2' });
    expect((await post(member.h)).statusCode).toBe(403);
    expect((await post(owner.h)).json().error).toBe('mfa_required');
    expect((await post()).json().error).toBe('telegram_mode_disabled');
    await db.query("UPDATE app_settings SET value=to_jsonb('semi_automatic'::text) WHERE key='automation_mode'");
    expect((await post()).json().error).toBe('content_not_approved');
    await db.query("UPDATE content_items SET status='approved' WHERE id=$1", [id]);
    expect((await post(h, 2)).json().error).toBe('telegram_content_changed');
    await createMockProvider(db);
    await db.query("UPDATE content_items SET provider_id='mock' WHERE id=$1", [id]);
    expect((await post()).json().error).toBe('mock_publication');
    await db.query("UPDATE content_items SET provider_id=NULL WHERE id=$1", [id]);
    expect(send).not.toHaveBeenCalled();

    const first = await post();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ status: 'retryable', attempts: 1, outcome: 'rate_limited' });
    expect(Date.parse(first.json().retry_at) - Date.now()).toBeGreaterThan(80_000);
    expect((await post()).json().attempts).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    await db.query("UPDATE telegram_publications SET retry_at=now()-interval '1 second' WHERE content_id=$1", [id]);
    const attempts = await Promise.all([post(), post()]);
    expect(attempts.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(attempts.some((response) => response.json().status === 'published')).toBe(true);
    expect((await post()).json()).toMatchObject({ status: 'published', attempts: 2, post_url: 'https://t.me/docfix_test_channel/23' });
    expect(send).toHaveBeenCalledTimes(2);
    const [, sent] = send.mock.calls[1];
    expect(JSON.parse(String(sent?.body))).toMatchObject({
      chat_id: '@docfix_test_channel', text: 'Merge PDF\n\nCombine PDF files in your browser.\n\n#DocFix',
    });
    const history = await app.inject({ url, headers: h });
    expect(history.body).not.toContain(token);
    expect(history.json().history).toHaveLength(1);
    const auditLog = await db.query("SELECT action FROM audit_logs WHERE entity_id=$1 AND action LIKE 'telegram.%' ORDER BY id", [id]);
    expect(auditLog.rows.map((r) => r.action)).toEqual(['telegram.attempt_started', 'telegram.retryable', 'telegram.attempt_started', 'telegram.published']);

    await db.query("UPDATE content_items SET version=2 WHERE id=$1", [id]);
    send.mockRejectedValueOnce(new Error('fake network error ' + token));
    const uncertain = await post(h, 2);
    expect(uncertain.json()).toMatchObject({ status: 'uncertain', attempts: 1, outcome: 'delivery_unconfirmed' });
    expect(uncertain.body).not.toContain(token);
    expect((await post(h, 2)).json().status).toBe('uncertain');
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
  }
});
