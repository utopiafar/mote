import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {sourceItemSchema,captureSchema} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {SourceContextStore} from '../src/source-context.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {FileStore} from '../src/files.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const description='  Generated phone calls in which I am usually one participant.\nThe other speaker’s views are theirs; uncertain speakers stay unknown.  ';
const item={externalId:'generated-call',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',title:'Generated conversation',text:'Generated speaker 1: I plan to walk. Generated speaker 2: I prefer staying in.'} as const;
async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-source-context-'));let store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const sources=new SourceStore(store),materials=new MaterialStore(store),sourceId='generated-files';
  await sources.register({id:sourceId,name:'Generated old audio folder',kind:'local-files',deviceId:'generated-device',platform:'android',retention:'archive',initialSync:'new_only',enabled:false});
  return {directory,store,sources,materials,sourceId,async reopen(){await store.close();store=await openTestStore(directory);return store;}};
}
function draft(sourceId:string,captureId:string,externalId=item.externalId):MaterialDraft{
  return {id:materialId(sourceId,externalId),kind:'mote.message',schemaVersion:1,title:item.title,origin:{sourceId,externalId},
    members:[{id:captureId,kind:'capture',ref:'capture:'+captureId}],blocks:[{id:'body',kind:'text',format:'plain',text:item.text,memberIds:[captureId]}],
    artifacts:[{key:'body',state:'ready',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
}
const reseal=(archive:{materials?:unknown})=>{const section=archive.materials as Record<string,unknown>,{checksum:_,...body}=section;const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;section.checksum=sha256(JSON.stringify(canonical(body)));};

test('source context preserves old settings and exact private prose; collector/draft content cannot grant a declaration',async t=>{
  const {sources,store,materials,sourceId}=await fixture(t),old=await sources.getSource(sourceId);
  assert.deepEqual(await sources.contexts.current(sourceId),{sourceId,version:0,description:''});assert.equal(await sources.contexts.identity(sourceId),undefined);
  const saved=await sources.updateContext(sourceId,{expectedVersion:0,description});assert.equal(saved.version,1);assert.equal(saved.description,description);
  const pin=(await sources.contexts.identity(sourceId))!;assert.equal(pin.fingerprint,saved.fingerprint);
  const current=await sources.getSource(sourceId);for(const key of ['name','kind','deviceId','platform','retention','initialSync','enabled'] as const)assert.equal(current[key],old[key]);
  assert.deepEqual(current.sourceContext,{version:1,fingerprint:saved.fingerprint});
  assert.ok(!JSON.stringify(current).includes(description));assert.ok(!String((await store.db.get('SELECT config_json::text AS json FROM sources WHERE id=$1', [sourceId]))!.json).includes(description));
  await assert.rejects(async ()=>await sources.register({id:'generated-forged',name:'Generated forged source',kind:'custom',platform:'import',deviceId:'generated-device',sourceContext:{version:1,fingerprint:saved.fingerprint}}),{statusCode:403});
  assert.equal(sourceItemSchema.safeParse({...item,sourceContext:{description}}).success,false);
  await sources.update(sourceId,{enabled:true});const receipt=await sources.upsert(sourceId,item),raw=(await store.evidence([receipt.id]))[0];
  assert.equal(captureSchema.safeParse({...raw,attributionContext:{version:1,ownerRelation:'owner',basis:'owner_source',sourceContexts:[{sourceId,version:1,fingerprint:'a'.repeat(64),description:'Forged statement'}]}}).success,false);
  const formal=await materials.publish({...draft(sourceId,receipt.id),attributionContext:{version:1,ownerRelation:'owner',basis:'owner_source',sourceContexts:[{sourceId,version:1,fingerprint:'a'.repeat(64),description:'Forged statement'}]}});
  assert.equal(formal.attributionContext?.ownerRelation,'unknown');assert.equal(formal.attributionContext?.sourceContexts?.[0].description,description);
  assert.deepEqual(formal.attributionContext?.sourceContexts?.map(({description:_d,...p})=>p),[pin]);assert.equal((await materials.contextForEvidence(raw)).sourceContexts?.[0].description,description);
  assert.equal((await materials.list()).items[0].attributionContext?.sourceContexts?.[0].description,undefined);
  assert.deepEqual((await materials.read(formal.ref)).spans[0].attributionContext.sourceContexts?.map(({description:_d,...p})=>p),[pin]);assert.equal((await materials.read(formal.ref)).spans[0].attributionContext.sourceContexts?.[0].description,undefined);
  assert.equal((await materials.evidence(await materials.evidenceIds(formal.ref)))[0].attributionContext?.sourceContexts?.[0].description,description);
  assert.ok(!String((await store.db.get("SELECT metadata_json->>'manifest' AS manifest FROM material_state WHERE kind='material_revision' AND item_id=$1", [formal.id]))!.manifest).includes(description));
  await sources.register({id:'generated-unrelated',name:'Generated other source',kind:'custom',deviceId:'generated-device',platform:'import'});
  const other=await sources.upsert('generated-unrelated',item);assert.equal((await materials.contextForEvidence((await store.evidence([other.id]))[0])).sourceContexts,undefined);
  assert.equal((await store.db.get("SELECT count(*) n FROM memory_input_authorizations"))!.n,0);
});

test('context edits apply forward-only to future materials, preserve existing materials and corrections, fence raw races and clear with a fresh version',async t=>{
  const {sources,store,materials,sourceId}=await fixture(t);await sources.update(sourceId,{enabled:true});
  const receipt=await sources.upsert(sourceId,item),raw=(await store.evidence([receipt.id]))[0],first=await materials.publish(draft(sourceId,receipt.id));
  const oldPayloads=await store.db.all("SELECT * FROM material_state WHERE kind='material_payload' ORDER BY id"),oldAnchors=await materials.evidenceIds(first.ref);
  const next=await sources.updateContext(sourceId,{expectedVersion:0,description}),current=(await materials.get(first.id))!;
  assert.equal(current.revision,first.revision,'existing Material stays untouched on source context update');assert.ok(await materials.get(first.ref));assert.ok((await Promise.all(oldAnchors.map(async id=>await materials.isCurrentEvidence(id)))).every(Boolean));
  assert.equal(current.attributionContext?.sourceContexts,undefined);assert.deepEqual((await store.evidence([receipt.id]))[0],raw);assert.deepEqual(await store.db.all("SELECT * FROM material_state WHERE kind='material_payload' ORDER BY id"),oldPayloads);
  assert.deepEqual(await sources.updateContext(sourceId,{expectedVersion:0,description}),next,'lost response retry returns the acknowledged version');assert.equal((await materials.get(first.id))!.revision,current.revision);
  await assert.rejects(async ()=>await sources.updateContext(sourceId,{expectedVersion:0,description:'Conflicting concurrent description'}),{statusCode:409});
  const corrected=await materials.correctContext(current.id,current.revision,'third_party');
  assert.equal(corrected.attributionContext?.sourceContexts?.[0].version,1);
  const changed=await sources.updateContext(sourceId,{expectedVersion:1,description:'Generated revised call description'}),after=(await materials.get(first.id))!;
  assert.equal(after.revision,corrected.revision);assert.equal(after.attributionContext?.ownerRelation,'third_party');assert.deepEqual(after.attributionContext?.correction,corrected.attributionContext?.correction);
  assert.equal(after.attributionContext?.sourceContexts?.[0].version,1);
  const future=await sources.upsert(sourceId,{...item,externalId:'future'}),futureMaterial=await materials.publish(draft(sourceId,future.id,'future'));
  assert.equal(futureMaterial.attributionContext?.sourceContexts?.[0].version,2);assert.equal(futureMaterial.attributionContext?.sourceContexts?.[0].description,changed.description);
  const rawOnly=await sources.upsert(sourceId,{...item,externalId:'raw-race'});
  const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,testScope(t));t.after(()=>runtime.close());
  runtime.registry.register({id:'fixture.source-description-race',version:'1',lane:'semantic',async process(input){
    assert.equal(input.observations[0].attributionContext?.sourceContexts?.[0].version,2);
    await sources.updateContext(sourceId,{expectedVersion:2,description:''});return [{kind:'generated',text:'Obsolete interpretation',metadata:{}}];
  }});
  const job=(await runtime.enqueue([{name:'race',processor:'fixture.source-description-race',inputs:[rawOnly.id]}])).race;await runtime.tick();
  assert.notEqual((await runtime.view()).jobs.find(value=>value.id===job)?.state,'succeeded');assert.deepEqual((await runtime.view()).jobs.find(value=>value.id===job)?.outputs,[]);
  const cleared=await sources.contexts.current(sourceId);assert.equal(cleared.version,3);assert.equal(cleared.description,'');assert.ok(cleared.fingerprint);
  const afterClear=await sources.upsert(sourceId,{...item,externalId:'after-clear'}),clearedMaterial=await materials.publish(draft(sourceId,afterClear.id,'after-clear'));
  assert.equal(clearedMaterial.attributionContext?.sourceContexts,undefined);
  assert.equal((await materials.get(futureMaterial.id))?.attributionContext?.sourceContexts?.[0].version,2);
  assert.equal((await materials.get(futureMaterial.id))?.attributionContext?.sourceContexts?.[0].fingerprint,changed.fingerprint);
  assert.equal(await sources.contexts.getAtVersion(sourceId,2,changed.fingerprint),undefined,'context_annotations retains only the current revision row per source');
  assert.equal((await store.db.get("SELECT count(*) n FROM memory_input_authorizations"))!.n,0,'metadata updates do not grant historic paid work');
});

test('a failed authorization callback rolls back the source declaration without touching existing materials',async t=>{
  const {sources,store,materials,sourceId}=await fixture(t);await sources.update(sourceId,{enabled:true});const receipt=await sources.upsert(sourceId,item),first=await materials.publish(draft(sourceId,receipt.id));
  let calls=0;
  await assert.rejects(async ()=>await sources.updateContext(sourceId,{expectedVersion:0,description},()=>{if(++calls===2)throw Error('Generated authorization failure');}),/Generated authorization failure/);
  assert.equal(store.db.inTransaction,false);assert.deepEqual(await sources.contexts.current(sourceId),{sourceId,version:0,description:''});assert.equal((await sources.getSource(sourceId)).sourceContext,undefined);
  assert.equal((await store.db.get('SELECT count(*) n FROM context_annotations'))!.n,0);assert.equal((await materials.get(first.id))?.revision,first.revision);assert.ok((await Promise.all((await materials.evidenceIds(first.ref)).map(async id=>await materials.isCurrentEvidence(id)))).every(Boolean));
});

test('default unknown description-only processing inputs retain legacy identity and fence changes before any Material exists',async t=>{
  const {sources,store,materials,sourceId}=await fixture(t);await sources.update(sourceId,{enabled:true});const receipt=await sources.upsert(sourceId,item);
  const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,testScope(t));t.after(()=>runtime.close());let changeWhileRunning=false,calls=0;
  runtime.registry.register({id:'fixture.description-only-race',version:'1',lane:'semantic',async process(input){
    calls++;assert.equal(input.observations[0].attributionContext?.basis,'default');assert.equal(input.observations[0].attributionContext?.ownerRelation,'unknown');
    if(changeWhileRunning){assert.equal(input.observations[0].attributionContext?.sourceContexts?.[0].version,1);await sources.updateContext(sourceId,{expectedVersion:1,description:'Generated changed while processing'});}
    return [{kind:'generated',text:'Generated interpretation',metadata:{}}];
  }});
  const enqueue=async ()=>(await runtime.enqueue([{name:'fixture',processor:'fixture.description-only-race',inputs:[receipt.id]}])).fixture,legacy=await enqueue();
  const legacyJob=JSON.parse(String((await store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [legacy]))!.json));
  assert.equal(legacyJob.contextInputs[0].fingerprint,sha256('null'));await runtime.tick();assert.equal((await runtime.view()).jobs.find(job=>job.id===legacy)?.state,'succeeded');assert.equal(await enqueue(),legacy);
  await sources.updateContext(sourceId,{expectedVersion:0,description:'Generated initial recording description'});const next=await enqueue();assert.notEqual(next,legacy);changeWhileRunning=true;await runtime.tick();
  const stale=(await runtime.view()).jobs.find(job=>job.id===next)!;assert.equal(stale.state,'superseded');assert.equal(stale.reason,'input_changed');assert.deepEqual(stale.outputs,[]);
  assert.equal((await materials.list()).items.length,0);assert.equal(await store.isCurrentEvidence(receipt.id),true);assert.equal(calls,2);assert.equal((await store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact'"))!.n,1,'completed pre-edit artifact stays preserved while the racing job commits nothing');
});

test('source description correction retains OCR/ASR and speaker evidence without reuploading files',async t=>{
  const {sources,store,materials,sourceId}=await fixture(t);await sources.update(sourceId,{enabled:true});
  const files=new FileStore(store,sources),bytes=Buffer.from('GENERATED AUDIO FIXTURE'),artifactId=randomUUID(),chunkId=randomUUID();
  const upload=await files.begin({sourceId,previousRevision:null,item:{...item,externalId:'audio',kind:'file',text:'',mimeType:'audio/wav'},relativePath:'generated-call.wav',sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});await files.part(upload.uploadId,0,bytes,()=>{});const receipt=await files.commit(upload.uploadId,()=>{});
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,created_at,metadata_json,current) VALUES($1,$2,'file_artifact',$3,$4,jsonb_build_object('config_revision',$5::text,'json',$6::text),true)", [artifactId,receipt.id,'transcript','2026-10-01T00:00:00Z','fixture',JSON.stringify({complete:true,coverage:'full'})]);
  await store.db.run("INSERT INTO item_chunks(id,item_id,seq,content_text,metadata_json) VALUES($1,$3,1,$6,jsonb_build_object('artifact_id',$2::text,'start_ms',$4::int,'end_ms',$5::int,'metadata',$7::text))", [chunkId,artifactId,receipt.id,0,1000,'Generated transcript',JSON.stringify({speaker:'speaker-1',speakerAttribution:{name:'Generated visitor',isOwner:false}})]);
  const formal=await materials.publish({...draft(sourceId,receipt.id,'audio'),blocks:[{id:'body',kind:'text',format:'plain',text:'Generated transcript',memberIds:[receipt.id],evidenceIds:[chunkId]}]});
  const chunks=await store.db.all('SELECT * FROM item_chunks ORDER BY id'),artifacts=await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact' ORDER BY id"),versions=await store.db.all("SELECT * FROM connector_sync_state WHERE kind='source_version'");
  await sources.updateContext(sourceId,{expectedVersion:0,description});
  assert.deepEqual(await store.db.all('SELECT * FROM item_chunks ORDER BY id'),chunks);assert.deepEqual(await store.db.all("SELECT * FROM item_outputs WHERE kind='file_artifact' ORDER BY id"),artifacts);assert.deepEqual(await store.db.all("SELECT * FROM connector_sync_state WHERE kind='source_version'"),versions);
  assert.equal((await materials.read((await materials.get(formal.id))!.ref)).text,'Generated transcript\n');assert.equal((await materials.input(formal.id,['body']))?.ready,true);
});

test('portable backups retain source-only descriptions and version history; older backup preserves newer local context',async t=>{
  const {sources,store,sourceId}=await fixture(t);const first=await sources.updateContext(sourceId,{expectedVersion:0,description}),archive=await store.exportArchive(2_000_000);
  assert.equal(archive.captures.length,0);assert.equal(archive.materials?.annotations?.length,1);
  const targetDirectory=mkdtempSync(join(tmpdir(),'mote-source-context-restore-')),target=await openTestStore(targetDirectory);t.after(async ()=>{await target.close();rmSync(targetDirectory,{recursive:true,force:true});});
  await target.importArchive(archive);const restoredSources=new SourceStore(target);assert.deepEqual(await restoredSources.contexts.current(sourceId),first);
  const current=await restoredSources.updateContext(sourceId,{expectedVersion:1,description:'Generated newer destination context'});
  await target.importArchive(archive);assert.deepEqual(await restoredSources.contexts.current(sourceId),current);
  assert.equal(await restoredSources.contexts.getAtVersion(sourceId,1,first.fingerprint),undefined,'superseded source revision is not stored separately');
  const tampered=await structuredClone(archive);tampered.materials!.annotations![0].note='Tampered exact owner note';reseal(tampered);
  await assert.rejects(target.importArchive(tampered),/Invalid portable source context/);assert.deepEqual(await restoredSources.contexts.current(sourceId),current);
  const metadataForgery=await structuredClone(archive);(metadataForgery.sources![0].sourceContext as any).kind='metadata';
  await assert.rejects(target.importArchive(metadataForgery),'a host query metadata pin cannot become an owner description pointer through portable input');assert.deepEqual(await restoredSources.contexts.current(sourceId),current);
  const missing=await structuredClone(archive);delete missing.materials!.annotations;reseal(missing);
  const emptyDirectory=mkdtempSync(join(tmpdir(),'mote-source-context-missing-')),empty=await openTestStore(emptyDirectory);t.after(async ()=>{await empty.close();rmSync(emptyDirectory,{recursive:true,force:true});});
  await assert.rejects(empty.importArchive(missing),/missing or changed/);assert.equal((await empty.db.get("SELECT count(*) n FROM sources WHERE (config_json#>>'{id}') IS NOT NULL"))!.n,0);
});

test('portable materials restore their exact source declaration versions without paid intake grants',async t=>{
  const {sources,store,materials,sourceId}=await fixture(t);await sources.update(sourceId,{enabled:true});const receipt=await sources.upsert(sourceId,item);await sources.updateContext(sourceId,{expectedVersion:0,description});
  const first=await materials.publish(draft(sourceId,receipt.id));await sources.updateContext(sourceId,{expectedVersion:1,description:'Generated corrected metadata'});
  const secondReceipt=await sources.upsert(sourceId,{...item,externalId:'generated-call-2'}),second=await materials.publish(draft(sourceId,secondReceipt.id,'generated-call-2'));
  const archive=await store.exportArchive(2_000_000);
  const directory=mkdtempSync(join(tmpdir(),'mote-source-context-material-restore-')),target=await openTestStore(directory);t.after(async ()=>{await target.close();rmSync(directory,{recursive:true,force:true});});
  await target.importArchive(archive);const restored=new MaterialStore(target);
  assert.equal((await restored.get(first.id))?.attributionContext?.sourceContexts?.[0].version,1);assert.equal((await restored.get(first.id))?.attributionContext?.sourceContexts?.[0].fingerprint,first.attributionContext?.sourceContexts?.[0].fingerprint);assert.deepEqual((await restored.get(second.id))?.attributionContext,second.attributionContext);
  assert.equal(await new SourceContextStore(target).getAtVersion(sourceId,1),undefined);assert.equal((await new SourceContextStore(target).getAtVersion(sourceId,2))?.description,'Generated corrected metadata');
  assert.equal((await target.db.get("SELECT count(*) n FROM memory_input_authorizations"))!.n,0);
  const changed=await structuredClone(archive);const manifestRow=changed.materials!.revisions.find(row=>row.revision===second.revision)!;const manifest=JSON.parse(String(manifestRow.manifest));manifest.attributionContext.sourceContexts[0].sourceId='generated-unrelated';manifestRow.manifest=JSON.stringify(manifest);reseal(changed);
  await assert.rejects(target.importArchive(changed),/unrelated or missing source scope/);assert.deepEqual((await restored.get(second.id))?.attributionContext,second.attributionContext);
});

test('private source descriptions survive restart',async t=>{
  const f=await fixture(t),saved=await f.sources.updateContext(f.sourceId,{expectedVersion:0,description});
  const store=await f.reopen();assert.deepEqual(await new SourceContextStore(store).current(f.sourceId),saved);
});

test('source context HTTP accepts paired owners, enforces version conflicts and rejects non-owner control-plane access',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-source-context-http-')),config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},connectors:{directory:join(directory,'connectors'),mcpEnabled:true,mcpReadToken:'generated-static-read-mcp-token-123456789',mcpWriteEnabled:true,mcpWriteToken:'generated-static-write-mcp-token-123456789',mcpWriteSourceIds:['generated-api-source']}}};
  const {app}=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No live model in generated fixtures');},close:async()=>{}}});t.after(async()=>{await app.close();rmSync(directory,{recursive:true,force:true});});
  const owner={authorization:'Bearer '+config.privateCredential!.token},invite=await app.inject({method:'POST',url:'/api/connections/invitations',headers:owner,payload:{serverUrl:'http://127.0.0.1:47832',label:'Generated Android'}});
  const redeem=await app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invite.json().invitation.code,deviceId:'generated-android',deviceName:'Generated phone',platform:'android'}});assert.equal(redeem.statusCode,200);
  const paired={authorization:'Bearer '+redeem.json().token};assert.equal(redeem.json().scope,'owner');
  const source={id:'generated-api-source',name:'Generated calls',kind:'local-files',platform:'android',deviceId:'generated-android',retention:'archive'};
  assert.equal((await app.inject({method:'POST',url:'/api/sources',headers:paired,payload:source})).statusCode,200);
  const url='/api/sources/'+source.id+'/context';assert.equal((await app.inject(url)).statusCode,401);
  const initial=await app.inject({url,headers:paired});assert.deepEqual(initial.json(),{sourceId:source.id,version:0,description:''});
  const first=await app.inject({method:'PATCH',url,headers:paired,payload:{expectedVersion:0,description}});assert.equal(first.statusCode,200);assert.equal(first.json().description,description);
  assert.deepEqual((await app.inject({method:'PATCH',url,headers:paired,payload:{expectedVersion:0,description}})).json(),first.json());
  assert.equal((await app.inject({method:'PATCH',url,headers:paired,payload:{expectedVersion:0,description:'Concurrent edit'}})).statusCode,409);
  assert.equal((await app.inject({method:'PATCH',url,headers:paired,payload:{expectedVersion:1,description,ownerRelation:'owner'}})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url:'/api/sources',headers:paired,payload:{...source,id:'forged-api-source',sourceContext:{version:1,fingerprint:first.json().fingerprint}}})).statusCode,403);
  for(const access of ['read','write']){const minted=await app.inject({method:'POST',url:'/api/connections/mcp',headers:owner,payload:{serverUrl:'http://127.0.0.1:47832',label:'Generated MCP',access}});assert.equal(minted.statusCode,200);for(const method of ['GET','PATCH'] as const){const reply=await app.inject({method,url,headers:minted.json().config.mcpServers.mote.headers,...(method==='PATCH'?{payload:{expectedVersion:1,description:'Forbidden collector instruction'}}:{})});assert.equal(reply.statusCode,403);}}
  assert.deepEqual((await app.inject({url,headers:owner})).json(),first.json());
});

test('a tail SQL failure during source context write rolls back declarations and source metadata while preserving existing materials',async t=>{
 const {sources,store,materials,sourceId}=await fixture(t);await sources.update(sourceId,{enabled:true});
 const first=await sources.upsert(sourceId,item),published=await materials.publish(draft(sourceId,first.id));
 await sources.register({id:'generated-other-context',name:'Generated unaffected',kind:'custom',deviceId:'generated-device',platform:'import'});
 const other=await sources.upsert('generated-other-context',item),untouched=await materials.publish(draft('generated-other-context',other.id));
 const snapshot=async ()=>Object.fromEntries(await Promise.all(['sources','context_annotations','material_state','memory_provider_evidence_revocations'].map(async table=>[table,await store.db.all('SELECT * FROM '+table+' r ORDER BY to_jsonb(r)')])));
 const before=await snapshot();
 await store.db.exec(`CREATE FUNCTION generated_context_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${sourceId}' THEN RAISE EXCEPTION 'Generated context write tail failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER generated_context_tail BEFORE UPDATE OF config_json ON sources FOR EACH ROW EXECUTE FUNCTION generated_context_tail();`);
 await assert.rejects(async ()=>await sources.updateContext(sourceId,{expectedVersion:0,description}),/Generated context write tail failure/);
 assert.deepEqual(await snapshot(),before);assert.equal(store.db.inTransaction,false);assert.equal((await materials.get(published.ref))?.revision,published.revision);assert.ok(await materials.get(untouched.ref));
 await store.db.exec('DROP TRIGGER generated_context_tail ON sources; DROP FUNCTION generated_context_tail()');
 const saved=await sources.updateContext(sourceId,{expectedVersion:0,description});assert.equal(saved.version,1);assert.equal((await materials.get(published.id))?.revision,published.revision);
 assert.deepEqual(await sources.updateContext(sourceId,{expectedVersion:0,description}),saved);assert.ok(await materials.get(untouched.ref));
});

test('forward-only sourceContext and ownerRelation updates keep published memories and old materials queryable without 409 deadlock',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-source-context-forward-e2e-')),token='generated-forward-owner-token',headers={authorization:'Bearer '+token};
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://fixture.invalid',apiKey:'fixture-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{
  const {startBridge}=await import('../../../packages/agent/dist/bridge.js');
  const bridge=await startBridge(node.featureServices.archiveReader,input,20);
  try{
   const call=async(tool:string,args:Record<string,unknown>={})=>{const response=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;};
   const found=await call('search_context',{query:'walk'});
   assert.ok(found.data.length>0);
   const read=await call('evidence',{ids:[found.data[0].id]});
   assert.equal(read.data.length,1);
   return {answer:'Generated answer reading historical Material after forward source update',citations:[{id:read.data[0].id,capturedAt:read.data[0].capturedAt,appName:'Generated',excerpt:read.data[0].ocrText}],trace:bridge.trace,runId:randomUUID(),evidenceDependencies:bridge.evidenceDependencies,sourceContextDependencies:bridge.sourceContextDependencies};
  }finally{await bridge.close();}
 }}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const sourceId='generated-forward-source';
 await node.sources.register({id:sourceId,name:'Generated forward source',kind:'custom',deviceId:'generated-device',platform:'import',ownerRelation:'owner'});
 await node.sources.updateContext(sourceId,{expectedVersion:0,description:'Generated v1 description'});
 const firstCapture=await node.sources.upsert(sourceId,item);
 await node.materialOrganizer.tick(50);
 const m1=(await node.materials.list({sourceId})).items[0]!;
 const rawOnly=await node.sources.upsert(sourceId,{...item,externalId:'raw-only',text:'Generated raw participant plans a hike.'});
 const m1Anchor=(await node.materials.evidence(await node.materials.evidenceIds(m1.ref))).find(record=>record.ocrText.includes('I plan to walk'))!.id;
 const memories=node.featureServices.evidenceReader.memories;
 const extractPublish=async (id:string,quote:string)=>{
  const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated memory '+id.slice(0,6),statement:'Generated fact ['+id+']',uncertainty:'Fixture',evidenceIds:[id],evidence:[{id,quote}]}]}),citations:[{id,capturedAt:item.observedAt,appName:'Generated',excerpt:quote}],trace:[],runId:randomUUID()});
  const saved=(await memories.extract(result,'fixture')).items[0];
  return await memories.publish(saved.id,saved.version);
 };
 const memMaterial=await extractPublish(m1Anchor,item.text);
 await node.featureServices.evidenceReader.assertMemoryReadable([memMaterial]);
 const memRaw=await extractPublish(rawOnly.id,'Generated raw participant plans a hike.');
 await node.sources.updateContext(sourceId,{expectedVersion:1,description:'Generated v2 description'});
 await node.sources.update(sourceId,{ownerRelation:'third_party'});
 assert.equal((await node.materials.get(m1.id))?.revision,m1.revision);
 assert.equal((await node.materials.get(m1.id))?.attributionContext?.ownerRelation,'owner');
 assert.equal((await node.materials.get(m1.id))?.attributionContext?.sourceContexts?.[0].version,1);
 assert.equal((await memories.get(memMaterial.id)).status,'published');
 assert.equal((await memories.get(memRaw.id)).status,'published');
 const listReply=await node.app.inject({url:'/api/memories',headers});
 assert.equal(listReply.statusCode,200,listReply.body);
 assert.deepEqual(new Set(listReply.json().items.map((m:{id:string})=>m.id)),new Set([memMaterial.id,memRaw.id]));
 await node.featureServices.evidenceReader.assertMemoryReadable([memMaterial]);
 const detailMat=await node.featureServices.archiveReader.memories!({id:memMaterial.id,includeEvidence:true});
 assert.equal(detailMat.items.length,1);assert.equal(detailMat.sourceSpans?.length,1);
 const detailRaw=await node.featureServices.archiveReader.memories!({id:memRaw.id,includeEvidence:true});
 assert.equal(detailRaw.items.length,1);assert.equal(detailRaw.sourceSpans?.length,1);
 const catalogReceipt=(await node.featureServices.evidenceReader.memoryCatalogMetadata({memoryWork:{members:[{id:m1Anchor,materialRef:m1.ref,sourceId,attributionContext:(await node.materials.evidence([m1Anchor]))[0].attributionContext}]}}))!;
 assert.equal(await node.featureServices.evidenceReader.memoryCatalogMetadataAllowed(catalogReceipt),true,'Memory catalog validation accepts frozen historical Material declarations');
 const queryReply=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'What was planned for the walk?'}});
 assert.equal(queryReply.statusCode,200,queryReply.body);
 const secondCapture=await node.sources.upsert(sourceId,{...item,externalId:'second-call'});
 const m2=await node.materials.publish(draft(sourceId,secondCapture.id,'second-call'));
 assert.equal(m2.attributionContext?.ownerRelation,'third_party');
 assert.equal(m2.attributionContext?.sourceContexts?.[0].version,2);
 assert.equal(m2.attributionContext?.sourceContexts?.[0].description,'Generated v2 description');
});
