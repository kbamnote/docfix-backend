export const NOTIFICATION_CHANNELS = ['email', 'push', 'whatsapp'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export function validTimeZone(value: string) {
  try {
    // Offset strings omit the historic and seasonal rules used by quiet hours.
    if (/^[+-]/.test(value)) return false;
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function minuteInZone(date: Date, formatter: Intl.DateTimeFormat) {
  const parts = formatter.formatToParts(date);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  return hour * 60 + minute;
}

export function nextAllowedMinute(now: Date, timezone: string, start: number | null, end: number | null): Date {
  if (start === null || end === null || start === end) return now;
  const formatter = new Intl.DateTimeFormat('en', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const quiet = (minute: number) => start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!quiet(minuteInZone(now, formatter))) return now;
  const first = Math.floor(now.getTime() / 60_000) * 60_000;
  // Step through actual minutes because local minutes can be repeated or skipped at a clock change.
  for (let step = 1; step <= 3 * 1440; step++) {
    const candidate = new Date(first + step * 60_000);
    if (!quiet(minuteInZone(candidate, formatter))) return candidate;
  }
  return new Date(now.getTime() + 86_400_000);
}
