import { Context, Service } from '@deepseek-ai/cordis';
import type { EventTimeBasis } from '@mote/shared';
import type { DurationFact, FactDayQuery, FactDayResult, FactRangeSummary, FactStreamQuery, FactWindow, NormalizedFact } from '../fact-stream.js';
import type { DailyEvidenceCountRow } from '../daily-evidence-stats.js';
import type { AssistantCardSummary } from './plugin-card-context.js';
import { PluginContextStorage, type MoteContextServiceDeps } from '../plugin-context-storage.js';
export type { MoteContextServiceDeps } from '../plugin-context-storage.js';

export interface VisibleCaptureSummary {
  readonly id: string;
  readonly timestamp: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly source: string;
  readonly mime: string | null;
  readonly contentRole: string | null;
  readonly appName: string;
  readonly windowTitle: string;
  readonly ocrText: string;
  readonly summary: string | null;
  readonly mood: string;
}

export interface ConversationTurnSummary {
  readonly id: string;
  readonly createdAt: string;
  readonly question: string;
}

export interface HistoricalMemorySummary {
  readonly id: string;
  readonly eventIso: string;
  readonly consolidatedAt?: string;
  readonly eventTimeBasis: EventTimeBasis;
  readonly title: string;
  readonly statement: string;
}

export interface MoteContextPort {
  queryBrowserTopics?(args:{after:string;before:string;limit:number;excludedApps?:readonly string[]}):Promise<import('@mote/shared/browsing-footprint').BrowserFootprintTopic[]>;
  defaultTimeZone(explicit?: string): Promise<string>;
  excludedSourceIds(): Promise<readonly string[]>;
  readRevision?(): Promise<string>;
  queryFacts(query?: FactStreamQuery): Promise<NormalizedFact[]>;
  queryDayFacts(query: FactDayQuery): Promise<FactDayResult>;
  durationFacts(args: { after: string; before: string }): Promise<DurationFact[]>;
  durationFactsByDay(args: { from: string; to: string; timeZone: string }): Promise<Array<DurationFact & { date: string }>>;
  factWindows(args?: { after?: string; before?: string; windowMinutes?: number; deviceId?: string; limit?: number }): Promise<FactWindow[]>;
  summarizeFactRange(args: { after: string; before: string; deviceId?: string; windowMinutes?: number }): Promise<FactRangeSummary>;
  queryAssistantCards(args: { after: string; before: string }): Promise<AssistantCardSummary[]>;
  queryDailyEvidence(args: { startDate: string; endDate: string; timeZone: string; includeUnmirroredTurns?: boolean }): Promise<DailyEvidenceCountRow[]>;
  queryVisibleCaptures(args: {
    readonly footprint?: {
      readonly excludedApps?: readonly string[];
      readonly preferBrowser?: {after:string;before:string};
    };
    readonly after: string;
    readonly before: string;
    readonly excludeActivityAndDeviceEvents?: boolean;
    readonly includeText?: boolean;
    readonly sampleAcrossRange?: boolean;
    readonly ids?: readonly string[];
    readonly limit?: number;
  }): Promise<VisibleCaptureSummary[]>;
  queryConversationTurns(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
    readonly unmirroredOnly?: boolean;
  }): Promise<ConversationTurnSummary[]>;
  queryHistoricalMemories(args: {
    readonly after: string;
    readonly before: string;
    readonly limit?: number;
    /** Count publications, or include them alongside memories dated by their event. */
    readonly consolidations?: 'only' | 'include';
  }): Promise<HistoricalMemorySummary[]>;
}

// Bound methods keep Cordis proxy receivers independent of host-only state.
export class MoteContextService extends Service implements MoteContextPort {
  readonly defaultTimeZone:MoteContextPort['defaultTimeZone'];
  readonly excludedSourceIds:MoteContextPort['excludedSourceIds'];
  readonly readRevision:MoteContextPort['readRevision'];
  readonly queryFacts:MoteContextPort['queryFacts'];
  readonly queryDayFacts:MoteContextPort['queryDayFacts'];
  readonly durationFacts:MoteContextPort['durationFacts'];
  readonly durationFactsByDay:MoteContextPort['durationFactsByDay'];
  readonly factWindows:MoteContextPort['factWindows'];
  readonly summarizeFactRange:MoteContextPort['summarizeFactRange'];
  readonly queryAssistantCards:MoteContextPort['queryAssistantCards'];
  readonly queryDailyEvidence:MoteContextPort['queryDailyEvidence'];
  readonly queryVisibleCaptures:MoteContextPort['queryVisibleCaptures'];
  readonly queryBrowserTopics:MoteContextPort['queryBrowserTopics'];
  readonly queryConversationTurns:MoteContextPort['queryConversationTurns'];
  readonly queryHistoricalMemories:MoteContextPort['queryHistoricalMemories'];

  constructor(ctx:Context,reader:MoteContextPort){
    super(ctx,'moteContext');
    this.defaultTimeZone=reader.defaultTimeZone.bind(reader);
    this.excludedSourceIds=reader.excludedSourceIds.bind(reader);
    this.readRevision=reader.readRevision?.bind(reader);
    this.queryFacts=reader.queryFacts.bind(reader);
    this.queryDayFacts=reader.queryDayFacts.bind(reader);
    this.durationFacts=reader.durationFacts.bind(reader);
    this.durationFactsByDay=reader.durationFactsByDay.bind(reader);
    this.factWindows=reader.factWindows.bind(reader);
    this.summarizeFactRange=reader.summarizeFactRange.bind(reader);
    this.queryAssistantCards=reader.queryAssistantCards.bind(reader);
    this.queryDailyEvidence=reader.queryDailyEvidence.bind(reader);
    this.queryVisibleCaptures=reader.queryVisibleCaptures.bind(reader);
    this.queryBrowserTopics=reader.queryBrowserTopics?.bind(reader);
    this.queryConversationTurns=reader.queryConversationTurns.bind(reader);
    this.queryHistoricalMemories=reader.queryHistoricalMemories.bind(reader);
  }
}

export function createMoteContextPort(deps:MoteContextServiceDeps):MoteContextPort {
  return new MoteContextService(new Context(),new PluginContextStorage(deps));
}
