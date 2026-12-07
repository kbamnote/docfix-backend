import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { issueToken } from '../src/lib/auth.js';
import { readSearchConsole } from '../src/services/search-console.js';
import { freshDb, makeApp, makeUser } from './helpers.js';

const config = { property: 'sc-domain:example.test', clientId: 'fixture-client', clientSecret: 'fixture-secret', refreshToken: 'fixture-refresh' };
const start = '2026-11-24';
const end = '2026-11-25';
const fixtureRow = (query: string, page = 'https://example.test/merge-pdf') => ({
  keys: [end, query, page], clicks: 2, impressions: 100, position: 12.75,
});
const mockedGoogle = () => vi.fn<typeof fetch>()
  .mockResolvedValueOnce(Response.json({ access_token: 'fixture-access' }))
  .mockResolvedValueOnce(Response.json({ siteUrl: config.property, permissionLevel: 'siteFullUser' }));

let fixture: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => { fixture = await freshDb(); });
afterAll(async () => { await fixture?.drop(); });
afterEach(() => vi.unstubAllEnvs());

it('paginates final Search Analytics data and ignores ineligible page URLs', async () => {
  const send = mockedGoogle()
    .mockResolvedValueOnce(Response.json({ rows: Array.from({ length: 1_000 }, (_, i) => fixtureRow('query ' + i)) }))
    .mockResolvedValueOnce(Response.json({ rows: [fixtureRow('last'), fixtureRow('excluded', 'https://example.test/page?id=private')] }));
  const result = await readSearchConsole(config, start, end, send);
  expect(result.rows).toHaveLength(1_001);
  expect(result.skipped).toBe(1);
  expect(send.mock.calls[0]?.[0]).toBe('https://oauth2.googleapis.com/token');
  expect(String(send.mock.calls[0]?.[1]?.body)).toContain('grant_type=refresh_token');
  expect(send.mock.calls[1]?.[0]).toBe('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.test');
  for (const [index, startRow] of [[2, 0], [3, 1_000]] as const) {
    expect(send.mock.calls[index]?.[0]).toBe('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.test/searchAnalytics/query');
    const request = send.mock.calls[index]?.[1];
    expect(request).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer fixture-access' } });
    expect(JSON.parse(String(request?.body))).toMatchObject({
      startDate: start, endDate: end, startRow, dimensions: ['date', 'query', 'page'], type: 'web', dataState: 'final', aggregationType: 'byPage',
    });
  }
});

it('rejects a mismatched property, quota errors, and malformed rows', async () => {
  const wrongSite = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'fixture-access' }))
    .mockResolvedValueOnce(Response.json({ siteUrl: 'sc-domain:other.test', permissionLevel: 'siteFullUser' }));
  await expect(readSearchConsole(config, start, end, wrongSite)).rejects.toMatchObject({ code: 'search_console_property' });
  expect(wrongSite).toHaveBeenCalledTimes(2);
  const quota = mockedGoogle()
    .mockResolvedValueOnce(Response.json({ rows: Array.from({ length: 1_000 }, (_, i) => fixtureRow('query ' + i)) }))
    .mockResolvedValueOnce(new Response('fixture-refresh', { status: 429 }));
  await expect(readSearchConsole(config, start, end, quota)).rejects.toMatchObject({ code: 'search_console_quota' });
  const invalid = mockedGoogle().mockResolvedValueOnce(Response.json({ rows: [{ ...fixtureRow('invalid'), clicks: 101 }] }));
  await expect(readSearchConsole(config, start, end, invalid)).rejects.toMatchObject({ code: 'search_console_response' });
});

it('authorizes and audits the API import while keeping imported observations separate', async () => {
  const { db } = fixture;
  vi.stubEnv('MFA_ENFORCE', 'true');
  vi.stubEnv('GSC_PROPERTY', config.property);
  vi.stubEnv('GSC_OAUTH_CLIENT_ID', config.clientId);
  vi.stubEnv('GSC_OAUTH_CLIENT_SECRET', config.clientSecret);
  vi.stubEnv('GSC_OAUTH_REFRESH_TOKEN', config.refreshToken);
  const send = mockedGoogle().mockResolvedValueOnce(Response.json({ rows: [fixtureRow('merge pdf')] }));
  const app = await makeApp(db, { searchConsoleFetch: send });
  try {
    const marketer = await makeUser(db, ['marketing_manager']);
    const customer = await makeUser(db);
    const elevated = { authorization: 'Bearer ' + await issueToken(marketer.id, '1h', true) };
    const connection = '/v1/admin/seo/search-console';
    const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: connection + '/sync', headers, payload: { start, end } });
    expect((await app.inject({ url: connection, headers: customer.h })).statusCode).toBe(403);
    expect((await app.inject({ url: connection, headers: marketer.h })).json()).toEqual({ property: config.property });
    expect((await post(marketer.h)).json().error).toBe('mfa_required');
    expect(send).not.toHaveBeenCalled();
    expect((await post(elevated)).json()).toEqual({ property: config.property, source: 'verified', rows: 1, skipped: 0, start, end });
    const csv = 'Date,Query,Page,Clicks,Impressions,Position\n' + end + ',merge pdf,https://example.test/merge-pdf,4,80,10';
    expect((await app.inject({ method: 'POST', url: '/v1/admin/seo/import', headers: elevated, payload: { property: config.property, csv } })).statusCode).toBe(200);
    const report = async (source: string) => (await app.inject({
      url: '/v1/admin/seo/performance?' + new URLSearchParams({ property: config.property, source, start, end }),
      headers: marketer.h,
    })).json();
    expect(await report('verified')).toMatchObject({ source: 'verified', rows: [{ clicks: 2, impressions: 100 }] });
    expect(await report('imported')).toMatchObject({ source: 'imported', rows: [{ clicks: 4, impressions: 80 }] });
    const audit = await db.query("SELECT details FROM audit_logs WHERE action='seo.performance_imported' AND details->>'source'='verified'");
    expect(audit.rows).toEqual([{ details: { property: config.property, source: 'verified', rows: 1 } }]);
  } finally { await app.close(); }
});
