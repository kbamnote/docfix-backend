import { one, type Queryable } from '../db/pool.js';
import { AppError } from './core.js';

export const REPORT_PERIODS = ['daily', 'weekly', 'monthly', 'quarterly', 'annual'] as const;
export type ReportPeriod = typeof REPORT_PERIODS[number];
const DAY_MS = 86_400_000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

export function reportWindow(period: ReportPeriod, day: string, today = isoDay(new Date())) {
  const date = new Date(day + 'T00:00:00Z');
  if (day < '1900-01-01' || day > today || !Number.isFinite(date.getTime()) || isoDay(date) !== day) {
    throw new AppError(400, 'invalid_report_date', 'Choose a valid report date no later than today');
  }
  const year = date.getUTCFullYear(), month = date.getUTCMonth();
  const start = new Date(date), end = new Date(date);
  switch (period) {
    case 'daily':
      break;
    case 'weekly':
      start.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
      end.setTime(start.getTime() + 6 * DAY_MS);
      break;
    case 'monthly':
      start.setUTCDate(1);
      end.setUTCMonth(month + 1, 0);
      break;
    case 'quarterly': {
      const quarterStart = month - month % 3;
      start.setUTCMonth(quarterStart, 1);
      end.setUTCMonth(quarterStart + 3, 0);
      break;
    }
    case 'annual':
      start.setUTCFullYear(year, 0, 1);
      end.setUTCFullYear(year, 11, 31);
      break;
  }
  const partial = isoDay(end) >= today;
  return { period, from: isoDay(start), to: isoDay(end) > today ? today : isoDay(end), partial };
}

interface ReportRow {
  metric: string;
  value: number | null;
  unit: 'count' | 'INR paise';
  source: string;
}
export interface BusinessReport extends ReturnType<typeof reportWindow> {
  rows: ReportRow[];
}

export async function businessReport(db: Queryable, window: ReturnType<typeof reportWindow>): Promise<BusinessReport> {
  const counts = await one<{
    accounts: number; activated: number; active: number; cash_minor: number; commissions_minor: number;
    expenses_minor: number; billing_available: boolean;
  }>(db, `
    WITH bounds AS (
      SELECT $1::date::timestamp AT TIME ZONE 'UTC' AS starts,
        ($2::date + 1)::timestamp AT TIME ZONE 'UTC' AS ends
    )
    SELECT
      (SELECT count(*) FROM users WHERE created_at >= b.starts AND created_at < b.ends) AS accounts,
      (SELECT count(*) FROM users WHERE first_success_at >= b.starts AND first_success_at < b.ends) AS activated,
      (SELECT count(DISTINCT user_id) FROM growth_daily_activity WHERE day BETWEEN $1::date AND $2::date) AS active,
      (SELECT coalesce(sum(net_minor),0)::bigint FROM purchase_transactions
        WHERE currency='INR' AND environment='production' AND occurred_at >= b.starts AND occurred_at < b.ends) AS cash_minor,
      EXISTS (SELECT 1 FROM purchase_transactions
        WHERE currency='INR' AND environment='production' AND occurred_at < b.ends) AS billing_available,
      (SELECT coalesce(sum(amount_minor),0)::bigint FROM commission_ledger WHERE currency='INR'
        AND status NOT IN ('rejected','reversed') AND created_at >= b.starts AND created_at < b.ends) AS commissions_minor,
      (SELECT coalesce(sum(amount_minor),0)::bigint FROM marketing_expenses WHERE expense_date BETWEEN $1::date AND $2::date) AS expenses_minor
    FROM bounds b`, [window.from, window.to]);
  const n = counts!;
  return { ...window, rows: [
    { metric: 'New accounts', value: n.accounts, unit: 'count', source: 'verified: account creation records' },
    { metric: 'First successful tool operations', value: n.activated, unit: 'count', source: 'recorded: authenticated first-success events' },
    { metric: 'Consented active accounts', value: n.active || null, unit: 'count', source: n.active
      ? 'derived: distinct opted-in accounts with recorded tool activity' : 'unavailable: no consented activity in the period' },
    { metric: 'Net purchase receipts', value: n.billing_available ? n.cash_minor : null, unit: 'INR paise', source: n.billing_available
      ? 'verified: production INR purchase ledger, net of refunds' : 'unavailable: no production INR billing records as of this period' },
    { metric: 'Recorded commissions', value: n.commissions_minor, unit: 'INR paise', source: 'verified: eligible ledger entries and recorded reversals' },
    { metric: 'Recorded marketing expenses', value: n.expenses_minor, unit: 'INR paise', source: 'recorded: staff-entered marketing costs' },
  ] };
}
