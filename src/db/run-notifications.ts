import { createPool } from './pool.js';
import { resendEmailAdapter, runNotificationBatch } from '../services/notification-worker.js';

const { NOTIFICATION_EMAIL_PROVIDER, RESEND_API_KEY, NOTIFICATION_EMAIL_FROM, NOTIFICATION_PUBLIC_URL, NOTIFICATION_LINK_SECRET } = process.env;
if (!NOTIFICATION_EMAIL_PROVIDER) {
  console.log('Notification delivery is disabled');
} else {
  const base = NOTIFICATION_PUBLIC_URL && URL.parse(NOTIFICATION_PUBLIC_URL);
  if (NOTIFICATION_EMAIL_PROVIDER !== 'resend' || !RESEND_API_KEY || !NOTIFICATION_EMAIL_FROM ||
      !base || base.protocol !== 'https:' || base.username || base.password ||
      !NOTIFICATION_LINK_SECRET || Buffer.byteLength(NOTIFICATION_LINK_SECRET) < 32) {
    throw new Error('Configure Resend, an HTTPS API origin and a stable notification link secret before enabling delivery');
  }
  const db = createPool();
  try {
    console.log(await runNotificationBatch(db, resendEmailAdapter(RESEND_API_KEY, NOTIFICATION_EMAIL_FROM), base.origin));
  } finally {
    await db.end();
  }
}
