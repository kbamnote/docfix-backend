import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { issueToken } from '../src/lib/auth.js';
import { unseal } from '../src/domain/totp.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
let directory: string;
beforeAll(async () => {
  fixture = await freshDb();
  directory = await mkdtemp(join(tmpdir(), 'docfix-youtube-test-'));
});
afterAll(async () => {
  if (directory) {
    await unlink(join(directory, 'approved.mp4')).catch(() => {});
    await rmdir(directory);
  }
  await fixture?.drop();
});
const channel = 'UC' + 'A'.repeat(22);
const secret = 'local_test_refresh_secret';

it('requires the approved version, matching channel and staged bytes, then stores the provider-reported visibility once', async () => {
  vi.stubEnv('MFA_ENFORCE', 'true');
  vi.stubEnv('MFA_ENC_KEY', Buffer.alloc(32, 19).toString('base64'));
  vi.stubEnv('YOUTUBE_UPLOAD_DIRECTORY', directory);
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_ID', 'fixture-client');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', 'fixture-secret');
  const db = fixture.db;
  const uploadUrl = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=fake_session';
  const media = Buffer.from('0000ftyp' + 'fixture-mp4-bytes');
  await writeFile(join(directory, 'approved.mp4'), media);
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'test_access_token' }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: channel }] }))
    .mockResolvedValueOnce(new Response(null, { headers: { location: uploadUrl } }))
    .mockResolvedValueOnce(Response.json({ id: 'fixtureVid1', snippet: { channelId: channel }, status: { privacyStatus: 'private' } }));
  const app = await makeApp(db, { youtubeFetch: send });
  try {
    const owner = await makeUser(db, ['super_admin']);
    const headers = { authorization: 'Bearer ' + await issueToken(owner.id, '1h', true) };
    const save = (h = headers) => app.inject({ method: 'PUT', url: '/v1/admin/youtube/destination',
      headers: h, payload: { channel_id: channel, refresh_token: secret } });
    expect((await save({ authorization: owner.h.authorization })).json().error).toBe('mfa_required');
    expect((await save()).json()).toEqual({ channel_id: channel });
    const config = (await db.query('SELECT refresh_token_enc FROM youtube_destination')).rows[0];
    expect(config.refresh_token_enc).not.toContain(secret);
    expect(unseal(config.refresh_token_enc)).toBe(secret);
    const item = (await db.query(`INSERT INTO content_items(format,platform,language,tool_slugs,title,body,source,status,created_by)
      VALUES ('youtube_long_script','youtube','en',ARRAY['merge-pdf'],'Merge PDF','Join PDFs in your browser.','human','approved',$1) RETURNING id`, [owner.id])).rows[0];
    const url = '/v1/admin/content/' + item.id + '/youtube';
    const inspect = (asset_name: string) => app.inject({ method: 'POST', url: url + '/asset', headers, payload: { asset_name } });
    expect((await inspect('../other.mp4')).statusCode).toBe(400);
    const asset = (await inspect('approved.mp4')).json();
    expect(asset).toMatchObject({ asset_name: 'approved.mp4', size: media.byteLength });
    const payload = { version: 1, channel_id: channel, asset_name: 'approved.mp4', asset_sha256: asset.sha256,
      visibility: 'public', made_for_kids: false, confirmed: true };
    const post = (overrides = {}) => app.inject({ method: 'POST', url, headers, payload: { ...payload, ...overrides } });
    expect((await post()).json().error).toBe('youtube_mode_disabled');
    await db.query("UPDATE app_settings SET value=to_jsonb('advanced'::text) WHERE key='automation_mode'");
    expect((await post({ version: 2 })).json().error).toBe('youtube_content_changed');
    expect((await post({ confirmed: false })).statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
    const results = await Promise.all([post(), post()]);
    expect(results.some((response) => response.json().state === 'uploaded')).toBe(true);
    expect((await post()).json()).toMatchObject({ state: 'uploaded', attempts: 1,
      requested_visibility: 'public', actual_visibility: 'private', watch_url: 'https://www.youtube.com/watch?v=fixtureVid1' });
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/token');
    expect(send.mock.calls[3][0]).toBe(uploadUrl);
    expect(Buffer.from(send.mock.calls[3][1]?.body as Uint8Array)).toEqual(media);
    expect(JSON.parse(String(send.mock.calls[2][1]?.body)).status).toMatchObject({ privacyStatus: 'public', selfDeclaredMadeForKids: false });
    const history = await app.inject({ url, headers });
    expect(history.body).not.toContain(secret);
    expect(history.body).not.toContain('fake_session');
  } finally { await app.close(); vi.unstubAllEnvs(); }
});

it('rejects a different account or off-origin upload session before sending video, and does not retry an uncertain transfer', async () => {
  const { uploadYoutube } = await import('../src/services/youtube-provider.js');
  const args = { clientId: 'fixture', clientSecret: 'fixture', refreshToken: secret, channel,
    title: 'Merge PDF', description: '', visibility: 'private' as const, kids: false, data: new Uint8Array(16) };
  const mocked = () => vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ access_token: 'test_access_token' }));
  const wrong = mocked().mockResolvedValueOnce(Response.json({ items: [{ id: 'wrong' }] }));
  expect(await uploadYoutube(args, wrong)).toMatchObject({ state: 'failed', outcome: 'channel_mismatch' });
  const outside = mocked().mockResolvedValueOnce(Response.json({ items: [{ id: channel }] }))
    .mockResolvedValueOnce(new Response(null, { headers: { location: 'https://wrong.example.test/upload/youtube/v3/videos?upload_id=fake' } }));
  expect(await uploadYoutube(args, outside)).toMatchObject({ state: 'failed', outcome: 'invalid_upload_session' });
  expect(outside).toHaveBeenCalledTimes(3);
  const timeout = mocked().mockResolvedValueOnce(Response.json({ items: [{ id: channel }] }))
    .mockResolvedValueOnce(new Response(null, { headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=fake' } }))
    .mockRejectedValueOnce(new Error(secret));
  expect(await uploadYoutube(args, timeout)).toEqual({ state: 'uncertain', outcome: 'upload_unconfirmed' });
  expect(timeout).toHaveBeenCalledTimes(4);
});
