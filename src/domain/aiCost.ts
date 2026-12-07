/** AI cost arithmetic in integer milli-paise. Prices are paise per million tokens. Always rounds UP (never under-counts spend). */
export function costMillipaise(inputTokens: number, outputTokens: number, inPaisePerMtok: number, outPaisePerMtok: number): number {
  for (const n of [inputTokens, outputTokens, inPaisePerMtok, outPaisePerMtok]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('token counts and prices must be non-negative integers');
  }
  // milli-paise = tokens × paise/1e6 × 1000 = tokens × paise / 1000
  const num = BigInt(inputTokens) * BigInt(inPaisePerMtok) + BigInt(outputTokens) * BigInt(outPaisePerMtok);
  return Number((num + 999n) / 1000n);
}

/** Conservative pre-flight estimate: ~4 chars/token for the prompt, full max_output for the reply. */
export const estimateInputTokens = (text: string) => Math.ceil(text.length / 3);

export interface BudgetState { spentMillipaise: number; budgetMinor: number }
/** A budget of 0 means "no spend allowed" (safe default), not "unlimited". */
export function withinBudget(s: BudgetState, nextMillipaise: number): boolean {
  return s.spentMillipaise + nextMillipaise <= s.budgetMinor * 1000;
}
