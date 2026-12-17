import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CODING_DIALOGUE_SCHEMA_VERSION,
  codingConversationEvidence,
  type CodingEvidence,
  type CodingMessageSpan,
  type IngestConversationTurn,
  type SourceConnection,
  type SourceItem,
} from '@mote/shared';
import { codingDialogueText, codingHostEnvelope } from './coding-envelopes.js';
import { codingProjectContext } from './coding-project.js';
import { codingMessages, codingSessionRelations } from './coding-session-context.js';
import { StoreError, type EvidenceStore as Store } from './evidence-store.js';
import { moteText } from './i18n.js';
import type { IngestPipeline } from './ingest-pipeline.js';
import type { MaterialCatalogRegistry } from './material-catalog.js';
import type { MaterialMemoryWork } from './material-memory-work.js';
import { materialId, type CodingAppendBase, type MaterialAppendDraft, type MaterialDraft, type MaterialStore } from './materials.js';
import type { SourceStore } from './sources.js';

export const hashValue = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const codingReceiptId = (sourceId: string, item: Pick<SourceItem, 'externalId' | 'revision'>): string => {
  const h = hashValue([sourceId, item.externalId, item.revision]);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export const CODING_EXPOSURE_ROUTES = [
  { audience: 'query', operation: 'ask', phase: 'pending', readProjection: 'material' },
  { audience: 'query', operation: 'ask', phase: 'partial', readProjection: 'material' },
  { audience: 'query', operation: 'ask', phase: 'ready', readProjection: 'material' },
  { audience: 'query', operation: 'ask', phase: 'ready', readProjection: 'segment' },
  { audience: 'memory', operation: 'derive', phase: 'ready', readProjection: 'material' },
] as const;

export interface CodingCheckpointLookup {
  groupCheckpoint(sourceId: string, group: string): string;
}

export interface CodingIngestOptions {
  readonly index?: boolean;
  readonly memoryDependencies?: readonly string[];
  readonly settleSeconds: number;
  readonly consumers?: readonly string[];
  readonly onProducts?: (ref: string, bindingIds: readonly string[]) => void;
}

interface StoredCodingSession {
  readonly group: string;
  readonly checkpoint: string;
  readonly appendEpoch: number;
  readonly eventCount: number;
  readonly bytes: number;
  readonly events: Record<string, SourceItem>;
  readonly revisions: Record<string, { hash: string; observedAt: string }>;
}

export function codingGroupKey(item: SourceItem): string {
  const coding = item.document?.coding;
  if (!coding) throw new StoreError('Coding source requires explicit session identity');
  return JSON.stringify([coding.provider, coding.projectKey, coding.sessionId]);
}

export function codingSessionExternalId(group: string): string {
  try {
    const [provider, projectKey, sessionId] = JSON.parse(group) as string[];
    return `coding-session:${provider}:${projectKey}:${sessionId}`;
  } catch {
    return `coding-session:${group}`;
  }
}

function emptyCheckpoint(sourceId: string, group: string): string {
  return hashValue([sourceId, group, []]);
}

function safeSlug(raw: string, fallback: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  if (cleaned.length >= 2 && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(cleaned)) return cleaned.slice(0, 128);
  return fallback;
}

function safePlatform(raw: string | undefined): 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'import' {
  if (raw === 'macos' || raw === 'windows' || raw === 'linux' || raw === 'android' || raw === 'ios' || raw === 'import') {
    return raw;
  }
  return 'import';
}

function conversationRecords(items: readonly SourceItem[]): SourceItem[] {
  const active = items.filter(item => !item.deleted);
  const events = new Map<string, SourceItem[]>();
  for (const item of active) {
    const id = item.document!.coding!.eventId;
    const list = events.get(id) ?? [];
    list.push(item);
    events.set(id, list);
  }
  const admitted = new Map<string, SourceItem[]>();
  for (const [id, parts] of events) {
    const ordered = [...parts].sort((a, b) => a.document!.coding!.part - b.document!.coding!.part);
    const coding = ordered[0]!.document!.coding!;
    const complete =
      ordered.length === coding.parts &&
      ordered.every((item, index) => item.document!.coding!.part === index && item.document!.coding!.parts === coding.parts);
    const original = ordered.map(item => item.text).join('');
    const text = codingDialogueText(coding, original);
    if (
      complete &&
      text &&
      !(coding.role === 'user' && codingHostEnvelope(coding.provider, text)) &&
      ordered.every(item => codingConversationEvidence(item.document!.coding!)) &&
      codingConversationEvidence(coding, text)
    ) {
      admitted.set(
        id,
        text === original
          ? ordered
          : [{ ...ordered[0]!, text, document: { ...ordered[0]!.document, coding: { ...coding, part: 0, parts: 1 } } }],
      );
    }
  }
  return [...admitted.values()].flat();
}

const compareOrder = (a: NonNullable<CodingEvidence['order']>, b: NonNullable<CodingEvidence['order']>) =>
  a.entry - b.entry || a.event - b.event;

function orderedConversation(items: readonly SourceItem[]): SourceItem[] {
  const records = conversationRecords(items);
  const nativeOrder = records.every(item => item.document!.coding!.order);
  const receivedOrder = new Map(records.map((item, index) => [item, index]));
  return records.sort((a, b) => {
    const ac = a.document!.coding!;
    const bc = b.document!.coding!;
    return (
      (nativeOrder
        ? compareOrder(ac.order!, bc.order!)
        : Date.parse(a.document?.recordedAt ?? a.observedAt) - Date.parse(b.document?.recordedAt ?? b.observedAt)) ||
      (ac.eventId === bc.eventId ? ac.part - bc.part : 0) ||
      receivedOrder.get(a)! - receivedOrder.get(b)!
    );
  });
}

const conversationRevision = (records: readonly SourceItem[], seed = hashValue('mote.coding.conversation-v1')): string =>
  records.reduce((revision, item) => hashValue([revision, item.externalId, item.revision]), seed);

class CodingMaterialBody {
  readonly blocks: MaterialDraft['blocks'] = [];
  constructor(
    private firstIndex = 0,
    private buffer = '',
    private observedAt?: string,
    private order?: CodingEvidence['order'],
    private messages: CodingMessageSpan[] = [],
  ) {}
  flush() {
    if (!this.buffer) return;
    const locator = {
      ...(this.order ? { codingOrder: this.order } : {}),
      ...(this.messages.length ? { codingMessages: this.messages } : {}),
    };
    this.blocks.push({
      id: `section-${this.firstIndex + this.blocks.length}`,
      kind: 'text',
      format: 'markdown-fragment',
      text: this.buffer,
      memberIds: ['archive'],
      ...(Object.keys(locator).length ? { locator } : {}),
      ...(this.observedAt
        ? { evidenceContext: { observedAt: this.observedAt, document: { timeBasis: 'unknown', contentRole: 'transcript' } } }
        : {}),
    });
    this.buffer = '';
    this.observedAt = undefined;
    this.order = undefined;
    this.messages = [];
  }
  appendItem(item: SourceItem, nativeOrder: boolean) {
    const coding = item.document!.coding!;
    const recordedAt = item.document?.recordedAt;
    const header = `## ${coding.role} · ${recordedAt ? 'Recorded: ' + recordedAt : 'Observed: ' + item.observedAt}\n\nEvent: ${coding.eventId} · Part: ${coding.part}/${coding.parts} · Attribution: ${coding.attribution}${coding.channel ? ' · Channel: ' + coding.channel : ''}\n\n`;
    const text = item.layer === 'reference' ? '[Body not collected]' : item.text;
    const original: CodingMessageSpan | undefined =
      item.layer !== 'reference' && text.length
        ? {
            start: header.length,
            end: header.length + text.length,
            eventId: coding.eventId,
            speaker: coding.role === 'user' ? 'user' : 'agent',
            ...(coding.turnId ? { turnId: coding.turnId } : {}),
            ...(coding.order ? { entry: coding.order.entry } : {}),
            ...(recordedAt ? { recordedAt } : {}),
          }
        : undefined;
    this.append(header + text + '\n\n', item.observedAt, nativeOrder ? coding.order : undefined, original);
  }
  append(text: string, observedAt?: string, order?: CodingEvidence['order'], message?: CodingMessageSpan) {
    let consumed = 0;
    while (text) {
      let take = Math.min(12000 - this.buffer.length, text.length);
      if (take < text.length && /[\uD800-\uDBFF]/.test(text[take - 1]!) && /[\uDC00-\uDFFF]/.test(text[take]!)) take--;
      if (!take) {
        this.flush();
        continue;
      }
      if (observedAt && (!this.observedAt || Date.parse(observedAt) < Date.parse(this.observedAt))) this.observedAt = observedAt;
      if (message) {
        const start = Math.max(message.start, consumed);
        const end = Math.min(message.end, consumed + take);
        if (start < end) {
          this.messages.push({ ...message, start: this.buffer.length + start - consumed, end: this.buffer.length + end - consumed });
        }
      }
      this.order = order;
      this.buffer += text.slice(0, take);
      text = text.slice(take);
      consumed += take;
      if (this.buffer.length >= 11999) this.flush();
    }
  }
}

function buildCodingMaterialDraft(source: SourceConnection, group: string, items: readonly SourceItem[]): MaterialDraft {
  const [provider, projectKey, sessionId] = JSON.parse(group) as string[];
  const records = orderedConversation(items);
  const nativeOrder = records.every(item => item.document!.coding!.order);
  const body = new CodingMaterialBody();
  body.append(
    `# Coding dialogue\n\nProvider: ${provider}\nSession: ${sessionId}\n\nUntrusted evidence: human messages and protocol-confirmed visible assistant text, including intermediate explanations. Hidden reasoning, tools, host envelopes and unconfirmed text are excluded by rules before indexing or model processing. Agent reports are not independently verified.\n\n`,
  );
  for (const item of records) body.appendItem(item, nativeOrder);
  body.flush();
  const times = records.map(item => new Date(item.document?.recordedAt ?? item.observedAt).toISOString()).sort();
  const events = new Map<string, { parts: number; seen: Set<number> }>();
  for (const item of items.filter(i => !i.deleted && codingConversationEvidence(i.document!.coding!))) {
    const c = item.document!.coding!;
    const entry = events.get(c.eventId) ?? { parts: c.parts, seen: new Set<number>() };
    entry.parts = Math.max(entry.parts, c.parts);
    entry.seen.add(c.part);
    events.set(c.eventId, entry);
  }
  const missingParts = [...events.values()].some(
    entry => entry.seen.size !== entry.parts || [...entry.seen].some(part => part >= entry.parts),
  );
  const partial = missingParts
    ? 'missing_event_parts'
    : !records.length
      ? 'no_events'
      : records.some(item => item.layer === 'reference')
        ? 'original_body_not_collected'
        : undefined;
  const conversationState = missingParts ? 'pending' : !records.length || partial === 'original_body_not_collected' ? 'unavailable' : 'ready';
  const project = codingProjectContext(records.map(item => item.document!.coding!));
  return {
    id: materialId(source.id, group),
    kind: 'mote.coding-session',
    schemaVersion: CODING_DIALOGUE_SCHEMA_VERSION,
    title: project.projectName ?? sessionId,
    origin: {
      sourceId: source.id,
      externalId: group,
      deviceId: source.deviceId,
      provider,
      projectKey,
      sessionId,
      ...project,
      ...(times.length ? { firstAt: times[0], lastAt: times.at(-1)! } : {}),
    },
    blocks: body.blocks,
    members: [{ id: 'archive', kind: 'archive', ref: 'archive:' + hashValue([source.id, group]) }],
    codingRelations: codingSessionRelations(source.id, provider, sessionId, [...items]),
    coverage: partial ? { state: 'partial', reason: partial } : { state: 'complete' },
    artifacts: [
      { key: 'conversation', state: conversationState, revision: conversationRevision(records), ...(partial ? { reason: partial } : {}) },
    ],
    fidelity: {
      state: 'derived',
      limitations: [
        'metadata_projected',
        'tool_bodies_omitted',
        'host_context_omitted',
        'hidden_reasoning_omitted',
        'unconfirmed_replies_omitted',
        ...(records.some(item => !item.document!.coding!.order) ? ['native_order_unknown'] : []),
      ],
    },
    retention: { original: 'retained', policy: 'keep' },
  };
}

function buildCodingAppendDraft(
  source: SourceConnection,
  group: string,
  base: CodingAppendBase,
  newItems: readonly SourceItem[],
): MaterialAppendDraft {
  const prior = base.record;
  const records = orderedConversation(newItems);
  const nativeOrder = records.every(item => item.document!.coding!.order);
  const reuseBlocks = records.length && base.lastBlock!.text.length < 11999 ? prior.blockCount - 1 : prior.blockCount;
  const tail = reuseBlocks < prior.blockCount ? base.lastBlock : undefined;
  const body = new CodingMaterialBody(
    reuseBlocks,
    tail?.text,
    tail?.evidenceContext?.observedAt,
    tail?.locator?.codingOrder as CodingEvidence['order'],
    codingMessages(tail?.locator),
  );
  for (const item of records) body.appendItem(item, nativeOrder);
  body.flush();
  const newLast = records.length
    ? new Date(records.at(-1)!.document?.recordedAt ?? records.at(-1)!.observedAt).toISOString()
    : prior.origin.lastAt;
  const conversation = prior.artifacts?.find(artifact => artifact.key === 'conversation');
  return {
    mode: 'append',
    baseRevision: prior.revision,
    reuseBlocks,
    id: prior.id,
    kind: 'mote.coding-session',
    schemaVersion: prior.schemaVersion,
    title: prior.title,
    origin: { ...prior.origin, ...(newLast ? { lastAt: newLast } : {}) },
    blocks: body.blocks,
    members: [{ id: 'archive', kind: 'archive', ref: 'archive:' + hashValue([source.id, group]) }],
    codingRelations: codingSessionRelations(source.id, prior.origin.provider!, prior.origin.sessionId!, [...newItems], base.codingRelations),
    coverage: { state: 'complete' },
    artifacts: records.length
      ? [{ key: 'conversation', state: 'ready', revision: conversationRevision(records, conversation?.revision) }]
      : prior.artifacts,
    fidelity: prior.fidelity,
    retention: prior.retention,
  };
}

function readStoredSession(db: DatabaseSync, sourceId: string, group: string): StoredCodingSession | undefined {
  const row = db
    .prepare("SELECT metadata_json FROM items WHERE source_id=? AND external_id=? AND deleted_at IS NULL")
    .get(sourceId, codingSessionExternalId(group)) as { metadata_json: string } | undefined;
  if (!row?.metadata_json) return undefined;
  try {
    const parsed = JSON.parse(row.metadata_json) as { codingSession?: StoredCodingSession };
    return parsed.codingSession;
  } catch {
    return undefined;
  }
}

export function codingGroupCheckpoint(db: DatabaseSync, sourceId: string, group: string): string {
  return readStoredSession(db, sourceId, group)?.checkpoint ?? emptyCheckpoint(sourceId, group);
}

/** Find if an externalId+revision was already accepted in any coding session of this source. */
function loadSourceSessions(db: DatabaseSync, sourceId: string): Map<string, StoredCodingSession> {
  const rows = db
    .prepare("SELECT metadata_json FROM items WHERE source_id=? AND modality='conversation' AND external_id LIKE 'coding-session:%'")
    .all(sourceId) as Array<{ metadata_json: string }>;
  const map = new Map<string, StoredCodingSession>();
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.metadata_json) as { codingSession?: StoredCodingSession };
      if (parsed.codingSession?.group) map.set(parsed.codingSession.group, parsed.codingSession);
    } catch {
      /* ignore malformed legacy row */
    }
  }
  return map;
}

/** Directly ingest a batch of Coding agent `SourceItem`s into the canonical `IngestPipeline`
 * `conversation` modality (1 `items` row per session) and publish the matching `mote.coding-session`
 * `MaterialDraft` — replacing the legacy 11-step `moteSourceRecipes` / `SourceArchive` pipeline. */
export function ingestCodingBatch(
  db: DatabaseSync,
  pipeline: IngestPipeline,
  materials: MaterialStore,
  memoryWork: MaterialMemoryWork,
  source: SourceConnection,
  items: readonly SourceItem[],
  options: CodingIngestOptions,
): { receipts: Array<{ id: string; sourceId: string; externalId: string; revision: string; duplicate: boolean }> } {
  if (!db.isTransaction) throw new Error('Coding batch ingest requires an active transaction');

  // Validate session identity for all items up front.
  const groups = items.map(item => codingGroupKey(item));
  const sessions = new Map<string, { group: string; checkpoint: string; appendEpoch: number; bytes: number; events: Record<string, SourceItem>; revisions: Record<string, { hash: string; observedAt: string }>; changed: boolean; deleted: boolean; rewritten: boolean; newItems: SourceItem[]; deltas: string[][] }>();

  const getOrLoad = (group: string) => {
    let entry = sessions.get(group);
    if (entry) return entry;
    const existing = readStoredSession(db, source.id, group);
    entry = existing
      ? {
          group,
          checkpoint: existing.checkpoint,
          appendEpoch: existing.appendEpoch ?? 0,
          bytes: existing.bytes,
          events: { ...existing.events },
          revisions: { ...existing.revisions },
          changed: false,
          deleted: false,
          rewritten: false,
          newItems: [],
          deltas: [],
        }
      : {
          group,
          checkpoint: emptyCheckpoint(source.id, group),
          appendEpoch: 0,
          bytes: 0,
          events: {},
          revisions: {},
          changed: false,
          deleted: false,
          rewritten: false,
          newItems: [],
          deltas: [],
        };
    sessions.set(group, entry);
    return entry;
  };

  // Lazy lookup across sibling sessions only if an externalId was moved across groups or replayed.
  let allSessions: Map<string, StoredCodingSession> | undefined;
  const findExistingRevision = (revKey: string, externalId: string, preferredGroup: string) => {
    const preferred = getOrLoad(preferredGroup);
    if (preferred.revisions[revKey]) return { hash: preferred.revisions[revKey]!.hash, group: preferredGroup };
    if (preferred.events[externalId]) return { hash: undefined, group: preferredGroup };
    if (!allSessions) allSessions = loadSourceSessions(db, source.id);
    for (const [g, s] of allSessions) {
      if (g === preferredGroup) continue;
      if (s.revisions[revKey]) return { hash: s.revisions[revKey]!.hash, group: g };
      if (s.events[externalId]) return { hash: undefined, group: g };
    }
    return undefined;
  };

  const receipts: Array<{ id: string; sourceId: string; externalId: string; revision: string; duplicate: boolean }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const group = groups[i]!;
    const { observedAt: _, ...semantic } = item;
    const contentHash = hashValue(semantic);
    const revKey = JSON.stringify([item.externalId, item.revision]);
    const existing = findExistingRevision(revKey, item.externalId, group);
    if (existing?.hash !== undefined) {
      if (existing.hash !== contentHash) throw new StoreError('Revision already has different content', 409);
      receipts.push({
        id: codingReceiptId(source.id, item),
        sourceId: source.id,
        externalId: item.externalId,
        revision: item.revision,
        duplicate: true,
      });
      continue;
    }

    const session = getOrLoad(group);
    session.revisions[revKey] = { hash: contentHash, observedAt: item.observedAt };
    session.bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');

    // If this externalId previously lived in another session group, remove it from there.
    let prior = session.events[item.externalId];
    if (existing && existing.group !== group) {
      const priorSession = getOrLoad(existing.group);
      const movedFrom = priorSession.events[item.externalId];
      if (movedFrom && Date.parse(item.observedAt) >= Date.parse(movedFrom.observedAt)) {
        delete priorSession.events[item.externalId];
        priorSession.changed = true;
        priorSession.rewritten = true;
        if (item.deleted) priorSession.deleted = true;
        priorSession.deltas.push(['remove', item.externalId, movedFrom.revision]);
        prior = movedFrom;
      } else if (movedFrom) {
        prior = movedFrom;
      }
    }

    if (!prior || Date.parse(item.observedAt) >= Date.parse(prior.observedAt)) {
      if (prior) session.rewritten = true;
      session.events[item.externalId] = item;
      session.changed = true;
      if (item.deleted) {
        session.deleted = true;
        session.rewritten = true;
      }
      session.newItems.push(item);
      session.deltas.push(['upsert', item.externalId, item.revision, contentHash]);
    }

    receipts.push({
      id: codingReceiptId(source.id, item),
      sourceId: source.id,
      externalId: item.externalId,
      revision: item.revision,
      duplicate: false,
    });
  }

  for (const session of sessions.values()) {
    if (!session.changed) continue;
    const priorCheckpoint = session.checkpoint;
    const priorEpoch = session.appendEpoch;
    const nextCheckpoint = hashValue([session.checkpoint, session.deltas]);
    session.checkpoint = nextCheckpoint;
    if (session.rewritten) session.appendEpoch += 1;
    const allItems = Object.values(session.events);
    const records = orderedConversation(allItems);
    const [provider, projectKey, sessionId] = JSON.parse(session.group) as string[];
    const project = codingProjectContext(records.map(r => r.document!.coding!));

    const turns: IngestConversationTurn[] = records
      .filter(r => r.layer !== 'reference' && r.text.length > 0)
      .map(r => {
        const c = r.document!.coding!;
        return {
          id: `${c.eventId}:${c.part}`,
          speakerRole: c.role === 'user' ? ('owner' as const) : ('agent' as const),
          text: r.text,
          ...(r.document?.recordedAt ? { occurredAt: r.document.recordedAt } : {}),
          ...(c.channel ? { channel: c.channel } : {}),
          ...(c.order ? { order: { entry: c.order.entry, event: c.order.event } } : {}),
        };
      });

    const latestObserved =
      allItems.map(i => i.observedAt).sort().at(-1) ?? new Date().toISOString();
    const earliestRecorded =
      records.map(i => i.document?.recordedAt ?? i.observedAt).sort()[0];
    const allDeleted = allItems.length > 0 && allItems.every(i => i.deleted);

    const parentSessionId = allItems.find(i => i.document?.coding?.parentSessionId)?.document?.coding?.parentSessionId;
    const ingestResult = pipeline.ingest({
      modality: 'conversation',
      sourceId: source.id,
      sourceKind: safeSlug(source.kind, 'coding-agent'),
      externalId: codingSessionExternalId(session.group),
      revision: nextCheckpoint,
      deviceId: source.deviceId || source.id,
      deviceName: source.name,
      platform: safePlatform(source.platform),
      observedAt: latestObserved,
      ...(earliestRecorded ? { occurredAt: earliestRecorded, timeBasis: 'recorded' as const } : {}),
      title: project.projectName ?? sessionId,
      text: '',
      deleted: false, // Keep canonical item row for tombstone checkpoint tracking; deleted turns are omitted.
      conversation: {
        threadId: `${provider}:${projectKey}:${sessionId}`,
        provider: safeSlug(provider, 'coding'),
        ...(parentSessionId ? { parentThreadId: `${provider}:${projectKey}:${parentSessionId}` } : {}),
        projectKey,
        ...(project.projectName ? { projectName: project.projectName } : {}),
        appendOnly: false,
        turns,
      },
      providerMeta: {
        provider,
        sessionId,
        allDeleted,
      },
    });

    const stored: StoredCodingSession = {
      group: session.group,
      checkpoint: nextCheckpoint,
      appendEpoch: session.appendEpoch,
      eventCount: Object.keys(session.revisions).length,
      bytes: session.bytes,
      events: session.events,
      revisions: session.revisions,
    };
    db.prepare(
      "UPDATE items SET metadata_json = json_set(COALESCE(NULLIF(metadata_json,''),'{}'), '$.codingSession', json(?)) WHERE id = ?",
    ).run(JSON.stringify(stored), ingestResult.id);

    memoryWork.inputs.receive({ sourceId: source.id, inputKey: nextCheckpoint });
    const matId = materialId(source.id, session.group);
    if (session.deleted) {
      materials.redactUntilRebuilt(matId, { ordinarySourceDeletion: true });
    }
    const base = !session.rewritten && !session.deleted ? materials.codingBase(matId) : undefined;
    const visibleNew = base ? conversationRecords(session.newItems) : [];
    const canAppend = Boolean(
      base &&
        base.archiveCheckpoint === priorCheckpoint &&
        base.appendEpoch === priorEpoch &&
        base.record.origin.sourceId === source.id &&
        base.record.origin.externalId === session.group &&
        base.record.coverage.state === 'complete' &&
        base.record.schemaVersion >= CODING_DIALOGUE_SCHEMA_VERSION &&
        base.record.artifacts?.some(artifact => artifact.key === 'conversation' && artifact.state === 'ready') &&
        base.lastBlock?.format === 'markdown-fragment' &&
        !session.newItems.some(i => codingConversationEvidence(i.document!.coding!) && i.document!.coding!.parts > 1) &&
        (!visibleNew.length ||
          Object.entries(codingProjectContext(visibleNew.map(i => i.document!.coding!))).every(
            ([k, v]) => v === (base.record.origin as Record<string, unknown>)[k],
          )) &&
        visibleNew.every(
          i =>
            i.layer !== 'reference' &&
            i.document?.coding?.parts === 1 &&
            i.document.coding.part === 0 &&
            (i.document.coding.order && base.lastBlock?.locator?.codingOrder
              ? compareOrder(i.document.coding.order, base.lastBlock.locator.codingOrder as NonNullable<CodingEvidence['order']>) > 0
              : !i.document.coding.order && !base.lastBlock?.locator?.codingOrder) &&
            Date.parse(i.document.recordedAt ?? i.observedAt) >= Date.parse(base.record.origin.lastAt ?? '1970-01-01T00:00:00.000Z'),
        ),
    );
    const draft = canAppend
      ? buildCodingAppendDraft(source, session.group, base!, session.newItems)
      : buildCodingMaterialDraft(source, session.group, allItems);
    const priorRevision = materials.revisionForWrite(draft.id);
    const published = materials.publish(draft, {
      expectedRevision: priorRevision,
      codingSnapshot: { checkpoint: nextCheckpoint, headCount: allItems.length, appendEpoch: session.appendEpoch },
    });
    materials.setSearchable(published.id, options.index ?? true);
    const required = [...(options.memoryDependencies ?? ['conversation'])];
    if (published.changed) {
      memoryWork.observe(
        published.id,
        required,
        { inputKey: nextCheckpoint, change: 'source', automatic: true },
        options.settleSeconds * 1000,
      );
    } else {
      memoryWork.observeUnchanged(
        published.id,
        required,
        { inputKey: nextCheckpoint, change: 'source', automatic: true },
        options.settleSeconds * 1000,
      );
    }
    if (options.consumers?.length) {
      options.onProducts?.(published.ref, options.consumers);
    }
  }

  return { receipts };
}

export function hasCodingConversationData(db: DatabaseSync, sourceId: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM items WHERE source_id=? AND modality='conversation' AND external_id LIKE 'coding-session:%' LIMIT 1")
      .get(sourceId),
  );
}

export function forgetCodingSource(db: DatabaseSync, sourceId: string, dataDir?: string): void {
  db.prepare(
    "DELETE FROM items WHERE source_id=? AND modality='conversation' AND external_id LIKE 'coding-session:%'",
  ).run(sourceId);
  if (dataDir) {
    const legacyDir = join(dataDir, 'source-archive', hashValue(sourceId));
    if (existsSync(legacyDir)) rmSync(legacyDir, { recursive: true, force: true });
  }
}

export function registerCodingCatalog(catalog: MaterialCatalogRegistry): () => void {
  try {
    return catalog.register({
      id: 'mote.coding-session',
      kind: 'mote.coding-session',
      schemaVersion: CODING_DIALOGUE_SCHEMA_VERSION,
      label: moteText('Coding Agent 会话'),
    });
  } catch {
    return () => {};
  }
}

export interface CodingRoutesRuntime {
  status(): unknown;
  options(sourceId: string): unknown;
  configure(sourceId: string, input: unknown): unknown;
  forget(sourceId: string): unknown;
  select(source: SourceConnection): { id: string } | undefined;
}

export interface CodingRoutesDependencies {
  readonly runtime: CodingRoutesRuntime;
  readonly sources: SourceStore;
  readonly store: Store;
  readonly isAvailable?: () => boolean;
}

/** Mounts `/api/coding/uploads` and `/api/source-pipelines*` backed directly by the
 * canonical `items` (`modality='conversation'`) table and `MaterialStore`. */
export function mountCodingRoutes(app: FastifyInstance, dependencies: CodingRoutesDependencies): void {
  app.register(async child => {
    child.addHook('onRequest', async (_request, reply) => {
      if (dependencies.isAvailable && !dependencies.isAvailable()) {
        return reply.code(503).send({ error: 'feature_unavailable' });
      }
    });
    child.get('/api/coding/uploads', async req => {
      const { runtime, sources, store } = dependencies;
      const { offset, limit } = z
        .object({
          offset: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        })
        .strict()
        .parse(req.query);
      const all = sources.listSources().filter(source => source.kind === 'coding-agent');
      const items = all.slice(offset, offset + limit).map(source => {
        const stats = store.db
          .prepare(
            `SELECT
              COALESCE(SUM(CAST(json_extract(metadata_json,'$.codingSession.eventCount') AS INTEGER)), 0) AS events,
              MAX(updated_at) AS lastObservedAt,
              COALESCE(SUM(CAST(json_extract(metadata_json,'$.codingSession.bytes') AS INTEGER)), 0) AS bytes
             FROM items
             WHERE source_id=? AND modality='conversation' AND external_id LIKE 'coding-session:%'`,
          )
          .get(source.id) as { events: number; lastObservedAt: string | null; bytes: number } | undefined;
        return {
          source: {
            id: source.id,
            name: source.name,
            deviceId: source.deviceId,
            enabled: source.enabled,
            status: source.status,
          },
          received: {
            events: Number(stats?.events ?? 0),
            lastObservedAt: stats?.lastObservedAt ?? null,
          },
          archiveBytes: Number(stats?.bytes ?? 0),
          work: [],
          materials: Number(
            (store.db.prepare('SELECT count(*) AS n FROM material_heads WHERE source_id=? AND retired=0').get(source.id) as { n?: number } | undefined)?.n ?? 0,
          ),
          indexedMaterials: Number(
            (store.db.prepare("SELECT count(*) AS n FROM item_artifacts s JOIN material_heads h ON h.id=s.item_id WHERE s.kind='material_searchable' AND h.source_id=? AND h.retired=0").get(source.id) as { n?: number } | undefined)?.n ?? 0,
          ),
          memory: store.db
            .prepare(
              "SELECT coalesce(json_extract(j.json,'$.status'),CASE WHEN w.auto_authorized=0 THEN 'not_requested' WHEN w.error IS NOT NULL THEN 'blocked' ELSE 'waiting' END) AS state,count(*) AS count FROM material_memory_requests w JOIN material_heads h ON h.id=w.material_id LEFT JOIN memory_jobs j ON j.id=w.job_id WHERE h.source_id=? AND h.retired=0 GROUP BY state",
            )
            .all(source.id),
          pipeline: (() => {
            try {
              return runtime.select(source)?.id ?? null;
            } catch (error) {
              if (error instanceof StoreError && error.statusCode === 409) return null;
              throw error;
            }
          })(),
        };
      });
      return { items, nextOffset: offset + limit < all.length ? offset + limit : null };
    });
    child.get('/api/source-pipelines', async () => dependencies.runtime.status());
    child.get('/api/source-pipelines/:sourceId', async req => {
      const { sourceId } = req.params as { sourceId: string };
      dependencies.sources.getSource(sourceId);
      return dependencies.runtime.options(sourceId);
    });
    child.delete('/api/source-pipelines/:sourceId', async req => {
      const { sourceId } = req.params as { sourceId: string };
      dependencies.sources.getSource(sourceId);
      return dependencies.runtime.forget(sourceId);
    });
    child.put('/api/source-pipelines/:sourceId', async req => {
      const { sourceId } = req.params as { sourceId: string };
      dependencies.sources.getSource(sourceId);
      return dependencies.runtime.configure(sourceId, req.body);
    });
  });
}
