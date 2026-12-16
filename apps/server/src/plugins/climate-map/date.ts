export {
  isValidDateKey,
  localDateKey,
  localDayStartMs,
  localDayUtcBounds,
  localTimeHm,
  normalizeTimeZone,
  paddedUtcWindow,
  shiftDateKey,
} from '../insight-dates.js';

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
