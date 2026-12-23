export const SPENDING_LEDGER_PLUGIN_ID = 'mote.spending-ledger';
export const SPENDING_LEDGER_BUILD_ID = 'bundled:spending-ledger';
export const SPENDING_LEDGER_PAGE_ID = 'spending-ledger';
export const SPENDING_LEDGER_ROUTE = 'spending-ledger';

export const SPENDING_CATEGORIES = [
  'dining',
  'shopping',
  'transport',
  'digital',
  'entertainment',
  'groceries',
  'bills',
  'travel',
  'health',
  'other',
] as const;
export type SpendingCategory = (typeof SPENDING_CATEGORIES)[number];

export const SPENDING_ENTRY_STATUSES = ['detected', 'confirmed', 'ignored'] as const;
export type SpendingEntryStatus = (typeof SPENDING_ENTRY_STATUSES)[number];

export interface SpendingLedgerEntry {
  id: string;
  date: string;
  occurredAt: string;
  merchant: string;
  itemSummary: string;
  amount: number;
  currency: string;
  category: SpendingCategory;
  channel: string;
  status: SpendingEntryStatus;
  evidenceId: string | null;
  evidenceExcerpt: string;
  source: 'inferred' | 'owner';
  ownerNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpendingCurrencyTotal {
  currency: string;
  total: number;
  count: number;
}

export interface SpendingCategoryTotal {
  category: SpendingCategory;
  currency: string;
  total: number;
  count: number;
}

export interface SpendingLedgerSummaryResponse {
  from: string;
  to: string;
  timeZone: string;
  today: string;
  modelConfigured: boolean;
  monthlyBudget?: number;
  defaultCurrency?: string;
  viewPreferences?: SpendingLedgerViewPreferences;
  totalsByCurrency: SpendingCurrencyTotal[];
  byCategory: SpendingCategoryTotal[];
  topMerchants: Array<{ merchant: string; currency: string; total: number; count: number }>;
  dailyTotals: Array<{ date: string; currency: string; total: number; count: number }>;
  entries: SpendingLedgerEntry[];
}

export interface SpendingAnalyzeRequest {
  date?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  force?: boolean;
}

export interface SpendingAnalyzeResponse {
  analyzedDates: string[];
  skippedDates: string[];
  failed: Array<{ date: string; reason: string }>;
  entriesAdded: number;
  cappedFrom?: string;
  truncatedDays?: number;
}

export interface SpendingEntryCreateRequest {
  date: string;
  occurredAt?: string;
  merchant: string;
  itemSummary?: string;
  amount: number;
  currency?: string;
  category?: SpendingCategory;
  channel?: string;
  ownerNote?: string;
}

export interface SpendingEntryPatchRequest {
  merchant?: string;
  itemSummary?: string;
  amount?: number;
  currency?: string;
  category?: SpendingCategory;
  status?: SpendingEntryStatus;
  ownerNote?: string;
}

export const SPENDING_WIDGET_IDS = [
  'pulse-gauge', 'ai-triage', 'calendar-heatmap', 'category-donut', 'budget-burnup',
  'sankey-flow', 'time-heatmap', 'structure-bubble', 'ai-insights',
] as const;
export type SpendingWidgetId = (typeof SPENDING_WIDGET_IDS)[number];
export type SpendingWidgetSpan = 'half' | 'full';
export type SpendingViewPresetId = 'balanced' | 'atlas' | 'deep' | 'all' | 'custom';
export type SpendingHeatmapMode = 'month' | 'year';
export type SpendingHeatmapColorMode = 'amount' | 'rhythm' | 'category' | 'count';
export type SpendingTimeHeatmapMetric = 'amount' | 'count';
export type SpendingStructureViewMode = 'treemap' | 'bubble' | 'both';

export interface SpendingWidgetLayoutItem {
  id: SpendingWidgetId;
  enabled: boolean;
  span: SpendingWidgetSpan;
}

export interface SpendingLedgerViewPreferences {
  preset: SpendingViewPresetId;
  layout: SpendingWidgetLayoutItem[];
  heatmapMode?: SpendingHeatmapMode;
  heatmapColor?: SpendingHeatmapColorMode;
  timeHeatmapMetric?: SpendingTimeHeatmapMetric;
  structureView?: SpendingStructureViewMode;
  inlineEdit?: boolean;
  /** Optional in-page monthly budget override (0 disables budget, undefined uses plugin config). */
  monthlyBudget?: number;
}

const presets: Record<Exclude<SpendingViewPresetId, 'custom'>, SpendingWidgetId[]> = {
  balanced: ['pulse-gauge', 'category-donut', 'ai-triage', 'calendar-heatmap'],
  atlas: ['calendar-heatmap', 'budget-burnup', 'time-heatmap', 'category-donut', 'pulse-gauge'],
  deep: ['pulse-gauge', 'time-heatmap', 'sankey-flow', 'structure-bubble', 'ai-insights'],
  all: ['pulse-gauge', 'category-donut', 'ai-triage', 'calendar-heatmap', 'budget-burnup',
    'time-heatmap', 'sankey-flow', 'structure-bubble', 'ai-insights'],
};

export function spendingPresetLayout(preset: keyof typeof presets): SpendingWidgetLayoutItem[] {
  const order = presets[preset];
  return [...new Set([...order, ...SPENDING_WIDGET_IDS])].map(id => ({
    id,
    enabled: order.includes(id),
    span: ['pulse-gauge', 'category-donut', 'budget-burnup', 'time-heatmap'].includes(id) ? 'half' : 'full',
  }));
}

export function defaultSpendingViewPreferences(): SpendingLedgerViewPreferences {
  return {
    preset: 'balanced', layout: spendingPresetLayout('balanced'),
    heatmapMode: 'month', heatmapColor: 'amount', timeHeatmapMetric: 'amount', structureView: 'both', inlineEdit: false,
  };
}

export function normalizeSpendingViewPreferences(raw: unknown): SpendingLedgerViewPreferences {
  const prefs = defaultSpendingViewPreferences();
  if (!raw || typeof raw !== 'object') return prefs;
  const value = raw as Record<string, unknown>;
  function choice<const T extends string>(input: unknown, allowed: readonly T[], fallback: NoInfer<T>): T {
    return allowed.includes(input as T) ? input as T : fallback;
  }
  prefs.preset = choice(value.preset, ['balanced', 'atlas', 'deep', 'all', 'custom'], 'balanced');
  const defaults = spendingPresetLayout(prefs.preset === 'custom' ? 'balanced' : prefs.preset);
  const layout = new Map<SpendingWidgetId, SpendingWidgetLayoutItem>();
  if (Array.isArray(value.layout)) {
    for (const item of value.layout) {
      const base = defaults.find(w => w.id === item?.id);
      if (!base || layout.has(base.id)) continue;
      layout.set(base.id, {
        id: base.id, enabled: typeof item.enabled === 'boolean' ? item.enabled : base.enabled,
        span: choice(item.span, ['half', 'full'], base.span),
      });
    }
  }
  // A partial custom layout should not unexpectedly switch on newly added widgets.
  for (const item of defaults) {
    if (!layout.has(item.id)) layout.set(item.id, prefs.preset === 'custom' ? { ...item, enabled: false } : item);
  }
  prefs.layout = [...layout.values()];
  prefs.heatmapMode = choice(value.heatmapMode, ['month', 'year'], 'month');
  prefs.heatmapColor = choice(value.heatmapColor, ['amount', 'rhythm', 'category', 'count'], 'amount');
  prefs.timeHeatmapMetric = choice(value.timeHeatmapMetric, ['amount', 'count'], 'amount');
  prefs.structureView = choice(value.structureView, ['treemap', 'bubble', 'both'], 'both');
  prefs.inlineEdit = value.inlineEdit === true;
  if (typeof value.monthlyBudget === 'number' && Number.isFinite(value.monthlyBudget)) {
    prefs.monthlyBudget = Math.min(10_000_000, Math.max(0, value.monthlyBudget));
  }
  return prefs;
}
