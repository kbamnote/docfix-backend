import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { parseSearchCsv } from '../src/domain/search-performance.js';
import { issueToken } from '../src/lib/auth.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

const property = 'sc-domain:example.test';
const heading = 'Date,Query,Page,Clicks,Impressions,Position';
const first = '2026-11-25,"merge, ""pdf""",https://example.test/merge-pdf,3,100,12.25';
const second = '2026-11-26,"merge, ""pdf""",https://example.test/merge-pdf,2,50,18';
let fixture: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => { fixture = await freshDb(); });
afterAll(async () => { await fixture?.drop(); });

it('reads quoted fields and rejects duplicates, invalid dates and foreign pages', () => {
  expect(parseSearchCsv(property, '\uFEFF' + [heading, first, second].join('\r\n'))[0]).toEqual({
    date: '2026-11-25', query: 'merge, "pdf"', page: 'https://example.test/merge-pdf', clicks: 3, impressions: 100, position: 12.25,
  });
  for (const rows of [
    [first, first], [first.replace('11-25', '11-31')], [first.replace('example.test', 'example.test.invalid')],
    [first.replace('3,100', '4,3')], [first.replace('"merge, ""pdf"""', '"unfinished')],
  ]) expect(() => parseSearchCsv(property, [heading, ...rows].join('\n'))).toThrow();
});

it('requires step-up for imports, keeps sources distinct and rolls up real source rows', async () => {
  vi.stubEnv('MFA_ENFORCE', 'true');
  const { db } = fixture;
  const app = await makeApp(db);
  try {
    const marketer = await makeUser(db, ['marketing_manager']);
    const customer = await makeUser(db, ['customer']);
    const elevated = { authorization: 'Bearer ' + await issueToken(marketer.id, '1h', true) };
    const report = (source = 'imported', range = ['2026-11-25','2026-11-26']) => app.inject({
      url: '/v1/admin/seo/performance?' + new URLSearchParams({ property, source, start: range[0]!, end: range[1]! }), headers: marketer.h,
    });
    const upload = (csv: string, headers: Record<string, string> = elevated) => app.inject({
      method: 'POST', url: '/v1/admin/seo/import', headers, payload: { property, csv },
    });
    expect((await app.inject({ url: '/v1/admin/seo/properties', headers: customer.h })).statusCode).toBe(403);
    expect((await report()).json()).toMatchObject({ source: 'unavailable', rows: [] });
    const csv = [heading, first, second].join('\n');
    expect((await upload(csv, marketer.h)).json().error).toBe('mfa_required');
    expect((await upload(csv)).json()).toMatchObject({ source: 'imported', rows: 2 });
    expect((await upload(csv)).statusCode).toBe(200);
    expect((await upload(csv + '\n' + second)).statusCode).toBe(400);
    expect((await report('verified')).json()).toMatchObject({ source: 'unavailable', rows: [] });
    expect((await report('imported', ['2026-11-26','2026-11-25'])).statusCode).toBe(400);
    expect((await report()).json()).toMatchObject({ source: 'imported', rows: [{
      query: 'merge, "pdf"', clicks: 5, impressions: 150, ctr_bp: 333, position: 14.17,
    }] });
    expect((await app.inject({ url: '/v1/admin/seo/properties', headers: marketer.h })).json()).toEqual([{ property, source: 'imported' }]);
    const audit = (await db.query("SELECT details FROM audit_logs WHERE action='seo.performance_imported'")).rows;
    expect(audit).toHaveLength(2);
    expect(audit[0]?.details).toEqual({ property, source: 'imported', rows: 2 });
  } finally { await app.close(); vi.unstubAllEnvs(); }
});
