import { createHmac } from 'node:crypto';
import { one, withTx, type Db } from '../db/pool.js';
import { businessReport, reportWindow, type ReportPeriod } from './business-reports.js';
import { setting } from './core.js';
import type { EmailAdapter } from './notification-worker.js';
import { exportBusinessReport } from './report-exports.js';

const HOUR = 3_600_000;
const date = (value: Date) => value.toISOString().slice(0, 10);
export type ReportRecipients = Partial<Record<ReportPeriod, string[]>>;

export async function deliverBusinessReports(
  db: Db, schedules: ReportRecipients, key: string, send: EmailAdapter, now = new Date(),
) {
  const totals = { sent: 0, failed: 0, deferred: 0 };
  const mode = await setting<string>(db, 'automation_mode');
  if (mode !== 'semi_automatic' && mode !== 'advanced') return totals;
  await db.query(`
    UPDATE business_report_deliveries SET status='failed', attachment=NULL
    WHERE status='pending' AND (retry_until <= $1 OR (attempts=3 AND next_attempt_at <= $1))`, [now]);
  for (const [period, addresses] of Object.entries(schedules) as [ReportPeriod, string[]][]) {
    const current = reportWindow(period, date(now), date(now));
    const window = reportWindow(period, date(new Date(Date.parse(current.from) - 24 * HOUR)), date(now));
    const report = await businessReport(db, window);
    const csv = await exportBusinessReport(report, 'csv');
    for (const address of addresses) {
      const destination = createHmac('sha256', key).update(address).digest('hex');
      const params = [period, window.from, destination];
      const claimed = await withTx(db, async (tx) => {
        const mode = await setting<string>(tx, 'automation_mode');
        if (mode !== 'semi_automatic' && mode !== 'advanced') return null;
        await tx.query(`
          INSERT INTO business_report_deliveries(cadence,start_day,destination_key,end_day,next_attempt_at,retry_until,attachment)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [...params, window.to, now, new Date(now.getTime() + 20 * HOUR), csv.bytes]);
        return one<{ attempts: number; attachment: Buffer }>(tx, `
          UPDATE business_report_deliveries SET attempts=attempts+1,next_attempt_at=$5
          WHERE cadence=$1 AND start_day=$2 AND destination_key=$3 AND status='pending' AND attempts<3
            AND $4 < retry_until AND $4 >= next_attempt_at
          RETURNING attempts,attachment`, [...params, now, new Date(now.getTime() + HOUR)]);
      });
      if (!claimed) continue;
      const result = await send({
        idempotencyKey: `business-report-${period}-${window.from}-${destination}`,
        to: address,
        subject: `DocFix AI ${period} business report`,
        text: `Aggregate DocFix AI report for ${window.from} through ${window.to} UTC.`,
        attachment: { filename: csv.fileName, content: claimed.attachment.toString('base64') },
      });
      const status = result.accepted ? 'sent' : result.retryable && claimed.attempts < 3 ? 'pending' : 'failed';
      await db.query(`
        UPDATE business_report_deliveries SET status=$5,attachment=CASE WHEN $5='pending' THEN attachment ELSE NULL END
        WHERE cadence=$1 AND start_day=$2 AND destination_key=$3 AND attempts=$4`, [...params, claimed.attempts, status]);
      totals[status === 'pending' ? 'deferred' : status]++;
    }
  }
  return totals;
}
