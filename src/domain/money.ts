/**
 * Money is always integer minor units (paise). No floating point touches a ledger value.
 * Percentages are basis points (1% = 100 bps).
 */
export function assertMinor(n: number, label = 'amount'): number {
  if (!Number.isSafeInteger(n)) throw new Error(`${label} must be an integer number of minor units, got ${n}`);
  return n;
}

/** floor(amount × bps / 10000) using integer arithmetic (BigInt avoids overflow on large values). */
export function applyBps(amountMinor: number, bps: number): number {
  assertMinor(amountMinor);
  if (!Number.isInteger(bps) || bps < 0) throw new Error('bps must be a non-negative integer');
  const r = (BigInt(amountMinor) * BigInt(bps)) / 10000n; // BigInt division truncates toward zero
  return Number(r);
}

/** Convert a provider decimal amount (e.g. 149.0 from RevenueCat) to minor units exactly. */
export function decimalToMinor(value: number | string, exponent = 2): number {
  const s = typeof value === 'number' ? value.toFixed(exponent + 2) : value.trim();
  const m = s.match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`Invalid decimal amount: ${value}`);
  const frac = (m[3] ?? '').padEnd(exponent + 1, '0');
  let minor = BigInt(m[2]) * 10n ** BigInt(exponent) + BigInt(frac.slice(0, exponent));
  if (Number(frac[exponent]) >= 5) minor += 1n; // round half up on the next digit
  return Number(m[1] ? -minor : minor);
}

/** Split a gross amount into tax, platform fee and net using provider percentages (as fractions 0..1). */
export function splitGross(grossMinor: number, taxFraction: number, platformFeeFraction: number) {
  assertMinor(grossMinor);
  const tax = Math.round(grossMinor * clampFraction(taxFraction));
  const fee = Math.round((grossMinor - tax) * clampFraction(platformFeeFraction));
  return { gross: grossMinor, tax, platformFee: fee, net: grossMinor - tax - fee };
}

function clampFraction(f: number) {
  if (!Number.isFinite(f) || f < 0 || f > 1) throw new Error(`Invalid fraction ${f}`);
  return f;
}

export const formatInr = (minor: number) =>
  `₹${(minor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
