const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const timeFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (dateFormatters.size > 64) dateFormatters.clear();
    dateFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function timeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = timeFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    if (timeFormatters.size > 64) timeFormatters.clear();
    timeFormatters.set(timeZone, fmt);
  }
  return fmt;
}

export function normalizeTimeZone(raw?: string): string {
  const candidate = (raw ?? '').trim();
  if (candidate) {
    try {
      Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch {
      // fall through to runtime timezone
    }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidDateKey(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function localDateKey(input: string | Date, timeZone: string): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return '';
  const parts = dateFormatter(timeZone).formatToParts(date);
  const y = parts.find(p => p.type === 'year')?.value ?? '1970';
  const m = parts.find(p => p.type === 'month')?.value ?? '01';
  const d = parts.find(p => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

export function localTimeHm(input: string | Date, timeZone: string): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return '';
  const parts = timeFormatter(timeZone).formatToParts(date);
  const hh = parts.find(p => p.type === 'hour')?.value ?? '00';
  const mm = parts.find(p => p.type === 'minute')?.value ?? '00';
  return `${hh === '24' ? '00' : hh}:${mm}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function monthDateKeys(year: number, month: number): string[] {
  const count = daysInMonth(year, month);
  const mm = String(month).padStart(2, '0');
  const keys: string[] = [];
  for (let d = 1; d <= count; d++) {
    keys.push(`${year}-${mm}-${String(d).padStart(2, '0')}`);
  }
  return keys;
}

export function yearDateKeys(year: number): string[] {
  const keys: string[] = [];
  for (let m = 1; m <= 12; m++) {
    keys.push(...monthDateKeys(year, m));
  }
  return keys;
}

/** Wide UTC bracket (±15h) covering any IANA timezone offset for fast SQL range scans. */
export function paddedUtcWindow(startDate: string, endDate: string): { after: string; before: string } {
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const afterMs = Date.UTC(sy, sm - 1, sd, 0, 0, 0) - 15 * 3600 * 1000;
  const beforeMs = Date.UTC(ey, em - 1, ed + 1, 0, 0, 0) + 15 * 3600 * 1000;
  return { after: new Date(afterMs).toISOString(), before: new Date(beforeMs).toISOString() };
}
