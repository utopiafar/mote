export const TIME_ALLOCATION_PLUGIN_ID = 'mote.time-allocation';
export const TIME_ALLOCATION_BUILD_ID = 'bundled:time-allocation';
export const TIME_ALLOCATION_PAGE_ID = 'time-allocation';
export const TIME_ALLOCATION_ROUTE = 'time-allocation';

export const TIME_ALLOCATION_CATEGORIES = [
  'work',
  'communication',
  'learning',
  'shopping',
  'entertainment',
  'life',
  'other',
] as const;
export type TimeAllocationCategory = (typeof TIME_ALLOCATION_CATEGORIES)[number];

export interface TimeAllocationAppEntry {
  appId: string;
  appName: string;
  platform: string;
  durationMs: number;
  category: TimeAllocationCategory;
}

export interface TimeAllocationDayRecord {
  date: string;
  timeZone: string;
  totalMeasuredMs: number;
  mediaPlaybackMs: number;
  categories: Record<TimeAllocationCategory, number>;
  apps: TimeAllocationAppEntry[];
  summary: string;
  focusInsight: string;
  source: 'measured' | 'inferred';
  analyzedAt: string | null;
  updatedAt: string;
}

export interface TimeAllocationOverride {
  appId: string;
  category: TimeAllocationCategory;
  updatedAt: string;
}

export interface TimeAllocationSummaryResponse {
  from: string;
  to: string;
  timeZone: string;
  today: string;
  modelConfigured: boolean;
  totalMeasuredMs: number;
  totalMediaPlaybackMs: number;
  categories: Record<TimeAllocationCategory, number>;
  topApps: TimeAllocationAppEntry[];
  days: TimeAllocationDayRecord[];
  overrides: TimeAllocationOverride[];
}

export interface TimeAllocationAnalyzeRequest {
  date?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  force?: boolean;
}

export interface TimeAllocationAnalyzeResponse {
  analyzedDates: string[];
  skippedDates: string[];
  failed: Array<{ date: string; reason: string }>;
  cappedFrom?: string;
  truncatedDays?: number;
}

export function emptyTimeCategories(): Record<TimeAllocationCategory, number> {
  return {
    work: 0,
    communication: 0,
    learning: 0,
    shopping: 0,
    entertainment: 0,
    life: 0,
    other: 0,
  };
}
