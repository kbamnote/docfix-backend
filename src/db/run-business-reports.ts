import { z } from 'zod';
import { createPool } from './pool.js';
import { REPORT_PERIODS } from '../services/business-reports.js';
import { deliverBusinessReports } from '../services/report-delivery.js';
import { resendEmailAdapter } from '../services/notification-worker.js';

const { BUSINESS_REPORT_RECIPIENTS, BUSINESS_REPORT_KEY, NOTIFICATION_EMAIL_FROM, RESEND_API_KEY } = process.env;
if (!BUSINESS_REPORT_RECIPIENTS) {
  console.log('Scheduled reports are disabled');
} else {
  const schedule = z.partialRecord(z.enum(REPORT_PERIODS),
    z.array(z.email()).min(1).max(20).transform((list) => [...new Set(list.map((address) => address.toLowerCase()))]));
  let input: unknown;
  try {
    input = JSON.parse(BUSINESS_REPORT_RECIPIENTS);
  } catch {
    throw new Error('Report recipients must be a JSON object of cadences and recipient lists');
  }
  const parsed = schedule.safeParse(input);
  if (!parsed.success || !BUSINESS_REPORT_KEY || Buffer.byteLength(BUSINESS_REPORT_KEY) < 32 || !NOTIFICATION_EMAIL_FROM || !RESEND_API_KEY) {
    throw new Error('Configure report recipients, a stable report key, a verified sender and Resend before scheduling reports');
  }
  const db = createPool();
  try {
    const result = await deliverBusinessReports(db, parsed.data, BUSINESS_REPORT_KEY,
      resendEmailAdapter(RESEND_API_KEY, NOTIFICATION_EMAIL_FROM));
    console.log(result);
  } finally {
    await db.end();
  }
}
