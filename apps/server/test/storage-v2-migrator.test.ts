import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { FileStore } from '../src/files.js';
import { SourceStore } from '../src/sources.js';
import { installV2CoreOverlay } from '../src/unified-storage.js';
import { installHotwordSchema } from '../src/hotwords.js';
import { PluginStorageEngine } from '../src/plugins/plugin-storage.js';
import { detectSchemaVersion, migrateVaultV1ToV2 } from '../src/storage-v2-migrator.js';
import { ContextReadService } from '../src/context-read-service.js';
import { FactStreamReader } from '../src/fact-stream.js';
import { createMoteContextPort } from '../src/plugins/plugin-context-service.js';

function makeDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mote-v2-migrator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('T4-2a migrateVaultV1ToV2 migrates a rich synthetic v1 vault cleanly, enforces limits, supports ContextReadService & MoteContextService, and is idempotent', async t => {
  const dir = makeDir(t);
  const store = new Store(dir);
  const sources = new SourceStore(store);
  new FileStore(store, sources);
  installV2CoreOverlay(store.db);
  installHotwordSchema(store);
  const pluginStore = new PluginStorageEngine(store.db);

  // Register sources
  const srcLocal = { id: 'local-calls', name: 'Android Calls', kind: 'local-files', deviceId: 'pixel', platform: 'android', enabled: true };
  const srcUpload = { id: 'manual-upload', name: 'ZIP Upload', kind: 'upload', deviceId: 'import', platform: 'import', enabled: true };
  const srcLark = { id: 'lark-docs', name: 'Feishu Docs', kind: 'lark', deviceId: 'cloud', platform: 'import', enabled: true };
  const srcExcluded = { id: 'private-diary', name: 'Private Diary', kind: 'custom', deviceId: 'mac', platform: 'macos', enabled: true };
  for (const s of [srcLocal, srcUpload, srcLark, srcExcluded]) {
    store.db.prepare('INSERT INTO sources(id,kind,name,device_id,platform,enabled,excluded,config_json,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)').run(s.id, s.kind, s.name, s.deviceId, s.platform, s.enabled ? 1 : 0, JSON.stringify(s), '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
  }
  store.db
    .prepare("INSERT OR REPLACE INTO runtime_state(key,value) VALUES('background-model-authorization',?)")
    .run(JSON.stringify({ state: 'on', excludedSourceIds: ['private-diary'] }));
  store.db
    .prepare("INSERT OR REPLACE INTO runtime_state(key,value) VALUES('sync-cursor-v1','cursor-42')")
    .run();

  const audioHash = '1'.repeat(64);
  const pdfHash = '2'.repeat(64);
  store.db.prepare("INSERT INTO assets(hash,bytes,parts,format,mime,created_at) VALUES(?,1024,1,'chunks','audio/mp4','2026-10-01T00:00:00Z')").run(audioHash);
  store.db.prepare("INSERT INTO assets(hash,bytes,parts,format,mime,created_at) VALUES(?,2048,1,'chunks','application/pdf','2026-10-01T00:00:00Z')").run(pdfHash);

  // Duplicate call recordings: upload ingested FIRST, local-files SECOND -> local-files must become canonical!
  const idUploadCall = randomUUID();
  const idLocalCall = randomUUID();
  const idPdf = randomUUID();
  const idUndated = randomUUID();
  const idModifiedAt = randomUUID();
  const idLark = randomUUID();
  const idExcluded = randomUUID();
  const idSuperseded = randomUUID();

  const insertCapture = (id: string, body: Record<string, unknown>, hash?: string | null) => {
    store.db
      .prepare("INSERT INTO captures(id,device_id,captured_at,received_at,json,fingerprint,blob_hash,mime,index_status) VALUES(?,?,?,?,?,?,?,?,'ready')")
      .run(id, String(body.deviceId), String(body.capturedAt), String(body.capturedAt), JSON.stringify({ id, receivedAt: body.capturedAt, durationMs: 0, appId: 'mote.test', ...body }), `fp-${id}`, hash ?? null, (body.provenance as { mimeType?: string } | undefined)?.mimeType ?? null);
  };

  insertCapture(idUploadCall, {
    deviceId: 'import', platform: 'import', source: 'file', capturedAt: '2026-10-10T12:00:00.000Z',
    windowTitle: 'call_backup.m4a', ocrText: '',
    provenance: { sourceId: 'manual-upload', externalId: 'call_backup.m4a', revision: '1', mimeType: 'audio/mp4' },
  }, audioHash);
  store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_version','1',?,?,1,'2026-10-10T12:00:00.000Z','2026-10-10T12:00:00.000Z')").run('fv:' + idUploadCall, idUploadCall, audioHash, JSON.stringify({ source_id: 'manual-upload', external_id: 'call_backup.m4a', revision: '1', manifest: {}, object_hash: audioHash }));

  insertCapture(idLocalCall, {
    deviceId: 'pixel', platform: 'android', source: 'file', capturedAt: '2026-10-10T12:05:00.000Z',
    windowTitle: '20261010_090000_Bob.m4a', ocrText: '',
    provenance: { sourceId: 'local-calls', externalId: '20261010_090000_Bob.m4a', revision: '1', mimeType: 'audio/mp4' },
  }, audioHash);
  store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_version','1',?,?,1,'2026-10-10T12:05:00.000Z','2026-10-10T12:05:00.000Z')").run('fv:' + idLocalCall, idLocalCall, audioHash, JSON.stringify({ source_id: 'local-calls', external_id: '20261010_090000_Bob.m4a', revision: '1', manifest: {}, object_hash: audioHash }));

  // PDF with empty ocrText and extracted file_artifacts + file_chunks
  insertCapture(idPdf, {
    deviceId: 'mac', platform: 'macos', source: 'file', capturedAt: '2026-10-11T09:00:00.000Z',
    windowTitle: 'invoice.pdf', ocrText: '',
    provenance: { sourceId: 'local-calls', externalId: 'invoice.pdf', revision: '1', mimeType: 'application/pdf' },
  }, pdfHash);
  store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_version','1',?,?,1,'2026-10-11T09:00:00.000Z','2026-10-11T09:00:00.000Z')").run('fv:' + idPdf, idPdf, pdfHash, JSON.stringify({ source_id: 'local-calls', external_id: 'invoice.pdf', revision: '1', manifest: {}, object_hash: pdfHash }));
  store.db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES('fa-pdf',?,'file_artifact','text','1',?,1,'2026-10-11T09:01:00Z','2026-10-11T09:01:00Z')").run(idPdf, JSON.stringify({ text: 'BlueBottle Coffee total 128.50 RMB' }));
  store.db.prepare("INSERT INTO item_chunks(id,item_id,seq,text,metadata_json,created_at) VALUES('fc-1',?,0,'BlueBottle Coffee total 128.50 RMB',?,'2026-10-11T09:01:00Z')").run(idPdf, JSON.stringify({ artifact_id: 'fa-pdf' }));

  // Undated file & file with modifiedAt >= 60s earlier
  insertCapture(idUndated, {
    deviceId: 'mac', platform: 'macos', source: 'file', capturedAt: '2026-10-11T10:00:00.000Z',
    windowTitle: 'notes.txt', ocrText: 'plain undated note',
    provenance: { sourceId: 'local-calls', externalId: 'notes.txt', revision: '1' },
  });
  insertCapture(idModifiedAt, {
    deviceId: 'mac', platform: 'macos', source: 'file', capturedAt: '2026-10-11T10:00:00.000Z',
    windowTitle: 'report.md', ocrText: 'old report',
    provenance: { sourceId: 'local-calls', externalId: 'report.md', revision: '1', modifiedAt: '2026-09-01T08:30:00.000Z' },
  });

  // Feishu doc with a superseded earlier revision
  insertCapture(idSuperseded, {
    deviceId: 'cloud', platform: 'import', source: 'message', capturedAt: '2026-10-12T08:00:00.000Z',
    windowTitle: 'Architecture Doc', ocrText: 'old draft',
    provenance: { sourceId: 'lark-docs', externalId: 'doc-1', revision: '1' },
  });
  insertCapture(idLark, {
    deviceId: 'cloud', platform: 'import', source: 'message', capturedAt: '2026-10-12T09:00:00.000Z',
    windowTitle: 'Architecture Doc', ocrText: '统一架构设计最终定稿',
    provenance: { sourceId: 'lark-docs', externalId: 'doc-1', revision: '2' },
  });
  store.db.prepare(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,'lark-docs','source_version','doc-1',?,'{"revision":"1","hash":"h1"}',1,'2026-10-12T08:00:00.000Z','2026-10-12T08:00:00.000Z')`).run('sv:' + JSON.stringify(['lark-docs', 'doc-1', '1']), idSuperseded);
  store.db.prepare(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,'lark-docs','source_version','doc-1',?,'{"revision":"2","hash":"h2"}',1,'2026-10-12T09:00:00.000Z','2026-10-12T09:00:00.000Z')`).run('sv:' + JSON.stringify(['lark-docs', 'doc-1', '2']), idLark);
  store.db.prepare(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,'lark-docs','source_head','doc-1',?,'{}',1,'2026-10-12T09:00:00.000Z','2026-10-12T09:00:00.000Z')`).run('sh:' + JSON.stringify(['lark-docs', 'doc-1']), idLark);

  // Excluded source item
  insertCapture(idExcluded, {
    deviceId: 'mac', platform: 'macos', source: 'note', capturedAt: '2026-10-12T10:00:00.000Z',
    windowTitle: 'Secret', ocrText: 'TOP_SECRET_EXCLUDED',
    provenance: { sourceId: 'private-diary', externalId: 'd-1', revision: '1' },
  });

  // Coding conversation item in v1 `items`
  store.db.prepare("INSERT INTO items(id,kind,modality,source_id,source_kind,external_id,revision,title,body_text,content_text,occurred_at,created_at,updated_at) VALUES('coding-item-1','coding-agent','conversation','coding','coding-agent','coding-session:codex:proj:s1','rev1','proj','owner: ship it','owner: ship it','2026-10-12T11:00:00Z','2026-10-12T11:00:00Z','2026-10-12T11:00:00Z')").run();

  // Forbidden non-output dirty flags & queue rows in `pipeline_work_queue` (must be skipped!)
  store.db.prepare("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES('dirty-1',?,'ctx_dirty','1','','{}',1,'2026-10-12T00:00:00Z','2026-10-12T00:00:00Z')").run(idLark);
  store.db.prepare("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES('spw-1',?,'source_pipeline_work','pending','','{}',1,'2026-10-12T00:00:00Z','2026-10-12T00:00:00Z')").run(idLark);

  // Memories + dependencies
  const memJson = JSON.stringify({
    status: 'published', domain: 'personal', kind: 'preference', title: 'Coffee',
    statement: 'Likes BlueBottle coffee', eventTime: { start: '2026-10-11T09:00:00Z' },
  });
  store.db.prepare("INSERT INTO memories(id,created_at,json,sort_at,event_start,event_time_basis) VALUES('mem-1','2026-10-11T09:05:00Z',?,?,'2026-10-11T09:00:00Z','occurred')").run(memJson, Date.parse('2026-10-11T09:00:00Z'));
  store.db.prepare("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory','mem-1','item',?,'evidence','{}','2026-10-11T09:05:00Z')").run(idPdf);

  // Excluded memory
  const memExclJson = JSON.stringify({
    status: 'published', domain: 'personal', kind: 'fact', title: 'Secret mem',
    statement: 'Never show', eventTime: { start: '2026-10-12T10:00:00Z' },
  });
  store.db.prepare("INSERT INTO memories(id,created_at,json,sort_at,event_start,event_time_basis) VALUES('mem-excl','2026-10-12T10:05:00Z',?,?,'2026-10-12T10:00:00Z','occurred')").run(memExclJson, Date.parse('2026-10-12T10:00:00Z'));
  store.db.prepare("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory','mem-excl','item',?,'evidence','{}','2026-10-12T10:05:00Z')").run(idExcluded);

  // Conversations, cards, commitments, hotwords, plugin_kv
  store.db.prepare("INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES('conv-1','Chat','2026-10-12T00:00:00Z','2026-10-12T00:00:00Z','{}')").run();
  store.db.prepare("INSERT INTO assistant_cards(id,cursor_key,kind,revision,current_version,state,created_at,updated_at) VALUES('card-1','k1','idea',1,'v1','open','2026-10-12T00:00:00Z','2026-10-12T00:00:00Z')").run();
  store.db.prepare("INSERT INTO assistant_commitments(id,cursor_key,revision,created_at,updated_at) VALUES('com-1','c1',1,'2026-10-12T00:00:00Z','2026-10-12T00:00:00Z')").run();
  store.db.prepare("INSERT INTO hotword_entries(id,term,normalized_term,phonetic_key,source,created_at,updated_at) VALUES('hw-1','Cordis','cordis','kds','manual','2026-10-12T00:00:00Z','2026-10-12T00:00:00Z')").run();
  store.db.prepare("INSERT INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES('考迪斯','hw-1','kds','manual','2026-10-12T00:00:00Z')").run();
  await pluginStore.scope('mote.spending-ledger').set('lastRun', { count: 3 });

  assert.equal(detectSchemaVersion(store.db), 1);
  store.close();

  // Dry run does not modify DB or create backup
  const dry = await migrateVaultV1ToV2(dir, { dryRun: true });
  assert.equal(dry.status, 'dry_run');
  assert.equal(existsSync(join(dir, 'mote.sqlite.pre-v2.bak')), false);
  assert.ok(dry.tableCount <= 40);
  assert.equal(dry.triggerCount, 3);

  // Real migration
  const report = await migrateVaultV1ToV2(dir);
  assert.equal(report.status, 'migrated');
  assert.ok(report.backupPath && existsSync(report.backupPath));
  assert.equal(statSync(report.backupPath!).mode & 0o777, 0o600);
  assert.ok(report.backupSha256 && report.backupSha256.length === 64);
  assert.ok(report.tableCount <= 40, `expected <=40 tables, got ${report.tableCount}`);
  assert.equal(report.triggerCount, 3, 'only 3 FTS5 triggers should remain');
  assert.equal(report.counts.assets, 2);
  assert.equal(report.counts.skippedSupersededCaptures, 1);
  assert.equal(report.counts.migratedConversationsFromItems, 1);
  assert.equal(report.counts.items, 8); // 7 current captures + 1 coding conversation
  assert.equal(report.counts.memories, 2);
  assert.equal(report.counts.conversations, 1);
  assert.equal(report.counts.assistantCards, 1);
  assert.equal(report.counts.assistantCommitments, 1);
  assert.equal(report.counts.pluginKv, 1);
  assert.equal(report.counts.hotwordEntries, 1);
  assert.equal(report.counts.hotwordAliases, 1);
  assert.equal(report.counts.itemOutputs, 1);
  assert.ok(report.counts.skippedNonOutputArtifacts >= 2);
  assert.equal(report.counts.itemChunks, 1);
  assert.equal(report.counts.evidenceLinks, 2);

  // Verify pristine v2 DB schema and contents
  const v2 = new DatabaseSync(join(dir, 'mote.sqlite'));
  t.after(() => { if (v2.isOpen) v2.close(); });
  assert.equal(detectSchemaVersion(v2), 2);
  for (const retired of ['captures', 'file_versions', 'file_artifacts', 'file_chunks', 'item_artifacts', 'memory_dependencies', 'settings']) {
    assert.equal(v2.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(retired), undefined, `legacy table ${retired} must be gone`);
  }

  // Duplicate call recording folded: upload points to local-files
  const uploadRow = v2.prepare('SELECT canonical_item_id FROM items WHERE id=?').get(idUploadCall) as { canonical_item_id: string | null };
  const localRow = v2.prepare('SELECT canonical_item_id FROM items WHERE id=?').get(idLocalCall) as { canonical_item_id: string | null };
  assert.equal(localRow.canonical_item_id, null);
  assert.equal(uploadRow.canonical_item_id, idLocalCall);

  // modifiedAt inferred time basis
  const modRow = v2.prepare('SELECT occurred_at, time_basis, time_source FROM items WHERE id=?').get(idModifiedAt) as { occurred_at: string; time_basis: string; time_source: string };
  assert.equal(modRow.occurred_at, '2026-09-01T08:30:00.000Z');
  assert.equal(modRow.time_basis, 'inferred');
  assert.equal(modRow.time_source, 'file.modifiedAt');

  // ContextReadService search & exclusion & provenance
  const reader = new ContextReadService(v2);
  const coffeeHits = reader.searchFts('BlueBottle');
  assert.equal(coffeeHits.length, 1);
  assert.equal(coffeeHits[0]!.id, idPdf);
  assert.equal(reader.searchFts('统一架构设计').length, 1);
  assert.equal(reader.searchFts('TOP_SECRET_EXCLUDED').length, 0, 'excluded source must be hidden');
  assert.equal(reader.listProvenance(idLocalCall).length, 2, 'both call recording sources remain traceable');

  // FactStreamReader & MoteContextService work directly on pristine v2 DB (no `captures` table!)
  const facts = new FactStreamReader({ db: v2 as unknown as Store['db'], currentEvidenceIds: () => new Set(), evidence: () => [] });
  const port = createMoteContextPort({ db: v2, facts });
  const fileFacts = await port.queryFacts({ sources: ['file'] });
  assert.equal(fileFacts.length, 4, 'duplicate call collapsed: local-call + pdf + undated + modifiedAt');
  const pdfFact = fileFacts.find(f => f.id === idPdf)!;
  assert.match(pdfFact.text, /BlueBottle Coffee/);
  const visible = await port.queryVisibleCaptures({ after: '2026-10-01T00:00:00Z', before: '2026-10-15T00:00:00Z' });
  assert.ok(!visible.some(v => v.ocrText.includes('TOP_SECRET_EXCLUDED')));
  const mems = await port.queryHistoricalMemories({ after: '2026-10-01T00:00:00Z', before: '2026-10-15T00:00:00Z' });
  assert.deepEqual(mems.map(m => m.id), ['mem-1'], 'excluded memory filtered via evidence_links');

  // Runtime state preserved
  const cursor = v2.prepare("SELECT value FROM runtime_state WHERE key='sync-cursor-v1'").get() as { value: string };
  assert.equal(cursor.value, 'cursor-42');

  // plugin_kv preserved
  assert.deepEqual(await new PluginStorageEngine(v2).scope('mote.spending-ledger').get('lastRun'), { count: 3 });

  // Idempotent second run
  const bakBefore = readFileSync(report.backupPath!);
  v2.close();
  const second = await migrateVaultV1ToV2(dir);
  assert.equal(second.status, 'already_v2');
  assert.equal(second.backupSha256, report.backupSha256);
  assert.deepEqual(readFileSync(report.backupPath!), bakBefore, 'backup must not be overwritten on re-run');
});
