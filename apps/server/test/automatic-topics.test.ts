import {rejectPgWrites} from './fixtures/pg-writer.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import type {TopicAuthority} from '../src/automatic-topics.js';
const at='2026-10-01T10:00:00.000Z';
async function fixture(t:TestContext){
 const dataDir=mkdtempSync(join(tmpdir(),'mote-auto-topics-'));
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-topics-owner-token-1234567890',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 const start=async()=>{const n=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No real model');},close:async()=>{}}});await n.app.ready();return n;};
 let n=await start();const headers={authorization:'Bearer '+config.privateCredential!.token};
 t.after(async()=>{await n.app.close();rmSync(dataDir,{recursive:true,force:true});});
 const seed=async(text:string)=>{const id=randomUUID();assert.equal((await n.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'fixture',deviceName:'Generated',platform:'android',capturedAt:at,text}})).statusCode,201);
 const r=await fixtureMemoryResult(n.memories,{answer:JSON.stringify({memories:[{title:text,statement:text+' ['+id+']',uncertainty:'Synthetic evidence, not a user fact',evidenceIds:[id]}]}),citations:[{id,capturedAt:at,appName:'Generated',excerpt:text}],trace:[],runId:randomUUID()});const saved=(await n.memories.extract(r,'fixture')).items[0];return await n.memories.publish(saved.id);};
 const api=async(path:string)=>{const r=await n.app.inject({url:path,headers});assert.equal(r.statusCode,200,r.body);return r.json();};
 return {get n(){return n;},seed,api,headers,restart:async()=>{await n.app.close();n=await start();}};
}
const authority=(controller=new AbortController()):TopicAuthority=>({admissionId:'original-generated-admission',signal:controller.signal,assertCurrent:()=>{controller.signal.throwIfAborted();}});
const output=(ids:string[])=>({trees:[{id:'projects',label:'Generated project topics',nodes:[{id:'planning',label:'Generated planning',memoryIds:ids},{id:'review',label:'Generated review',memoryIds:ids.slice(0,1)}]},{id:'practices',label:'Generated practice topics',nodes:[{id:'checklists',label:'Generated checklists',memoryIds:ids.slice(0,1)}]}]});

test('topic directory and node browsing materialize one Memory snapshot per batch read',async t=>{
 const f=await fixture(t),service=f.n.featureServices.contextTrees.automatic!,ids:string[]=[];
 for(let index=0;index<30;index++)ids.push((await f.seed('Synthetic topic input '+index)).id);
 service.register({id:'fixture',version:'1',classify:async()=>output(ids)});
 await service.classify({operationId:'snapshot-count',classifierId:'fixture',memoryIds:ids},authority());
 const reads=t.mock.method(f.n.store.db,'all');
 const snapshots=()=>reads.mock.calls.filter(({arguments:[sql]})=>/FROM memories\b/.test(sql)&&/SELECT (?:id,)?json/.test(sql)).length;
 const catalog=await f.api('/api/context-trees'),trees=catalog.items.filter((tree:any)=>tree.id.startsWith('auto.')),directorySnapshots=snapshots();
 assert.equal(trees.length,2);reads.mock.resetCalls();
 const page=await f.api(`/api/context-trees/${trees[0].id}/nodes/planning?limit=100`),nodeSnapshots=snapshots();
 assert.deepEqual(page.items.map((memory:any)=>memory.id).sort(),[...ids].sort());assert.equal(page.nextCursor,null);
 t.diagnostic(`30 inputs: directory=${directorySnapshots}, node=${nodeSnapshots} full Memory snapshot materializations`);
 assert.ok(directorySnapshots<=1,`directory materialized ${directorySnapshots} snapshots for one batch`);
 assert.ok(nodeSnapshots<=3,`node browsing materialized ${nodeSnapshots} snapshots for one batch`);
});

test('excluding a topic input immediately hides derived topic trees',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic first permission input'),b=await f.seed('Synthetic second permission input'),service=f.n.featureServices.contextTrees.automatic!;
 service.register({id:'fixture',version:'1',classify:async()=>output([a.id,b.id])});
 await service.classify({operationId:'permission-during-read',classifierId:'fixture',memoryIds:[a.id,b.id]},authority());
 assert.equal((await f.api('/api/context-trees')).items.some((tree:any)=>tree.id.startsWith('auto.')),true);
 await f.n.store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1 AND deleted_at IS NULL", [a.evidenceIds[0]]);
 assert.equal((await f.api('/api/context-trees')).items.some((tree:any)=>tree.id.startsWith('auto.')),false);
});

test('generated classification persists multi-tree references without copying Memory and resumes exact admitted operation',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic checklist proposal'),b=await f.seed('Synthetic review plan');let calls=0;
 const classifier={id:'fixture',version:'1',classify:async()=>{calls++;return output([a.id,b.id]);}};
 f.n.featureServices.contextTrees.automatic!.register(classifier);
 const count=(await f.n.store.db.get('SELECT count(*) n FROM memories'))!.n;
 const input={operationId:'operation-one',classifierId:'fixture',memoryIds:[a.id,b.id]};
 await f.n.featureServices.contextTrees.automatic!.classify(input,authority());
 const catalog=await f.api('/api/context-trees'),trees=catalog.items.filter((x:any)=>x.id.startsWith('auto.'));assert.equal(trees.length,2);
 for(const tree of trees){const page=await f.api(`/api/context-trees/${tree.id}/nodes/${tree.nodes[1]?.id??tree.nodes[0].id}`);assert.deepEqual(page.items.map((x:any)=>x.id),[a.id]);}
 assert.equal((await f.n.store.db.get('SELECT count(*) n FROM memories'))!.n,count);
 const stored=String((await f.n.store.db.get("SELECT metadata_json::text AS json FROM pipeline_work_queue WHERE kind='topic_batch'"))!.json);assert.ok(!stored.includes(a.statement));assert.ok(!stored.includes(a.uncertainty));
 await f.restart();f.n.featureServices.contextTrees.automatic!.register(classifier);
 await f.n.featureServices.contextTrees.automatic!.classify(input,authority());assert.equal(calls,1,'restart and duplicate delivery do not call model again');
 assert.deepEqual((await f.api('/api/context-trees')).items, catalog.items);
 await assert.rejects(f.n.featureServices.contextTrees.automatic!.classify(input,{...authority(),admissionId:'different-admission'}),/identity conflict/);
});

test('deleting an unassigned input hides every derived label, surviving references cannot keep it alive',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic member'),b=await f.seed('Synthetic contextual input');const service=f.n.featureServices.contextTrees.automatic!;
 service.register({id:'fixture',version:'1',classify:async()=>output([a.id])});
 await service.classify({operationId:'delete-dependency',classifierId:'fixture',memoryIds:[a.id,b.id]},authority());
 const tree=(await f.api('/api/context-trees')).items.find((x:any)=>x.id.startsWith('auto.'));assert.ok(tree);
 await f.n.memories.delete(b.id);
 assert.equal((await f.api('/api/context-trees')).items.some((x:any)=>x.id.startsWith('auto.')),false);
 assert.equal((await f.n.app.inject({url:`/api/context-trees/${tree.id}/nodes/planning`,headers:f.headers})).statusCode,404);
 assert.equal((await f.n.memories.get(a.id)).statement,a.statement);
});

test('late model output after stop, input mutation or classifier disposal never publishes labels',async t=>{
 for(const action of ['stop','delete','dispose'] as const){
  const f=await fixture(t),a=await f.seed('Synthetic late result '+action),service=f.n.featureServices.contextTrees.automatic!,controller=new AbortController();
  let release!:(value:unknown)=>void,started!:()=>void;const begun=new Promise<void>(r=>started=r);
  const dispose=service.register({id:'fixture',version:'1',classify:async()=>{started();return new Promise(r=>release=r);}});
  const run=service.classify({operationId:'late-'+action,classifierId:'fixture',memoryIds:[a.id]},authority(controller));await begun;
  if(action==='stop')controller.abort();else if(action==='delete')await f.n.memories.delete(a.id);else dispose();
  release(output([a.id]));await assert.rejects(run);
  assert.equal((await f.n.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,0);
 }
});

test('empty output is durable success; unknown IDs, cycles, duplicate references and network errors are retryable failures',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic empty case'),service=f.n.featureServices.contextTrees.automatic!;let mode='empty',calls=0;
 service.register({id:'fixture',version:'1',classify:async()=>{calls++;if(mode==='offline')throw Error('fixture offline');if(mode==='empty')return {trees:[]};const result=output([a.id]);if(mode==='unknown')result.trees[0].nodes[0].memoryIds=[randomUUID()];if(mode==='duplicate')result.trees[0].nodes[0].memoryIds=[a.id,a.id];if(mode==='cycle')(result.trees[0].nodes[0] as any).parentId='planning';return result;}});
 const input={operationId:'empty',classifierId:'fixture',memoryIds:[a.id]};await service.classify(input,authority());await service.classify(input,authority());assert.equal(calls,1);
 for(mode of ['unknown','duplicate','cycle','offline'])await assert.rejects(service.classify({...input,operationId:'bad'},authority()));
 assert.equal((await f.n.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,1);
 mode='valid';await service.classify({...input,operationId:'bad'},authority());assert.equal((await service.trees()).length,2);
});

test('concurrent duplicate work, unavailable classifiers and invalid original admission do not invoke another model',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic concurrent input'),service=f.n.featureServices.contextTrees.automatic!;
 const input={operationId:'concurrent',classifierId:'fixture',memoryIds:[a.id]};await assert.rejects(service.classify(input,authority()),/unavailable/);
 let release!:(value:unknown)=>void,started!:()=>void,calls=0;const begun=new Promise<void>(r=>started=r);
 service.register({id:'fixture',version:'1',classify:async()=>{calls++;started();return new Promise(r=>release=r);}});
 await assert.rejects(service.classify(input,{...authority(),assertCurrent:()=>{throw Error('epoch revoked');}}),/epoch revoked/);
 const run=service.classify(input,authority());await begun;await assert.rejects(service.classify(input,authority()),/already running/);await assert.rejects(service.classify({...input,operationId:'other-concurrent'},authority()),/snapshot is already/);release(output([a.id]));await run;assert.equal(calls,1);
});


test('pagination preserves exact membership; correction invalidates labels and unauthorized HTTP cannot list them',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic first page'),b=await f.seed('Synthetic second page'),service=f.n.featureServices.contextTrees.automatic!;
 service.register({id:'fixture',version:'1',classify:async()=>output([a.id,b.id])});
 await service.classify({operationId:'pages',classifierId:'fixture',memoryIds:[a.id,b.id]},authority());
 const tree=(await service.trees())[0],base=`/api/context-trees/${tree.id}/nodes/planning?limit=1`;
 const first=await f.api(base);assert.equal(first.items.length,1);assert.ok(first.nextCursor);
 const second=await f.api(base+'&cursor='+encodeURIComponent(first.nextCursor));assert.equal(second.items.length,1);assert.notEqual(first.items[0].id,second.items[0].id);
 assert.equal((await f.n.app.inject({url:'/api/context-trees'})).statusCode,401);
 await f.n.memories.correct(b.id,{version:b.version,title:'Synthetic correction',statement:'Synthetic owner correction',uncertainty:'fixture'});
 assert.deepEqual(await service.trees(),[]);
 assert.equal((await f.n.app.inject({url:base+'&cursor='+encodeURIComponent(first.nextCursor),headers:f.headers})).statusCode,404);
});


test('new operation for the exact classifier/input atomically replaces references; replay cannot revive old labels',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic replacement'),service=f.n.featureServices.contextTrees.automatic!;let empty=false;
 service.register({id:'fixture',version:'1',classify:async()=>empty?{trees:[]}:output([a.id])});
 const input={operationId:'original',classifierId:'fixture',memoryIds:[a.id]};await service.classify(input,authority());const original=await service.trees();assert.equal(original.length,2);
 empty=true;await service.classify({...input,operationId:'replacement'},authority());assert.deepEqual(await service.trees(),[]);
 await service.classify(input,authority());assert.deepEqual(await service.trees(),[],'lost ACK retry must not restore original labels');
 empty=false;await service.classify({...input,operationId:'next'},authority());assert.deepEqual(await service.trees(),original,'same input restores stable tree identities without duplicates');
 assert.equal((await f.n.store.db.get("SELECT count(*) n FROM memory_control_state WHERE kind='topic_head'"))!.n,1);
 assert.equal((await f.n.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,3);
});


test('classifier removal during asynchronous directory read cannot publish its old labels',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic plugin withdrawal'),service=f.n.featureServices.contextTrees.automatic!;
 const dispose=service.register({id:'fixture',version:'1',classify:async()=>output([a.id])});
 await service.classify({operationId:'remove-during-read',classifierId:'fixture',memoryIds:[a.id]},authority());
 const reading=service.trees();dispose();assert.deepEqual(await reading,[]);
});


test('topic payloads have exact byte accounting and a failed replacement preserves the previous visible head',async t=>{
 const f=await fixture(t),a=await f.seed('Synthetic quota input');
 const classifier={id:'fixture',version:'1',classify:async()=>output([a.id])};f.n.featureServices.contextTrees.automatic!.register(classifier);
 const input={operationId:'quota-original',classifierId:'fixture',memoryIds:[a.id]};
 const beforeQueue=await f.n.store.tableBytes('pipeline_work_queue'),beforeHeads=await f.n.store.tableBytes('memory_control_state');
 await f.n.featureServices.contextTrees.automatic!.classify(input,authority());
 const original=await f.n.featureServices.contextTrees.automatic!.trees(),row=(await f.n.store.db.get("SELECT metadata_json::text AS json FROM pipeline_work_queue WHERE kind='topic_batch'"))!;
 await f.n.store.stats();
 // Each table is charged for its actual PostgreSQL tuples, including JSONB.
 assert.ok(String(row.json).includes(input.operationId));
 const stored=await f.n.store.db.get("SELECT pg_column_size(q) AS bytes FROM pipeline_work_queue q WHERE kind='topic_batch'");
 const head=await f.n.store.db.get("SELECT pg_column_size(h) AS bytes FROM memory_control_state h WHERE kind='topic_head'");
 assert.ok(Number(stored!.bytes)>0&&Number(head!.bytes)>0);
 assert.equal(await f.n.store.tableBytes('pipeline_work_queue')-beforeQueue,stored!.bytes);
 assert.equal(await f.n.store.tableBytes('memory_control_state')-beforeHeads,head!.bytes);
 for(let index=0;index<12;index++){const response=await f.n.app.inject({method:'POST',url:'/api/notes',headers:f.headers,payload:{id:randomUUID(),deviceId:'fixture-padding',deviceName:'Generated quota filler',platform:'android',capturedAt:at,text:'Synthetic quota padding '.repeat(4000)}});assert.equal(response.statusCode,201,response.body);}
 await f.restart();const recover=await rejectPgWrites(f.n.store,'pipeline_work_queue','INSERT','topic_batch');f.n.featureServices.contextTrees.automatic!.register(classifier);
 await assert.rejects(f.n.featureServices.contextTrees.automatic!.classify({...input,operationId:'quota-replacement'},authority()),/Generated PostgreSQL write failure/);await recover();
 assert.deepEqual(await f.n.featureServices.contextTrees.automatic!.trees(),original);
 assert.equal((await f.n.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='topic_batch'"))!.n,1);
 assert.equal((await f.n.store.db.get("SELECT content_text AS operation_id FROM memory_control_state WHERE kind='topic_head'"))!.operation_id,input.operationId);
});

test('catalog reads unique current dependencies in bulk, including unassigned and shared inputs',async t=>{
 const f=await fixture(t),topics=f.n.contextTrees.automatic!,db=f.n.store.db;
 const shared=await f.seed('Generated shared background'),members=[];
 for(let i=0;i<12;i++)members.push(await f.seed('Generated member '+i));
 const expired=members[0]!,stale=members[1]!,changed=members[2]!;
 // This input was already outside the owner archive's validity window when
 // classified. Its digest still matches, so a body-only check would leak it.
 await db.run("UPDATE memories SET valid_until=$1,json=jsonb_set(json,'{validUntil}',to_jsonb($2::text)) WHERE id=$3", ['2000-01-01T00:00:00Z','2000-01-01T00:00:00Z',expired.id]);
 topics.register({id:'bulk',version:'1',classify:async({memories})=>{
  const member=memories.find(m=>m.id!==shared.id)!;
  return {trees:output([member.id]).trees.map(tree=>({...tree,label:member.title}))};
 }});
 for(const member of members)await topics.classify({operationId:randomUUID(),classifierId:'bulk',memoryIds:[shared.id,member.id]},authority());
 await db.run("UPDATE memories SET status='stale',json=jsonb_set(json,'{status}',to_jsonb('stale'::text)) WHERE id=$1", [stale.id]);
 await db.run("UPDATE memories SET json=jsonb_set(json,'{statement}',to_jsonb('Generated replacement without version bump'::text)) WHERE id=$1", [changed.id]);
 const pages=t.mock.method(f.n.evidenceReader,'memoryPageAsync'),singles=t.mock.method(f.n.evidenceReader,'memoryAsync');
 const cards=t.mock.method(f.n.memories,'getMany'),proofs=t.mock.method(f.n.memories,'lineageEvidence');
 const queries=t.mock.method(db,'all'),singular=t.mock.method(db,'get');
 const directory=async(query='')=>(await f.api('/api/context-trees'+query)).items.filter((item:{id:string})=>item.id.startsWith('auto.'));
 const trees=await directory(),labels=trees.map((tree:{label:string})=>tree.label).sort();
 assert.deepEqual(labels,members.slice(3).flatMap(m=>[m.title,m.title]).sort());
 assert.equal(cards.mock.callCount(),1);
 assert.equal(proofs.mock.callCount(),1);
 const [anchors]=proofs.mock.calls[0]!.arguments;
 assert.equal(anchors.filter(id=>id===shared.evidenceIds[0]).length,1);
 for(const hidden of [expired,stale])assert.ok(!anchors.includes(hidden.evidenceIds[0]!));
 assert.equal(pages.mock.callCount(),0);
 assert.equal(singles.mock.callCount(),0);
 const statements=[...queries.mock.calls,...singular.mock.calls].map(call=>call.arguments[0]);
 assert.equal(statements.filter(sql=>sql.includes("kind='topic_head'")).length,2,'one ordered read and one bulk head fence');
 assert.equal(statements.filter(sql=>/FROM memories WHERE id=\$1/.test(sql)).length,0);
 assert.deepEqual(await directory('?deviceId=fixture'),trees);
 assert.deepEqual(await directory('?deviceId=outside'),[]);
 assert.equal(pages.mock.callCount(),0,'navigation also uses the bulk owner filter');
 await db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1", [shared.evidenceIds[0]]);
 assert.deepEqual(await directory(),[],'a newly excluded unassigned input revokes every dependent label');
 assert.equal((await f.n.app.inject({headers:f.headers,url:'/api/context-trees/'+trees[0].id+'/nodes/planning'})).statusCode,404);
});

test('a late permission change in a different batch invalidates earlier labels before return',async t=>{
 const f=await fixture(t),topics=f.n.contextTrees.automatic!;
 const a=await f.seed('Generated first input'),b=await f.seed('Generated second input');
 topics.register({id:'fence',version:'1',classify:async({memories:[m]})=>({trees:output([m!.id]).trees.map(tree=>({...tree,label:m!.title}))})});
 for(const memory of [a,b])await topics.classify({operationId:randomUUID(),classifierId:'fence',memoryIds:[memory.id]},authority());
 const original=await topics.trees();assert.equal(original.length,4);
 const first=original[0]!.label===a.title?a:b;
 let calls=0;
 const result=await topics.trees(async()=>{
  if(++calls===4){
   await Promise.resolve();
   await f.n.store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb),privacy_excluded=true WHERE id=$1", [first.evidenceIds[0]]);
  }
  return true;
 });
 assert.equal(calls,4,'two visibility passes per batch, independent of tree count');
 assert.deepEqual(result,original.slice(2),'all batches are revalidated after the last asynchronous provider');
 assert.deepEqual(await topics.trees(),result);
});

test('directory publication rechecks head replacement and exact original proof after asynchronous reads',async t=>{
 const f=await fixture(t),topics=f.n.contextTrees.automatic!,db=f.n.store.db;
 const a=await f.seed('Generated concurrent source'),b=await f.seed('Generated second original');
 topics.register({id:'changes',version:'1',classify:async({memories:[m]})=>output([m!.id])});
 for(const item of [a,b])await topics.classify({operationId:item.id,classifierId:'changes',memoryIds:[item.id]},authority());
 assert.equal((await topics.trees()).length,4);
 // Commit both changes after candidate hydration and before the final
 // publication check. Issuing independent pool writes is not an ordering fence.
 let changed=false;
 const reading=topics.trees(async()=>{
  if(!changed){
   changed=true;
   await db.transaction(async tx=>{
    assert.equal((await tx.run("UPDATE memory_control_state SET content_text='replaced' WHERE kind='topic_head' AND content_text=$1",[a.id])).changes,1);
    assert.equal((await tx.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{ocrText}',to_jsonb('Generated modified source'::text)) WHERE id=$1",[b.evidenceIds[0]])).changes,1);
   });
  }
  return true;
 });
 assert.deepEqual(await reading,[],'an unchanged Memory fingerprint cannot authorize modified underlying evidence');
 assert.deepEqual(await topics.trees(),[]);
});

test('shared IDs do not share dependency versions or external visibility across passes',async t=>{
 const f=await fixture(t),registry=f.n.contextTrees,topics=registry.automatic!,reader=f.n.evidenceReader;
 const shared=await f.seed('Generated shared versions'),a=await f.seed('Generated left member'),b=await f.seed('Generated right member');
 topics.register({id:'versions',version:'1',classify:async({memories})=>output(memories.filter(m=>m.id!==shared.id).map(m=>m.id))});
 const classify=(id:string)=>topics.classify({operationId:randomUUID(),classifierId:'versions',memoryIds:[shared.id,id]},authority());
 await classify(a.id);
 const old=await topics.trees();assert.equal(old.length,2);
 await f.n.store.db.run("UPDATE memories SET json=jsonb_set(json,'{version}',to_jsonb($1::int)) WHERE id=$2", [shared.version+1,shared.id]);
 await classify(a.id);await classify(b.id);
 const current=await topics.trees();assert.equal(current.length,4);
 assert.ok(current.every(tree=>!old.some(previous=>previous.id===tree.id)));
 const calls=new Map<string,number>();
 const external=await registry.catalog({
  memoryListStillPresent:async (items,owner)=>await reader.memoryListStillPresent(items,owner),
  async memoryPageAsync(args,owner){
   const id=args!.id!,n=(calls.get(id)??0)+1;calls.set(id,n);
   assert.equal(owner,true);
   if(id==='memory:'+shared.id&&n===2)return {items:[],nextCursor:null};
   return reader.memoryPageAsync(args,owner);
  },
 });
 assert.equal(calls.get('memory:'+shared.id),2,'a separate provider gets one check per ID in each pass');
 assert.equal(external.items.some(tree=>tree.id.startsWith('auto.')),false);
 assert.equal((await topics.trees()).length,4,'a provider decision must not affect another read');
});

test('removing an unassigned dependency from a stored batch cannot narrow its proof',async t=>{
 const f=await fixture(t),topics=f.n.contextTrees.automatic!,db=f.n.store.db;
 const member=await f.seed('Generated assigned input'),other=await f.seed('Generated unassigned input');
 topics.register({id:'integrity',version:'1',classify:async()=>output([member.id])});
 await topics.classify({operationId:'intact',classifierId:'integrity',memoryIds:[member.id]},authority());
 const intact=await topics.trees();assert.equal(intact.length,2);
 await topics.classify({operationId:'damaged',classifierId:'integrity',memoryIds:[member.id,other.id]},authority());
 assert.equal((await topics.trees()).length,4);
 const index=[member.id,other.id].sort().indexOf(other.id);
 const changed=await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json #- ARRAY['dependencies',$1::text] WHERE kind='topic_batch' AND item_id='damaged'", [String(index)]);
 assert.equal(changed.changes,1);
 assert.deepEqual(await topics.trees(),intact);
});
