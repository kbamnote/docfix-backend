import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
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

it('applies role boundaries, audited idempotent writes and monthly recommendations', async () => {
  const db = fixture.db;
  const finance = await makeUser(db, ['finance_manager']);
  const marketer = await makeUser(db, ['marketing_manager']);
  const customer = await makeUser(db);
  const month = '2024-04';
  const url = '/v1/admin/marketing-budget?month=' + month;
  expect((await app.inject({ url, headers: customer.h })).statusCode).toBe(403);
  expect((await app.inject({ url, headers: marketer.h })).json()).toMatchObject({ planned_minor: 1_000_000, actual_minor: 0 });
  expect((await app.inject({ url: '/v1/admin/marketing-budget?month=2024-13', headers: finance.h })).statusCode).toBe(400);

  const allocation = { method: 'PUT' as const, url: '/v1/admin/marketing-budget/' + month + '/seo_content', payload: { planned_minor: 100_000 } };
  const expense = { id: randomUUID(), expense_date: '2024-04-10', category: 'seo_content', amount_minor: 80_000, description: 'Editing' };
  const record = (payload: typeof expense & { campaign_id?: string }, headers = finance.h) =>
    app.inject({ method: 'POST', url: '/v1/admin/marketing-expenses', headers, payload });
  expect((await app.inject({ ...allocation, headers: finance.h })).statusCode).toBe(403);
  expect((await record(expense, marketer.h)).statusCode).toBe(403);

  const previousEnforcement = process.env.MFA_ENFORCE;
  process.env.MFA_ENFORCE = 'true';
  try {
    expect((await record(expense)).json().error).toBe('mfa_required');
    expect((await app.inject({ ...allocation, headers: marketer.h })).json().error).toBe('mfa_required');
    const stepUp = async (id: string) => ({ authorization: 'Bearer ' + await issueToken(id, '1h', true) });
    const financeHeaders = await stepUp(finance.id);
    const marketingHeaders = await stepUp(marketer.id);
    expect((await app.inject({ ...allocation, headers: marketingHeaders })).statusCode).toBe(200);
    expect((await record({ ...expense, amount_minor: 0.1 }, financeHeaders)).statusCode).toBe(400);
    expect((await record({ ...expense, campaign_id: randomUUID() }, financeHeaders)).statusCode).toBe(400);
    const saved = await record(expense, financeHeaders);
    expect(saved.statusCode, saved.body).toBe(201);
    expect((await record(expense, financeHeaders)).json()).toEqual({ id: expense.id, recorded: false });
    expect((await record({ ...expense, amount_minor: 100 }, financeHeaders)).statusCode).toBe(409);
    const budget = (await app.inject({ url, headers: marketer.h })).json();
    expect(budget).toMatchObject({ actual_minor: 80_000, planned_minor: 950_000, expenses: [{ id: expense.id }] });
    expect(budget.categories.find((row: { category: string }) => row.category === 'seo_content')).toMatchObject({ status: 'near', plan_source: 'monthly plan' });
    expect((await record({ ...expense, id: randomUUID(), amount_minor: 20_001 }, financeHeaders)).statusCode).toBe(201);
    const after = (await app.inject({ url, headers: finance.h })).json();
    expect(after.categories.find((row: { category: string }) => row.category === 'seo_content').status).toBe('over');
    expect((await app.inject({ url: '/v1/admin/marketing-budget?month=2024-05', headers: finance.h })).json()).toMatchObject({ planned_minor: 1_000_000, actual_minor: 0 });
    expect((await db.query("SELECT action FROM audit_logs WHERE action LIKE 'marketing.%' ORDER BY id")).rows.map((r) => r.action))
      .toEqual(['marketing.allocation_saved', 'marketing.expense_recorded', 'marketing.expense_recorded']);
  } finally {
    if (previousEnforcement === undefined) delete process.env.MFA_ENFORCE;
    else process.env.MFA_ENFORCE = previousEnforcement;
  }
});
