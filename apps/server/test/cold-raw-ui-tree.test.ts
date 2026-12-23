import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import sharp from 'sharp';
import {captureSchema,uiPageText,type RawUiTreeNode,type UiPageV3} from '@mote/shared';
import {prepareBackupRestore} from '../../../scripts/profile-lib.mjs';
import {captureLibraryVersion,storedCaptureLibraryVersion} from '../src/capture-library-version.js';
import {CaptureMemoryFunnel,captureMemoryFunnelInput} from '../src/capture-memory-funnel.js';
import {hydrateRawUiTree} from '../src/cold-payloads.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {structuredObject} from './fixtures/structured-page.js';

const at='2026-12-12T03:04:05.000Z';
const article:RawUiTreeNode={className:'android.widget.FrameLayout',children:[
  {viewId:'title',text:'Generated article title'},
  {viewId:'author',text:'Generated author'},
  {viewId:'content',text:'Generated article body with enough visible text for deterministic extraction.'},
  {viewId:'url',text:'https://example.org/generated'},
]};
function page(rawUiTree:RawUiTreeNode=article){
  const uiPage:UiPageV3={version:3,scope:'visible_window',adapterId:'generated.fields',adapterVersion:'1',appVersion:'1.0',
    activity:'fixture.ArticleActivity',status:'ok',truncated:false,observations:{firstAt:at,lastAt:at,count:1},
    objects:[structuredObject({kind:'article',title:'Generated article',author:'Generated author',
      url:'https://example.org/generated',body:[{text:'Generated page content from accessible fields.'}]})]};
  return captureSchema.parse({id:randomUUID(),deviceId:'generated-android',deviceName:'Generated phone',platform:'android',
    source:'ui_page',capturedAt:at,durationMs:0,appId:'com.android.chrome',appName:'Chrome',ocrText:uiPageText(uiPage),
    privacy:{collection:'content'},metadata:{version:1,observedAt:at,collector:{method:'accessibility'},uiPage,
      activityName:uiPage.activity,screenWidth:1080,screenHeight:2400,densityDpi:440,rawUiTree}});
}

function vault(t:TestContext){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-cold-tree-')));
  const store=new EvidenceStore(join(root,'vault'));
  t.after(()=>{if(store.db.isOpen)store.close();rmSync(root,{recursive:true,force:true});});
  return {store,root};
}
const hot=(store:EvidenceStore,id:string)=>String(store.db.prepare('SELECT payload_json FROM items WHERE id=?').get(id)!.payload_json);
const cold=(store:EvidenceStore,id:string)=>store.db.prepare("SELECT * FROM item_cold_payloads WHERE item_id=? AND kind='raw_ui_tree'").get(id);

test('Android field pages keep lightweight metadata hot and read the compressed original only on demand',async t=>{
  const tree={...article,children:[...article.children!,...Array.from({length:160},(_,i)=>({
    className:'android.widget.TextView',viewId:'fixture.reader:id/paragraph_'+i,
    text:'合成段落 '+i+' — generated accessibility text for the visible article.',
    bounds:{x:36,y:120+i*68,w:1008,h:64},clickable:i%7===0,scrollable:false,
  }))]};
  const input=page(tree),{store}=vault(t);
  store.deferLayoutOutputs();
  await store.ingest(input);
  const json=hot(store,input.id),row=cold(store,input.id)!;
  const inlineBytes=Buffer.byteLength(JSON.stringify(input)),hotBytes=Buffer.byteLength(json);
  const raw=Buffer.from(JSON.stringify(input.metadata!.rawUiTree));
  assert.ok(raw.length>=20*1024&&raw.length<=50*1024);
  assert.equal(row.encoding,'gzip-json');
  assert.equal(row.raw_bytes,raw.length);
  assert.ok(row.payload instanceof Uint8Array);
  assert.deepEqual(gunzipSync(row.payload),raw);
  assert.ok(hotBytes<inlineBytes*0.2);
  assert.ok(row.payload.length<raw.length*0.3);
  t.diagnostic('UTF-8 bytes: inline '+inlineBytes+', hot '+hotBytes+', raw tree '+raw.length+', gzip '+row.payload.length);
  const {rawUiTree,...metadata}=input.metadata!;
  const libraryVersion=captureLibraryVersion(input);
  assert.deepEqual(JSON.parse(json),{...input,metadata:{...metadata,rawUiTreeCold:{libraryVersion}}});
  assert.deepEqual(store.devices()[0]!.metadata,metadata);
  assert.ok(store.tableBytes('item_cold_payloads')>=row.payload.length);

  const prepare=t.mock.method(store.db,'prepare');
  const reads=()=>prepare.mock.calls.filter(call=>String(call.arguments[0]).includes('item_cold_payloads')).length;
  const record=store.evidence([input.id])[0]!;
  assert.deepEqual(JSON.parse(JSON.stringify(record.metadata)),metadata);
  assert.equal(captureMemoryFunnelInput(record).isSystemMaintenance,false);
  assert.equal(store.list({}).items[0]!.ocrText,input.ocrText);
  assert.equal(store.search({query:'accessible fields'})[0]!.id,input.id);
  assert.equal(storedCaptureLibraryVersion(store,input.id),libraryVersion);
  assert.equal(reads(),0);
  assert.deepEqual(record.metadata?.rawUiTree,rawUiTree);
  assert.equal(reads(),1);
  assert.equal(captureLibraryVersion(record),libraryVersion);
});

test('settled intake rolls back both halves per savepoint and fingerprints the entire tree on replay',async t=>{
  const {store}=vault(t),a=page(),b=page(),plain=page();
  delete plain.metadata!.rawUiTree;
  const results=await store.ingestSettled([a,b,plain],undefined,({id})=>{
    if(id===b.id){
      assert.ok(cold(store,id));
      throw Error('Generated post-insert failure');
    }
  });
  assert.equal(results[0]!.result?.duplicate,false);
  assert.match(String(results[1]!.error),/Generated post-insert failure/);
  assert.equal(results[2]!.result?.duplicate,false);
  assert.deepEqual(store.evidence([b.id]),[]);
  assert.equal(cold(store,b.id),undefined);
  assert.equal(cold(store,plain.id),undefined);
  assert.deepEqual(JSON.parse(hot(store,plain.id)),plain);
  assert.equal((await store.ingest(a)).duplicate,true);
  await assert.rejects(store.ingest({...a,metadata:{...a.metadata,rawUiTree:{text:'changed only the tree'}}}),{statusCode:409});
  assert.deepEqual(store.evidence([a.id])[0]!.metadata?.rawUiTree,article);
});

test('soft deletion and privacy exclusion revoke even previously returned records and suppress queued layouts',async t=>{
  const {store}=vault(t),a=page(),b=page();
  store.deferLayoutOutputs();
  await store.ingestBatch([a,b]);
  const [removed,excluded]=store.evidence([a.id,b.id]);
  assert.deepEqual(removed!.metadata?.rawUiTree,article);
  assert.deepEqual(excluded!.metadata?.rawUiTree,article);
  store.normalDelete(a.id);
  store.db.prepare('UPDATE items SET privacy_excluded=1 WHERE id=?').run(b.id);
  assert.ok(cold(store,a.id));
  assert.ok(cold(store,b.id));
  assert.equal(removed!.metadata?.rawUiTree,undefined);
  assert.equal(excluded!.metadata?.rawUiTree,undefined);
  for(const id of [a.id,b.id])assert.equal(hydrateRawUiTree(store.db,JSON.parse(hot(store,id))).metadata?.rawUiTree,undefined);
  await store.flushLayoutOutputsAsync();
  assert.equal(store.db.prepare("SELECT 1 FROM item_outputs WHERE kind='structured_fact'").get(),undefined);
  assert.deepEqual(store.exportArchive(1_000_000).captures,[]);
  assert.equal(store.deletion.restoreItem(a.id),true);
  assert.deepEqual(store.evidence([a.id])[0]!.metadata?.rawUiTree,article);
});

test('hard delete, privacy forget and retention purge cascade in the parent transaction',async t=>{
  const {store}=vault(t),a=page(),b=page(),c=page(),d=page();
  await store.ingestBatch([a,b,c,d]);
  store.db.exec('BEGIN IMMEDIATE');
  store.deleteInTransaction(a.id);
  assert.equal(cold(store,a.id),undefined);
  store.db.exec('ROLLBACK');
  assert.deepEqual(store.evidence([a.id])[0]!.metadata?.rawUiTree,article);
  store.delete(a.id);
  assert.equal(cold(store,a.id),undefined);
  store.forget(b.id);
  assert.equal(cold(store,b.id),undefined);
  store.deletion.hardDeleteItem(c.id);
  assert.equal(cold(store,c.id),undefined);
  assert.ok(cold(store,d.id));
  assert.equal(store.prune('2026-12-13T00:00:00Z'),1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM item_cold_payloads').get()!.n,0);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check(item_cold_payloads)').all(),[]);
});

test('offline SQLite backup and restore preserve the cold original and its pending layout job',async t=>{
  const {root,store}=vault(t),input=page(),snapshot=join(root,'snapshot');
  store.deferLayoutOutputs();
  await store.ingest(input);
  execFileSync(process.execPath,[fileURLToPath(new URL('../../../ops/backup.ts',import.meta.url)),'--data',store.directory,'--out',snapshot]);
  const {stage}=await prepareBackupRestore(snapshot,root);
  const restored=new EvidenceStore(stage);
  try{
    assert.deepEqual(cold(restored,input.id),cold(store,input.id));
    assert.deepEqual(restored.evidence([input.id])[0]!.metadata?.rawUiTree,article);
    await restored.flushLayoutOutputsAsync();
    assert.equal(restored.db.prepare("SELECT json_extract(metadata_json,'$.fact.title') AS title FROM item_outputs WHERE item_id=? AND kind='structured_fact'").get(input.id)?.title,article.children![0]!.text);
  }finally{restored.close();}
});

test('portable archives budget expanded bytes, preserve the wire shape and split again on import',async t=>{
  const {store}=vault(t),{store:target}=vault(t),input=page({text:'合成正文'.repeat(3000)});
  await store.ingest(input);
  assert.throws(()=>store.exportArchive(10_000),/Archive too large for HTTP export/);
  const archive=store.exportArchive(1_000_000);
  const {receivedAt,blobHash,...capture}=archive.captures[0]!;
  assert.deepEqual(captureSchema.parse(capture),input);
  assert.deepEqual(await target.importArchive(archive),{imported:1,duplicates:0});
  assert.ok(cold(target,input.id));
  assert.equal((await target.ingest(input)).duplicate,true);
  assert.deepEqual(target.evidence([input.id])[0]!.metadata?.rawUiTree,input.metadata!.rawUiTree);
});

test('a damaged cold row cannot silently drop the original or consume a pending layout job',async t=>{
  const {store}=vault(t),input=page();
  store.deferLayoutOutputs();
  await store.ingest(input);
  store.db.prepare('UPDATE item_cold_payloads SET raw_bytes=raw_bytes+1 WHERE item_id=?').run(input.id);
  assert.equal(store.evidence([input.id])[0]!.ocrText,input.ocrText);
  await assert.rejects(store.flushLayoutOutputsAsync(),/Invalid raw UI tree length/);
  assert.ok(store.db.prepare('SELECT 1 FROM runtime_state WHERE key=?').get('mobile-layout:'+input.id));
  store.db.prepare('DELETE FROM item_cold_payloads WHERE item_id=?').run(input.id);
  assert.throws(()=>store.exportArchive(1_000_000),/Missing or unsupported raw UI tree/);
});

test('OCR completion preserves cold storage, completed fingerprints and restored pending retries',async t=>{
  const {store}=vault(t),{store:target}=vault(t);
  const image=await sharp({create:{width:12,height:12,channels:3,background:'#123456'}}).png().toBuffer();
  const input=captureSchema.parse({...page(),source:'screen',ocr:{status:'pending'},ocrText:'',
    imageMime:'image/png',imageBase64:image.toString('base64'),metadata:{version:1,observedAt:at,screenWidth:1080,screenHeight:2400,rawUiTree:article}});
  store.deferLayoutOutputs();
  const {blobHash}=await store.ingest(input);
  assert.equal(storedCaptureLibraryVersion(store,input.id),captureLibraryVersion(input,blobHash));
  const before=cold(store,input.id);
  const result=store.completeOcr(input.id,{status:'completed',ocrText:'Generated recognized body'});
  const completed={...input,ocr:result.ocr,ocrText:'Generated recognized body'};
  assert.equal(JSON.parse(hot(store,input.id)).metadata.rawUiTree,undefined);
  assert.equal(storedCaptureLibraryVersion(store,input.id),captureLibraryVersion(completed,blobHash));
  assert.deepEqual(cold(store,input.id),before);
  assert.equal((await store.ingest(input)).duplicate,true);
  assert.equal((await store.ingest(completed)).duplicate,true);
  await store.flushLayoutOutputsAsync();
  assert.ok(store.db.prepare("SELECT 1 FROM item_outputs WHERE item_id=? AND kind='structured_fact' AND current=1").get(input.id));
  await target.importArchive(store.exportArchive(1_000_000));
  assert.equal((await target.ingest(input)).duplicate,true);
  assert.equal(target.evidence([input.id])[0]!.ocrText,'Generated recognized body');
  await assert.rejects(target.ingest({...input,metadata:{...input.metadata,rawUiTree:{text:'other'}}}),{statusCode:409});
  store.releaseOriginal(input.id);
  assert.equal(storedCaptureLibraryVersion(store,input.id),captureLibraryVersion(completed,null));
});

test('append-only screen state extensions compare the whole original and keep the tree cold',async t=>{
  const {store}=vault(t);
  const first=captureSchema.parse({...page(),source:'screen',ocr:{status:'disabled'},ocrText:'',
    stateSeries:{version:1,samples:[{at,durationMs:0}]},
    metadata:{version:1,observedAt:at,rawUiTree:article,capture:{deduplication:{mode:'exact',duplicate:true}}}});
  await store.ingest(first);
  const next=structuredClone(first);
  next.stateSeries!.samples.push({at:'2026-12-12T03:05:05.000Z',durationMs:1000});
  assert.equal((await store.ingest(next)).duplicate,true);
  assert.equal((await store.ingest(first)).duplicate,true);
  assert.equal(storedCaptureLibraryVersion(store,next.id),captureLibraryVersion(next));
  assert.equal(JSON.parse(hot(store,next.id)).metadata.rawUiTree,undefined);
  assert.deepEqual(store.evidence([next.id])[0]!.metadata?.rawUiTree,article);
  await assert.rejects(store.ingest({...next,metadata:{...next.metadata,rawUiTree:{text:'different'}}}),{statusCode:409});
});

test('the stored Memory funnel recognizes a market update prompt from the cold tree',async t=>{
  const {store}=vault(t),input=page({children:[{viewId:'auto_update_via_wifi_checkbox'}]});
  input.appId='com.xiaomi.market';
  input.metadata!.activityName='fixture.MarketTabActivity';
  await store.ingest(input);
  const record=store.evidence([input.id])[0]!;
  const stored=captureMemoryFunnelInput(record);
  assert.equal(stored.isSystemMaintenance,captureMemoryFunnelInput(input).isSystemMaintenance);
  assert.equal(new CaptureMemoryFunnel().evaluate(stored).reason,'system_interface');
});
