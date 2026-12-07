/**
 * Revenue forecasting simulator (§21). Pure function: inputs → monthly figures in paise.
 * Outputs are HYPOTHETICAL estimates and are labelled as such by every caller.
 */
export interface SimInput {
  monthlyActiveUsers: number;
  paidConversionPct: number;           // % of MAU paying
  yearlyShareOfPaidPct: number;        // % of paying users on yearly plans
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  adRevenuePerFreeMauMinor: number;    // per month
  monthlyChurnPct: number;
  refundRatePct: number;
  platformFeePct: number;              // store commission
  gstPct: number;                      // tax included in consumer price
  aiCostPerPaidUserMinor: number;
  infraMonthlyMinor: number;
  marketingMonthlyMinor: number;
  staffMonthlyMinor: number;
  promoterCommissionPct: number;       // of net subscription revenue
  newPayingUsersPerMonth: number;      // for CAC / payback
}

export interface SimOutput {
  payingUsers: number;
  monthlyPlanUsers: number;
  yearlyPlanUsers: number;
  subscriptionGrossMrrMinor: number;   // yearly normalised /12
  subscriptionNetMrrMinor: number;
  adRevenueMinor: number;
  totalNetRevenueMinor: number;
  variableCostsMinor: number;
  contributionMarginMinor: number;
  fixedCostsMinor: number;
  operatingProfitMinor: number;
  netRevenuePerPaidUserMinor: number;
  breakEvenPayingUsers: number | null;
  cacMinor: number | null;
  paybackMonths: number | null;
  arrMinor: number;
}

const pct = (v: number) => v / 100;
const r = Math.round;

export function simulate(i: SimInput): SimOutput {
  const paying = r(i.monthlyActiveUsers * pct(i.paidConversionPct));
  const yearly = r(paying * pct(i.yearlyShareOfPaidPct));
  const monthly = paying - yearly;
  const grossMrr = monthly * i.monthlyPriceMinor + r((yearly * i.yearlyPriceMinor) / 12); // normalise annual
  const afterRefunds = grossMrr * (1 - pct(i.refundRatePct));
  const exTax = afterRefunds / (1 + pct(i.gstPct));
  const netSubs = r(exTax * (1 - pct(i.platformFeePct)));
  const ads = r((i.monthlyActiveUsers - paying) * i.adRevenuePerFreeMauMinor);
  const totalNet = netSubs + ads;
  const commissions = r(netSubs * pct(i.promoterCommissionPct));
  const variable = commissions + paying * i.aiCostPerPaidUserMinor;
  const contribution = totalNet - variable;
  const fixed = i.infraMonthlyMinor + i.marketingMonthlyMinor + i.staffMonthlyMinor;
  const perPaidNet = paying > 0 ? r(netSubs / paying) : 0;
  const perPaidContribution = perPaidNet * (1 - pct(i.promoterCommissionPct)) - i.aiCostPerPaidUserMinor;
  const adSupport = ads; // treat ad revenue as offsetting fixed costs
  const breakEven = perPaidContribution > 0 ? Math.max(0, Math.ceil((fixed - adSupport) / perPaidContribution)) : null;
  const cac = i.newPayingUsersPerMonth > 0 ? r(i.marketingMonthlyMinor / i.newPayingUsersPerMonth) : null;
  const payback = cac !== null && perPaidContribution > 0 ? Math.round((cac / perPaidContribution) * 10) / 10 : null;
  return {
    payingUsers: paying, monthlyPlanUsers: monthly, yearlyPlanUsers: yearly,
    subscriptionGrossMrrMinor: grossMrr, subscriptionNetMrrMinor: netSubs, adRevenueMinor: ads, totalNetRevenueMinor: totalNet,
    variableCostsMinor: variable, contributionMarginMinor: contribution, fixedCostsMinor: fixed,
    operatingProfitMinor: contribution - fixed, netRevenuePerPaidUserMinor: perPaidNet,
    breakEvenPayingUsers: breakEven, cacMinor: cac, paybackMonths: payback, arrMinor: netSubs * 12,
  };
}

/** Scenario multipliers applied to conversion and churn-sensitive inputs. Editable by admins. */
export const SCENARIOS = {
  conservative: { paidConversionPct: 0.5, adRevenuePerFreeMauMinor: 0.6 },
  moderate: { paidConversionPct: 1, adRevenuePerFreeMauMinor: 1 },
  optimistic: { paidConversionPct: 1.6, adRevenuePerFreeMauMinor: 1.3 },
} as const;

export function scenario(base: SimInput, name: keyof typeof SCENARIOS): SimOutput {
  const m = SCENARIOS[name];
  return simulate({ ...base, paidConversionPct: base.paidConversionPct * m.paidConversionPct, adRevenuePerFreeMauMinor: r(base.adRevenuePerFreeMauMinor * m.adRevenuePerFreeMauMinor) });
}
