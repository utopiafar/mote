import type { DatabaseSync } from 'node:sqlite';

export interface AssistantCardSummary {
  id: string;
  kind: string;
  state: 'open' | 'resolved';
  title: string;
  excerpt: string;
  createdAt: string;
  resolvedAt: string | null;
}

interface EvidenceBody {
  evidence?: Array<{ id?: string; sourceId?: string; deviceId?: string }>;
  evidenceIds?: string[];
  sourceContextDependencies?: Array<{ sourceId: string }>;
}

export function touchesExcluded(body: EvidenceBody, excluded: ReadonlySet<string>): boolean {
  return Boolean(body.sourceContextDependencies?.some(pin => excluded.has(pin.sourceId)) ||
    body.evidence?.some(item => (item.sourceId && excluded.has(item.sourceId)) ||
      (item.deviceId && excluded.has(`device:${item.deviceId}`))));
}

/** Resolve dependencies on items and memories in one statement, then verify source pins in bulk.
 * Card links are versioned. Retired versions must neither disclose nor veto a new one. */
export function hiddenDependencies(
  db: DatabaseSync,
  owners: Array<{ id: string; version?: string; body: EvidenceBody }>,
  excluded: ReadonlySet<string>,
  visibleClauses: string[],
): Set<string> {
  const hidden = new Set<string>();
  if (!owners.length) return hidden;
  const roots = owners.map(({ id, version, body }) => ({
    id, version, refs: [...(body.evidenceIds ?? []), ...(body.evidence ?? []).flatMap(e => e.id ? [e.id] : [])],
    sources: body.sourceContextDependencies?.map(pin => pin.sourceId) ?? [],
  }));
  const rows = db.prepare(`
    WITH RECURSIVE roots AS (
      SELECT value->>'id' AS id, value->>'version' AS version, value->'refs' AS refs, value->'sources' AS sources
      FROM json_each(?)
    ), deps(owner, type, target) AS (
      SELECT r.id, 'item', j.value FROM roots r, json_each(r.refs) j
      UNION
      SELECT r.id, 'source', j.value FROM roots r, json_each(r.sources) j
      UNION
      SELECT r.id, e.target_type, e.target_id FROM roots r
      JOIN evidence_links e ON e.owner_id=r.id AND (
        (r.version IS NULL AND e.owner_type='memory') OR
        (r.version IS NOT NULL AND e.owner_type='assistant_card'
          AND e.role IN ('evidence:'||r.version,'context:'||r.version,'evidence','context'))
      )
      UNION
      SELECT d.owner, e.target_type, e.target_id FROM deps d
      JOIN evidence_links e ON e.owner_type='memory' AND e.owner_id=d.target
      WHERE d.type IN ('item','memory')
      UNION
      SELECT d.owner, 'item', j.value FROM deps d JOIN memories m ON m.id=d.target
      JOIN json_each(CASE WHEN json_valid(m.json) THEN m.json END, '$.evidenceIds') j
      WHERE d.type IN ('item','memory') AND j.type='text'
      UNION
      SELECT d.owner, 'item', j.value->>'id' FROM deps d JOIN memories m ON m.id=d.target
      JOIN json_each(CASE WHEN json_valid(m.json) THEN m.json END, '$.evidence') j
      WHERE d.type IN ('item','memory') AND j.type='object' AND j.value->>'id' IS NOT NULL
    )
    SELECT d.owner, d.target, d.type, items.source_id, items.device_id, items.provenance_source_id,
      CASE WHEN items.id IS NOT NULL AND ${visibleClauses.join(' AND ')} THEN 1 ELSE 0 END AS visible,
      m.json AS memory
    FROM deps d
    LEFT JOIN items ON items.id=d.target
    LEFT JOIN memories m ON m.id=d.target
  `).all(JSON.stringify(roots)) as Array<{
    owner: string; target: string; type: string; source_id: string; device_id: string;
    provenance_source_id: string; visible: number; memory: string | null;
  }>;
  const pins = rows.filter(row => row.type === 'source').map(row => row.target);
  const allowed = new Set<string>();
  if (pins.length && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sources'").get()) {
    const sources = db.prepare(`SELECT id FROM sources WHERE id IN (SELECT value FROM json_each(?))
      AND enabled=1 AND excluded=0 AND json_valid(config_json) AND json_extract(config_json,'$.enabled') IS NOT 0`)
      .all(JSON.stringify(pins));
    for (const source of sources) allowed.add(String(source.id));
  }
  for (const row of rows) {
    if (row.type === 'source') {
      if (excluded.has(row.target) || !allowed.has(row.target)) hidden.add(row.owner);
    } else if (row.memory) {
      try {
        const memory = JSON.parse(row.memory);
        if (memory.status !== 'published' || memory.supersededBy || touchesExcluded(memory, excluded)) hidden.add(row.owner);
      } catch { hidden.add(row.owner); }
    } else if (!row.visible || excluded.has(row.source_id) || excluded.has(row.provenance_source_id) ||
        excluded.has(`device:${row.device_id}`)) {
      hidden.add(row.owner);
    }
  }
  return hidden;
}

export function readAssistantCards(
  db: DatabaseSync,
  { after, before }: { after: string; before: string },
  excluded: ReadonlySet<string>,
  visibleClauses: string[],
): AssistantCardSummary[] {
  // Head state can be resolved without publishing another version. Prefer the
  // resolved publication timestamp so a later read receipt does not move it.
  const rows = db.prepare(`
    WITH current AS (
      SELECT c.id, c.kind, c.state, c.created_at AS createdAt, c.current_version AS version,
        CASE WHEN c.state='resolved' THEN CASE WHEN v.state='resolved' THEN v.created_at ELSE c.updated_at END END AS resolvedAt,
        v.private_json AS json
      FROM assistant_cards c JOIN assistant_card_versions v ON v.card_id=c.id AND v.version=c.current_version
      WHERE c.state IN ('open','resolved') AND v.private_json IS NOT NULL AND v.stale=0
    )
    SELECT * FROM current WHERE (createdAt>=? AND createdAt<?) OR (resolvedAt>=? AND resolvedAt<?)
    ORDER BY createdAt,id
  `).all(after, before, after, before) as Array<Omit<AssistantCardSummary, 'title' | 'excerpt'> & { version: string; json: string }>;
  const candidates = rows.flatMap(({ json, version, ...card }) => {
    try {
      const body = JSON.parse(json);
      if (typeof body.title !== 'string' || !body.title.trim() || touchesExcluded(body, excluded)) return [];
      const text = body.gist || body.body || '';
      return [{ id: card.id, version, body, card: {
        ...card, title: body.title.slice(0, 160), excerpt: typeof text === 'string' ? text.slice(0, 400) : '',
      } }];
    } catch { return []; }
  });
  const hidden = hiddenDependencies(db, candidates, excluded, visibleClauses);
  return candidates.flatMap(({ card }) => hidden.has(card.id) ? [] : [card]);
}
