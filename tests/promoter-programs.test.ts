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

it('assigns and reports affiliate campaigns while keeping promoter resources scoped', async () => {
  const db = fixture.db;
  const marketing = await makeUser(db, ['marketing_manager']);
  const affiliate = await makeUser(db, ['affiliate']);
  const partner = await makeUser(db, ['partner']);
  const buyer = await makeUser(db);
  const mismatch = await makeUser(db);
  const org = (await db.query(`INSERT INTO promoters(kind,user_id,code,business_name,owner_name,category,city,state,status)
    VALUES ('affiliate',$1,'APRO342','Fixture affiliate','Fixture','other','City','State','approved'),
           ('partner',$2,'PPRO342','Fixture partner','Fixture','other','City','State','approved') RETURNING id,kind`, [affiliate.id, partner.id])).rows;
  const [aff, alt] = org;
  const campaign = (await db.query(`INSERT INTO campaigns(name,channel,utm_source,utm_medium,utm_campaign)
    VALUES ('Fixture campaign','social','social','video','spring_fixture') RETURNING id`)).rows[0].id;
  const assignment = { method: 'PUT' as const, url: '/v1/admin/campaigns/' + campaign + '/assignment' };
  const set = (promoter_id: string | null, expected_promoter_id: string | null, headers = marketing.h) =>
    app.inject({ ...assignment, headers, payload: { promoter_id, expected_promoter_id } });
  expect((await set(aff.id, null, partner.h)).statusCode).toBe(403);
  const prev = process.env.MFA_ENFORCE;
  process.env.MFA_ENFORCE = 'true';
  const marketingMfa = { authorization: 'Bearer ' + await issueToken(marketing.id, '1h', true) };
  try {
    expect((await set(aff.id, null)).json().error).toBe('mfa_required');
    const result = await set(aff.id, null, marketingMfa);
    expect(result.statusCode, result.body).toBe(200);
    expect((await set(alt.id, null, marketingMfa)).json().error).toBe('stale_assignment');
    const resources = (headers: typeof partner.h) => app.inject({ url: '/v1/promoters/me/resources', headers });
    expect((await resources(buyer.h)).statusCode).toBe(403);
    expect((await resources(partner.h)).json().campaigns).toEqual([]);
    const partnerResources = (await resources(affiliate.h)).json();
    expect(partnerResources.campaigns).toHaveLength(1);
    expect(new URL(partnerResources.campaigns[0].url).searchParams.get('partner')).toBe('APRO342');
    expect(new URL(partnerResources.campaigns[0].url).searchParams.get('utm_campaign')).toBe('spring_fixture');
    for (const [person, code] of [[buyer, 'APRO342'], [mismatch, 'PPRO342']] as const) {
      const attr = await app.inject({ method: 'POST', url: '/v1/me/attribution', headers: person.h,
        payload: { partner: code, utm: { utm_campaign: 'spring_fixture' }, confidence: 'confirmed' } });
      expect(attr.statusCode, attr.body).toBe(200);
    }
    expect((await db.query('SELECT campaign_id FROM user_attributions WHERE user_id=$1', [mismatch.id])).rows[0].campaign_id).toBeNull();
    expect((await set(alt.id, aff.id, marketingMfa)).json().error).toBe('campaign_in_use');

    await db.query("UPDATE user_attributions SET created_at='2024-05-04' WHERE user_id=$1", [buyer.id]);
    await db.query(`INSERT INTO purchase_transactions(user_id,provider,transaction_id,product_id,kind,environment,currency,gross_minor,net_minor,occurred_at)
      VALUES ($1,'revenuecat','affiliate-test','docfix_pro_monthly','initial','production','INR',105000,100000,'2024-05-10'),
        ($1,'revenuecat','affiliate-sandbox','docfix_pro_monthly','initial','sandbox','INR',990000,990000,'2024-05-10')`, [buyer.id]);
    const program = (await db.query('INSERT INTO commission_programs(promoter_id,percent_bps,created_by) VALUES ($1,1000,$2) RETURNING id', [aff.id, marketing.id])).rows[0].id;
    await db.query(`INSERT INTO commission_ledger(promoter_id,program_id,purchase_tx_id,kind,gross_minor,tax_minor,platform_fee_minor,net_minor,percent_bps,amount_minor,eligible_after,created_at)
      SELECT $1,$2,id,'subscription',105000,5000,0,100000,1000,10000,'2024-05-15','2024-05-10'
      FROM purchase_transactions WHERE transaction_id='affiliate-test'`, [aff.id, program]);
    await db.query(`INSERT INTO marketing_expenses(id,expense_date,category,amount_minor,description,campaign_id,created_by)
      VALUES(gen_random_uuid(),'2024-05-06','micro_influencers',5000,'paid creative',$1,$2)`, [campaign, marketing.id]);
    const url = '/v1/admin/affiliate-campaign-report?from=2024-05-01&to=2024-05-31';
    expect((await app.inject({ url, headers: affiliate.h })).statusCode).toBe(403);
    const report = await app.inject({ url, headers: marketing.h });
    expect(report.statusCode, report.body).toBe(200);
    expect(report.json().rows).toMatchObject([{ affiliate_id: aff.id, attributed: 1, net_minor: 100000, commission_minor: 10000, expense_minor: 5000, profit_minor: 85000 }]);
    expect(report.body).not.toContain(buyer.id);
    expect((await db.query("SELECT count(*) n FROM audit_logs WHERE action = 'campaign.assignment_changed'")).rows[0].n).toBe(1);
  } finally {
    if (prev === undefined) delete process.env.MFA_ENFORCE;
    else process.env.MFA_ENFORCE = prev;
  }
});

it('shares only a reviewed current script and hides it after a revision or withdrawal', async () => {
  const db = fixture.db;
  const staff = await makeUser(db, ['super_admin']);
  const affiliate = await makeUser(db, ['affiliate']);
  await db.query(`INSERT INTO promoters(kind,user_id,code,business_name,owner_name,category,city,state,status)
    VALUES ('affiliate',$1,'AREVIEW','Script affiliate','Fixture','other','City','State','approved')`, [affiliate.id]);
  const item = (await db.query(`INSERT INTO content_items(format,platform,language,tool_slugs,title,body,source,status,created_by)
    VALUES ('reel_script','instagram','en',ARRAY['resize-image-to-20kb'],'Approved fixture','Resize an image to 20 KB in your browser.','human','draft',$1) RETURNING id`, [staff.id])).rows[0].id;
  const h = { authorization: 'Bearer ' + await issueToken(staff.id, '1h', true) };
  const release = (version: number, shared = true) => app.inject({ method: 'PUT', url: '/v1/admin/promoter-scripts/' + item, headers: h, payload: { version, shared } });
  const resources = async () => (await app.inject({ url: '/v1/promoters/me/resources', headers: affiliate.h })).json().scripts;
  expect((await release(1)).statusCode).toBe(409);
  await db.query("UPDATE content_items SET status='approved' WHERE id=$1", [item]);
  expect((await resources()).some((row: { id: string }) => row.id === item)).toBe(false);
  const result = await release(1);
  expect(result.statusCode, result.body).toBe(200);
  expect(await resources()).toMatchObject([{ id: item, version: 1, title: 'Approved fixture' }]);
  await db.query("UPDATE content_items SET status='draft',version=2 WHERE id=$1", [item]);
  expect(await resources()).toEqual([]);
  await db.query("UPDATE content_items SET status='approved' WHERE id=$1", [item]);
  expect((await release(1)).json().error).toBe('stale_content_version');
  expect((await release(2)).statusCode).toBe(200);
  expect((await release(2, false)).statusCode).toBe(200);
  expect(await resources()).toEqual([]);
  const audit = (await db.query("SELECT action FROM audit_logs WHERE entity_id=$1 ORDER BY id", [item])).rows.map((row) => row.action);
  expect(audit).toEqual(['promoter_script.shared', 'promoter_script.shared', 'promoter_script.withdrawn']);
});
