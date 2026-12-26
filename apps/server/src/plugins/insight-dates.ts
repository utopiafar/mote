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
  if (candidate === 'UTC') return candidate;
  if (candidate) {
    try {
      Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch {
      // fall through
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
  if (timeZone === 'UTC' && date.getUTCFullYear() >= 1000 && date.getUTCFullYear() <= 9999) return date.toISOString().slice(0, 10);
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

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function expandDateRange(from: string, to: string, maxDays = 90): string[] {
  if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) return [];
  const dates: string[] = [];
  let cursor = from;
  while (cursor <= to && dates.length < maxDays) {
    dates.push(cursor);
    cursor = shiftDateKey(cursor, 1);
  }
  return dates;
}

/** Expand a date range capped to the most recent `maxDays` ending at `to` so
 * long selections never silently drop the newest dates. */
export function expandDateRangeRecent(
  from: string,
  to: string,
  maxDays = 31,
): { dates: string[]; truncatedDays: number; cappedFrom?: string } {
  if (!isValidDateKey(from) || !isValidDateKey(to) || from > to || maxDays < 1) {
    return { dates: [], truncatedDays: 0 };
  }
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const totalDays = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000) + 1;
  const truncatedDays = Math.max(0, totalDays - maxDays);
  const effectiveFrom = truncatedDays > 0 ? shiftDateKey(to, -(maxDays - 1)) : from;
  return {
    dates: expandDateRange(effectiveFrom, to, maxDays),
    truncatedDays,
    ...(truncatedDays > 0 ? { cappedFrom: effectiveFrom } : {}),
  };
}

/** Exact UTC millisecond when local civil date `dateKey` begins in `timeZone`
 * (handles 23/25-hour DST transitions cleanly). */
export function localDayStartMs(dateKey: string, timeZone: string): number {
  const tz = normalizeTimeZone(timeZone);
  const [y, m, d] = dateKey.split('-').map(Number);
  const approx = Date.UTC(y, m - 1, d, 0, 0, 0);
  if (tz === 'UTC') return approx;
  let low = approx - 15 * 3600 * 1000;
  let high = approx + 15 * 3600 * 1000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (localDateKey(new Date(mid), tz) < dateKey) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/** Exact half-open UTC bounds `[after, before)` covering local civil dates
 * `startDate..endDate` inclusive in `timeZone` — eliminates ±15h bleed from
 * adjacent days. */
export function localDayUtcBounds(
  startDate: string,
  endDate: string,
  timeZone: string,
): { after: string; before: string; afterMs: number; beforeMs: number } {
  const tz = normalizeTimeZone(timeZone);
  const afterMs = localDayStartMs(startDate, tz);
  const beforeMs = localDayStartMs(shiftDateKey(endDate, 1), tz);
  return {
    after: new Date(afterMs).toISOString(),
    before: new Date(beforeMs).toISOString(),
    afterMs,
    beforeMs,
  };
}

/** Split a UTC interval `[startMs, endMs)` across local civil day boundaries so
 * midnight-spanning activity/media durations are attributed accurately per day. */
export function splitIntervalByLocalDay(
  startMs: number,
  endMs: number,
  timeZone: string,
): Array<{ date: string; durationMs: number }> {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const tz = normalizeTimeZone(timeZone);
  const out: Array<{ date: string; durationMs: number }> = [];
  let cursor = startMs;
  let guard = 0;
  while (cursor < endMs && guard < 16) {
    guard++;
    const date = localDateKey(new Date(cursor), tz);
    if (!date) break;
    const nextStart = localDayStartMs(shiftDateKey(date, 1), tz);
    const sliceEnd = nextStart > cursor ? Math.min(endMs, nextStart) : endMs;
    if (sliceEnd > cursor) out.push({ date, durationMs: sliceEnd - cursor });
    cursor = sliceEnd;
  }
  return out;
}

/** Wide UTC bracket (±15h) covering any IANA timezone offset for indexed SQL scans. */
export function paddedUtcWindow(startDate: string, endDate: string): { after: string; before: string } {
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const afterMs = Date.UTC(sy, sm - 1, sd, 0, 0, 0) - 15 * 3600 * 1000;
  const beforeMs = Date.UTC(ey, em - 1, ed + 1, 0, 0, 0) + 15 * 3600 * 1000;
  return { after: new Date(afterMs).toISOString(), before: new Date(beforeMs).toISOString() };
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('Model did not return a JSON object');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}
