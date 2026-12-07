import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { recordToolSuccess } from '../src/services/growth.js';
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

it('reads aggregate metrics with shared filters and derives MRR and cohorts from real source rows', async () => {
  const db = fixture.db;
  const admin = await makeUser(db, ['finance_manager']);
  const payer = await makeUser(db);
  const other = await makeUser(db);
  const partner = (await db.query("INSERT INTO promoters(kind,user_id,code,business_name,owner_name,category,city,state,status) VALUES ('partner',$1,'PREPORT','Fixture print shop','Owner','other','City','State','approved') RETURNING id", [admin.id])).rows[0].id;
  await db.query("UPDATE users SET created_at='2024-01-01T00:00:00Z' WHERE id=ANY($1::uuid[])", [[payer.id, other.id]]);
  await db.query("INSERT INTO device_credentials(secret_hash,user_id,platform) VALUES (repeat('a',64),$1,'android'),(repeat('b',64),$2,'ios')", [payer.id, other.id]);
  await db.query("INSERT INTO user_attributions(user_id,source,promoter_id,confidence) VALUES ($1,'partner',$2,'confirmed')", [payer.id, partner]);
  const consent = (enabled: boolean) => app.inject({ method: 'PUT', url: '/v1/me/analytics-consent', headers: payer.h, payload: { enabled } });
  await recordToolSuccess(db, payer.id, 'merge-pdf', new Date('2024-01-01T10:00:00Z'));
  expect((await db.query('SELECT count(*) AS n FROM growth_daily_activity')).rows[0].n).toBe(0);
  expect((await consent(true)).statusCode).toBe(200);
  for (const day of ['01', '02', '08', '31']) {
    await recordToolSuccess(db, payer.id, 'merge-pdf', new Date('2024-01-' + day + 'T12:00:00Z'));
  }
  await db.query("INSERT INTO purchase_transactions(user_id,provider,transaction_id,original_transaction_id,product_id,kind,environment,currency,gross_minor,net_minor,period_months,occurred_at) VALUES " +
    "($1,'revenuecat','old','annual','docfix_pro_yearly','initial','production','INR',120000,120000,12,'2023-02-01')," +
    "($1,'revenuecat','renewed','annual','docfix_pro_yearly','renewal','production','INR',240000,240000,12,'2024-01-15')," +
    "($1,'revenuecat','refunded','monthly','docfix_pro_monthly','initial','production','INR',10000,10000,1,'2024-01-16')," +
    "($1,'revenuecat','refunded','monthly','docfix_pro_monthly','refund','production','INR',-10000,-10000,NULL,'2024-01-17')," +
    "($2,'revenuecat','outside','outside','docfix_pro_monthly','initial','production','INR',20000,20000,1,'2024-01-16')," +
    "($1,'revenuecat','sandbox','sandbox','docfix_pro_monthly','initial','sandbox','INR',99999,99999,1,'2024-01-16')",
  [payer.id, other.id]);
  const program = (await db.query("INSERT INTO commission_programs(promoter_id,percent_bps,created_by) VALUES ($1,1000,$2) RETURNING id", [partner, admin.id])).rows[0].id;
  await db.query("INSERT INTO commission_ledger(promoter_id,program_id,purchase_tx_id,kind,gross_minor,tax_minor,platform_fee_minor,net_minor,percent_bps,amount_minor,eligible_after,created_at) SELECT $1,$2,id,'subscription',240000,0,0,240000,1000,24000,'2024-02-15','2024-01-16' FROM purchase_transactions WHERE transaction_id='renewed'", [partner, program]);
  const url = '/v1/admin/growth?from=2024-01-01&to=2024-01-31&platform=android&channel=partner&partner=' + partner;
  expect((await app.inject({ url, headers: other.h })).statusCode).toBe(403);
  const report = await app.inject({ url, headers: admin.h });
  expect(report.statusCode, report.body).toBe(200);
  expect(report.json()).toMatchObject({
    accounts: { value: 1 }, activated: { value: 1 }, active: { value: 1 },
    cash: { value: 240000 }, mrr: { value: 20000 }, arpu: { value: 240000 }, arppu: { value: 240000 },
    cohorts: [{ day: '2024-01-01', offset_days: 1, users: 1, returned: 1 }, { offset_days: 7, returned: 1 }, { offset_days: 30, returned: 1 }],
    profitability: [{ channel: 'partner', partner_id: partner, contribution_minor: 216000, profit_minor: null }],
    downloads: { value: null },
  });
  const campaign = (await db.query(
    "INSERT INTO campaigns(name,channel,utm_source,utm_medium,utm_campaign,promoter_id) VALUES ('Test campaign','partner','fixture','qr','budget-costs',$1) RETURNING id", [partner],
  )).rows[0].id;
  await db.query("INSERT INTO marketing_expenses(id,expense_date,category,amount_minor,description,campaign_id,created_by) VALUES (gen_random_uuid(),'2024-01-20','print_qr_materials',6000,'Printing',$1,$2)", [campaign, admin.id]);
  const withCosts = (await app.inject({ url: url.replace('&platform=android', ''), headers: admin.h })).json();
  expect(withCosts.profitability).toMatchObject([{ expense_minor: 6000, profit_minor: 210000 }]);
  const platformOnly = (await app.inject({ url, headers: admin.h })).json();
  expect(platformOnly.profitability).toMatchObject([{ expense_minor: null, profit_minor: null }]);
  expect((await consent(false)).statusCode).toBe(200);
  const after = (await app.inject({ url, headers: admin.h })).json();
  expect(after.cohorts).toEqual([]);
  expect(after.arpu.value).toBeNull();
  expect(after.cash.value).toBe(240000);
});
