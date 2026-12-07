import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { freshDb, makeApp, makeUser } from './helpers.js';
import { reportWindow } from '../src/services/business-reports.js';
import { deliverBusinessReports } from '../src/services/report-delivery.js';
import type { EmailAdapter, NotificationEmail } from '../src/services/notification-worker.js';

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

it('derives inclusive UTC daily, ISO week, leap month, quarter and annual windows', () => {
  const today = '2024-03-02';
  expect(reportWindow('daily', '2024-03-02', today)).toMatchObject({ from: today, to: today, partial: true });
  expect(reportWindow('weekly', '2024-02-02', today)).toMatchObject({ from: '2024-01-29', to: '2024-02-04', partial: false });
  expect(reportWindow('monthly', '2024-02-12', today)).toMatchObject({ from: '2024-02-01', to: '2024-02-29', partial: false });
  expect(reportWindow('quarterly', '2024-01-31', today)).toMatchObject({ from: '2024-01-01', to: today, partial: true });
  expect(reportWindow('annual', '2023-11-30', today)).toMatchObject({ from: '2023-01-01', to: '2023-12-31', partial: false });
  expect(() => reportWindow('daily', '2024-02-30', today)).toThrow('valid report date');
});

it('exports permissioned aggregates through all formats without personal or expense descriptions', async () => {
  const db = fixture.db;
  const finance = await makeUser(db, ['finance_manager']);
  const customer = await makeUser(db, [], { createdAt: new Date('2024-02-01T10:00:00Z') });
  await db.query("UPDATE users SET email='private-customer@example.test',first_success_at='2024-02-29T23:59:00Z' WHERE id=$1", [customer.id]);
  await db.query("INSERT INTO marketing_expenses(id,expense_date,category,amount_minor,description,created_by) VALUES (gen_random_uuid(),'2024-02-14','other',1999,'private-expense-description',$1)", [finance.id]);
  const url = '/v1/admin/reports?period=monthly&date=2024-02-20';
  const report = (format?: string) => app.inject({ url: url + (format ? '&format=' + format : ''), headers: finance.h });
  expect((await app.inject({ url, headers: customer.h })).statusCode).toBe(403);
  expect((await report('html')).statusCode).toBe(400);
  const json = await report();
  expect(json.statusCode, json.body).toBe(200);
  expect(json.json()).toMatchObject({ from: '2024-02-01', to: '2024-02-29', partial: false, rows: [
    { value: 1 }, { value: 1 }, { value: null }, { metric: 'Net purchase receipts', value: null }, { value: 0 }, { value: 1999 },
  ] });
  const files = await Promise.all(['csv', 'pdf', 'xlsx'].map(report));
  for (const [index, file] of files.entries()) {
    expect(file.statusCode, file.body.slice(0, 200)).toBe(200);
    expect(file.headers['content-disposition']).toContain('docfix-monthly-2024-02-01-2024-02-29.' + ['csv', 'pdf', 'xlsx'][index]);
    expect(file.body).not.toMatch(/private-customer|private-expense-description/);
  }
  expect(files[0].body).toContain('"Recorded marketing expenses",1999,"INR paise"');
  expect((await PDFDocument.load(files[1].rawPayload)).getPageCount()).toBe(1);
  expect(files[2].rawPayload.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
});

it('sends the previous complete period only in an enabled mode, reuses the same attachment and deduplicates', async () => {
  const db = fixture.db;
  const now = new Date('2024-03-01T02:00:00Z');
  const later = new Date('2024-03-01T03:00:00Z');
  const drafts: NotificationEmail[] = [];
  const adapter: EmailAdapter = async (message) => {
    drafts.push(message);
    return drafts.length === 1 ? { accepted: false, retryable: true, code: 'provider_timeout' } : { accepted: true, providerId: 'fixture' };
  };
  const run = (clock = now) => deliverBusinessReports(db, { monthly: ['report@example.test'] }, 'fixture key', adapter, clock);
  expect(await run()).toEqual({ sent: 0, failed: 0, deferred: 0 });
  await db.query("UPDATE app_settings SET value='\"semi_automatic\"' WHERE key='automation_mode'");
  expect(await run()).toMatchObject({ deferred: 1 });
  expect(await run()).toMatchObject({ sent: 0, deferred: 0 });
  await db.query("INSERT INTO marketing_expenses(id,expense_date,category,amount_minor,description,created_by) SELECT gen_random_uuid(),'2024-02-15','other',25,'late record',id FROM users LIMIT 1");
  const attempts = await Promise.all([run(later), run(later)]);
  expect(attempts.map((attempt) => attempt.sent).sort()).toEqual([0, 1]);
  expect(drafts[1]).toEqual(drafts[0]);
  expect(drafts[0].attachment?.filename).toBe('docfix-monthly-2024-02-01-2024-02-29.csv');
  const logs = await db.query('SELECT status,attempts,attachment,destination_key FROM business_report_deliveries');
  expect(logs.rows).toMatchObject([{ status: 'sent', attempts: 2, attachment: null }]);
  expect(logs.rows[0].destination_key).toMatch(/^[0-9a-f]{64}$/);
});
