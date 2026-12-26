import {SourceStore} from '../src/sources.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {effectiveContentTimeMs,isHistoricalContentBackfill} from '@mote/shared';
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
  const store=await openTestStore(dir);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});

  const sources=new SourceStore(store);
  const uploadSource='upload-call-zip';
  const syncedSource='local-android-calls';
  await sources.register({id:uploadSource,kind:'upload',name:'call_rec.zip',deviceId:'dev-1',platform:'import'});
  await sources.register({id:syncedSource,kind:'local-files',name:'Android call_rec',deviceId:'dev-1',platform:'import'});

  const uploadCapture=randomUUID();
  const syncedCapture=randomUUID();
  const uniqueCapture=randomUUID();
  await store.ingest({id:uploadCapture,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-01T01:00:00Z',durationMs:0,ocrText:'Generated transcript copy A'});
  await store.ingest({id:syncedCapture,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-05T01:00:00Z',durationMs:0,ocrText:'Generated transcript copy B'});
  await store.ingest({id:uniqueCapture,deviceId:'dev-1',deviceName:'Dev',platform:'import',source:'note',capturedAt:'2026-12-05T02:00:00Z',durationMs:0,ocrText:'Generated unique transcript'});

  const shared=await store.assets.put(Buffer.from('Generated identical bytes'));
  const unique=await store.assets.put(Buffer.from('Generated unique bytes'));
  for(const [id,sourceId,externalId,asset] of [[uploadCapture,uploadSource,'call1.mp3',shared],
    [syncedCapture,syncedSource,'call1.mp3',shared],[uniqueCapture,uploadSource,'unique.mp3',unique]] as const){
    await store.db.run(`INSERT INTO files(id,source_id,external_id,revision,manifest,asset_hash,mime)
      VALUES($1,$2,$3,'r1','{}',$4,'audio/mpeg')`,[id,sourceId,externalId,asset.hash]);
  }
  await shared.release();await unique.release();

  // Even though uploadCapture was ingested earlier, syncedSource outranks static upload archive.
  const shadowedMatch=await findCanonicalDuplicateCapture(store,uploadCapture);
  assert.ok(shadowedMatch);
  assert.equal(shadowedMatch.canonicalCaptureId,syncedCapture);
  assert.equal(shadowedMatch.canonicalSourceId,syncedSource);

  // Canonical synced capture is NOT shadowed.
  assert.equal(await findCanonicalDuplicateCapture(store,syncedCapture),undefined);
  // Unique file is NOT shadowed.
  assert.equal(await findCanonicalDuplicateCapture(store,uniqueCapture),undefined);

  assert.ok(await findShadowedMaterialDuplicate(store,[uploadCapture]));
  assert.equal(await findShadowedMaterialDuplicate(store,[uploadCapture,uniqueCapture]),undefined);
  assert.deepEqual([...await listShadowedCaptureIds(store)],[uploadCapture]);
});
