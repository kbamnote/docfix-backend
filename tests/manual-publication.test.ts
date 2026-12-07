import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { issueToken } from '../src/lib/auth.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

let fixture: Awaited<ReturnType<typeof freshDb>>;
let app: FastifyInstance;

beforeAll(async () => {
  fixture = await freshDb();
  app = await makeApp(fixture.db);
});
afterAll(async () => {
  await app?.close();
  await fixture?.drop();
});

it('exports only the current approved revision and records a unique external URL with an audited UTM', async () => {
  const creator = await makeUser(fixture.db, ['content_creator']);
  const publisher = await makeUser(fixture.db, ['marketing_manager']);
  const mfa = { authorization: 'Bearer ' + await issueToken(publisher.id, '1h', true) };
  process.env.MFA_ENFORCE = 'true';
  const base = '/v1/admin/content';
  const create = await app.inject({ method: 'POST', url: base, headers: creator.h, payload: {
    format: 'reel_script', platform: 'instagram', language: 'en', tool_slugs: ['resize-image-to-20kb'],
    title: 'Short photo demonstration', body: 'Choose a sample photo and preview the resized JPG.', hashtags: ['docfix'],
  } });
  expect(create.statusCode).toBe(200);
  const item = base + '/' + create.json().id;
  const ready = () => app.inject({ url: item + '/ready-to-post', headers: creator.h });
  const submit = () => app.inject({ method: 'POST', url: item + '/submit', headers: creator.h });
  const approve = () => app.inject({ method: 'POST', url: item + '/review', headers: publisher.h, payload: { decision: 'approve' } });
  const publication = { post_url: 'https://social.example.test/p/a', utm_campaign: 'photo_demo', version: 1 };
  const record = (payload = publication, headers: Record<string, string> = mfa) =>
    app.inject({ method: 'POST', url: item + '/publications', headers, payload });
  expect((await ready()).json().error).toBe('content_not_approved');
  expect((await record()).json().error).toBe('content_not_approved');
  expect((await submit()).statusCode).toBe(200);
  expect((await approve()).statusCode).toBe(200);
  const approved = await ready();
  expect(approved.headers['cache-control']).toBe('no-store');
  expect(approved.json()).toMatchObject({
    title: 'Short photo demonstration', text: 'Choose a sample photo and preview the resized JPG.', hashtags: ['docfix'],
    platform: 'instagram', version: 1, media_checklist: expect.arrayContaining([expect.stringContaining('captions')]),
  });
  expect((await record(publication, creator.h)).statusCode).toBe(403);
  expect((await record(publication, publisher.h)).json().error).toBe('mfa_required');
  expect((await record({ ...publication, post_url: 'javascript:alert(1)' })).statusCode).toBe(400);
  expect((await record({ ...publication, utm_campaign: 'Non canonical' })).statusCode).toBe(400);
  expect((await record({ ...publication, version: 2 })).json().error).toBe('stale_content_version');
  const results = await Promise.all([record(), record()]);
  expect(results.map((response) => response.statusCode).sort()).toEqual([201, 409]);
  const saved = results.find((response) => response.statusCode === 201)!.json();

  const edit = await app.inject({ method: 'PUT', url: item, headers: creator.h,
    payload: { title: 'Revised photo demonstration', body: 'Use a different sample image.', hashtags: ['docfix'] } });
  expect(edit.statusCode).toBe(200);
  expect((await ready()).json().error).toBe('content_not_approved');
  const list = await app.inject({ url: item + '/publications', headers: creator.h });
  expect(list.json()).toEqual([{
    id: saved.id, content_version: 1, platform: 'instagram', post_url: publication.post_url,
    utm_campaign: publication.utm_campaign, recorded_at: expect.any(String),
  }]);
  expect((await fixture.db.query("SELECT count(*) AS n FROM audit_logs WHERE action = 'content.publication_recorded'")).rows[0].n).toBe(1);
});
