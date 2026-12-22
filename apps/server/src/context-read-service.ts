import type { DatabaseSync } from 'node:sqlite';
import type { EventTimeBasis, IngestModality, IngestOwnerRole, IngestParticipant } from '@mote/shared';
import { ftsQuote, isV2ExternalContentFts } from './unified-storage.js';
import { localDayUtcBounds, normalizeTimeZone } from './plugins/insight-dates.js';

export interface ContextItemView {
  readonly id: string;
  readonly modality: IngestModality;
  readonly sourceId: string;
  readonly sourceKind: string;
  readonly externalId: string;
  readonly revision: string;
  readonly canonicalItemId: string | null;
  readonly semanticFingerprint: string | null;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly observedAt: string;
  readonly modifiedAt: string | null;
  readonly occurredAt: string;
  readonly occurredEnd: string | null;
  readonly timeBasis: EventTimeBasis;
  readonly timeSource: string;
  readonly participants: readonly IngestParticipant[];
  readonly ownerRole: IngestOwnerRole;
  readonly title: string;
  readonly bodyText: string;
  /** Fused text: `body_text` plus all current derived outputs (`item_outputs`). */
  readonly contentText: string;
  readonly summary: string | null;
  readonly uri: string | null;
  readonly mime: string | null;
  readonly assetHash: string | null;
  readonly payload: Record<string, unknown>;
  readonly outputs?: readonly ContextItemOutputView[];
  readonly providerMeta: Record<string, unknown>;
  readonly privacyExcluded: boolean;
  readonly deletedAt: string | null;
}

export interface ContextItemOutputView {
  readonly id: string;
  readonly itemId: string;
  readonly kind: string;
  readonly revision: string;
  readonly contentText: string;
  readonly metadata: Record<string, unknown>;
  readonly current: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ContextEvidenceLinkView {
  readonly ownerType: string;
  readonly ownerId: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly role: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
}

export interface ContextQueryOptions {
  /** `'background'` enforces the global background-model authorization switch (fail-closed). */
  readonly mode?: 'interactive' | 'background';
  readonly modalities?: readonly IngestModality[];
  readonly sourceIds?: readonly string[];
  readonly sourceKinds?: readonly string[];
  readonly excludedSourceIds?: readonly string[];
  readonly after?: string;
  readonly before?: string;
  readonly includeShadowed?: boolean;
  readonly includeDeleted?: boolean;
  readonly includePrivacyExcluded?: boolean;
  readonly includeText?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ContextReadServiceOptions {
  readonly getExcludedSourceIds?: () => readonly string[];
  readonly isBackgroundAuthorized?: () => boolean;
}

function readAuthSetting(db: DatabaseSync): { state?: unknown; excludedSourceIds?: unknown } | undefined {
  for (const table of ['runtime_state']) {
    try {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      if (!exists) continue;
      const row = db.prepare(`SELECT value FROM ${table} WHERE key='background-model-authorization'`).get() as { value?: string } | undefined;
      if (!row?.value) continue;
      return JSON.parse(String(row.value)) as { state?: unknown; excludedSourceIds?: unknown };
    } catch { /* ignore */ }
  }
  return undefined;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

type RawItemRow = {
  id: string;
  modality: string;
  source_id: string;
  source_kind: string;
  external_id: string;
  revision: string;
  canonical_item_id: string | null;
  semantic_fingerprint: string | null;
  device_id: string | null;
  device_name: string | null;
  platform: string | null;
  observed_at: string | null;
  modified_at: string | null;
  occurred_at: string;
  occurred_end: string | null;
  time_basis: string | null;
  time_source: string | null;
  participants_json: string | null;
  owner_role: string | null;
  title: string;
  body_text: string;
  content_text: string | null;
  summary: string | null;
  uri: string | null;
  mime: string | null;
  asset_hash: string | null;
  payload_json: string | null;
  provider_meta_json: string | null;
  privacy_excluded: number | null;
  deleted_at: string | null;
};

function mapRow(row: RawItemRow, includeText: boolean): ContextItemView {
  const fused = includeText ? (row.content_text || row.body_text || '') : '';
  return {
    id: row.id,
    modality: (row.modality as IngestModality) || 'document',
    sourceId: row.source_id,
    sourceKind: row.source_kind || 'unknown',
    externalId: row.external_id,
    revision: row.revision,
    canonicalItemId: row.canonical_item_id,
    semanticFingerprint: row.semantic_fingerprint,
    deviceId: row.device_id ?? '',
    deviceName: row.device_name ?? '',
    platform: row.platform ?? 'other',
    observedAt: row.observed_at || row.occurred_at,
    modifiedAt: row.modified_at,
    occurredAt: row.occurred_at,
    occurredEnd: row.occurred_end,
    timeBasis: (row.time_basis as EventTimeBasis) || 'unknown',
    timeSource: row.time_source || 'legacy',
    participants: parseJson<IngestParticipant[]>(row.participants_json, []),
    ownerRole: (row.owner_role as IngestOwnerRole) || 'unknown',
    title: row.title,
    bodyText: includeText ? row.body_text : '',
    contentText: fused,
    summary: row.summary,
    uri: row.uri,
    mime: row.mime,
    assetHash: row.asset_hash,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    providerMeta: parseJson<Record<string, unknown>>(row.provider_meta_json, {}),
    privacyExcluded: Boolean(row.privacy_excluded),
    deletedAt: row.deleted_at,
  };
}

const ITEM_COLUMNS = `
  i.id,i.modality,i.source_id,i.source_kind,i.external_id,i.revision,
  i.canonical_item_id,i.semantic_fingerprint,i.device_id,i.device_name,i.platform,
  i.observed_at,i.modified_at,i.occurred_at,i.occurred_end,i.time_basis,i.time_source,
  i.participants_json,i.owner_role,i.title,i.body_text,i.content_text,i.summary,
  i.uri,i.mime,i.asset_hash,i.payload_json,i.provider_meta_json,i.privacy_excluded,i.deleted_at
`;

const ITEM_COLUMNS_NO_TEXT = `
  i.id,i.modality,i.source_id,i.source_kind,i.external_id,i.revision,
  i.canonical_item_id,i.semantic_fingerprint,i.device_id,i.device_name,i.platform,
  i.observed_at,i.modified_at,i.occurred_at,i.occurred_end,i.time_basis,i.time_source,
  i.participants_json,i.owner_role,i.title,'' AS body_text,'' AS content_text,i.summary,
  i.uri,i.mime,i.asset_hash,i.payload_json,i.provider_meta_json,i.privacy_excluded,i.deleted_at
`;

/** Single read facade for normalized items, derived outputs, full-text search,
 * and cross-source provenance. Centrally enforces background authorization,
 * `excludedSourceIds`, `deleted_at IS NULL`, `privacy_excluded = 0`, and
 * `canonical_item_id` collapsing. */
export class ContextReadService {
  private readonly externalFts: boolean;

  constructor(
    private readonly db: DatabaseSync,
    private readonly options: ContextReadServiceOptions = {},
  ) {
    this.externalFts = isV2ExternalContentFts(db);
  }

  private attachStructuredFacts(items: ContextItemView[]): ContextItemView[] {
    const byItem = this.getStructuredFactOutputs(items.map(item => item.id));
    return items.map(item => byItem.has(item.id) ? {...item, outputs:byItem.get(item.id)} : item);
  }

  /** Batch the current outputs for already scoped items, including capture
   * queries that have read the item payload in their own indexed scan. */
  getStructuredFactOutputs(itemIds: readonly string[]): Map<string, ContextItemOutputView[]> {
    const byItem = new Map<string, ContextItemOutputView[]>();
    if (!itemIds.length || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_outputs'").get()) return byItem;
    for (let offset = 0; offset < itemIds.length; offset += 400) {
      const ids = itemIds.slice(offset, offset + 400);
      const rows = this.db.prepare(
        "SELECT id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='structured_fact' AND current=1 ORDER BY item_id,created_at ASC",
      ).all(JSON.stringify(ids)) as Array<{id:string;item_id:string;kind:string;revision:string;content_text:string;metadata_json:string;current:number;created_at:string;updated_at:string}>;
      for (const row of rows) {
        const output: ContextItemOutputView = {id:row.id,itemId:row.item_id,kind:row.kind,revision:row.revision,contentText:row.content_text,metadata:parseJson<Record<string,unknown>>(row.metadata_json,{}),current:Boolean(row.current),createdAt:row.created_at,updatedAt:row.updated_at};
        const list = byItem.get(row.item_id) ?? [];
        list.push(output);
        byItem.set(row.item_id, list);
      }
    }
    return byItem;
  }

  isBackgroundAuthorized(): boolean {
    if (this.options.isBackgroundAuthorized) return this.options.isBackgroundAuthorized();
    const setting = readAuthSetting(this.db);
    if (!setting) return true;
    return setting.state === 'on';
  }

  excludedSourceIds(extra?: readonly string[]): Set<string> {
    const out = new Set<string>();
    const fromCallback = this.options.getExcludedSourceIds?.();
    if (fromCallback) {
      for (const id of fromCallback) if (id) out.add(id);
    } else {
      const setting = readAuthSetting(this.db);
      if (Array.isArray(setting?.excludedSourceIds)) {
        for (const id of setting.excludedSourceIds) if (typeof id === 'string' && id) out.add(id);
      }
    }
    try {
      const rows = this.db.prepare('SELECT id FROM sources WHERE excluded=1').all() as Array<{ id: string }>;
      for (const r of rows) out.add(r.id);
    } catch { /* ignore if sources absent */ }
    if (extra) for (const id of extra) if (id) out.add(id);
    return out;
  }

  isExcluded(sourceId: string, deviceId: string | null, excluded: ReadonlySet<string>): boolean {
    if (!excluded.size) return false;
    if (excluded.has(sourceId)) return true;
    if (deviceId && excluded.has(`device:${deviceId}`)) return true;
    return false;
  }

  getById(id: string, options: Pick<ContextQueryOptions, 'mode' | 'includeDeleted' | 'includePrivacyExcluded' | 'excludedSourceIds'> = {}): ContextItemView | undefined {
    if (options.mode === 'background' && !this.isBackgroundAuthorized()) return undefined;
    const row = this.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items i WHERE i.id=?`).get(id) as RawItemRow | undefined;
    if (!row) return undefined;
    if (!options.includeDeleted && row.deleted_at !== null) return undefined;
    if (!options.includePrivacyExcluded && row.privacy_excluded) return undefined;
    if (this.isExcluded(row.source_id, row.device_id, this.excludedSourceIds(options.excludedSourceIds))) return undefined;
    return this.attachStructuredFacts([mapRow(row, true)])[0];
  }

  query(options: ContextQueryOptions = {}): ContextItemView[] {
    if (options.mode === 'background' && !this.isBackgroundAuthorized()) return [];
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!options.includeDeleted) clauses.push('i.deleted_at IS NULL');
    if (!options.includePrivacyExcluded) clauses.push('COALESCE(i.privacy_excluded,0)=0');
    if (!options.includeShadowed) clauses.push('i.canonical_item_id IS NULL');
    if (options.modalities?.length) {
      clauses.push(`i.modality IN (${options.modalities.map(() => '?').join(',')})`);
      params.push(...options.modalities);
    }
    if (options.sourceIds?.length) {
      clauses.push(`i.source_id IN (${options.sourceIds.map(() => '?').join(',')})`);
      params.push(...options.sourceIds);
    }
    if (options.sourceKinds?.length) {
      clauses.push(`i.source_kind IN (${options.sourceKinds.map(() => '?').join(',')})`);
      params.push(...options.sourceKinds);
    }
    if (options.after) {
      clauses.push('i.occurred_at>=?');
      params.push(options.after);
    }
    if (options.before) {
      clauses.push('i.occurred_at<?');
      params.push(options.before);
    }

    const excluded = this.excludedSourceIds(options.excludedSourceIds);
    const excludedList = [...excluded];
    if (excludedList.length > 0 && excludedList.length <= 500) {
      const marks = excludedList.map(() => '?').join(',');
      clauses.push(`i.source_id NOT IN (${marks})`);
      params.push(...excludedList);
      clauses.push(`('device:' || COALESCE(i.device_id,'')) NOT IN (${marks})`);
      params.push(...excludedList);
    }

    const includeText = options.includeText !== false;
    const limit = Math.max(1, Math.min(options.limit ?? 200, 10_000));
    const offset = Math.max(0, options.offset ?? 0);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT ${includeText ? ITEM_COLUMNS : ITEM_COLUMNS_NO_TEXT} FROM items i ${where} ORDER BY i.occurred_at DESC, i.id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as RawItemRow[];

    const filtered = excludedList.length > 500 ? rows.filter(r => !this.isExcluded(r.source_id, r.device_id, excluded)) : rows;
    return this.attachStructuredFacts(filtered.map(r => mapRow(r, includeText)));
  }

  queryDay(date: string, timeZone?: string, options: Omit<ContextQueryOptions, 'after' | 'before'> = {}): ContextItemView[] {
    const tz = normalizeTimeZone(timeZone);
    const { after, before } = localDayUtcBounds(date, date, tz);
    return this.query({ ...options, after, before });
  }

  searchFts(query: string, options: Omit<ContextQueryOptions, 'includeText'> = {}): ContextItemView[] {
    if (options.mode === 'background' && !this.isBackgroundAuthorized()) return [];
    const trimmed = query.trim();
    if (!trimmed) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 50, 2000));
    const excluded = this.excludedSourceIds(options.excludedSourceIds);

    let rows: RawItemRow[];
    if (trimmed.length >= 3) {
      const matchExpr = ftsQuote(trimmed);
      if (this.externalFts) {
        rows = this.db.prepare(`
          SELECT ${ITEM_COLUMNS}
          FROM items_fts f
          JOIN items i ON i.rowid=f.rowid
          WHERE items_fts MATCH ?
          ORDER BY bm25(items_fts) ASC, i.occurred_at DESC
          LIMIT ?
        `).all(matchExpr, limit * 4) as RawItemRow[];
      } else {
        rows = this.db.prepare(`
          SELECT ${ITEM_COLUMNS}
          FROM items_fts f
          JOIN items i ON i.id=f.item_id
          WHERE items_fts MATCH ?
          ORDER BY i.occurred_at DESC
          LIMIT ?
        `).all(matchExpr, limit * 4) as RawItemRow[];
      }
    } else {
      const like = `%${trimmed}%`;
      rows = this.db.prepare(`
        SELECT ${ITEM_COLUMNS}
        FROM items i
        WHERE i.title LIKE ? OR i.content_text LIKE ? OR i.body_text LIKE ?
        ORDER BY i.occurred_at DESC
        LIMIT ?
      `).all(like, like, like, limit * 4) as RawItemRow[];
    }

    const out: ContextItemView[] = [];
    for (const r of rows) {
      if (!options.includeDeleted && r.deleted_at !== null) continue;
      if (!options.includePrivacyExcluded && r.privacy_excluded) continue;
      if (!options.includeShadowed && r.canonical_item_id !== null) continue;
      if (options.modalities?.length && !options.modalities.includes(r.modality as IngestModality)) continue;
      if (options.sourceIds?.length && !options.sourceIds.includes(r.source_id)) continue;
      if (options.sourceKinds?.length && !options.sourceKinds.includes(r.source_kind)) continue;
      if (options.after && r.occurred_at < options.after) continue;
      if (options.before && r.occurred_at >= options.before) continue;
      if (this.isExcluded(r.source_id, r.device_id, excluded)) continue;
      out.push(mapRow(r, true));
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Return the canonical item plus all active shadowed sibling copies across
   * other sources so Library UI can display "from N sources" provenance. */
  listProvenance(itemId: string): ContextItemView[] {
    const target = this.db.prepare(`SELECT ${ITEM_COLUMNS} FROM items i WHERE i.id=? AND i.deleted_at IS NULL`).get(itemId) as RawItemRow | undefined;
    if (!target) return [];
    const rootId = target.canonical_item_id ?? target.id;
    const rows = this.db.prepare(
      `SELECT ${ITEM_COLUMNS} FROM items i WHERE (i.id=? OR i.canonical_item_id=?) AND i.deleted_at IS NULL ORDER BY CASE WHEN i.canonical_item_id IS NULL THEN 0 ELSE 1 END, i.observed_at ASC`,
    ).all(rootId, rootId) as RawItemRow[];
    return rows.map(r => mapRow(r, true));
  }

  getOutputs(itemId: string, options: { currentOnly?: boolean; kind?: string } = {}): ContextItemOutputView[] {
    const clauses = ['item_id=?'];
    const params: Array<string | number> = [itemId];
    if (options.currentOnly !== false) clauses.push('current=1');
    if (options.kind) { clauses.push('kind=?'); params.push(options.kind); }
    const rows = this.db.prepare(
      `SELECT id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at FROM item_outputs WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC`,
    ).all(...params) as Array<{
      id: string; item_id: string; kind: string; revision: string; content_text: string;
      metadata_json: string; current: number; created_at: string; updated_at: string;
    }>;
    return rows.map(r => ({
      id: r.id,
      itemId: r.item_id,
      kind: r.kind,
      revision: r.revision,
      contentText: r.content_text,
      metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
      current: Boolean(r.current),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  queryEvidenceLinks(filter: { ownerType?: string; ownerId?: string; targetType?: string; targetId?: string; role?: string }): ContextEvidenceLinkView[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.ownerType) { clauses.push('owner_type=?'); params.push(filter.ownerType); }
    if (filter.ownerId) { clauses.push('owner_id=?'); params.push(filter.ownerId); }
    if (filter.targetType) { clauses.push('target_type=?'); params.push(filter.targetType); }
    if (filter.targetId) { clauses.push('target_id=?'); params.push(filter.targetId); }
    if (filter.role) { clauses.push('role=?'); params.push(filter.role); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT owner_type,owner_id,target_type,target_id,role,metadata_json,created_at FROM evidence_links ${where} ORDER BY created_at ASC`,
    ).all(...params) as Array<{
      owner_type: string; owner_id: string; target_type: string; target_id: string;
      role: string; metadata_json: string; created_at: string;
    }>;
    return rows.map(r => ({
      ownerType: r.owner_type,
      ownerId: r.owner_id,
      targetType: r.target_type,
      targetId: r.target_id,
      role: r.role,
      metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
      createdAt: r.created_at,
    }));
  }
}
