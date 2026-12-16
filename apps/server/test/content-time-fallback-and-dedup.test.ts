import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {effectiveContentTimeMs,isHistoricalContentBackfill} from '../src/content-time-fallback.js';
import {findCanonicalDuplicateCapture,findShadowedMaterialDuplicate,listShadowedCaptureIds} from '../src/cross-source-dedup.js';
import {EvidenceStore} from '../src/evidence-store.js';

test('effectiveContentTimeMs falls back to call-recording filename timestamp when contentAt equals ingestedAt and yields when explicit contentAt differs',()=>{
  const ingestedAt='2026-12-16T08:00:00.000Z';
  const title='王明(13800138000)_20261001143000.mp3';

  // When contentAt fell back to ingestedAt, call filename local timestamp (2026-10-01 14:30+08) is used.
  const fallbackMs=effectiveContentTimeMs({contentAt:ingestedAt,ingestedAt,title,timeZone:'Asia/Shanghai'});
  assert.equal(fallbackMs,Date.parse('2026-10-01T06:30:00.000Z'));
  assert.equal(isHistoricalContentBackfill({contentAt:ingestedAt,ingestedAt,title,timeZone:'Asia/Shanghai'},30*86_400_000),true);

  // When Event Time E1/E2 already set an explicit contentAt different from ingestedAt, yield to contentAt.
  const explicitContentAt='2026-12-10T06:30:00.000Z';
  const explicitMs=effectiveContentTimeMs({contentAt:explicitContentAt,ingestedAt,title,timeZone:'Asia/Shanghai'});
  assert.equal(explicitMs,Date.parse(explicitContentAt));
  assert.equal(isHistoricalContentBackfill({contentAt:explicitContentAt,ingestedAt,title,timeZone:'Asia/Shanghai'},30*86_400_000),false);

  // Recent call recording (10 days old) stays inside the 30-day window.
  const recentTitle='王明(13800138000)_20261206143000.mp3';
  assert.equal(isHistoricalContentBackfill({contentAt:ingestedAt,ingestedAt,title:recentTitle,timeZone:'Asia/Shanghai'},30*86_400_000),false);

  // Generic file with earlier modifiedAt falls back cleanly when contentAt equals ingestedAt.
  assert.equal(isHistoricalContentBackfill({
    contentAt:ingestedAt,
    ingestedAt,
    title:'notes.md',
    modifiedAt:'2026-10-01T00:00:00.000Z',
  },30*86_400_000),true);
});

test('cross-source dedup ranks synced sources above upload archives for byte-identical SHA-256 files',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-dedup-'));
  const store=new EvidenceStore(join(dir,'mote.sqlite'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});

  // Ensure file_versions/file_heads/source_connections exist as in live Central.
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS source_connections(id TEXT PRIMARY KEY,json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS file_versions(capture_id TEXT PRIMARY KEY,source_id TEXT NOT NULL,object_hash TEXT,manifest TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS file_heads(source_id TEXT NOT NULL,external_id TEXT NOT NULL,capture_id TEXT NOT NULL,PRIMARY KEY(source_id,external_id));
  `);

  const uploadSource='upload-call-zip';
  const syncedSource='local-android-calls';
  store.db.prepare('INSERT INTO source_connections(id,json) VALUES(?,?)').run(uploadSource,JSON.stringify({id:uploadSource,kind:'upload',name:'call_rec.zip',enabled:true}));
  store.db.prepare('INSERT INTO source_connections(id,json) VALUES(?,?)').run(syncedSource,JSON.stringify({id:syncedSource,kind:'local-files',name:'Android call_rec',enabled:true}));

  const uploadCapture=randomUUID();
  const syncedCapture=randomUUID();
  const uniqueCapture=randomUUID();
  await store.ingest({id:uploadCapture,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-01T01:00:00Z',durationMs:0,ocrText:'Generated transcript copy A'});
  await store.ingest({id:syncedCapture,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-05T01:00:00Z',durationMs:0,ocrText:'Generated transcript copy B'});
  await store.ingest({id:uniqueCapture,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-05T02:00:00Z',durationMs:0,ocrText:'Generated unique transcript'});

  const sharedHash='a'.repeat(64);
  const uniqueHash='b'.repeat(64);
  store.db.prepare('INSERT INTO file_versions(capture_id,source_id,external_id,revision,manifest,object_hash) VALUES(?,?,?,?,?,?)').run(uploadCapture,uploadSource,'call1.mp3','r1','{}',sharedHash);
  store.db.prepare('INSERT INTO file_versions(capture_id,source_id,external_id,revision,manifest,object_hash) VALUES(?,?,?,?,?,?)').run(syncedCapture,syncedSource,'call1.mp3','r1','{}',sharedHash);
  store.db.prepare('INSERT INTO file_versions(capture_id,source_id,external_id,revision,manifest,object_hash) VALUES(?,?,?,?,?,?)').run(uniqueCapture,uploadSource,'unique.mp3','r1','{}',uniqueHash);
  store.db.prepare('INSERT INTO file_heads(source_id,external_id,capture_id) VALUES(?,?,?)').run(uploadSource,'call1.mp3',uploadCapture);
  store.db.prepare('INSERT INTO file_heads(source_id,external_id,capture_id) VALUES(?,?,?)').run(syncedSource,'call1.mp3',syncedCapture);
  store.db.prepare('INSERT INTO file_heads(source_id,external_id,capture_id) VALUES(?,?,?)').run(uploadSource,'unique.mp3',uniqueCapture);

  // Even though uploadCapture was ingested earlier, syncedSource outranks static upload archive.
  const shadowedMatch=findCanonicalDuplicateCapture(store,uploadCapture);
  assert.ok(shadowedMatch);
  assert.equal(shadowedMatch.canonicalCaptureId,syncedCapture);
  assert.equal(shadowedMatch.canonicalSourceId,syncedSource);

  // Canonical synced capture is NOT shadowed.
  assert.equal(findCanonicalDuplicateCapture(store,syncedCapture),undefined);
  // Unique file is NOT shadowed.
  assert.equal(findCanonicalDuplicateCapture(store,uniqueCapture),undefined);

  assert.ok(findShadowedMaterialDuplicate(store,[uploadCapture]));
  assert.equal(findShadowedMaterialDuplicate(store,[uploadCapture,uniqueCapture]),undefined);
  assert.deepEqual([...listShadowedCaptureIds(store)],[uploadCapture]);
});
