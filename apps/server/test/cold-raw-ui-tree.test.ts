import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import {openManagedPostgres} from '../src/pg-runtime.js';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {gunzipSync} from 'node:zlib';
import sharp from 'sharp';
import {captureSchema,uiPageText,type RawUiTreeNode,type UiPageV3} from '@mote/shared';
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

async function vault(t:TestContext){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-cold-tree-')));
  const store=await openTestStore(join(root,'vault'));
  t.after(async ()=>{await store.close();rmSync(root,{recursive:true,force:true});});
  return {store,root};
}
const hot=async (store:EvidenceStore,id:string)=>String((await store.db.get('SELECT payload_json::text AS payload_json FROM items WHERE id=$1', [id]))!.payload_json);
const cold=async (store:EvidenceStore,id:string)=>await store.db.get("SELECT * FROM item_cold_payloads WHERE item_id=$1 AND kind='raw_ui_tree'", [id]);

test('Android field pages keep lightweight metadata hot and read the compressed original only on demand',async t=>{
  const tree={...article,children:[...article.children!,...Array.from({length:160},(_,i)=>({
    className:'android.widget.TextView',viewId:'fixture.reader:id/paragraph_'+i,
    text:'合成段落 '+i+' — generated accessibility text for the visible article.',
    bounds:{x:36,y:120+i*68,w:1008,h:64},clickable:i%7===0,scrollable:false,
  }))]};
  const input=page(tree),{store}=await vault(t);
  store.deferLayoutOutputs();
  await store.ingest(input);
  const json=await hot(store,input.id),row=(await cold(store,input.id))!;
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
  assert.deepEqual((await store.devices())[0]!.metadata,metadata);
  assert.ok(await store.tableBytes('item_cold_payloads')>=row.payload.length);

  // Count tuples read by this PostgreSQL transaction, including index
  // fetches. Hot browsing must not fetch the compressed payload at all.
  await store.db.transaction(async tx=>{
    const reads=async()=>Number((await tx.get(`SELECT seq_tup_read+idx_tup_fetch AS n
      FROM pg_stat_xact_user_tables WHERE relname='item_cold_payloads'`))!.n);
    const before=await reads();
    const record=(await store.evidence([input.id]))[0]!;
    assert.deepEqual(JSON.parse(JSON.stringify(record.metadata)),metadata);
    assert.equal(captureMemoryFunnelInput(record).isSystemMaintenance,false);
    assert.equal((await store.list({})).items[0]!.ocrText,input.ocrText);
    assert.equal((await store.search({query:'accessible fields'}))[0]!.id,input.id);
    assert.equal(await storedCaptureLibraryVersion(store,input.id),libraryVersion);
    assert.equal(await reads()-before,0);
    const original=(await store.layoutCapture(record.id))!;
    assert.deepEqual(original.metadata?.rawUiTree,rawUiTree);
    assert.equal(await reads()-before,1);
    assert.equal(captureLibraryVersion(original),libraryVersion);
  });
});

test('settled intake rolls back both halves per savepoint and fingerprints the entire tree on replay',async t=>{
  const {store}=await vault(t),a=page(),b=page(),plain=page();
  delete plain.metadata!.rawUiTree;
  const results=await store.ingestSettled([a,b,plain],undefined,async ({id})=>{
    if(id===b.id){
      assert.ok(await cold(store,id));
      throw Error('Generated post-insert failure');
    }
  });
  assert.equal(results[0]!.result?.duplicate,false);
  assert.match(String(results[1]!.error),/Generated post-insert failure/);
  assert.equal(results[2]!.result?.duplicate,false);
  assert.deepEqual(await store.evidence([b.id]),[]);
  assert.equal(await cold(store,b.id),undefined);
  assert.equal(await cold(store,plain.id),undefined);
  assert.deepEqual(JSON.parse(await hot(store,plain.id)),plain);
  assert.equal((await store.ingest(a)).duplicate,true);
  await assert.rejects(store.ingest({...a,metadata:{...a.metadata,rawUiTree:{text:'changed only the tree'}}}),{statusCode:409});
  assert.deepEqual((await store.layoutCapture(a.id))!.metadata?.rawUiTree,article);
});

test('soft deletion and privacy exclusion revoke even previously returned records and suppress queued layouts',async t=>{
  const {store}=await vault(t),a=page(),b=page();
  const resume=store.deferLayoutOutputs();
  await store.ingestBatch([a,b]);
  const [removed,excluded]=await store.evidence([a.id,b.id]);
  assert.deepEqual((await store.layoutCapture(removed!.id))!.metadata?.rawUiTree,article);
  assert.deepEqual((await store.layoutCapture(excluded!.id))!.metadata?.rawUiTree,article);
  await store.normalDelete(a.id);
  await store.db.run('UPDATE items SET privacy_excluded=true WHERE id=$1', [b.id]);
  assert.ok(await cold(store,a.id));
  assert.ok(await cold(store,b.id));
  assert.equal(await store.layoutCapture(removed!.id),undefined);
  assert.equal(await store.layoutCapture(excluded!.id),undefined);
  assert.equal(removed!.metadata?.rawUiTree,undefined);
  assert.equal(excluded!.metadata?.rawUiTree,undefined);
  for(const id of [a.id,b.id])assert.equal((await hydrateRawUiTree(store.db,JSON.parse(await hot(store,id)))).metadata?.rawUiTree,undefined);
  resume();await store.flushLayoutOutputsAsync();
  assert.equal(await store.db.get("SELECT 1 FROM item_outputs WHERE kind='structured_fact'"),undefined);
  assert.deepEqual((await store.exportArchive(1_000_000)).captures,[]);
  assert.equal(await store.deletion.restoreItem(a.id),true);
  assert.deepEqual((await store.layoutCapture(a.id))!.metadata?.rawUiTree,article);
});

test('hard delete, privacy forget and retention purge cascade in the parent transaction',async t=>{
  const {store}=await vault(t),a=page(),b=page(),c=page(),d=page();
  await store.ingestBatch([a,b,c,d]);
  await assert.rejects(store.db.transaction(async()=>{await store.deleteInTransaction(a.id);
  assert.equal(await cold(store,a.id),undefined);
  throw Error('generated outer rollback');}),/generated outer rollback/);
  assert.deepEqual((await store.layoutCapture(a.id))!.metadata?.rawUiTree,article);
  await store.delete(a.id);
  assert.equal(await cold(store,a.id),undefined);
  await store.forget(b.id);
  assert.equal(await cold(store,b.id),undefined);
  await store.deletion.hardDeleteItem(c.id);
  assert.equal(await cold(store,c.id),undefined);
  assert.ok(await cold(store,d.id));
  assert.equal(await store.prune('2026-12-13T00:00:00Z'),1);
  assert.equal((await store.db.get('SELECT count(*) n FROM item_cold_payloads'))!.n,0);
  assert.deepEqual(await store.db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND conrelid=\'item_cold_payloads\'::regclass AND NOT convalidated'),[]);
});

test('a PostgreSQL dump preserves the cold original and its pending layout job',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-tree-backup-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,'vault'),target=join(root,'restored'),snapshot=join(root,'snapshot'),input=page();
  const store=await EvidenceStore.open(source,{databaseUrl:''});
  const row=await (async()=>{
    try{
      store.deferLayoutOutputs();
      await store.ingest(input);
      assert.ok(await store.db.get('SELECT 1 FROM runtime_state WHERE key=$1',['mobile-layout:'+input.id]));
      return await cold(store,input.id);
    }finally{await store.close();}
  })();
  const original=await openManagedPostgres({dataDir:source,databaseUrl:''});
  try{await original.dumpDatabase(snapshot);}finally{await original.stop();}
  const fresh=await openManagedPostgres({dataDir:target,databaseUrl:''});
  try{await fresh.restoreDatabase(snapshot);}finally{await fresh.stop();}
  const restored=await EvidenceStore.open(target,{databaseUrl:''});
  try{
    assert.deepEqual(await cold(restored,input.id),row);
    assert.deepEqual((await restored.layoutCapture(input.id))!.metadata?.rawUiTree,article);
    await restored.flushLayoutOutputsAsync();
    assert.equal((await restored.db.get("SELECT (metadata_json#>>'{fact,title}') AS title FROM item_outputs WHERE item_id=$1 AND kind='structured_fact'", [input.id]))?.title,article.children![0]!.text);
  }finally{await restored.close();}
});

test('portable archives budget expanded bytes, preserve the wire shape and split again on import',async t=>{
  const {store}=await vault(t),{store:target}=await vault(t),input=page({text:'合成正文'.repeat(3000)});
  await store.ingest(input);
  await assert.rejects(async ()=>await store.exportArchive(10_000),/Archive too large for HTTP export/);
  const archive=await store.exportArchive(1_000_000);
  const {receivedAt,blobHash,...capture}=archive.captures[0]!;
  assert.deepEqual(captureSchema.parse(capture),input);
  assert.deepEqual(await target.importArchive(archive),{imported:1,duplicates:0});
  assert.ok(await cold(target,input.id));
  assert.equal((await target.ingest(input)).duplicate,true);
  assert.deepEqual((await target.layoutCapture(input.id))!.metadata?.rawUiTree,input.metadata!.rawUiTree);
});

test('a damaged cold row cannot silently drop the original or consume a pending layout job',async t=>{
  const {store}=await vault(t),input=page();
  const resume=store.deferLayoutOutputs();
  await store.ingest(input);
  await store.db.run('UPDATE item_cold_payloads SET raw_bytes=raw_bytes+1 WHERE item_id=$1', [input.id]);
  assert.equal((await store.evidence([input.id]))[0]!.ocrText,input.ocrText);
  resume();await assert.rejects(store.flushLayoutOutputsAsync(),/Invalid raw UI tree length/);
  assert.ok(await store.db.get('SELECT 1 FROM runtime_state WHERE key=$1', ['mobile-layout:'+input.id]));
  await store.db.run('DELETE FROM item_cold_payloads WHERE item_id=$1', [input.id]);
  await assert.rejects(async ()=>await store.exportArchive(1_000_000),/Missing or unsupported raw UI tree/);
});

test('OCR completion preserves cold storage, completed fingerprints and restored pending retries',async t=>{
  const {store}=await vault(t),{store:target}=await vault(t);
  const image=await sharp({create:{width:12,height:12,channels:3,background:'#123456'}}).png().toBuffer();
  const input=captureSchema.parse({...page(),source:'screen',ocr:{status:'pending'},ocrText:'',
    imageMime:'image/png',imageBase64:image.toString('base64'),metadata:{version:1,observedAt:at,screenWidth:1080,screenHeight:2400,rawUiTree:article}});
  const resume=store.deferLayoutOutputs();
  const {blobHash}=await store.ingest(input);
  assert.equal(await storedCaptureLibraryVersion(store,input.id),captureLibraryVersion(input,blobHash));
  const before=await cold(store,input.id);
  const result=await store.completeOcr(input.id,{status:'completed',ocrText:'Generated recognized body'});
  const completed={...input,ocr:result.ocr,ocrText:'Generated recognized body'};
  assert.equal(JSON.parse(await hot(store,input.id)).metadata.rawUiTree,undefined);
  assert.equal(await storedCaptureLibraryVersion(store,input.id),captureLibraryVersion(completed,blobHash));
  assert.deepEqual(await cold(store,input.id),before);
  assert.equal((await store.ingest(input)).duplicate,true);
  assert.equal((await store.ingest(completed)).duplicate,true);
  resume();await store.flushLayoutOutputsAsync();
  assert.ok(await store.db.get("SELECT 1 FROM item_outputs WHERE item_id=$1 AND kind='structured_fact' AND current=true", [input.id]));
  await target.importArchive(await store.exportArchive(1_000_000));
  assert.equal((await target.ingest(input)).duplicate,true);
  assert.equal((await target.evidence([input.id]))[0]!.ocrText,'Generated recognized body');
  await assert.rejects(target.ingest({...input,metadata:{...input.metadata,rawUiTree:{text:'other'}}}),{statusCode:409});
  await store.releaseOriginal(input.id);
  assert.equal(await storedCaptureLibraryVersion(store,input.id),captureLibraryVersion(completed,null));
});

test('append-only screen state extensions compare the whole original and keep the tree cold',async t=>{
  const {store}=await vault(t);
  const first=captureSchema.parse({...page(),source:'screen',ocr:{status:'disabled'},ocrText:'',
    stateSeries:{version:1,samples:[{at,durationMs:0}]},
    metadata:{version:1,observedAt:at,rawUiTree:article,capture:{deduplication:{mode:'exact',duplicate:true}}}});
  await store.ingest(first);
  const next=structuredClone(first);
  next.stateSeries!.samples.push({at:'2026-12-12T03:05:05.000Z',durationMs:1000});
  assert.equal((await store.ingest(next)).duplicate,true);
  assert.equal((await store.ingest(first)).duplicate,true);
  assert.equal(await storedCaptureLibraryVersion(store,next.id),captureLibraryVersion(next));
  assert.equal(JSON.parse(await hot(store,next.id)).metadata.rawUiTree,undefined);
  assert.deepEqual((await store.layoutCapture(next.id))!.metadata?.rawUiTree,article);
  await assert.rejects(store.ingest({...next,metadata:{...next.metadata,rawUiTree:{text:'different'}}}),{statusCode:409});
});

test('the stored Memory funnel recognizes a market update prompt from the cold tree',async t=>{
  const {store}=await vault(t),input=page({children:[{viewId:'auto_update_via_wifi_checkbox'}]});
  input.appId='com.xiaomi.market';
  input.metadata!.activityName='fixture.MarketTabActivity';
  await store.ingest(input);
  const record=(await store.evidence([input.id]))[0]!;
  const stored=captureMemoryFunnelInput((await store.layoutCapture(record.id))!);
  assert.equal(stored.isSystemMaintenance,captureMemoryFunnelInput(input).isSystemMaintenance);
  assert.equal(new CaptureMemoryFunnel().evaluate(stored).reason,'system_interface');
});
