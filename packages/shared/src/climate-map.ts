import type { EventTimeBasis } from './sources.js';

export const CLIMATE_MAP_PLUGIN_ID = 'mote.climate-map';
export const CLIMATE_MAP_BUILD_ID = 'bundled:climate-map';
export const CLIMATE_MAP_PAGE_ID = 'climate-map';
export const CLIMATE_MAP_ROUTE = 'climate-map';

export const CLIMATE_WEATHERS = ['flow', 'bright', 'calm', 'steady', 'tense', 'drained', 'blank'] as const;
export type ClimateWeather = (typeof CLIMATE_WEATHERS)[number];

export const CLIMATE_ANALYSIS_STATES = ['analyzed', 'pending', 'unscanned', 'quiet', 'failed'] as const;
export type ClimateAnalysisState = (typeof CLIMATE_ANALYSIS_STATES)[number];

export const CLIMATE_ACTIVITY_CATEGORIES = ['create', 'collab', 'life', 'chores'] as const;
export type ClimateActivityCategory = (typeof CLIMATE_ACTIVITY_CATEGORIES)[number];

export const CLIMATE_SOURCES = ['owner', 'inferred', 'mixed', 'empty'] as const;
export type ClimateRecordSource = (typeof CLIMATE_SOURCES)[number];

export interface ClimateActivityMix {
  create: number;
  collab: number;
  life: number;
  chores: number;
}

export interface ClimateActivityItem {
  time: string;
  category: ClimateActivityCategory;
  title: string;
}

export interface ClimateEvidenceItem {
  ref: string;
  kind: string;
  label: string;
  time: string;
  excerpt: string;
  timeBasis?: EventTimeBasis;
}

export interface ClimateDayRecord {
  date: string;
  weather: ClimateWeather;
  keyword: string;
  energy: number | null;
  pressure: number | null;
  summary: string;
  highlight: string | null;
  ownerNote: string;
  source: ClimateRecordSource;
  activityMix: ClimateActivityMix;
  activities: ClimateActivityItem[];
  evidence: ClimateEvidenceItem[];
  evidenceCount: number;
  analyzedAt: string | null;
  updatedAt: string;
  analysisState: ClimateAnalysisState;
}

export interface ClimateYearDay {
  date: string;
  weather: ClimateWeather;
  keyword: string;
  energy: number | null;
  pressure: number | null;
  source: ClimateRecordSource;
  highlight: string | null;
  summary: string;
  evidenceCount: number;
}

export interface ClimateSourceSettings {
  notes: boolean;
  chat: boolean;
  calendar: boolean;
  recordings: boolean;
  captures: boolean;
  memories: boolean;
}

export interface ClimateMapSettings {
  sources: ClimateSourceSettings;
  honestBlank: boolean;
  timeZone: string;
}

export interface ClimateMonthResponse {
  year: number;
  month: number;
  timeZone: string;
  today: string;
  modelConfigured: boolean;
  days: ClimateDayRecord[];
  summary: {
    recordedDays: number;
    blankDays: number;
    sunnyDays: number;
    stormDays: number;
    avgEnergy: number | null;
    avgPressure: number | null;
    counts: Record<ClimateWeather, number>;
  };
}

export interface ClimateYearResponse {
  year: number;
  timeZone: string;
  today: string;
  modelConfigured: boolean;
  days: ClimateYearDay[];
  summary: {
    recordedDays: number;
    blankDays: number;
    sunnyDays: number;
    avgEnergy: number | null;
    counts: Record<ClimateWeather, number>;
  };
}

export interface ClimateDayPatch {
  weather?: ClimateWeather;
  keyword?: string;
  energy?: number | null;
  pressure?: number | null;
  summary?: string;
  highlight?: string | null;
  ownerNote?: string;
  timeZone?: string;
}

export interface ClimateAnalyzeRequest {
  date?: string;
  year?: number;
  month?: number;
  timeZone?: string;
  force?: boolean;
}

export interface ClimateAnalyzeResponse {
  analyzed: ClimateDayRecord[];
  skipped: string[];
  failed: Array<{ date: string; reason: string }>;
}

export interface ClimateMonthEnsureRequest {
  year: number;
  month: number;
}

export interface ClimateMonthEnsureResponse {
  queuedDates: string[];
  pendingDates: string[];
  alreadyAnalyzed: number;
  modelAuthorized: boolean;
}

export const DEFAULT_CLIMATE_ACTIVITY_MIX: ClimateActivityMix = Object.freeze({
  create: 0,
  collab: 0,
  life: 0,
  chores: 0,
});

export const DEFAULT_CLIMATE_SETTINGS: ClimateMapSettings = Object.freeze({
  sources: Object.freeze({
    notes: true,
    chat: true,
    calendar: true,
    recordings: true,
    captures: true,
    memories: true,
  }),
  honestBlank: true,
  timeZone: 'Asia/Shanghai',
});
