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
