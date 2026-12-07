import { many, one, withTx, type Db } from '../db/pool.js';
import { assertMinor } from '../domain/money.js';

export interface GrowthFilters {
  from: string; to: string; platform?: string; channel?: string; partner?: string; currency: string;
}

const scope = `WITH bounds AS (
  SELECT $1::date AS start_day, $2::date AS end_day,
    $1::date::timestamp AT TIME ZONE 'UTC' AS starts,
    ($2::date + 1)::timestamp AT TIME ZONE 'UTC' AS ends
), labels AS (
  SELECT u.id, u.created_at, u.first_success_at,
    coalesce(d.platform, 'unknown') AS platform,
    coalesce(c.channel, a.source, 'unattributed') AS channel,
    a.promoter_id AS partner_id
  FROM users u
  LEFT JOIN LATERAL (
    SELECT platform FROM device_credentials WHERE user_id=u.id ORDER BY created_at, secret_hash LIMIT 1
  ) d ON true
  LEFT JOIN user_attributions a ON a.user_id=u.id
  LEFT JOIN campaigns c ON c.id=a.campaign_id
), population AS MATERIALIZED (
  SELECT * FROM labels
  WHERE ($3::text IS NULL OR platform=$3) AND ($4::text IS NULL OR channel=$4)
    AND ($5::uuid IS NULL OR partner_id=$5)
)`;
const receipts = `, receipts AS (
  SELECT t.*, p.channel, p.partner_id FROM purchase_transactions t
  JOIN population p ON p.id=t.user_id CROSS JOIN bounds b
  WHERE t.environment='production' AND t.currency=$6 AND t.occurred_at>=b.starts AND t.occurred_at<b.ends
)`;
const commission = `, commissions AS (
  SELECT p.channel, c.promoter_id AS partner_id, c.amount_minor
  FROM commission_ledger c
  LEFT JOIN commission_ledger prior ON prior.id=c.reverses_id
  LEFT JOIN purchase_transactions t ON t.id=coalesce(c.purchase_tx_id,prior.purchase_tx_id)
  JOIN population p ON p.id=coalesce(t.user_id,c.activation_user_id,prior.activation_user_id)
  CROSS JOIN bounds b
  WHERE c.currency=$6 AND c.created_at>=b.starts AND c.created_at<b.ends
    AND c.status NOT IN ('rejected','reversed')
)`;

function perAccount(value: number, count: number) {
  return count ? Number(BigInt(assertMinor(value)) / BigInt(count)) : null;
}

export async function growthReport(db: Db, filters: GrowthFilters) {
  const { from, to, platform, channel, partner, currency } = filters;
  const params = [from, to, platform ?? null, channel ?? null, partner ?? null];
  const moneyParams = [...params, currency];
  return withTx(db, async (tx) => {
    const counts = await one<{ accounts: number; activated: number; active: number }>(tx, scope + `
      SELECT
        (SELECT count(*) FROM population p WHERE p.created_at>=b.starts AND p.created_at<b.ends) AS accounts,
        (SELECT count(*) FROM population p WHERE p.created_at>=b.starts AND p.created_at<b.ends
          AND p.first_success_at<b.ends) AS activated,
        (SELECT count(DISTINCT a.user_id) FROM growth_daily_activity a JOIN population p ON p.id=a.user_id
          WHERE a.day BETWEEN b.start_day AND b.end_day) AS active
      FROM bounds b`, params);

    const revenue = await one<{ cash: number; payer_count: number; observed_net: number; mrr: number; connected: boolean }>(tx, scope + receipts + `
      , latest AS (
        SELECT DISTINCT ON (t.provider, t.user_id, coalesce(t.original_transaction_id,t.transaction_id))
          t.* FROM purchase_transactions t JOIN population p ON p.id=t.user_id CROSS JOIN bounds b
        WHERE t.environment='production' AND t.currency=$6 AND t.kind IN ('initial','renewal','product_change')
          AND t.period_months IN (1,12) AND t.occurred_at>=(((b.end_day+1)::timestamp-interval '1 year') AT TIME ZONE 'UTC') AND t.occurred_at<b.ends
        ORDER BY t.provider,t.user_id,coalesce(t.original_transaction_id,t.transaction_id),t.occurred_at DESC,t.id DESC
      )
      SELECT
        EXISTS (SELECT 1 FROM purchase_transactions t WHERE t.environment='production' AND t.currency=$6 AND t.occurred_at<b.ends) AS connected,
        (SELECT coalesce(sum(net_minor),0)::bigint FROM receipts) AS cash,
        (SELECT count(DISTINCT user_id) FROM receipts WHERE kind<>'refund' AND gross_minor>0) AS payer_count,
        (SELECT coalesce(sum(r.net_minor),0)::bigint FROM receipts r WHERE EXISTS (
           SELECT 1 FROM growth_daily_activity a WHERE a.user_id=r.user_id AND a.day BETWEEN b.start_day AND b.end_day
         )) AS observed_net,
        (SELECT coalesce(sum(t.net_minor / t.period_months),0)::bigint FROM latest t
          WHERE ((t.occurred_at AT TIME ZONE 'UTC') + make_interval(months=>t.period_months)) AT TIME ZONE 'UTC' >= b.ends
            AND NOT EXISTS (SELECT 1 FROM purchase_transactions refund
              WHERE refund.user_id=t.user_id AND refund.provider=t.provider AND refund.environment='production' AND refund.kind='refund'
                AND refund.transaction_id IN (t.transaction_id,t.id::text) AND refund.occurred_at<b.ends)) AS mrr
      FROM bounds b`, moneyParams);

    type Cohort = { day: string; offset_days: number; users: number; returned: number };
    const cohorts = await many<Cohort>(tx, scope + `
      , first_activity AS (
        SELECT a.user_id,min(a.day) AS day FROM growth_daily_activity a JOIN population p ON p.id=a.user_id
        GROUP BY a.user_id
      )
      SELECT to_char(f.day,'YYYY-MM-DD') AS day, gaps.days AS offset_days, count(*) AS users,
        count(r.user_id) AS returned
      FROM first_activity f CROSS JOIN bounds b CROSS JOIN (VALUES (1),(7),(30)) gaps(days)
      LEFT JOIN growth_daily_activity r ON r.user_id=f.user_id AND r.day=f.day+gaps.days
      WHERE f.day BETWEEN b.start_day AND b.end_day
        AND f.day+gaps.days < least(b.end_day+1, (now() AT TIME ZONE 'UTC')::date)
      GROUP BY f.day,gaps.days ORDER BY f.day,gaps.days`, params);

    const breakdown = await many<{ channel: string; partner_id: string | null; partner: string | null; cash_minor: number; commission_minor: number; expense_minor: number | null }>(
      tx, scope + receipts + commission + `
      , amounts AS (
        SELECT channel, partner_id, sum(net_minor)::bigint AS cash, 0::bigint AS commission, NULL::bigint AS expense
        FROM receipts GROUP BY channel, partner_id
        UNION ALL
        SELECT channel, partner_id, 0::bigint, sum(amount_minor)::bigint, NULL::bigint FROM commissions GROUP BY channel, partner_id
        UNION ALL
        SELECT c.channel,coalesce(e.partner_id,c.promoter_id),0::bigint,0::bigint,sum(e.amount_minor)::bigint
        FROM marketing_expenses e JOIN campaigns c ON c.id=e.campaign_id CROSS JOIN bounds b
        WHERE $3::text IS NULL AND $6='INR' AND e.expense_date BETWEEN b.start_day AND b.end_day
          AND ($4::text IS NULL OR c.channel=$4) AND ($5::uuid IS NULL OR coalesce(e.partner_id,c.promoter_id)=$5)
        GROUP BY c.channel,coalesce(e.partner_id,c.promoter_id)
      )
      SELECT a.channel,a.partner_id,p.business_name AS partner,sum(a.cash)::bigint AS cash_minor,
        sum(a.commission)::bigint AS commission_minor,sum(a.expense)::bigint AS expense_minor
      FROM amounts a LEFT JOIN promoters p ON p.id=a.partner_id
      GROUP BY a.channel,a.partner_id,p.business_name ORDER BY sum(a.cash) DESC,a.channel,a.partner_id`, moneyParams);

    const options = await one<{ channels: string[]; partners: { id: string; name: string }[]; currencies: string[] }>(tx, `SELECT
      ARRAY(SELECT DISTINCT label FROM (
        SELECT channel AS label FROM campaigns UNION SELECT source FROM user_attributions UNION SELECT 'unattributed'
      ) labels ORDER BY label) AS channels,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',business_name) ORDER BY business_name,id),'[]'::jsonb) FROM promoters) AS partners,
      ARRAY(SELECT currency FROM (SELECT 'INR' AS currency UNION SELECT currency FROM purchase_transactions WHERE environment='production') c ORDER BY currency) AS currencies`);

    const m = counts!;
    const r = revenue!;
    const unavailable = 'unavailable: no production billing records for this currency as of the selected date';
    return {
      filters,
      options,
      accounts: { value: m.accounts, source: 'verified: account records created in the selected dates' },
      activated: { value: m.activated, source: 'derived: new accounts with a recorded tool success by the end date' },
      active: { value: m.active || null, source: m.active ? 'derived: distinct consented accounts with successful-tool activity' : 'unavailable: no consented activity in this range' },
      cash: { value: r.connected ? r.cash : null, source: r.connected ? 'verified: production purchase ledger, net of refunds' : unavailable },
      mrr: { value: r.connected ? r.mrr : null, source: r.connected ? 'derived: latest unrefunded monthly charge, annual charge divided by 12' : unavailable },
      arpu: {
        value: r.connected ? perAccount(r.observed_net, m.active) : null,
        source: !r.connected ? unavailable : m.active ? 'derived: net receipts from consented active accounts divided by those accounts' : 'unavailable: no consented active-account denominator',
      },
      arppu: {
        value: r.connected ? perAccount(r.cash, r.payer_count) : null,
        source: !r.connected ? unavailable : r.payer_count ? 'derived: net receipts divided by distinct paying accounts in the period' : 'unavailable: no paying-account denominator',
      },
      cohorts,
      cohort_source: cohorts.length ? 'derived: consented first-tool-activity cohorts with completed observation days' : 'unavailable: no mature consented cohorts',
      profitability: breakdown.map((row) => ({
        ...row,
        cash_minor: r.connected ? row.cash_minor : null,
        contribution_minor: r.connected ? assertMinor(row.cash_minor - row.commission_minor) : null,
        profit_minor: r.connected && row.expense_minor !== null
          ? assertMinor(row.cash_minor - row.commission_minor - row.expense_minor) : null,
      })),
      profitability_sources: {
        cash_minor: r.connected ? 'verified: production purchase ledger' : unavailable,
        commission_minor: 'verified: commission ledger rows dated in the selected period',
        contribution_minor: r.connected ? 'derived: net receipts less commissions' : unavailable,
        expense_minor: platform || currency !== 'INR'
          ? 'unavailable: campaign costs are recorded in INR across platforms'
          : 'recorded: staff-entered costs linked to campaigns, where available',
        profit_minor: r.connected
          ? 'derived: contribution less recorded campaign costs, where available'
          : unavailable,
      },
      downloads: { value: null, source: 'unavailable: store reporting is not connected' },
    };
  });
}
