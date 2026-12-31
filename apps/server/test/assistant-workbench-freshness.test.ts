import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {noteCapture} from '@mote/shared';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantWorkbench} from '../src/assistant-workbench.js';
import {cardFromMemory} from '../src/context-query.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {StoreError} from '../src/evidence-store.js';
import {createLocalMemoryOwnerPublication} from '../src/features/memory/publication.js';
import {FileStore} from '../src/files.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {createContextQuery} from '../src/plugins/query-context.js';
import {SourceItemRecipeCatalog} from '../src/source-item-recipe.js';
import {SourceStore} from '../src/sources.js';
import {fixtureCaptureRefs} from './fixtures/evidence-refs.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const noteAt='2025-01-01T00:00:00.000Z',observedAt='2025-01-02T00:00:00.000Z';

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-freshness-'));
  const store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources);
  const materials=new MaterialStore(store),recipes=new SourceItemRecipeCatalog(store,'1');
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials,undefined,recipes);
  t.after(async()=>{reader.dispose();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const {memories}=reader;
  async function publish(id:string,title:string,at:string){
    // Pin bundle order independently of the Material publication clock.
    const claim={title,statement:title+' ['+id+']',evidenceIds:[id],eventTime:{start:at,precision:'instant',basis:'occurred'}};
    const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[claim]}),runId:randomUUID(),trace:[],
      citations:[{id,capturedAt:at,appName:'Generated',excerpt:''}]});
    const [draft]=(await memories.extract(result,'fixture',{at})).items;
    return memories.publish(draft.id,draft.version,at);
  }
  async function note(){
    const {id}=await store.ingest(noteCapture({id:randomUUID(),deviceId:'fixture',deviceName:'Generated',platform:'import',
      capturedAt:noteAt,text:'Generated note'}));
    return publish(id,'Generated note',noteAt);
  }
  async function capture(sourceId:string){
    await sources.register({id:sourceId,name:'Generated '+sourceId,kind:'custom',deviceId:'fixture',platform:'import'});
    return (await sources.upsert(sourceId,{externalId:'brief',revision:'1',observedAt,kind:'message',layer:'original',text:'Generated '+sourceId})).id;
  }
  return {store,sources,materials,recipes,reader,memories,publish,note,capture};
}

async function materialFixture(t:TestContext){
  const f=await fixture(t),{materials,recipes}=f,original=await f.capture('docs');
  const revise=(text:string,expectedRevision?:string)=>materials.publish({
    id:materialId('docs','brief'),kind:'mote.message',schemaVersion:1,title:'Generated brief',
    origin:{sourceId:'docs',externalId:'brief',deviceId:'fixture'},members:[{id:'doc',kind:'capture',ref:'capture:'+original}],
    blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:['doc']}],
    coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'},
  },{expectedRevision});
  const first=await revise('First edition'),[anchor]=await materials.evidenceIds(first.ref);
  assert.ok(anchor);
  let write:ReturnType<typeof revise>|undefined;
  function replaceDuringPolicy(sourceId:string){
    const lookup=recipes.routesForSourceId.bind(recipes);
    t.mock.method(recipes,'routesForSourceId',async (id:string)=>{
      const routes=await lookup(id);
      if(id===sourceId&&!write){
        write=revise('Second edition',first.revision);
        await write;
      }
      return routes;
    });
  }
  async function assertReplaced(){
    // Policy lookup can convert an exception to a denial. Verify the committed write independently.
    assert.ok(write,'expected a source policy lookup');
    assert.ok((await write).changed);
    assert.equal((await materials.read(first.id)).text.trim(),'Second edition');
    assert.equal(await materials.isCurrentEvidence(anchor),false);
    assert.equal(await f.store.isCurrentEvidence(original),true);
    assert.equal((await materials.read(first.ref)).text.trim(),'First edition');
  }
  return {...f,anchor,replaceDuringPolicy,assertReplaced};
}

test('context bundle refills limit=1 when a Memory anchor retires during discovery',async t=>{
  const {store,sources,reader,memories,note,publish,anchor,replaceDuringPolicy,assertReplaced}=await materialFixture(t);
  const fallback=await note(),first=await publish(anchor,'First edition',observedAt);
  const query=createContextQuery(store,sources,reader);
  const bundle=async ()=>(await query.contextAsync({limit:1})).stableMemories;
  assert.deepEqual(await bundle(),[cardFromMemory(first)]);
  replaceDuringPolicy('docs');
  const delivered=await bundle();
  await assertReplaced();
  assert.equal((await memories.get(first.id)).status,'stale');
  assert.deepEqual(delivered,[cardFromMemory(fallback)]);
});

test('a correction during metadata lookup revokes a retained Memory claim on a released note',async t=>{
  const {store,reader,memories,note}=await fixture(t);
  const card=await note(),[id]=card.evidenceIds;
  assert.equal((await store.delete(id)).deleted,1);
  const [group]=await reader.contextDependencyGroups([card.id]);
  assert.deepEqual(group,[card.id,id]);
  assert.equal(await reader.contextDependenciesAllowed([id]),false);
  assert.equal(await reader.contextDependenciesAllowed(group),true);

  const read=store.evidenceMetadata.bind(store);
  t.mock.method(store,'evidenceMetadata',async (ids:readonly string[])=>{
    const records=await read(ids);
    assert.ok(ids.includes(card.id)&&ids.includes(id));
    await memories.correct(card.id,{version:card.version,title:'Owner correction',statement:'Updated note'});
    return records;
  },{times:1});
  const allowed=await reader.contextDependenciesAllowed(group),old=await memories.get(card.id);
  assert.equal(old.version,card.version+1);
  assert.equal(old.fingerprint,card.fingerprint);
  assert.ok(old.supersededBy);
  const current=await memories.get(old.supersededBy);
  assert.equal(current.correction?.memoryId,card.id);
  assert.equal(await reader.contextDependenciesAllowed([current.id,...current.evidenceIds]),true);
  assert.equal(await reader.contextDependenciesAllowed(group),false);
  assert.equal(allowed,false);
});

test('matter.pause rejects a linked anchor retired while authorizing the preceding capture',async t=>{
  const {store,reader,memories,capture,anchor,replaceDuringPolicy,assertReplaced}=await materialFixture(t);
  const raw=await capture('raw'),matters=new AssistantMatters(store),scope={kind:'all'};
  const workbench=new AssistantWorkbench(store,reader,matters,new AssistantCommitments(store,reader),
    createLocalMemoryOwnerPublication(memories));
  const matter=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated project',scope,evidenceIds:[raw,anchor]},{
    currentEvidence:async ids=>(await reader.evidence(fixtureCaptureRefs([...ids]))).map(r=>({id:r.id,title:r.windowTitle,at:r.capturedAt})),
    currentTask:()=>undefined,
  });
  const request={template:'project',scope,matterId:matter.id},view=await workbench.read(request);
  // Matters sort link IDs. The reader delivers captures before Material anchors.
  assert.ok(Array.isArray(view.data.evidence));
  assert.deepEqual(view.data.evidence.map(row=>row.ref),fixtureCaptureRefs([raw,anchor]));
  const paused=await workbench.command({request,command:view.commands.find(c=>c.id==='matter.pause')});
  assert.equal(paused.data.state,'paused');
  const active=await workbench.command({request,command:paused.commands.find(c=>c.id==='matter.resume')});
  const command=active.commands.find(c=>c.id==='matter.pause');
  assert.ok(command);

  // Wait for the command's initial view so a cache miss cannot move the write into view construction.
  const read=workbench.read.bind(workbench);
  t.mock.method(workbench,'read',async (input:unknown)=>{
    const initial=await read(input);
    replaceDuringPolicy('raw');
    return initial;
  },{times:1});
  const outcome=await workbench.command({request,command}).then(()=>'applied',(error:unknown)=>{
    if(!(error instanceof StoreError))throw error;
    return error.statusCode;
  });
  await assertReplaced();
  const {state,revision}=await matters.get(matter.id);
  assert.deepEqual({outcome,state,revision},{outcome:409,state:'active',revision:command.expectedRevision});
});

function workspace({store,reader,memories}:Awaited<ReturnType<typeof fixture>>){
  const matters=new AssistantMatters(store),workbench=new AssistantWorkbench(store,reader,matters,
    new AssistantCommitments(store,reader),createLocalMemoryOwnerPublication(memories));
  async function project(evidenceIds:string[]){
    const scope={kind:'all'};
    const matter=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated project',scope,evidenceIds},{
      currentEvidence:async ids=>(await reader.evidence(fixtureCaptureRefs([...ids]))).map(r=>({id:r.id,title:r.windowTitle,at:r.capturedAt})),
      currentTask:()=>undefined,
    });
    return {matter,request:{template:'project',scope,matterId:matter.id}};
  }
  return {matters,workbench,project};
}

async function fileMemberFixture(t:TestContext){
  const f=await fixture(t),{reader,sources,materials,recipes,memories}=f,files=reader.files!;
  const doc=await f.capture('docs');
  await sources.register({id:'folder',name:'Generated folder',kind:'local-files',deviceId:'fixture',platform:'import'});
  const {id:file}=await files.revision({sourceId:'folder',sizeBytes:10,item:{externalId:'extra.txt',title:'extra.txt',
    kind:'file',layer:'reference',revision:'1',observedAt}},()=>{});
  const material=await materials.publish({id:materialId('docs','brief'),kind:'mote.message',schemaVersion:1,title:'Generated brief',
    origin:{sourceId:'docs',externalId:'brief',deviceId:'fixture'},
    members:[{id:'doc',kind:'capture',ref:'capture:'+doc},{id:'extra',kind:'capture',ref:'capture:'+file}],
    blocks:[{id:'body',kind:'text',format:'plain',text:'Generated body',memberIds:['doc']}],
    coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  const [anchor]=await materials.evidenceIds(material.ref);
  assert.ok(anchor);
  assert.deepEqual(await memories.dependencyIds(anchor),[anchor,doc]);
  assert.equal(await files.readableFile(file),file);
  assert.equal(await reader.contextDependenciesAllowed([anchor]),true);

  const ws=workspace(f),{workbench}=ws;
  async function revokeDuringCommand(payload:unknown,memoryId?:string){
    // Start cold. Exclude both the initial view and any post-write refresh.
    let checking=false,trigger=memoryId?undefined:'raw';
    const read=workbench.read.bind(workbench);
    t.mock.method(workbench,'read',async (input:unknown)=>{
      checking=false;
      const view=await read(input);
      checking=true;
      return view;
    });
    if(memoryId){
      // Arm only after the command's own detail discovery returned this card.
      const page=reader.memoryPageAsync.bind(reader);
      t.mock.method(reader,'memoryPageAsync',async (...args:Parameters<typeof page>)=>{
        const result=await page(...args);
        if(checking&&args[0]?.level==='detail'&&result.items.some(item=>item.id===memoryId))trigger='docs';
        return result;
      });
    }
    const lookup=recipes.routesForSourceId.bind(recipes);
    let write:ReturnType<typeof sources.update>|undefined;
    t.mock.method(recipes,'routesForSourceId',async (id:string)=>{
      const routes=await lookup(id);
      if(checking&&id===trigger&&!write){
        write=sources.update('folder',{enabled:false});
        await write;
      }
      return routes;
    });
    const outcome=await workbench.command(payload).then(()=>'applied',(error:unknown)=>{
      if(!(error instanceof StoreError))throw error;
      return error.statusCode;
    });
    assert.ok(write,'expected the command policy check to pause the file source');
    await write;
    assert.equal((await sources.getSource('folder')).enabled,false);
    assert.equal(await files.readableFile(file),undefined);
    assert.equal((await materials.get(material.id))?.revision,material.revision);
    assert.equal(await materials.isCurrentEvidence(anchor),true);
    assert.equal(await reader.contextDependenciesAllowed([anchor]),false);
    return outcome;
  }
  return {...f,...ws,anchor,revokeDuringCommand};
}

test('matter.pause rejects loss of a Material member file while authorizing the preceding capture',async t=>{
  const {capture,anchor,project,matters,revokeDuringCommand}=await fileMemberFixture(t);
  const {matter,request}=await project([await capture('raw'),anchor]);
  const command={id:'matter.pause',apiVersion:'1',matterId:matter.id,expectedRevision:matter.revision};
  const outcome=await revokeDuringCommand({request,command});
  const {state,revision}=await matters.get(matter.id);
  assert.deepEqual({outcome,state,revision},{outcome:409,state:'active',revision:matter.revision});
});

test('memory.correct rejects loss of a Material member file during the command recheck',async t=>{
  const {memories,publish,anchor,revokeDuringCommand}=await fileMemberFixture(t);
  const card=await publish(anchor,'Generated body',observedAt);
  const request={template:'person',scope:{kind:'all'},personMemoryId:card.id};
  const command={id:'memory.correct',apiVersion:'1',memoryId:card.id,version:card.version};
  const outcome=await revokeDuringCommand({request,command,input:{title:'Correction',statement:'Updated body'}},card.id);
  const {version,supersededBy}=await memories.get(card.id);
  assert.deepEqual({outcome,version,supersededBy,count:await memories.count()},
    {outcome:409,version:card.version,supersededBy:undefined,count:1});
});

test('workbench discovery refills all 20 places when the leading Memory anchor retires',async t=>{
  const f=await materialFixture(t),{store,memories,anchor}=f,{workbench}=workspace(f);
  const expected:string[]=[];
  for(let i=0;i<20;i++)expected.push((await f.note()).id);
  const first=await f.publish(anchor,'First edition',observedAt);
  assert.equal((await memories.page({limit:1})).items[0].id,first.id);
  f.replaceDuringPolicy('docs');
  // A transaction bypasses the shared view cache and revision retry.
  const view=await store.db.transaction(()=>workbench.read({template:'project',scope:{kind:'all'}}));
  await f.assertReplaced();
  assert.equal((await memories.get(first.id)).status,'stale');
  assert.ok(Array.isArray(view.data.memories));
  const ids=view.data.memories.map(row=>row.id).sort(),statuses=view.spec.components.flatMap(c=>c.type==='status'?[c.textKey]:[]);
  assert.deepEqual({ids,statuses},{ids:expected.sort(),statuses:[]});
});

test('a current note sharing a retired anchor ID keeps its matter and commands visible',async t=>{
  const f=await materialFixture(t),{store,reader,anchor}=f,{project,workbench}=workspace(f);
  f.replaceDuringPolicy('docs');
  await reader.contextDependenciesAllowed([anchor]);
  await f.assertReplaced();
  assert.deepEqual(await reader.evidence(fixtureCaptureRefs([anchor])),[]);
  const note=await store.ingest(noteCapture({id:anchor,deviceId:'fixture',deviceName:'Generated',platform:'import',
    capturedAt:noteAt,text:'Generated independent note'}));
  assert.equal(note.duplicate,false);
  assert.deepEqual((await reader.evidence(fixtureCaptureRefs([anchor]))).map(r=>r.source),['note']);
  assert.equal(await reader.memories.isCurrentEvidence(anchor),true);
  assert.equal(await reader.contextDependenciesAllowed([anchor]),true);
  const {matter,request}=await project([anchor]),view=await workbench.read(request);
  assert.equal(view.data.goal,matter.goal);
  assert.ok(view.commands.some(c=>c.id==='matter.pause'&&c.matterId===matter.id));
});
