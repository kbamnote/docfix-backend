import { many, withTx, type Db } from '../db/pool.js';
import { audit } from './core.js';
import { type SearchRow, type SearchSource } from '../domain/search-performance.js';

export async function saveSearchPerformance(db: Db, actor: string, property: string, source: SearchSource, rows: SearchRow[]) {
  await withTx(db, async (tx) => {
    await tx.query(`
      INSERT INTO search_performance(property,source,search_day,search_query,page,clicks,impressions,position)
      SELECT $1,$2,record.date,record.query,record.page,record.clicks,record.impressions,record.position
      FROM jsonb_to_recordset($3::jsonb) AS record(date date,query text,page text,clicks bigint,impressions bigint,position numeric)
      ORDER BY record.date,record.query,record.page
      ON CONFLICT(property,source,search_day,search_query,page) DO UPDATE
      SET clicks=excluded.clicks,impressions=excluded.impressions,position=excluded.position,updated_at=now()
    `, [property, source, JSON.stringify(rows)]);
    await audit(tx, actor, 'seo.performance_imported', 'search_performance', null, { property, source, rows: rows.length });
  });
  return { property, source, rows: rows.length };
}

export function searchPerformanceProperties(db: Db) {
  return many<{ property: string; source: SearchSource }>(db, 'SELECT DISTINCT property,source FROM search_performance ORDER BY property,source');
}

export async function searchPerformance(db: Db, property: string, source: SearchSource, start: string, end: string) {
  const rows = await many<{
    query: string; page: string; clicks: number; impressions: number; position: number | null; ctr_bp: number | null;
  }>(db, `
    SELECT search_query AS query, page, sum(clicks)::bigint AS clicks, sum(impressions)::bigint AS impressions,
      round(sum(impressions * position) / nullif(sum(impressions),0),2)::float8 AS position,
      round(sum(clicks)::numeric * 10000 / nullif(sum(impressions),0))::integer AS ctr_bp
    FROM search_performance WHERE property=$1 AND source=$2 AND search_day BETWEEN $3::date AND $4::date
    GROUP BY search_query,page ORDER BY impressions DESC,search_query,page LIMIT 101
  `, [property, source, start, end]);
  return { property, dataset: source, source: rows.length ? source : 'unavailable', start, end, limited: rows.length > 100, rows: rows.slice(0, 100) };
}
