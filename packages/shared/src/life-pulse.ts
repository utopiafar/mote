import { moteText } from './i18n.js';

export const LIFE_PULSE_PLUGIN_ID = 'mote.life-pulse';
export const LIFE_PULSE_BUILD_ID = 'bundled:life-pulse';
export const LIFE_PULSE_PAGE_ID = 'life-pulse';
export const LIFE_PULSE_ROUTE = 'life-pulse';

export const LIFE_PULSE_NAVIGATION = {
  label: () => moteText('全景看板'),
  navLabel: () => moteText('看板'),
  icon: 'chart-pie',
  group: 'insight',
  pinnable: true,
} as const;

export type LifePulseGranularity = 'day' | 'month' | 'year';
export type LifePulseCompareMode = 'none' | 'previous' | 'year_ago';

export interface LifePulseKpiMetric {
  value: number;
  previousValue: number | null;
  delta: number | null;
  /** Relative change in percent, null for a zero or absent baseline. */
  deltaPct: number | null;
  sparkline: number[];
}

export interface LifePulseEvidenceItem {
  id: string;
  kind: 'capture' | 'memory' | 'conversation' | 'card' | 'document';
  title: string;
  excerpt: string;
  occurredAt: string;
  sourceLabel: string;
  status?: string;
  openTarget?: { kind: 'capture' | 'memory' | 'card'; id: string };
}

export interface LifePulseBriefRecord {
  granularity: LifePulseGranularity;
  periodKey: string;
  timeZone: string;
  headline: string;
  summary: string;
  milestones: Array<{ id: string; title: string; detail: string; category: string; date: string; evidenceIds: string[] }>;
  insights: Array<{ id: string; title: string; detail: string; tag: string; evidenceIds: string[] }>;
  source: 'llm' | 'deterministic';
  inputHash: string;
  analyzedAt: string | null;
  updatedAt: string;
  stale: boolean;
}

/** Records include memories. Outputs and resolutions are separate event counts. */
export interface LifePulseCounts {
  records: number;
  memories: number;
  insights: number;
  milestones: number;
}

export interface LifePulseSeriesPoint extends LifePulseCounts {
  /** Records + insight publications + resolutions. Never add memories twice. */
  total: number;
  compareTotal: number | null;
}

export interface LifePulseSummaryResponse {
  granularity: LifePulseGranularity;
  periodKey: string;
  from: string;
  to: string;
  timeZone: string;
  today: string;
  modelConfigured: boolean;
  compareMode: LifePulseCompareMode;
  comparePeriodKey: string | null;
  compareFrom: string | null;
  compareTo: string | null;
  kpis: Record<keyof LifePulseCounts, LifePulseKpiMetric>;
  activeDays: number;
  totalDays: number;
  /** Longest uninterrupted run of active local dates within this period. */
  streakDays: number;
  sourceBreakdown: Array<{ key: 'conversation' | 'capture' | 'document' | 'memory' | 'other'; count: number; pct: number }>;
  hourlyPulse: Array<{ hour: number; total: number; records: number; memories: number; insights: number }>;
  dailySeries: Array<LifePulseSeriesPoint & { date: string }>;
  monthlySeries: Array<LifePulseSeriesPoint & { month: string }>;
  timelineNodes: LifePulseEvidenceItem[];
  brief: LifePulseBriefRecord | null;
  evidenceIndex: Record<string, LifePulseEvidenceItem>;
}

export interface LifePulseDayEvidenceResponse {
  date: string;
  timeZone: string;
  counts: LifePulseCounts;
  items: LifePulseEvidenceItem[];
  brief: LifePulseBriefRecord | null;
}

export interface LifePulseAnalyzeRequest {
  granularity?: LifePulseGranularity;
  period?: string;
  timeZone?: string;
  force?: boolean;
}

export interface LifePulseAnalyzeResponse {
  granularity: LifePulseGranularity;
  periodKey: string;
  analyzed: boolean;
  skipped: boolean;
  brief: LifePulseBriefRecord | null;
  reason?: string;
}
