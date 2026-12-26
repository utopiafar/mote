import {openTestStore} from './helpers/pg-test-harness.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {structuredObject} from './fixtures/structured-page.js';
import {planGeneratedMemory,generatedMemoryOutput} from './fixtures/memory-planning.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {createServer} from 'node:http';
import {captureSchema,uiPageText,type CaptureInput,type UiPageV3} from '@mote/shared';
import type {ContextRecord,QueryInput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {Indexer} from '../src/indexer.js';
import {noteCaptureSource} from '../src/capture-memory-intake.js';

const ownerToken='generated-mobile-ingress-owner-token-0000',ownerHeaders={authorization:`Bearer ${ownerToken}`};
const personal={id:'mote.personal-memory',version:'5'};

function uiPagePayload(deviceId:string,platform:'android'|'macos'='android'):CaptureInput{
  const at='2026-10-12T08:00:00.000Z';
  const page:UiPageV3={
    version:3,scope:'visible_window',adapterId:'generated.fields',adapterVersion:'1',appVersion:'4.2.1',
    activity:'fixture.ReaderActivity',status:'ok',truncated:false,
    observations:{firstAt:at,lastAt:at,count:1},
    objects:[structuredObject({kind:'article',title:'Generated reader headline',body:[{text:'Generated visible paragraph text.'}]})],
  };
  return {
    id:randomUUID(),deviceId,deviceName:'Generated Phone',platform,source:'ui_page',
    appId:'fixture.reader',appName:'Fixture Reader',capturedAt:at,durationMs:0,
    ocrText:uiPageText(page),
    privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
    metadata:{version:1,observedAt:at,collector:{method:'accessibility'},uiPage:page},
  };
}

async function createNode(t:TestContext,extraDeps:Record<string,unknown>={},embedding?:{model:string;baseUrl:string}){
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-ingress-'));
  const config:ConfigurationPlatformOptions={
    path:join(directory,'mote.yaml'),
    privateCredential:{token:ownerToken,tokenPath:join(directory,'token')},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:directory,maxExportBytes:10_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'',allowUnauthenticatedLocal:true,reasoningEffort:'high'},
        embedding:{model:embedding?.model??'',baseUrl:embedding?.baseUrl??'',apiKey:''},
      },
      diagnostics:{enabled:false},
    },
  };
  const node=await buildApp(config,{backgroundWorker:false,...extraDeps});
  await node.app.ready();
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  return {node,directory};
}

test('collector token allows own-device ui_page v3 while rejecting cross-device, cross-platform, and provenance spoofing',async t=>{
  const {node}=await createNode(t);
  const invite=await node.app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:ownerHeaders,payload:{serverUrl:'http://127.0.0.1:47842',label:'Generated Android Collector'}});
  assert.equal(invite.statusCode,200,invite.body);
  const code=invite.json().invitation.code as string;
  const redeemed=await node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code,deviceId:'android-collector-1',deviceName:'Generated Android',platform:'android'}});
  assert.equal(redeemed.statusCode,200,redeemed.body);
  const collectorHeaders={authorization:`Bearer ${redeemed.json().token as string}`,'x-mote-ingress-version':'2'};

  const validSingle=uiPagePayload('android-collector-1','android');
  const singleRes=await node.app.inject({method:'POST',url:'/api/captures',headers:collectorHeaders,payload:validSingle});
  assert.equal(singleRes.statusCode,201,singleRes.body);

  const validBundled=uiPagePayload('android-collector-1','android');
  const bundleRes=await node.app.inject({method:'POST',url:'/api/captures/bundle',headers:{...collectorHeaders,'content-type':'application/x-ndjson+gzip'},payload:gzipSync(JSON.stringify(validBundled))});
  assert.equal(bundleRes.statusCode,200,bundleRes.body);
  assert.equal(bundleRes.json().results[0].status,201);

  // Cross-device must be rejected
  const wrongDevice=uiPagePayload('other-device','android');
  const wrongDeviceRes=await node.app.inject({method:'POST',url:'/api/captures',headers:collectorHeaders,payload:wrongDevice});
  assert.equal(wrongDeviceRes.statusCode,403);

  // Cross-platform must be rejected
  const wrongPlatform=uiPagePayload('android-collector-1','macos');
  const wrongPlatformRes=await node.app.inject({method:'POST',url:'/api/captures',headers:collectorHeaders,payload:wrongPlatform});
  assert.equal(wrongPlatformRes.statusCode,403);

  // Spoofed provenance must be rejected both by HTTP ingress and directly by assertCapture
  const withProvenance={...uiPagePayload('android-collector-1','android'),provenance:{sourceId:'forged',externalId:'ext',revision:'1',layer:'snapshot'}};
  const provRes=await node.app.inject({method:'POST',url:'/api/captures',headers:collectorHeaders,payload:withProvenance});
  assert.ok([400,403].includes(provRes.statusCode),`expected 400 or 403, got ${provRes.statusCode}`);
  const cred=node.connections.authenticate(`Bearer ${redeemed.json().token as string}`)!;
  await assert.rejects(async ()=>await node.connections.assertCapture(cred,withProvenance),(err:{statusCode?:number})=>err.statusCode===403);
});

test('usage_stats activity with stateSeries validates, ingests idempotently, and accounts non-overlapping duration',async t=>{
  const {node}=await createNode(t);
  const id=randomUUID();
  const base:CaptureInput=captureSchema.parse({
    id,deviceId:'android-usage-1',deviceName:'Generated Android',platform:'android',source:'activity',
    appId:'fixture.reader',appName:'Fixture Reader',capturedAt:'2026-10-12T09:05:00.000Z',durationMs:300_000,
    privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'},
    metadata:{version:1,observedAt:'2026-10-12T09:05:00.000Z',collector:{method:'usage_stats'}},
    stateSeries:{version:1,samples:[{at:'2026-10-12T09:05:00.000Z',durationMs:300_000}]},
  });
  const first=await node.store.ingest(base);
  assert.equal(first.duplicate,false);
  const replay=await node.store.ingest(base);
  assert.equal(replay.duplicate,true);

  const extended:CaptureInput=captureSchema.parse({
    ...base,
    stateSeries:{version:1,samples:[
      {at:'2026-10-12T09:05:00.000Z',durationMs:300_000},
      {at:'2026-10-12T09:08:00.000Z',durationMs:180_000},
    ]},
  });
  const second=await node.store.ingest(extended);
  assert.equal(second.duplicate,true);
  const stats=await node.store.activity({deviceId:'android-usage-1',after:'2026-10-12T09:00:00.000Z',before:'2026-10-12T10:00:00.000Z'});
  assert.equal(stats.totalDurationMs,480_000);
  assert.equal(stats.apps.length,1);
  assert.equal(stats.apps[0]!.appId,'fixture.reader');
});

test('content notifications enter vector indexing with clean text while activity-only and removed stay text_ready, and retryIndex backfills text_ready content notifications',async t=>{
  const inputs:string[]=[];
  const server=createServer((req,res)=>{
    let body='';
    req.on('data',chunk=>{body+=chunk;});
    req.on('end',()=>{
      const parsed=JSON.parse(body) as {input:string};
      inputs.push(parsed.input);
      const vector=parsed.input.includes('Boarding')?[1,0,0,0]:[0,1,0,0];
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({data:[{embedding:vector}],usage:{prompt_tokens:8,total_tokens:8}}));
    });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',()=>resolve()));
  t.after(()=>server.close());
  const port=(server.address() as {port:number}).port;

  const dir=mkdtempSync(join(tmpdir(),'mote-notif-index-'));
  const store=await openTestStore(dir,{embeddingEnabled:true});
  const indexer=new Indexer(store,{model:'generated-embed',baseUrl:`http://127.0.0.1:${port}`,apiKey:''});
  t.after(async()=>{await indexer.close();await store.close();rmSync(dir,{recursive:true,force:true});});

  const keyHash=createHash('sha256').update('generated-notif-key').digest('hex');
  const contentNotif:CaptureInput={
    id:randomUUID(),deviceId:'android-1',deviceName:'Generated Phone',platform:'android',source:'notification',
    appId:'fixture.travel',appName:'Fixture Travel',capturedAt:'2026-10-12T10:00:00.000Z',durationMs:0,ocrText:'',
    privacy:{excluded:false,redacted:false,mode:'none',collection:'content'},
    metadata:{version:1,observedAt:'2026-10-12T10:00:00.000Z',collector:{method:'notification_listener'},
      observation:{sessionId:randomUUID(),elapsedRealtimeMs:100},
      notification:{action:'posted',notificationKey:keyHash,postedAt:'2026-10-12T10:00:00.000Z',ongoing:false,groupSummary:false,title:'Boarding pass',text:'Gate B12 opens at 14:30'}},
  };
  const activityNotif:CaptureInput={
    id:randomUUID(),deviceId:'android-1',deviceName:'Generated Phone',platform:'android',source:'notification',
    appId:'fixture.chat',appName:'Fixture Chat',capturedAt:'2026-10-12T10:01:00.000Z',durationMs:0,ocrText:'',
    privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'},
    metadata:{version:1,observedAt:'2026-10-12T10:01:00.000Z',collector:{method:'notification_listener'},
      observation:{sessionId:randomUUID(),elapsedRealtimeMs:200},
      notification:{action:'posted',notificationKey:createHash('sha256').update('act-key').digest('hex'),postedAt:'2026-10-12T10:01:00.000Z',ongoing:false,groupSummary:false}},
  };
  const removedNotif:CaptureInput={
    id:randomUUID(),deviceId:'android-1',deviceName:'Generated Phone',platform:'android',source:'notification',
    appId:'fixture.travel',appName:'Fixture Travel',capturedAt:'2026-10-12T10:02:00.000Z',durationMs:0,ocrText:'',
    privacy:{excluded:false,redacted:false,mode:'none',collection:'content'},
    metadata:{version:1,observedAt:'2026-10-12T10:02:00.000Z',collector:{method:'notification_listener'},
      observation:{sessionId:randomUUID(),elapsedRealtimeMs:300},
      notification:{action:'removed',notificationKey:keyHash,postedAt:'2026-10-12T10:00:00.000Z',ongoing:false,groupSummary:false,removalReason:1}},
  };

  const r1=await store.ingest(contentNotif);
  const r2=await store.ingest(activityNotif);
  const r3=await store.ingest(removedNotif);
  assert.equal(r1.indexingStatus,'pending');
  assert.equal(r2.indexingStatus,'text_ready');
  assert.equal(r3.indexingStatus,'text_ready');

  await indexer.tick();
  assert.equal(inputs.length,1);
  assert.ok(inputs[0]!.includes('Fixture Travel'));
  assert.ok(inputs[0]!.includes('Boarding pass'));
  assert.ok(inputs[0]!.includes('Gate B12 opens at 14:30'));
  assert.ok(!inputs[0]!.includes(keyHash),'raw notificationKey must not pollute embedding input');
  assert.equal((await store.evidence([contentNotif.id]))[0]!.indexingStatus,'indexed');
  assert.equal((await store.evidence([contentNotif.id]))[0]!.source,'notification','source label must remain unchanged');

  // Hybrid search finds the indexed content notification via vector channel
  const found=await indexer.search({query:'Boarding flight gate',limit:5});
  assert.equal(found.retrieval.mode,'hybrid');
  assert.ok(found.some(item=>item.id===contentNotif.id));

  // Simulate historical text_ready content notification and verify retryIndex backfills only content notifications
  await store.db.run("UPDATE items SET index_status='text_ready',embedding=NULL,embedding_model=NULL WHERE id=$1", [contentNotif.id]);
  const retried=await store.retryIndex();
  assert.equal(retried.queued,1);
  assert.equal((await store.evidence([contentNotif.id]))[0]!.indexingStatus,'pending');
  assert.equal((await store.evidence([activityNotif.id]))[0]!.indexingStatus,'text_ready');
  assert.equal((await store.evidence([removedNotif.id]))[0]!.indexingStatus,'text_ready');
});

test('explicit note enters automatic Memory intake with personal recipe, respects opt-out and deletion, and stays idempotent',async t=>{
  const calls:{input:QueryInput;records:ContextRecord[]}[]=[];
  const {node}=await createNode(t,{
    createModelAgent:async(_settings:unknown,reader:import('@mote/agent').ContextReader)=>({
      configured:true,close:async()=>{},
      query:async(input:QueryInput)=>{
        if(await planGeneratedMemory(input))return {answer:'Generated plan submitted.',citations:[],trace:[],runId:randomUUID()};
        const records=await reader.evidence({ids:input.evidenceIds!});
        calls.push({input,records});
        const first=records[0]!;
        const range=input.evidenceRanges?.find(r=>r.id===first.id);
        const quote=range?first.ocrText.slice(range.offset,range.offset+range.length):first.ocrText;
        const memories=[{
          domain:'personal',
          title:'Generated note takeaway',
          statement:`Author noted reminder [${first.id}].`,
          uncertainty:'Explicit owner note.',
          admission:{layer:'memory',reason:'Owner explicitly recorded this note',scope:'Personal reminder',attribution:'user'},
          evidenceIds:[first.id],
          evidence:[{id:first.id,quote,offset:range?.offset??0}],
        }];
        return {answer:generatedMemoryOutput(input,memories),citations:[{id:first.id,capturedAt:first.capturedAt,appName:first.appName,excerpt:quote}],trace:[],runId:randomUUID()};
      },
    }),
  });
  await authorizeFixtureModels(node);
  const cfgRes=await node.app.inject({method:'PUT',url:'/api/memory-recipe-settings',headers:ownerHeaders,payload:{recipes:[personal]}});
  assert.equal(cfgRes.statusCode,200,cfgRes.body);

  const noteId=randomUUID();
  const notePayload={
    id:noteId,deviceId:'android-note-1',deviceName:'Generated Android',platform:'android',
    capturedAt:'2026-10-12T11:00:00.000Z',text:'Remember to renew the passport before December.',
  };
  const post1=await node.app.inject({method:'POST',url:'/api/notes',headers:ownerHeaders,payload:notePayload});
  assert.equal(post1.statusCode,201,post1.body);
  // Idempotent replay does not mint a second authorization
  const post2=await node.app.inject({method:'POST',url:'/api/notes',headers:ownerHeaders,payload:notePayload});
  assert.equal(post2.statusCode,200,post2.body);

  const sourceId=noteCaptureSource('android-note-1');
  assert.ok(await node.store.db.get('SELECT 1 FROM sources WHERE id=$1', [sourceId]));
  assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE source_id=$1 AND input_key=$2', [sourceId,noteId]))!.n,1);

  for(let i=0;i<10;i++)if(await node.materialOrganizer.tick(100)===0)break;
  await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}',to_jsonb(0)) WHERE kind='material_memory_request'");
  await node.sourcePipelines.drainMemory(node.memoryPipeline,true,100);
  for(const job of await node.memoryPipeline.list())if(['queued','running','waiting_for_model'].includes(job.status))await node.memoryPipeline.run(job.id);

  assert.ok(calls.length>=1,'explicit note should trigger automatic Memory extraction');
  const published=await node.memories.list();
  assert.ok(published.some(m=>m.title==='Generated note takeaway'));

  // Deleting a freshly ingested note before drain withdraws its automatic Memory request
  const deletedNoteId=randomUUID();
  const post3=await node.app.inject({method:'POST',url:'/api/notes',headers:ownerHeaders,payload:{...notePayload,id:deletedNoteId,text:'Transient note to delete before Memory runs.'}});
  assert.equal(post3.statusCode,201,post3.body);
  for(let i=0;i<10;i++)if(await node.materialOrganizer.tick(100)===0)break;
  assert.ok(await node.store.db.get("SELECT 1 FROM pipeline_work_queue WHERE kind='material_memory_request' AND (metadata_json#>>'{input_key}')=$1", [deletedNoteId]));
  await node.store.delete(deletedNoteId);
  for(let i=0;i<10;i++)if(await node.materialOrganizer.tick(100)===0)break;
  assert.equal(await node.store.db.get("SELECT 1 FROM pipeline_work_queue WHERE kind='material_memory_request' AND (metadata_json#>>'{input_key}')=$1", [deletedNoteId]),undefined);

  // Explicit privacy exposure opt-out blocks Memory access to the authored note material
  const noteMaterial=(await node.materials.list({kind:'mote.note'})).items.find(m=>m.origin.externalId===noteId)!;
  assert.equal(await node.featureServices.evidenceReader.materialAllowedForMemory(noteMaterial.ref,new EvidenceExposurePolicy(),['authored-record']),true);
  assert.equal(await node.featureServices.evidenceReader.materialAllowedForMemory(noteMaterial.ref,new EvidenceExposurePolicy([{sourceId,operation:'memory',allow:false}]),['authored-record']),false);
});

test('Layer-2 mote.semantic-tree page_outline passes collector ingress, organizer isolation by immutable captureId, and automatic Memory intake',async t=>{
  const {node}=await createNode(t,{
    createModelAgent:async(_settings:unknown,reader:import('@mote/agent').ContextReader)=>({
      configured:true,close:async()=>{},
      query:async(input:QueryInput)=>{
        if(await planGeneratedMemory(input))return {answer:'Generated plan submitted.',citations:[],trace:[],runId:randomUUID()};
        const records=await reader.evidence({ids:input.evidenceIds!});
        const first=records[0]!;
        const range=input.evidenceRanges?.find(r=>r.id===first.id);
        const quote=range?first.ocrText.slice(range.offset,range.offset+range.length):first.ocrText;
        const memories=[{
          domain:'personal',
          title:'Generated outline takeaway',
          statement:`Captured page outline [${first.id}].`,
          uncertainty:'Visible screen outline.',
          admission:{layer:'memory',reason:'Observed visible page outline',scope:'Work notes',attribution:'observed'},
          evidenceIds:[first.id],
          evidence:[{id:first.id,quote,offset:range?.offset??0}],
        }];
        return {answer:generatedMemoryOutput(input,memories),citations:[{id:first.id,capturedAt:first.capturedAt,appName:first.appName,excerpt:quote}],trace:[],runId:randomUUID()};
      },
    }),
  });
  await authorizeFixtureModels(node);
  const cfgRes=await node.app.inject({method:'PUT',url:'/api/memory-recipe-settings',headers:ownerHeaders,payload:{recipes:[personal]}});
  assert.equal(cfgRes.statusCode,200,cfgRes.body);

  const invite=await node.app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:ownerHeaders,payload:{serverUrl:'http://127.0.0.1:47842',label:'Generated Android S3'}});
  assert.equal(invite.statusCode,200,invite.body);
  const redeemed=await node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invite.json().invitation.code as string,deviceId:'android-s3-1',deviceName:'Generated Android',platform:'android'}});
  assert.equal(redeemed.statusCode,200,redeemed.body);
  const collectorHeaders={authorization:`Bearer ${redeemed.json().token as string}`,'x-mote-ingress-version':'2'};

  function semanticOutlineCapture(at:string,outlineText:string,truncated=false):CaptureInput{
    const page:UiPageV3={
      version:3,scope:'visible_window',adapterId:'mote.semantic-tree',adapterVersion:'1',appVersion:'8.0.51',
      activity:'dev.generated.chat.ChatActivity',status:truncated?'partial':'ok',truncated,
      observations:{firstAt:at,lastAt:at,count:1},
      objects:[{kind:'page_outline',fields:[{name:'outline',values:[{text:outlineText,source:'text'}]}]}],
    };
    return captureSchema.parse({
      id:randomUUID(),deviceId:'android-s3-1',deviceName:'Generated Android',platform:'android',source:'ui_page',
      appId:'dev.generated.chat',appName:'Generated Chat',capturedAt:at,durationMs:0,
      ocrText:uiPageText(page),
      privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
      metadata:{version:1,observedAt:at,collector:{method:'accessibility'},uiPage:page},
    });
  }

  // Two distinct chats inside the SAME Activity must NOT be merged into one Material!
  const chatA=semanticOutlineCapture('2026-10-12T12:00:00.000Z','- [text] Project Alpha chat\n- [text] Ship release candidate Friday');
  const chatB=semanticOutlineCapture('2026-10-12T12:05:00.000Z','- [text] Family dinner chat\n- [text] Reserve table for 7pm',true);
  const bundleRes=await node.app.inject({
    method:'POST',url:'/api/captures/bundle',
    headers:{...collectorHeaders,'content-type':'application/x-ndjson+gzip'},
    payload:gzipSync(`${JSON.stringify(chatA)}\n${JSON.stringify(chatB)}`),
  });
  assert.equal(bundleRes.statusCode,200,bundleRes.body);
  assert.deepEqual(bundleRes.json().results.map((r:{status:number})=>r.status),[201,201]);

  for(let i=0;i<10;i++)if(await node.materialOrganizer.tick(100)===0)break;
  const pageMaterials=(await node.materials.list({kind:'mote.ui-page-object'})).items;
  assert.equal(pageMaterials.length,2,'two Layer-2 outlines in the same Activity must stay two distinct Materials');
  assert.notEqual(pageMaterials[0]!.id,pageMaterials[1]!.id);
  assert.notEqual(pageMaterials[0]!.origin.externalId,pageMaterials[1]!.origin.externalId);
  const memberIds=(await Promise.all(pageMaterials.map(async m=>(await node.store.db.all("SELECT target_id AS ref FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture' AND role LIKE 'member:%'", [m.id,m.revision])).map(row=>String(row.ref).slice('capture:'.length))))).flat().sort();
  assert.deepEqual(memberIds,[chatA.id,chatB.id].sort());

  // Verify stored evidence preserves exact outline & truncated status
  const stored=await node.store.evidence([chatA.id,chatB.id]);
  assert.equal(stored.length,2);
  assert.ok(stored.some(r=>r.id===chatB.id&&r.metadata?.uiPage?.truncated===true&&r.metadata?.uiPage?.status==='partial'));

  // Verify Layer-2 page_outline flows into automatic Memory extraction without conflation
  await node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}',to_jsonb(0)) WHERE kind='material_memory_request'");
  await node.sourcePipelines.drainMemory(node.memoryPipeline,true,100);
  for(const job of await node.memoryPipeline.list())if(['queued','running','waiting_for_model'].includes(job.status))await node.memoryPipeline.run(job.id);
  const published=await node.memories.list();
  assert.ok(published.some(m=>m.title==='Generated outline takeaway'),'Layer-2 semantic-tree outline should enter automatic Memory');
});

test('android.media-album reuses file-sync/v1 with content:// URI, originalMetadata, and enforces 410 forgotten tombstone',async t=>{
  const {node}=await createNode(t);
  const invite=await node.app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:ownerHeaders,payload:{serverUrl:'http://127.0.0.1:47842',label:'Generated Android Album'}});
  assert.equal(invite.statusCode,200,invite.body);
  const redeemed=await node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invite.json().invitation.code as string,deviceId:'android-album-1',deviceName:'Generated Android',platform:'android'}});
  assert.equal(redeemed.statusCode,200,redeemed.body);
  const collectorHeaders={authorization:`Bearer ${redeemed.json().token as string}`,'x-mote-ingress-version':'2'};

  // Register android.media-album source via standard /api/sources (wire kind='local-files', matching LocalSource.registration)
  const sourceId='android-album-1001';
  const reg=await node.app.inject({
    method:'POST',url:'/api/sources',headers:collectorHeaders,
    payload:{id:sourceId,name:'Screenshots',kind:'local-files',deviceId:'android-album-1',platform:'android',initialSync:'new_only',retention:'archive',enabled:true},
  });
  assert.ok([200,201].includes(reg.statusCode),reg.body);

  // Minimal 1x1 PNG bytes
  const pngBytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=','base64');
  const sha256=createHash('sha256').update(pngBytes).digest('hex');
  const at='2026-10-12T13:00:00.000Z';
  const externalId='media:external:42';
  const revision='rev-album-42-1';
  const manifest={
    sourceId,previousRevision:null,relativePath:'Pictures/Screenshots/Screenshot_42.png',sizeBytes:pngBytes.length,sha256,
    item:{
      externalId,revision,observedAt:at,modifiedAt:at,
      title:'Screenshot_42.png',text:'',uri:'content://media/external/images/media/42',
      kind:'file',layer:'original',mimeType:'image/png',
      metadata:{version:1,file:{sizeBytes:pngBytes.length}},
      document:{
        recordedAt:at,
        originalMetadata:{
          provider:'android_media_store',bucketId:'1001',bucketDisplayName:'Screenshots',
          relativePath:'Pictures/Screenshots/',width:1,height:1,isScreenshotAlbum:true,
          estimatedForegroundApp:{basis:'usage_stats_window_estimate',packageName:'dev.generated.reader',appName:'Generated Reader',authoritative:false},
        },
      },
    },
  };

  const begun=await node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers:collectorHeaders,payload:manifest});
  assert.ok([200,201].includes(begun.statusCode),begun.body);
  const uploadId=begun.json().uploadId as string;
  const part=await node.app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${uploadId}/parts/0`,headers:{...collectorHeaders,'content-type':'application/octet-stream'},payload:pngBytes});
  assert.equal(part.statusCode,200,part.body);
  const committed=await node.app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${uploadId}/commit`,headers:collectorHeaders,payload:{}});
  assert.ok([200,201].includes(committed.statusCode),committed.body);
  const captureId=committed.json().id as string;

  const head=await node.app.inject({method:'GET',url:`/api/file-sync/v1/head?sourceId=${encodeURIComponent(sourceId)}&externalId=${encodeURIComponent(externalId)}`,headers:collectorHeaders});
  assert.equal(head.statusCode,200,head.body);
  assert.equal(head.json().revision,revision);
  assert.equal(head.json().forgotten,false);

  // Owner forgets the synced image on Central -> emits forgotten=true and rejects revival with 410
  const forgotten=await node.files.forget(captureId);
  assert.equal(forgotten.deleted,1);
  const headAfter=await node.app.inject({method:'GET',url:`/api/file-sync/v1/head?sourceId=${encodeURIComponent(sourceId)}&externalId=${encodeURIComponent(externalId)}`,headers:collectorHeaders});
  assert.equal(headAfter.statusCode,200,headAfter.body);
  assert.equal(headAfter.json().forgotten,true);

  const revive=await node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers:collectorHeaders,payload:{...manifest,item:{...manifest.item,revision:'rev-album-42-2'}}});
  assert.equal(revive.statusCode,410,revive.body);
});
