import { createHmac, timingSafeEqual } from 'node:crypto';

/** Razorpay webhook: HMAC-SHA256 of the raw body with the webhook secret, hex, in X-Razorpay-Signature. */
export function verifyRazorpaySignature(rawBody: string, signature: string | undefined, secret: string | undefined): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
