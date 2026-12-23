import type {
  LifePulseCompareMode, LifePulseCounts, LifePulseEvidenceItem, LifePulseKpiMetric, LifePulseSummaryResponse,
} from '@mote/shared/life-pulse';
import { expandDateRange, localDateKey, localTimeHm } from '../insight-dates.js';
import type { MoteContextPort, VisibleCaptureSummary } from '../plugin-context-service.js';
import { moteText } from '../../i18n.js';
import type { PulsePeriod } from './period.js';

type Source = LifePulseSummaryResponse['sourceBreakdown'][number]['key'];
const empty = (): LifePulseCounts => ({ records: 0, memories: 0, insights: 0, milestones: 0 });
const total = (counts: LifePulseCounts) => counts.records + counts.insights + counts.milestones;
const snippet = (s: string, length = 220) => s.replace(/\s+/g, ' ').trim().slice(0, length);
const insightKinds = new Set(['briefing', 'insight', 'suggestion', 'topic', 'question']);

function bucket(source: string): Source {
  if (source === 'message' || source === 'conversation') return 'conversation';
  if (source === 'file' || source === 'document') return 'document';
  if (['screen', 'ui_page', 'note', 'recording', 'audio', 'photo', 'clipboard'].includes(source)) return 'capture';
  return 'other';
}

export function captureItem(cap: VisibleCaptureSummary): LifePulseEvidenceItem {
  const source = bucket(cap.source);
  const kind = source === 'document' || source === 'conversation' ? source : 'capture';
  const excerpt = snippet(cap.summary || cap.ocrText);
  return {
    id: `capture:${cap.id}`, kind, occurredAt: cap.timestamp, excerpt,
    title: snippet(cap.windowTitle || cap.appName || excerpt, 88) || moteText('记录'),
    sourceLabel: snippet(cap.appName, 60) || moteText('记录'),
    openTarget: { kind: 'capture', id: cap.id },
  };
}

export function sample<T>(rows: readonly T[], limit: number): T[] {
  if (rows.length <= limit) return rows.slice();
  return Array.from({ length: limit }, (_, i) => rows[Math.round(i * (rows.length - 1) / (limit - 1))]);
}

export function representativeItems(items: LifePulseEvidenceItem[]) {
  const select = (kind: LifePulseEvidenceItem['kind'], count: number) => sample(items.filter(item => item.kind === kind), count);
  return [...select('card', 12), ...select('memory', 10), ...select('document', 5), ...select('conversation', 7), ...select('capture', 10)];
}

export type PulseData = Awaited<ReturnType<typeof aggregate>>;

/** Fixed set of range reads. The comparison path never loads capture payloads.
 * Records are inputs, including published memories and unmatched chat turns.
 * Consolidations count once as an output on publication, independently of event time. */
export async function aggregate(
  context: MoteContextPort, period: PulsePeriod, detail: 'counts' | 'day' | 'sample',
) {
  const { from, to, timeZone, after, before } = period;
  const bounds = { after, before };
  const [rows, turns, memories, cards, captures] = await Promise.all([
    context.queryDailyEvidence({ startDate: from, endDate: to, timeZone }),
    context.queryConversationTurns({ ...bounds, unmirroredOnly: true }),
    context.queryHistoricalMemories({ ...bounds, consolidations: detail === 'counts' ? 'only' : 'include' }),
    context.queryAssistantCards(bounds),
    detail === 'counts' ? [] : context.queryVisibleCaptures({
      ...bounds, sampleAcrossRange: detail === 'sample', limit: detail === 'day' ? 100_000 : 40,
    }),
  ]);
  const days = expandDateRange(from, to, 366).map(date => ({ date, ...empty() }));
  const byDay = new Map(days.map(day => [day.date, day]));
  const hours = Array.from({ length: detail === 'day' ? 24 : 0 }, (_, hour) => ({ hour, ...empty() }));
  const sources: Record<Source, number> = { conversation: 0, capture: 0, document: 0, memory: 0, other: 0 };
  const items: LifePulseEvidenceItem[] = [];
  const cardEvidence = new Map(cards.map(card => [card.id, card.evidenceIds ?? []]));
  function event(at: string, key: keyof LifePulseCounts, projected = false) {
    const day = byDay.get(localDateKey(at, timeZone));
    if (!day) return false;
    if (!projected) day[key]++;
    if (hours.length) hours[Number(localTimeHm(at, timeZone).slice(0, 2))][key]++;
    return true;
  }
  for (const row of rows) {
    const day = byDay.get(row.dateKey);
    if (!day) continue;
    day.records += row.count;
    if (row.recordKind === 'memory') day.memories += row.count;
    sources[row.recordKind === 'memory' ? 'memory' : bucket(row.sourceKind)] += row.count;
  }
  for (const cap of captures) {
    if (!event(cap.timestamp, 'records', true)) continue;
    items.push(captureItem(cap));
  }
  for (const turn of turns) {
    if (!event(turn.createdAt, 'records')) continue;
    sources.conversation++;
    if (detail !== 'counts') items.push({
      id: `turn:${turn.id}`, kind: 'conversation', occurredAt: turn.createdAt, sourceLabel: moteText('主对话记录'),
      title: snippet(turn.question, 88) || moteText('主对话记录'), excerpt: snippet(turn.question),
    });
  }
  for (const memory of memories) {
    const recorded = event(memory.eventIso, 'records', true);
    if (recorded) event(memory.eventIso, 'memories', true);
    const published = memory.consolidatedAt && event(memory.consolidatedAt, 'insights');
    if (detail !== 'counts' && (recorded || published)) items.push({
      id: `memory:${memory.id}`, kind: 'memory', occurredAt: recorded ? memory.eventIso : memory.consolidatedAt!,
      title: snippet(memory.title, 120) || moteText('记忆'), excerpt: snippet(memory.statement),
      sourceLabel: published ? moteText('整合记忆') : moteText('记忆'), openTarget: { kind: 'memory', id: memory.id },
    });
  }
  for (const card of cards) {
    const published = insightKinds.has(card.kind) && event(card.createdAt, 'insights');
    const resolved = card.resolvedAt && event(card.resolvedAt, 'milestones');
    if (detail !== 'counts' && (published || resolved)) items.push({
      id: `card:${card.id}`, kind: 'card', occurredAt: resolved ? card.resolvedAt! : card.createdAt,
      title: snippet(card.title, 120), excerpt: snippet(card.excerpt), status: card.state,
      sourceLabel: moteText('助手卡片'), openTarget: { kind: 'card', id: card.id },
    });
  }
  items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  const counts = empty();
  const months = new Map<string, LifePulseCounts>();
  let activeDays = 0, streakDays = 0, run = 0;
  for (const day of days) {
    const key = day.date.slice(0, 7);
    const month = months.get(key) ?? empty();
    months.set(key, month);
    for (const metric of Object.keys(counts) as Array<keyof LifePulseCounts>) {
      counts[metric] += day[metric];
      month[metric] += day[metric];
    }
    if (total(day)) {
      activeDays++;
      streakDays = Math.max(streakDays, ++run);
    } else run = 0;
  }
  return { period, counts, days, hours, months, sources, activeDays, streakDays, items, cardEvidence };
}

export function statistics(data: PulseData, mode: LifePulseCompareMode, base: PulseData | null) {
  const { period, counts, hours, days, months, activeDays, streakDays, sources } = data;
  const { timeZone, granularity, periodKey, today, from, to } = period;
  const comparison = new Map(base?.days.map(day => [day.date.slice(granularity === 'year' ? 5 : 8), total(day)]));
  const prevMonths = [...(base?.months.values() ?? [])];
  const monthlySeries = granularity === 'year' ? [...months].map(([month, point], index) => ({
    month, ...point, total: total(point), compareTotal: base ? total(prevMonths[index]) : null,
  })) : [];
  const dailySeries = granularity === 'day' ? [] : days.map(day => ({
    ...day, total: total(day), compareTotal: comparison.get(day.date.slice(granularity === 'year' ? 5 : 8)) ?? null,
  }));
  const series = granularity === 'year' ? monthlySeries : granularity === 'month' ? dailySeries : hours;
  function metric(key: keyof LifePulseCounts): LifePulseKpiMetric {
    const value = counts[key];
    const previousValue = base?.counts[key] ?? null;
    const delta = previousValue === null ? null : value - previousValue;
    return { value, previousValue, delta, deltaPct: previousValue ? Math.round(1000 * delta! / previousValue) / 10 : null,
      sparkline: series.map(point => point[key]) };
  }
  return {
    timeZone, granularity, periodKey, today, from, to, compareMode: mode,
    compareFrom: base?.period.from ?? null, compareTo: base?.period.to ?? null, comparePeriodKey: base?.period.periodKey ?? null,
    kpis: { records: metric('records'), memories: metric('memories'), insights: metric('insights'), milestones: metric('milestones') },
    activeDays, streakDays, totalDays: days.length, dailySeries, monthlySeries,
    hourlyPulse: hours.map(point => ({
      hour: point.hour, records: point.records, memories: point.memories, insights: point.insights, total: total(point),
    })),
    sourceBreakdown: (Object.keys(sources) as Source[]).filter(key => sources[key]).map(key => ({
      key, count: sources[key], pct: Math.round(1000 * sources[key] / counts.records) / 10,
    })),
  };
}
