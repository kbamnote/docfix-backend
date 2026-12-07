import { many, one, withTx, type Db } from '../db/pool.js';
import { buildCampaignUrl } from '../domain/campaign.js';
import { assertMinor } from '../domain/money.js';
import { AppError, audit } from './core.js';
import { isContentPublishable, requireApprovedContent, VIDEO_SCRIPT_FORMATS, type ApprovedContent } from './manual-publication.js';

interface CampaignLink {
  id: string; name: string; channel: string; landing_path: string; status: string;
  starts_on: string | null; ends_on: string | null;
  utm_source: string; utm_medium: string; utm_campaign: string; utm_content: string | null; utm_term: string | null;
}
interface LibraryScript extends ApprovedContent { id: string; shared: boolean }

export async function assignPromoter(db: Db, actor: string, campaign: string, expected: string | null, promoter: string | null) {
  return withTx(db, async (tx) => {
    const row = await one<{ promoter_id: string | null }>(tx, 'SELECT promoter_id FROM campaigns WHERE id=$1 FOR UPDATE', [campaign]);
    if (!row) throw new AppError(404, 'not_found', 'Campaign not found');
    if (row.promoter_id === promoter) return { promoter_id: promoter };
    if (row.promoter_id !== expected) throw new AppError(409, 'stale_assignment', 'Reload this campaign before changing its assignment');
    const used = await one<{ used: boolean }>(tx, `SELECT EXISTS (SELECT 1 FROM user_attributions WHERE campaign_id=$1)
      OR EXISTS (SELECT 1 FROM marketing_expenses WHERE campaign_id=$1) AS used`, [campaign]);
    if (used?.used) throw new AppError(409, 'campaign_in_use', 'This campaign has recorded activity. Create a new campaign to change the assignment.');
    if (promoter && !await one(tx, `SELECT p.id FROM promoters p JOIN users u ON u.id=p.user_id
      WHERE p.id=$1 AND p.status='approved' AND u.status='active' FOR SHARE OF p,u`, [promoter])) {
      throw new AppError(400, 'invalid_promoter', 'Choose an approved partner or affiliate');
    }
    await tx.query('UPDATE campaigns SET promoter_id=$2 WHERE id=$1', [campaign, promoter]);
    await audit(tx, actor, 'campaign.assignment_changed', 'campaign', campaign, { previous: expected, promoter_id: promoter });
    return { promoter_id: promoter };
  });
}

export async function campaignPromoterOptions(db: Db) {
  return many(db, `SELECT p.id,p.business_name AS name,p.kind FROM promoters p JOIN users u ON u.id=p.user_id
    WHERE p.status='approved' AND u.status='active' ORDER BY p.business_name,p.id LIMIT 200`);
}

export async function releasePromotionScript(db: Db, actor: string, id: string, version: number, shared: boolean) {
  return withTx(db, async (tx) => {
    if (shared) {
      const item = await requireApprovedContent(tx, id, true);
      if (item.version !== version) throw new AppError(409, 'stale_content_version', 'Select the latest approved version');
      if (!VIDEO_SCRIPT_FORMATS.has(item.format)) throw new AppError(400, 'invalid_script_format', 'Choose an approved promotional script');
    }
    const row = shared
      ? await one(tx, `INSERT INTO promoter_scripts(content_id,content_version,released_by) VALUES($1,$2,$3)
        ON CONFLICT(content_id) DO UPDATE SET content_version=excluded.content_version,active=true,
          released_at=now(),released_by=excluded.released_by
        WHERE NOT promoter_scripts.active OR promoter_scripts.content_version<>excluded.content_version RETURNING content_id`, [id, version, actor])
      : await one(tx, `UPDATE promoter_scripts SET active=false
        WHERE content_id=$1 AND content_version=$2 AND active RETURNING content_id`, [id, version]);
    if (row) await audit(tx, actor, shared ? 'promoter_script.shared' : 'promoter_script.withdrawn', 'content', id, { version });
    if (!row && !shared && await one(tx, 'SELECT 1 FROM promoter_scripts WHERE content_id=$1 AND active', [id])) {
      throw new AppError(409, 'stale_content_version', 'Reload the script library before withdrawing this version');
    }
    return { shared };
  });
}

export async function promotionScripts(db: Db, sharedOnly: boolean) {
  const rows = await many<LibraryScript>(db, `
    SELECT i.id,i.title,i.body,i.hashtags,i.platform,i.format,i.language,i.status,i.version,i.provider_id,i.claim_issues,i.tool_slugs,
      coalesce(s.active AND s.content_version=i.version,false) AS shared
    FROM content_items i LEFT JOIN promoter_scripts s ON s.content_id=i.id
    WHERE i.status='approved' AND i.format=ANY($1::text[]) AND (NOT $2 OR (s.active AND s.content_version=i.version))
    ORDER BY i.updated_at DESC,i.id LIMIT 100`, [[...VIDEO_SCRIPT_FORMATS], sharedOnly]);
  return rows.filter(isContentPublishable).map(({ id, title, body, hashtags, platform, format, language, version, shared }) =>
    ({ id, title, body, hashtags, platform, format, language, version, shared }));
}

export async function promoterResources(db: Db, promoter: string, baseUrl: string) {
  const p = await one<{ code: string }>(db, 'SELECT code FROM promoters WHERE id=$1 AND status=\'approved\'', [promoter]);
  if (!p) throw new AppError(403, 'not_promoter', 'No approved promoter account');
  const campaigns = await many<CampaignLink>(db, `
    SELECT id,name,channel,status,landing_path,utm_source,utm_medium,utm_campaign,utm_content,utm_term,
      to_char(starts_on,'YYYY-MM-DD') AS starts_on,to_char(ends_on,'YYYY-MM-DD') AS ends_on
    FROM campaigns WHERE promoter_id=$1 AND status NOT IN ('ended','paused')
      AND (starts_on IS NULL OR starts_on<=(now() AT TIME ZONE 'UTC')::date)
      AND (ends_on IS NULL OR ends_on>=(now() AT TIME ZONE 'UTC')::date)
    ORDER BY created_at DESC,id LIMIT 200`, [promoter]);
  return {
    campaigns: campaigns.map((campaign) => ({
      id: campaign.id, name: campaign.name, channel: campaign.channel, ends_on: campaign.ends_on,
      url: buildCampaignUrl({
        baseUrl, path: /^\/(?!\/)[a-z0-9\-/]*$/.test(campaign.landing_path) ? campaign.landing_path : '/',
        utm_source: campaign.utm_source, utm_medium: campaign.utm_medium, utm_campaign: campaign.utm_campaign,
        utm_content: campaign.utm_content ?? undefined, utm_term: campaign.utm_term ?? undefined, partner: p.code,
      }),
    })),
    scripts: await promotionScripts(db, true),
  };
}

export async function affiliateCampaignReport(db: Db, from: string, to: string, affiliate?: string) {
  const rows = await many<{
    campaign_id: string; campaign: string; channel: string; affiliate_id: string; affiliate: string;
    attributed: number; net_minor: number; commission_minor: number; expense_minor: number | null; billing: boolean;
  }>(db, `
    WITH bounds AS (
      SELECT $1::date::timestamp AT TIME ZONE 'UTC' AS starts, ($2::date+1)::timestamp AT TIME ZONE 'UTC' AS ends
    ), pairs AS (
      SELECT id AS campaign_id,promoter_id FROM campaigns WHERE promoter_id IS NOT NULL
      UNION
      SELECT DISTINCT campaign_id,promoter_id FROM user_attributions WHERE campaign_id IS NOT NULL AND promoter_id IS NOT NULL
    ), scope AS (
      SELECT t.campaign_id,t.promoter_id FROM pairs t JOIN promoters p ON p.id=t.promoter_id
      WHERE p.kind='affiliate' AND ($3::uuid IS NULL OR p.id=$3)
    ), attributed AS (
      SELECT a.user_id,a.campaign_id,a.promoter_id,a.created_at FROM user_attributions a
      JOIN scope s USING(campaign_id,promoter_id)
    ), totals AS (
      SELECT a.campaign_id,a.promoter_id,count(*) AS attributed,0::bigint AS net,0::bigint AS commission,NULL::bigint AS expense
      FROM attributed a CROSS JOIN bounds b WHERE a.created_at>=b.starts AND a.created_at<b.ends GROUP BY a.campaign_id,a.promoter_id
      UNION ALL
      SELECT a.campaign_id,a.promoter_id,0::bigint,sum(t.net_minor)::bigint,0::bigint,NULL::bigint
      FROM purchase_transactions t JOIN attributed a ON a.user_id=t.user_id CROSS JOIN bounds b
      WHERE t.currency='INR' AND t.environment='production' AND t.occurred_at>=b.starts AND t.occurred_at<b.ends
      GROUP BY a.campaign_id,a.promoter_id
      UNION ALL
      SELECT a.campaign_id,a.promoter_id,0::bigint,0::bigint,sum(l.amount_minor)::bigint,NULL::bigint
      FROM commission_ledger l LEFT JOIN commission_ledger prior ON prior.id=l.reverses_id
      LEFT JOIN purchase_transactions t ON t.id=coalesce(l.purchase_tx_id,prior.purchase_tx_id)
      JOIN attributed a ON a.user_id=coalesce(t.user_id,l.activation_user_id,prior.activation_user_id) AND a.promoter_id=l.promoter_id
      CROSS JOIN bounds b WHERE l.currency='INR' AND l.status NOT IN ('rejected','reversed')
        AND l.created_at>=b.starts AND l.created_at<b.ends GROUP BY a.campaign_id,a.promoter_id
      UNION ALL
      SELECT s.campaign_id,s.promoter_id,0::bigint,0::bigint,0::bigint,sum(e.amount_minor)::bigint
      FROM scope s JOIN campaigns c ON c.id=s.campaign_id JOIN marketing_expenses e
        ON e.campaign_id=s.campaign_id AND coalesce(e.partner_id,c.promoter_id)=s.promoter_id
      WHERE e.expense_date BETWEEN $1::date AND $2::date GROUP BY s.campaign_id,s.promoter_id
    ), summary AS (
      SELECT campaign_id,promoter_id,sum(attributed)::bigint AS attributed,sum(net)::bigint AS net_minor,
        sum(commission)::bigint AS commission_minor,sum(expense)::bigint AS expense_minor
      FROM totals GROUP BY campaign_id,promoter_id
    ), billing AS (
      SELECT EXISTS (SELECT 1 FROM purchase_transactions t CROSS JOIN bounds b
        WHERE t.currency='INR' AND t.environment='production' AND t.occurred_at<b.ends) AS present
    )
    SELECT c.id AS campaign_id,c.name AS campaign,c.channel,p.id AS affiliate_id,p.business_name AS affiliate,
      s.attributed,s.net_minor,s.commission_minor,s.expense_minor,b.present AS billing
    FROM summary s JOIN campaigns c ON c.id=s.campaign_id JOIN promoters p ON p.id=s.promoter_id CROSS JOIN billing b
    ORDER BY s.net_minor DESC,c.name,p.business_name,c.id,p.id`, [from, to, affiliate ?? null]);
  const affiliates = await many<{ id: string; name: string }>(db,
    "SELECT id,business_name AS name FROM promoters WHERE kind='affiliate' ORDER BY business_name,id LIMIT 200");
  return { from, to, affiliates, rows: rows.map(({ billing, ...row }) => ({
    ...row, net_minor: billing ? row.net_minor : null,
    profit_minor: billing && row.expense_minor !== null
      ? assertMinor(row.net_minor - row.commission_minor - row.expense_minor) : null,
  })) };
}
