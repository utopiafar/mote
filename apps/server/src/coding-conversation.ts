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
import { onCodingItemsDeleted } from './retirement-hooks.js';
import { moteText } from './i18n.js';
import type { IngestPipeline } from './ingest-pipeline.js';
import type { MaterialCatalogRegistry } from './material-catalog.js';
import type { MaterialMemoryWork } from './material-memory-work.js';
import { materialId, type CodingAppendBase, type MaterialAppendDraft, type MaterialDraft, type MaterialStore } from './materials.js';
import type { SchemaInstallation } from './schema-installation.js';
import type { SourceStore } from './sources.js';
import { deleteItemFts, installUnifiedStorageSchema, isV2ExternalContentFts } from './unified-storage.js';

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

export interface CodingSessionSummary {
  readonly group: string;
  readonly checkpoint: string;
  readonly appendEpoch: number;
  readonly eventCount: number;
  readonly bytes: number;
  readonly headCount?: number;
  readonly activeCount?: number;
  readonly latestObservedAt?: string;
  readonly earliestRecordedAt?: string;
  readonly parentSessionId?: string;
  readonly title?: string;
}

interface LegacyStoredCodingSession extends CodingSessionSummary {
  readonly events?: Record<string, SourceItem>;
  readonly revisions?: Record<string, { hash: string; observedAt: string }>;
}

export interface StoredCodingEventHead {
  readonly externalId: string;
  readonly group: string;
  readonly revision: string;
  readonly observedAt: string;
  readonly deleted: boolean;
  readonly isConversation: boolean;
  readonly hasRelations: boolean;
  readonly item?: SourceItem;
}

const installedDbs = new WeakSet<DatabaseSync>();

export function installCodingConversationSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coding_session_events(
      source_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      group_key TEXT NOT NULL,
      revision TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      is_conversation INTEGER NOT NULL DEFAULT 0,
      has_relations INTEGER NOT NULL DEFAULT 0,
      item_json TEXT,
      PRIMARY KEY(source_id, external_id)
    );
    CREATE INDEX IF NOT EXISTS coding_session_events_group
      ON coding_session_events(source_id, group_key, deleted, is_conversation, has_relations);

    CREATE TABLE IF NOT EXISTS coding_session_revisions(
      source_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      group_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY(source_id, external_id, revision)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS coding_session_revisions_source
      ON coding_session_revisions(source_id, group_key);
  `);
  installedDbs.add(db);
}

function ensureCodingConversationSchema(db: DatabaseSync): void {
  if (installedDbs.has(db)) return;
  installCodingConversationSchema(db);
}

export const codingConversationSchemaInstallation = {
  owner: 'coding-conversation',
  requires: [],
  install: (db: DatabaseSync) => {
    installUnifiedStorageSchema(db);
    installCodingConversationSchema(db);
    migrateLegacyCodingSessions(db);
  },
} as const satisfies SchemaInstallation;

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

function isConversationEvent(item: SourceItem): boolean {
  const coding = item.document?.coding;
  if (!coding || !codingConversationEvidence(coding)) return false;
  if (item.layer !== 'reference' && coding.role === 'user' && coding.parts === 1) {
    const dialogue = codingDialogueText(coding, item.text);
    if (!dialogue || codingHostEnvelope(coding.provider, dialogue) || !codingConversationEvidence(coding, dialogue)) {
      return false;
    }
  }
  return true;
}

function hasRelationMetadata(item: SourceItem): boolean {
  const coding = item.document?.coding;
  if (!coding || item.deleted || item.layer === 'reference') return false;
  return Boolean(
    coding.childSession ||
      (coding.parentSessionId && coding.parentSessionId !== coding.sessionId) ||
      coding.launch,
  );
}

function slimRelationItem(item: SourceItem): SourceItem {
  const coding = item.document!.coding!;
  return {
    externalId: item.externalId,
    revision: item.revision,
    observedAt: item.observedAt,
    kind: item.kind,
    layer: item.layer,
    title: '',
    text: '',
    deleted: false,
    document: {
      ...(item.document?.recordedAt ? { recordedAt: item.document.recordedAt } : {}),
      ...(item.document?.timeBasis ? { timeBasis: item.document.timeBasis } : {}),
      coding: {
        version: coding.version,
        provider: coding.provider,
        projectKey: coding.projectKey,
        sessionId: coding.sessionId,
        eventId: coding.eventId,
        role: coding.role,
        part: coding.part,
        parts: coding.parts,
        ...(coding.childSession ? { childSession: coding.childSession } : {}),
        ...(coding.parentSessionId ? { parentSessionId: coding.parentSessionId } : {}),
        ...(coding.parentBeforeEntry !== undefined ? { parentBeforeEntry: coding.parentBeforeEntry } : {}),
        ...(coding.launch ? { launch: coding.launch } : {}),
        ...(coding.order ? { order: coding.order } : {}),
      },
    },
  };
}

/** Keep full payloads only for visible conversation events, minimal relation stubs
 * for non-conversation parent/child/launch links, and omit bodies for tool/host/reasoning
 * events (exact revision hashes remain indexed in `coding_session_revisions`). */
function serializeEventPayload(item: SourceItem): { isConversation: number; hasRelations: number; itemJson: string | null } {
  if (item.deleted) {
    return { isConversation: 0, hasRelations: 0, itemJson: null };
  }
  const isConv = isConversationEvent(item);
  const hasRel = hasRelationMetadata(item);
  if (isConv) {
    return { isConversation: 1, hasRelations: hasRel ? 1 : 0, itemJson: JSON.stringify(item) };
  }
  if (hasRel) {
    return { isConversation: 0, hasRelations: 1, itemJson: JSON.stringify(slimRelationItem(item)) };
  }
  return { isConversation: 0, hasRelations: 0, itemJson: null };
}

function buildTurns(records: readonly SourceItem[]): IngestConversationTurn[] {
  return records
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
}

function migrateSingleLegacyRow(
  db: DatabaseSync,
  itemId: string,
  sourceId: string,
  legacy: LegacyStoredCodingSession,
  existingTitle?: string,
): { summary: CodingSessionSummary; events: number; revisions: number } {
  const eventsMap = legacy.events && typeof legacy.events === 'object' ? legacy.events : {};
  const revisionsMap = legacy.revisions && typeof legacy.revisions === 'object' ? legacy.revisions : {};
  const upsertEvent = db.prepare(`
    INSERT INTO coding_session_events(
      source_id,external_id,group_key,revision,observed_at,deleted,is_conversation,has_relations,item_json
    ) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source_id,external_id) DO UPDATE SET
      group_key=excluded.group_key,
      revision=excluded.revision,
      observed_at=excluded.observed_at,
      deleted=excluded.deleted,
      is_conversation=excluded.is_conversation,
      has_relations=excluded.has_relations,
      item_json=excluded.item_json
  `);
  const insertRev = db.prepare(`
    INSERT OR IGNORE INTO coding_session_revisions(
      source_id,external_id,revision,group_key,content_hash,observed_at
    ) VALUES(?,?,?,?,?,?)
  `);

  let headCount = 0;
  let activeCount = 0;
  let latestObservedAt: string | undefined;
  let parentSessionId: string | undefined;
  const relevant: SourceItem[] = [];
  for (const [extId, rawItem] of Object.entries(eventsMap)) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    headCount += 1;
    const deleted = Boolean(rawItem.deleted);
    if (!deleted) activeCount += 1;
    if (typeof rawItem.observedAt === 'string' && (!latestObservedAt || rawItem.observedAt > latestObservedAt)) {
      latestObservedAt = rawItem.observedAt;
    }
    const serialized = serializeEventPayload(rawItem);
    upsertEvent.run(
      sourceId,
      rawItem.externalId || extId,
      legacy.group,
      rawItem.revision,
      rawItem.observedAt,
      deleted ? 1 : 0,
      serialized.isConversation,
      serialized.hasRelations,
      serialized.itemJson,
    );
    if (!deleted && (serialized.isConversation || serialized.hasRelations)) {
      relevant.push(rawItem);
    }
    const pSid = rawItem.document?.coding?.parentSessionId;
    if (!parentSessionId && pSid && pSid !== rawItem.document?.coding?.sessionId) {
      parentSessionId = pSid;
    }
  }

  let migratedRevisions = 0;
  for (const [revKey, meta] of Object.entries(revisionsMap)) {
    if (!meta || typeof meta !== 'object') continue;
    try {
      const parsed = JSON.parse(revKey) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        insertRev.run(sourceId, parsed[0], parsed[1], legacy.group, meta.hash, meta.observedAt);
        migratedRevisions += 1;
      }
    } catch {
      /* ignore malformed legacy revision key */
    }
  }

  const records = relevant.length ? orderedConversation(relevant) : [];
  const earliestRecordedAt = records.map(i => i.document?.recordedAt ?? i.observedAt).sort()[0];
  const summary: CodingSessionSummary = {
    group: legacy.group,
    checkpoint: legacy.checkpoint,
    appendEpoch: legacy.appendEpoch ?? 0,
    eventCount: Math.max(Number(legacy.eventCount ?? 0), migratedRevisions),
    bytes: Number(legacy.bytes ?? 0),
    headCount,
    activeCount,
    ...(latestObservedAt ? { latestObservedAt } : {}),
    ...(earliestRecordedAt ? { earliestRecordedAt } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(existingTitle ? { title: existingTitle } : {}),
  };
  db.prepare(
    "UPDATE items SET metadata_json = json_set(COALESCE(NULLIF(metadata_json,''),'{}'), '$.codingSession', json(?)) WHERE id = ?",
  ).run(JSON.stringify(summary), itemId);
  return { summary, events: headCount, revisions: migratedRevisions };
}

/** One-time idempotent migration extracting legacy inline `items.metadata_json.codingSession.{events,revisions}`
 * blobs into `coding_session_events` and `coding_session_revisions` one session at a time to bound peak memory. */
export function migrateLegacyCodingSessions(
  db: DatabaseSync,
  options?: { onProgress?: (migratedSessions: number) => void },
): { migratedSessions: number; migratedEvents: number; migratedRevisions: number } {
  ensureCodingConversationSchema(db);
  const hasItems = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items'").get();
  if (!hasItems) return { migratedSessions: 0, migratedEvents: 0, migratedRevisions: 0 };

  const candidates = db
    .prepare(
      `SELECT id, source_id FROM items
       WHERE external_id LIKE 'coding-session:%'
         AND (instr(metadata_json, '"events"') > 0 OR instr(metadata_json, '"revisions"') > 0)
         AND (json_type(metadata_json, '$.codingSession.events') = 'object'
           OR json_type(metadata_json, '$.codingSession.revisions') = 'object')`,
    )
    .all() as Array<{ id: string; source_id: string | null }>;

  if (!candidates.length) return { migratedSessions: 0, migratedEvents: 0, migratedRevisions: 0 };

  const selectRow = db.prepare('SELECT title, metadata_json FROM items WHERE id = ?');
  let migratedSessions = 0;
  let migratedEvents = 0;
  let migratedRevisions = 0;
  const callerInTx = db.isTransaction;

  for (const cand of candidates) {
    if (!cand.source_id) continue;
    const row = selectRow.get(cand.id) as { title?: string; metadata_json: string } | undefined;
    if (!row?.metadata_json) continue;
    let parsed: { codingSession?: LegacyStoredCodingSession };
    try {
      parsed = JSON.parse(row.metadata_json) as { codingSession?: LegacyStoredCodingSession };
    } catch {
      continue;
    }
    const legacy = parsed.codingSession;
    if (!legacy || !legacy.group || (!legacy.events && !legacy.revisions)) continue;

    if (!callerInTx) db.exec('BEGIN IMMEDIATE');
    try {
      const res = migrateSingleLegacyRow(db, cand.id, cand.source_id, legacy, row.title || undefined);
      if (!callerInTx) db.exec('COMMIT');
      migratedSessions += 1;
      migratedEvents += res.events;
      migratedRevisions += res.revisions;
      options?.onProgress?.(migratedSessions);
    } catch (error) {
      if (!callerInTx && db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return { migratedSessions, migratedEvents, migratedRevisions };
}

function readSessionRow(
  db: DatabaseSync,
  sourceId: string,
  group: string,
): { id: string; title: string; summary: CodingSessionSummary } | undefined {
  const row = db
    .prepare('SELECT id, title, metadata_json FROM items WHERE source_id=? AND external_id=? AND deleted_at IS NULL')
    .get(sourceId, codingSessionExternalId(group)) as { id: string; title: string; metadata_json: string } | undefined;
  if (!row?.metadata_json) return undefined;
  try {
    const parsed = JSON.parse(row.metadata_json) as { codingSession?: LegacyStoredCodingSession };
    const cs = parsed.codingSession;
    if (!cs) return undefined;
    if (cs.events || cs.revisions) {
      const migrated = migrateSingleLegacyRow(db, row.id, sourceId, cs, row.title || undefined);
      return { id: row.id, title: row.title || '', summary: migrated.summary };
    }
    return { id: row.id, title: row.title || '', summary: cs };
  } catch {
    return undefined;
  }
}

function loadActiveRelevantEvents(db: DatabaseSync, sourceId: string, group: string): SourceItem[] {
  const rows = db
    .prepare(
      `SELECT item_json FROM coding_session_events
       WHERE source_id=? AND group_key=? AND deleted=0 AND (is_conversation=1 OR has_relations=1) AND item_json IS NOT NULL
       ORDER BY rowid ASC`,
    )
    .all(sourceId, group) as Array<{ item_json: string }>;
  const items: SourceItem[] = [];
  for (const r of rows) {
    try {
      items.push(JSON.parse(r.item_json) as SourceItem);
    } catch {
      /* ignore malformed row */
    }
  }
  return items;
}

export function readCodingSessionEvents(db: DatabaseSync, sourceId: string, group: string): StoredCodingEventHead[] {
  ensureCodingConversationSchema(db);
  const rows = db
    .prepare(
      `SELECT external_id, group_key, revision, observed_at, deleted, is_conversation, has_relations, item_json
       FROM coding_session_events
       WHERE source_id=? AND group_key=?`,
    )
    .all(sourceId, group) as Array<{
    external_id: string;
    group_key: string;
    revision: string;
    observed_at: string;
    deleted: number;
    is_conversation: number;
    has_relations: number;
    item_json: string | null;
  }>;
  return rows.map(r => ({
    externalId: r.external_id,
    group: r.group_key,
    revision: r.revision,
    observedAt: r.observed_at,
    deleted: Boolean(r.deleted),
    isConversation: Boolean(r.is_conversation),
    hasRelations: Boolean(r.has_relations),
    ...(r.item_json ? { item: JSON.parse(r.item_json) as SourceItem } : {}),
  }));
}

export function codingGroupCheckpoint(db: DatabaseSync, sourceId: string, group: string): string {
  const row = db
    .prepare(
      "SELECT json_extract(metadata_json, '$.codingSession.checkpoint') AS cp FROM items WHERE source_id=? AND external_id=? AND deleted_at IS NULL",
    )
    .get(sourceId, codingSessionExternalId(group)) as { cp?: string | null } | undefined;
  return typeof row?.cp === 'string' && row.cp ? row.cp : emptyCheckpoint(sourceId, group);
}

interface PendingSessionState {
  group: string;
  itemId?: string;
  checkpoint: string;
  appendEpoch: number;
  eventCount: number;
  bytes: number;
  headCount: number;
  activeCount: number;
  priorActiveCount: number;
  latestObservedAt?: string;
  earliestRecordedAt?: string;
  parentSessionId?: string;
  title?: string;
  changed: boolean;
  metaDirty: boolean;
  deleted: boolean;
  rewritten: boolean;
  hasNewRelevant: boolean;
  recomputeLatestObserved: boolean;
  newItems: SourceItem[];
  deltas: string[][];
}

/** Directly ingest a batch of Coding agent `SourceItem`s into the canonical `IngestPipeline`
 * `conversation` modality (1 `items` row per session) and publish the matching `mote.coding-session`
 * `MaterialDraft`. Active event heads and immutable revision hashes live in dedicated indexed tables
 * (`coding_session_events` and `coding_session_revisions`) so `items.metadata_json` stays compact
 * and deduplication is O(1) per item. */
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
  ensureCodingConversationSchema(db);

  // Validate session identity for all items up front.
  const groups = items.map(item => codingGroupKey(item));
  const sessions = new Map<string, PendingSessionState>();

  const countGroupEvents = db.prepare(
    'SELECT COUNT(*) AS head_count, COALESCE(SUM(CASE WHEN deleted=0 THEN 1 ELSE 0 END), 0) AS active_count, MAX(observed_at) AS max_obs FROM coding_session_events WHERE source_id=? AND group_key=?',
  );
  const countGroupRevs = db.prepare(
    'SELECT COUNT(*) AS rev_count FROM coding_session_revisions WHERE source_id=? AND group_key=?',
  );

  const getOrLoad = (group: string): PendingSessionState => {
    let entry = sessions.get(group);
    if (entry) return entry;
    const existing = readSessionRow(db, source.id, group);
    if (existing) {
      const s = existing.summary;
      let headCount = s.headCount;
      let activeCount = s.activeCount;
      let latestObservedAt = s.latestObservedAt;
      if (headCount === undefined || activeCount === undefined) {
        const counts = countGroupEvents.get(source.id, group) as { head_count: number; active_count: number; max_obs: string | null };
        headCount = Number(counts.head_count ?? 0);
        activeCount = Number(counts.active_count ?? 0);
        if (!latestObservedAt && counts.max_obs) latestObservedAt = counts.max_obs;
      }
      entry = {
        group,
        itemId: existing.id,
        checkpoint: s.checkpoint,
        appendEpoch: s.appendEpoch ?? 0,
        eventCount: Number(s.eventCount ?? 0),
        bytes: Number(s.bytes ?? 0),
        headCount,
        activeCount,
        priorActiveCount: activeCount,
        latestObservedAt,
        earliestRecordedAt: s.earliestRecordedAt,
        parentSessionId: s.parentSessionId,
        title: s.title || existing.title || undefined,
        changed: false,
        metaDirty: false,
        deleted: false,
        rewritten: false,
        hasNewRelevant: false,
        recomputeLatestObserved: false,
        newItems: [],
        deltas: [],
      };
    } else {
      const revCounts = countGroupRevs.get(source.id, group) as { rev_count: number };
      entry = {
        group,
        checkpoint: emptyCheckpoint(source.id, group),
        appendEpoch: 0,
        eventCount: Number(revCounts.rev_count ?? 0),
        bytes: 0,
        headCount: 0,
        activeCount: 0,
        priorActiveCount: 0,
        changed: false,
        metaDirty: false,
        deleted: false,
        rewritten: false,
        hasNewRelevant: false,
        recomputeLatestObserved: false,
        newItems: [],
        deltas: [],
      };
    }
    sessions.set(group, entry);
    return entry;
  };

  const selectRev = db.prepare(
    'SELECT content_hash FROM coding_session_revisions WHERE source_id=? AND external_id=? AND revision=?',
  );
  const insertRev = db.prepare(
    'INSERT INTO coding_session_revisions(source_id,external_id,revision,group_key,content_hash,observed_at) VALUES(?,?,?,?,?,?)',
  );
  const selectEvent = db.prepare(
    'SELECT group_key, revision, observed_at, deleted FROM coding_session_events WHERE source_id=? AND external_id=?',
  );
  const upsertEvent = db.prepare(`
    INSERT INTO coding_session_events(
      source_id,external_id,group_key,revision,observed_at,deleted,is_conversation,has_relations,item_json
    ) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source_id,external_id) DO UPDATE SET
      group_key=excluded.group_key,
      revision=excluded.revision,
      observed_at=excluded.observed_at,
      deleted=excluded.deleted,
      is_conversation=excluded.is_conversation,
      has_relations=excluded.has_relations,
      item_json=excluded.item_json
  `);
  const updateSummaryStmt = db.prepare(
    "UPDATE items SET metadata_json = json_set(COALESCE(NULLIF(metadata_json,''),'{}'), '$.codingSession', json(?)) WHERE id = ?",
  );
  const updateMetadataOnlyStmt = db.prepare(
    "UPDATE items SET revision=?, observed_at=?, updated_at=?, metadata_json = json_set(COALESCE(NULLIF(metadata_json,''),'{}'), '$.codingSession', json(?)) WHERE id = ?",
  );
  const maxObservedStmt = db.prepare(
    'SELECT MAX(observed_at) AS max_obs FROM coding_session_events WHERE source_id=? AND group_key=?',
  );

  const receipts: Array<{ id: string; sourceId: string; externalId: string; revision: string; duplicate: boolean }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const group = groups[i]!;
    const { observedAt: _, ...semantic } = item;
    const contentHash = hashValue(semantic);
    const existingRev = selectRev.get(source.id, item.externalId, item.revision) as { content_hash: string } | undefined;
    if (existingRev) {
      if (existingRev.content_hash !== contentHash) throw new StoreError('Revision already has different content', 409);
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
    insertRev.run(source.id, item.externalId, item.revision, group, contentHash, item.observedAt);
    session.eventCount += 1;
    session.bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
    session.metaDirty = true;

    const prior = selectEvent.get(source.id, item.externalId) as
      | { group_key: string; revision: string; observed_at: string; deleted: number }
      | undefined;

    const isNewer = !prior || Date.parse(item.observedAt) >= Date.parse(prior.observed_at);

    // If this externalId previously lived in another session group, detach it when moving forward
    // (delete before upsert so the destination session receives a fresh monotonic rowid).
    if (prior && prior.group_key !== group && isNewer) {
      db.prepare('DELETE FROM coding_session_events WHERE source_id=? AND external_id=?').run(source.id, item.externalId);
      const priorSession = getOrLoad(prior.group_key);
      priorSession.headCount = Math.max(0, priorSession.headCount - 1);
      if (!prior.deleted) priorSession.activeCount = Math.max(0, priorSession.activeCount - 1);
      priorSession.changed = true;
      priorSession.rewritten = true;
      if (item.deleted) priorSession.deleted = true;
      if (priorSession.latestObservedAt === prior.observed_at) priorSession.recomputeLatestObserved = true;
      priorSession.deltas.push(['remove', item.externalId, prior.revision]);
    }

    if (isNewer) {
      const serialized = serializeEventPayload(item);
      upsertEvent.run(
        source.id,
        item.externalId,
        group,
        item.revision,
        item.observedAt,
        item.deleted ? 1 : 0,
        serialized.isConversation,
        serialized.hasRelations,
        serialized.itemJson,
      );
      if (prior && prior.group_key === group) {
        session.rewritten = true;
        if (prior.deleted && !item.deleted) session.activeCount += 1;
        else if (!prior.deleted && item.deleted) session.activeCount = Math.max(0, session.activeCount - 1);
      } else {
        if (prior) session.rewritten = true;
        session.headCount += 1;
        if (!item.deleted) session.activeCount += 1;
      }
      session.changed = true;
      if (item.deleted) {
        session.deleted = true;
        session.rewritten = true;
      }
      if (!session.latestObservedAt || item.observedAt > session.latestObservedAt) {
        session.latestObservedAt = item.observedAt;
      }
      if (serialized.isConversation || serialized.hasRelations) {
        session.hasNewRelevant = true;
      }
      const pSid = item.document?.coding?.parentSessionId;
      if (!session.parentSessionId && !item.deleted && pSid && pSid !== item.document?.coding?.sessionId) {
        session.parentSessionId = pSid;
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
    if (!session.changed) {
      if (session.metaDirty && session.itemId) {
        const unchangedSummary: CodingSessionSummary = {
          group: session.group,
          checkpoint: session.checkpoint,
          appendEpoch: session.appendEpoch,
          eventCount: session.eventCount,
          bytes: session.bytes,
          headCount: session.headCount,
          activeCount: session.activeCount,
          ...(session.latestObservedAt ? { latestObservedAt: session.latestObservedAt } : {}),
          ...(session.earliestRecordedAt ? { earliestRecordedAt: session.earliestRecordedAt } : {}),
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          ...(session.title ? { title: session.title } : {}),
        };
        updateSummaryStmt.run(JSON.stringify(unchangedSummary), session.itemId);
      }
      continue;
    }

    const priorCheckpoint = session.checkpoint;
    const priorEpoch = session.appendEpoch;
    const nextCheckpoint = hashValue([session.checkpoint, session.deltas]);
    session.checkpoint = nextCheckpoint;
    if (session.rewritten) session.appendEpoch += 1;

    if (session.recomputeLatestObserved) {
      const m = maxObservedStmt.get(source.id, session.group) as { max_obs: string | null };
      session.latestObservedAt = m.max_obs ?? new Date().toISOString();
    }
    const latestObserved = session.latestObservedAt ?? new Date().toISOString();
    const allDeleted = session.headCount > 0 && session.activeCount === 0;
    const [provider, projectKey, sessionId] = JSON.parse(session.group) as string[];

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

    const hasNewMultipart = session.newItems.some(
      i => !i.deleted && isConversationEvent(i) && i.document!.coding!.parts > 1,
    );
    const pureNonRelevantAppend = Boolean(
      session.itemId &&
        !session.rewritten &&
        !session.deleted &&
        !session.hasNewRelevant &&
        !hasNewMultipart &&
        session.priorActiveCount > 0,
    );
    const tailConversationAppend = Boolean(
      session.itemId &&
        canAppend &&
        !session.rewritten &&
        !session.deleted &&
        !pureNonRelevantAppend &&
        visibleNew.length > 0 &&
        session.priorActiveCount > 0,
    );

    let allRelevant: SourceItem[] | undefined;
    const ensureRelevant = () => {
      if (!allRelevant) allRelevant = loadActiveRelevantEvents(db, source.id, session.group);
      return allRelevant;
    };

    const writeSummary = (itemId: string) => {
      const stored: CodingSessionSummary = {
        group: session.group,
        checkpoint: nextCheckpoint,
        appendEpoch: session.appendEpoch,
        eventCount: session.eventCount,
        bytes: session.bytes,
        headCount: session.headCount,
        activeCount: session.activeCount,
        latestObservedAt: latestObserved,
        ...(session.earliestRecordedAt ? { earliestRecordedAt: session.earliestRecordedAt } : {}),
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
        ...(session.title ? { title: session.title } : {}),
      };
      updateSummaryStmt.run(JSON.stringify(stored), itemId);
    };

    if (pureNonRelevantAppend) {
      // Skip IngestPipeline and FTS rebuild when no visible conversation or relation metadata changed.
      const stored: CodingSessionSummary = {
        group: session.group,
        checkpoint: nextCheckpoint,
        appendEpoch: session.appendEpoch,
        eventCount: session.eventCount,
        bytes: session.bytes,
        headCount: session.headCount,
        activeCount: session.activeCount,
        latestObservedAt: latestObserved,
        ...(session.earliestRecordedAt ? { earliestRecordedAt: session.earliestRecordedAt } : {}),
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
        ...(session.title ? { title: session.title } : {}),
      };
      updateMetadataOnlyStmt.run(nextCheckpoint, latestObserved, new Date().toISOString(), JSON.stringify(stored), session.itemId!);
    } else if (tailConversationAppend) {
      const orderedNew = orderedConversation(session.newItems);
      const newTurns = buildTurns(orderedNew);
      const newEarliest = orderedNew.map(i => i.document?.recordedAt ?? i.observedAt).sort()[0];
      if (newEarliest && (!session.earliestRecordedAt || newEarliest < session.earliestRecordedAt)) {
        session.earliestRecordedAt = newEarliest;
      }
      const earliestRecorded = session.earliestRecordedAt ?? base!.record.origin.firstAt;
      const title = session.title ?? base!.record.title ?? sessionId;
      session.title = title;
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
        title,
        text: '',
        deleted: false,
        conversation: {
          threadId: `${provider}:${projectKey}:${sessionId}`,
          provider: safeSlug(provider, 'coding'),
          ...(session.parentSessionId ? { parentThreadId: `${provider}:${projectKey}:${session.parentSessionId}` } : {}),
          projectKey,
          ...(base!.record.origin.projectName ? { projectName: String(base!.record.origin.projectName) } : {}),
          appendOnly: true,
          turns: newTurns,
        },
        providerMeta: {
          provider,
          sessionId,
          allDeleted,
        },
      });
      writeSummary(ingestResult.id);
    } else {
      const relevantItems = ensureRelevant();
      const records = orderedConversation(relevantItems);
      const project = codingProjectContext(records.map(r => r.document!.coding!));
      const turns = buildTurns(records);
      const earliestRecorded = records.map(i => i.document?.recordedAt ?? i.observedAt).sort()[0];
      session.earliestRecordedAt = earliestRecorded;
      const parentSessionId = relevantItems.find(
        i => i.document?.coding?.parentSessionId && i.document.coding.parentSessionId !== i.document.coding.sessionId,
      )?.document?.coding?.parentSessionId;
      session.parentSessionId = parentSessionId;
      const title = project.projectName ?? sessionId;
      session.title = title;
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
        title,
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
      session.itemId = ingestResult.id;
      writeSummary(ingestResult.id);
    }

    memoryWork.inputs.receive({ sourceId: source.id, inputKey: nextCheckpoint });
    const draft = canAppend
      ? buildCodingAppendDraft(source, session.group, base!, session.newItems)
      : buildCodingMaterialDraft(source, session.group, ensureRelevant());
    const priorRevision = materials.revisionForWrite(draft.id);
    const published = materials.publish(draft, {
      expectedRevision: priorRevision,
      codingSnapshot: { checkpoint: nextCheckpoint, headCount: session.headCount, appendEpoch: session.appendEpoch },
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
  ensureCodingConversationSchema(db);
  const removed = db.prepare(
    "SELECT id,kind,source_id,external_id FROM items WHERE source_id=? AND modality='conversation' AND external_id LIKE 'coding-session:%'",
  ).all(sourceId) as Array<{ id: string; kind: string; source_id: string; external_id: string }>;
  if (removed.length) {
    if (!isV2ExternalContentFts(db)) {
      for (const item of removed) deleteItemFts(db, item.id, item.kind);
    }
    onCodingItemsDeleted(db, removed.map(r => ({ sourceId: r.source_id, externalId: r.external_id })));
  }
  db.prepare(
    "DELETE FROM items WHERE source_id=? AND modality='conversation' AND external_id LIKE 'coding-session:%'",
  ).run(sourceId);
  db.prepare('DELETE FROM coding_session_events WHERE source_id=?').run(sourceId);
  db.prepare('DELETE FROM coding_session_revisions WHERE source_id=?').run(sourceId);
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
            (store.db.prepare("SELECT count(*) AS n FROM material_state WHERE kind='material_head' AND content_text=? AND current=1").get(source.id) as { n?: number } | undefined)?.n ?? 0,
          ),
          indexedMaterials: Number(
            (store.db.prepare("SELECT count(*) AS n FROM material_state s JOIN material_state h ON h.id='mh:'||s.item_id AND h.kind='material_head' WHERE s.kind='material_searchable' AND h.content_text=? AND h.current=1").get(source.id) as { n?: number } | undefined)?.n ?? 0,
          ),
          memory: store.db
            .prepare(
              `SELECT CASE WHEN j.id IS NOT NULL THEN json_extract(j.json,'$.status') WHEN json_extract(w.metadata_json,'$.error') IN ('memory_job_superseded','shadowed_duplicate') THEN 'superseded' WHEN w.current=0 THEN 'not_requested' WHEN json_extract(w.metadata_json,'$.error') IS NOT NULL THEN 'blocked' ELSE 'waiting' END AS state,count(*) AS count FROM pipeline_work_queue w JOIN material_state h ON h.id='mh:'||w.item_id AND h.kind='material_head' LEFT JOIN memory_jobs j ON j.id=json_extract(w.metadata_json,'$.job_id') WHERE w.kind='material_memory_request' AND h.content_text=? AND h.current=1 GROUP BY state`,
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
