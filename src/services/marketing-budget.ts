import { many, one, withTx, type Db } from '../db/pool.js';
import { applyBps, assertMinor } from '../domain/money.js';
import { AppError, audit, setting } from './core.js';

export const BUDGET_CATEGORIES = ['google_app_campaigns', 'micro_influencers', 'seo_content', 'meta_ads', 'print_qr_materials', 'other'] as const;
type Category = typeof BUDGET_CATEGORIES[number];

interface ExpenseInput {
  id: string;
  expense_date: string;
  category: Category;
  amount_minor: number;
  description: string;
  campaign_id?: string;
  partner_id?: string;
}

export async function marketingBudget(db: Db, month: string, page: number) {
  const start = month + '-01';
  return withTx(db, async (tx) => {
    const defaults = await setting<{ allocations: Record<Category, number> }>(tx, 'marketing_budget');

    const allocations = await many<{ category: Category; planned_minor: number }>(tx,
      'SELECT category,planned_minor FROM marketing_budget_plans WHERE month=$1', [start]);
    const totals = await many<{ category: Category; actual_minor: number }>(tx, `
      SELECT category,sum(amount_minor)::bigint AS actual_minor FROM marketing_expenses
      WHERE expense_date >= $1::date AND expense_date < $1::date + interval '1 month' GROUP BY category`, [start]);
    const expenses = await many(tx, `
      SELECT e.id,to_char(e.expense_date,'YYYY-MM-DD') AS expense_date,e.category,e.amount_minor,e.description,
        c.name AS campaign,p.business_name AS partner
      FROM marketing_expenses e LEFT JOIN campaigns c ON c.id=e.campaign_id LEFT JOIN promoters p ON p.id=e.partner_id
      WHERE e.expense_date >= $1::date AND e.expense_date < $1::date + interval '1 month'
      ORDER BY e.expense_date DESC,e.created_at DESC,e.id LIMIT 51 OFFSET $2`, [start, (page - 1) * 50]);
    const categories = BUDGET_CATEGORIES.map((category) => {
      const override = allocations.find((row) => row.category === category);
      const planned = assertMinor(override?.planned_minor ?? defaults.allocations[category]);
      const actual = totals.find((row) => row.category === category)?.actual_minor ?? 0;
      const status = actual > planned ? 'over' : actual > 0 && actual >= planned - applyBps(planned, 2000) ? 'near' : 'within';
      return { category, planned_minor: planned, actual_minor: actual, status,
        plan_source: override ? 'monthly plan' : 'default allocation' };
    });
    return {
      month, page, categories, expenses: expenses.slice(0, 50), has_more: expenses.length > 50,
      planned_minor: assertMinor(categories.reduce((sum, row) => sum + row.planned_minor, 0)),
      actual_minor: assertMinor(categories.reduce((sum, row) => sum + row.actual_minor, 0)),
    };
  });
}

export async function expenseOptions(db: Db) {
  const campaigns = await many(db, 'SELECT id,name FROM campaigns ORDER BY created_at DESC,id LIMIT 200');
  const partners = await many(db, 'SELECT id,business_name AS name FROM promoters ORDER BY created_at DESC,id LIMIT 200');
  return { campaigns, partners };
}

export async function recordMarketingExpense(db: Db, actor: string, input: ExpenseInput) {
  return withTx(db, async (tx) => {
    const params = [input.id, input.expense_date, input.category, assertMinor(input.amount_minor),
      input.description, input.campaign_id ?? null, input.partner_id ?? null, actor];
    const row = await one(tx, `
      INSERT INTO marketing_expenses(id,expense_date,category,amount_minor,description,campaign_id,partner_id,created_by)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8
      WHERE ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM campaigns WHERE id=$6))
        AND ($7::uuid IS NULL OR EXISTS (SELECT 1 FROM promoters WHERE id=$7))
      ON CONFLICT (id) DO NOTHING RETURNING id`, params);
    if (!row) {
      const existing = await one<{ matches: boolean }>(tx, `
        SELECT (expense_date=$2 AND category=$3 AND amount_minor=$4 AND description=$5
          AND campaign_id IS NOT DISTINCT FROM $6 AND partner_id IS NOT DISTINCT FROM $7 AND created_by=$8) AS matches
        FROM marketing_expenses WHERE id=$1`, params);
      if (!existing) throw new AppError(400, 'invalid_expense_link', 'Choose an existing campaign or partner');
      if (!existing.matches) throw new AppError(409, 'expense_id_conflict', 'This expense reference has already been used');
      return { id: input.id, recorded: false };
    }
    await audit(tx, actor, 'marketing.expense_recorded', 'marketing_expense', input.id, {
      date: input.expense_date, category: input.category, amount_minor: input.amount_minor,
      campaign_id: input.campaign_id, partner_id: input.partner_id,
    });
    return { id: input.id, recorded: true };
  });
}

export async function saveMarketingAllocation(db: Db, actor: string, month: string, category: Category, amount: number) {
  return withTx(db, async (tx) => {
    const previous = await one<{ planned_minor: number }>(tx, `
      SELECT planned_minor FROM marketing_budget_plans WHERE month=$1 AND category=$2 FOR UPDATE`, [month + '-01', category]);
    if (previous?.planned_minor === amount) return { planned_minor: amount };
    await tx.query(`
      INSERT INTO marketing_budget_plans(month,category,planned_minor) VALUES($1,$2,$3)
      ON CONFLICT (month,category) DO UPDATE SET planned_minor=excluded.planned_minor`, [month + '-01', category, assertMinor(amount)]);
    await audit(tx, actor, 'marketing.allocation_saved', 'marketing_budget', month, {
      category, previous_minor: previous?.planned_minor ?? null, planned_minor: amount,
    });
    return { planned_minor: amount };
  });
}
