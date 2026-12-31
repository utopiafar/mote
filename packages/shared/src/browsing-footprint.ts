export const BROWSING_FOOTPRINT_PLUGIN_ID = 'mote.browsing-footprint';
export const BROWSING_FOOTPRINT_BUILD_ID = 'bundled:browsing-footprint';
export const BROWSING_FOOTPRINT_PAGE_ID = 'browsing-footprint';
export const BROWSING_FOOTPRINT_ROUTE = 'browsing-footprint';

export const BROWSING_ITEM_KINDS = [
  'post',
  'product',
  'article',
  'video',
  'webpage',
  'chat_topic',
  'other',
] as const;
export type BrowsingItemKind = (typeof BROWSING_ITEM_KINDS)[number];

export interface BrowserFootprintTopic {
  sourceId:string;
  deviceId:string;
  title:string;
  uri:string;
  capturedAt:string;
  visits:number;
  foregroundMs:number;
  evidenceRefs:string[];
  evidenceRefsTruncated:boolean;
}

export interface BrowsingFootprintItem {
  id: string;
  date: string;
  capturedAt: string;
  platform: string;
  deviceId: string;
  appId: string;
  appName: string;
  kind: BrowsingItemKind;
  title: string;
  summary: string;
  url: string | null;
  topic: string;
  evidenceId: string | null;
  source: 'inferred' | 'heuristic' | 'browser';
  browser?: BrowserFootprintTopic;
  createdAt: string;
  updatedAt: string;
}

export interface BrowsingDayDigest {
  date: string;
  timeZone: string;
  headline: string;
  summary: string;
  topTopics: string[];
  itemCount: number;
  analyzedAt: string | null;
  updatedAt: string;
}

export interface BrowsingFootprintSummaryResponse {
  from: string;
  to: string;
  timeZone: string;
  today: string;
  modelConfigured: boolean;
  totalItems: number;
  byApp: Array<{ appId: string; appName: string; count: number }>;
  byKind: Record<BrowsingItemKind, number>;
  topTopics: Array<{ topic: string; count: number }>;
  digests: BrowsingDayDigest[];
  items: BrowsingFootprintItem[];
}

export interface BrowsingAnalyzeRequest {
  date?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  force?: boolean;
}

export interface BrowsingAnalyzeResponse {
  analyzedDates: string[];
  skippedDates: string[];
  failed: Array<{ date: string; reason: string }>;
  itemsSaved: number;
  cappedFrom?: string;
  truncatedDays?: number;
}
