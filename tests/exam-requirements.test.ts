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

it('publishes only a second-person verified revision, keeps its public URL and supports withdrawal', async () => {
  process.env.MFA_ENFORCE = 'true';
  const author = await makeUser(fixture.db, ['super_admin']);
  const reviewer = await makeUser(fixture.db, ['marketing_manager']);
  const outsider = await makeUser(fixture.db);
  const mfa = async (id: string) => ({ authorization: 'Bearer ' + await issueToken(id, '1h', true) });
  const authorMfa = await mfa(author.id);
  const reviewerMfa = await mfa(reviewer.id);
  const slug = 'synthetic-test-exam';
  const base = '/v1/admin/exam-requirements';
  const publicBase = '/v1/exam-requirements';
  const payload = { slug, details: {
    exam_name: 'Synthetic exam fixture', organisation: 'Fixture exam board',
    source_url: 'https://notices.example.test/fixture.pdf', notice_date: '2030-03-01',
    opens_on: '2030-03-05', closes_on: '2030-03-20',
    photo: { w: 230, h: 274, minKB: 0, maxKB: 50, dpi: 300 },
    signature: { w: 140, h: 60, minKB: 0, maxKB: 20, dpi: 200 },
  } };
  const create = (headers = author.h, body = payload) => app.inject({ method: 'POST', url: base, headers, payload: body });
  const verify = (headers: Record<string, string>, version: number) => app.inject({
    method: 'POST', url: base + '/' + slug + '/verify', headers, payload: { version, checked_official_notice: true },
  });
  const revise = (version: number) => app.inject({ method: 'PUT', url: base + '/' + slug, headers: author.h,
    payload: { version, details: { ...payload.details, photo: { ...payload.details.photo, w: 240 } } } });
  const read = () => app.inject({ url: publicBase + '/' + slug });

  expect((await create(outsider.h)).statusCode).toBe(403);
  expect((await create(author.h, { ...payload, details: { ...payload.details, source_url: 'http://notices.example.test' } })).statusCode).toBe(400);
  expect((await create(author.h, { ...payload, details: { ...payload.details, closes_on: '2030-03-02' } })).statusCode).toBe(400);
  expect((await create()).statusCode).toBe(201);
  expect((await create()).statusCode).toBe(409);
  expect((await read()).statusCode).toBe(404);
  expect((await app.inject({ url: publicBase })).json()).toEqual([]);
  expect((await verify(authorMfa, 1)).json().error).toBe('exam_self_verification');
  expect((await verify(reviewer.h, 1)).json().error).toBe('mfa_required');
  expect((await verify(reviewerMfa, 1)).statusCode).toBe(200);
  const published = await read();
  expect(published.headers['cache-control']).toBe('no-store');
  expect(published.json()).toMatchObject({ slug, version: 1, photo: { w: 230 }, verified_at: expect.any(String) });
  expect(published.json()).not.toHaveProperty('verified_by');
  expect((await app.inject({ url: publicBase })).json()).toEqual([expect.objectContaining({ slug })]);
  expect((await revise(1)).json()).toEqual({ slug, version: 2 });
  expect((await revise(1)).json().error).toBe('stale_exam_version');
  expect((await read()).json()).toMatchObject({ version: 1, photo: { w: 230 } });
  expect((await verify(reviewerMfa, 1)).json().error).toBe('stale_exam_version');
  expect((await verify(reviewerMfa, 2)).statusCode).toBe(200);
  expect((await read()).json()).toMatchObject({ version: 2, photo: { w: 240 } });
  expect((await app.inject({ method: 'POST', url: base + '/' + slug + '/withdraw', headers: reviewerMfa })).statusCode).toBe(200);
  expect((await read()).statusCode).toBe(404);
  expect((await app.inject({ url: publicBase })).json()).toEqual([]);
  expect((await fixture.db.query("SELECT action FROM audit_logs WHERE entity='exam_requirement' ORDER BY id")).rows.map(({ action }) => action))
    .toEqual(['exam.create', 'exam.verify', 'exam.revise', 'exam.verify', 'exam.withdraw']);
});
