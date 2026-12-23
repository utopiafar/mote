import { Temporal } from '@js-temporal/polyfill';
import type { LifePulseCompareMode, LifePulseGranularity } from '@mote/shared/life-pulse';
import { StoreError } from '../../evidence-store.js';
import { moteText } from '../../i18n.js';
import { localDateKey, localDayUtcBounds } from '../insight-dates.js';

export interface PulsePeriod {
  granularity: LifePulseGranularity;
  periodKey: string;
  timeZone: string;
  from: string;
  to: string;
  today: string;
  after: string;
  before: string;
}

export function canonicalZone(raw: string): string {
  try {
    return new Intl.DateTimeFormat('en', { timeZone: raw.trim() }).resolvedOptions().timeZone;
  } catch {
    throw new StoreError(moteText('时区无效，请选择有效的时区。'), 400);
  }
}

const lengths = { day: 10, month: 7, year: 4 };

export function periodFor(granularity: LifePulseGranularity, timeZone: string, period?: string): PulsePeriod {
  const today = localDateKey(new Date(), timeZone);
  const periodKey = period ?? today.slice(0, lengths[granularity]);
  const from = periodKey + (granularity === 'year' ? '-01-01' : granularity === 'month' ? '-01' : '');
  let to: string;
  try {
    const start = Temporal.PlainDate.from(from);
    if (start.toString() !== from || start.year < 1000 || start.year > 9998) throw new RangeError();
    to = start.add({ [granularity + 's']: 1 }).subtract({ days: 1 }).toString();
  } catch {
    throw new StoreError(moteText('周期无效，请按日、月或年的格式输入日期。'), 400);
  }
  const { after, before } = localDayUtcBounds(from, to, timeZone);
  return { granularity, timeZone, periodKey, from, to, today, after, before };
}

export function comparePeriod(period: PulsePeriod, mode: LifePulseCompareMode) {
  if (mode === 'none') return null;
  const { granularity, timeZone, from } = period;
  const unit = mode === 'year_ago' ? 'year' : granularity;
  const date = Temporal.PlainDate.from(from).subtract({ [unit + 's']: 1 });
  return periodFor(granularity, timeZone, date.toString().slice(0, lengths[granularity]));
}

export function cacheKey(period: PulsePeriod) {
  return `${period.granularity}:${period.timeZone}:${period.periodKey}`;
}
