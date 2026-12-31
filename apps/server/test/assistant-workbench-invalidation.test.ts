import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import type {WorkspaceRequest,WorkspaceView} from '@mote/shared';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantWorkbench} from '../src/assistant-workbench.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {createLocalMemoryOwnerPublication} from '../src/features/memory/publication.js';
import {FileStore} from '../src/files.js';
import {readAllProjectionRevisions} from '../src/projection-revisions.js';
import {SourceStore} from '../src/sources.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const scope={kind:'all',timeZone:'Asia/Shanghai'} as const;
const project={template:'project',scope} as const;
const capturedAt='2026-09-01T01:00:00.000Z',boundary='2026-09-02T03:14:15.123Z';
const beat={deviceId:'fixture',deviceName:'Generated',platform:'import',status:'capturing',queueDepth:0} as const;

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-invalidation-'));
  const store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources);
  const reader=new EvidenceReader(store,sources,files),{memories}=reader;
  t.after(async()=>{reader.dispose();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  t.mock.timers.enable({apis:['Date'],now:Date.parse(boundary)-1});
  const matters=new AssistantMatters(store),commitments=new AssistantCommitments(store,reader);
  const create=()=>new AssistantWorkbench(store,reader,matters,commitments,createLocalMemoryOwnerPublication(memories));
  const workbench=create(),read=(request:WorkspaceRequest=project)=>workbench.read(request);
  const quote='Generated plan to send the brief';
  await sources.register({id:'briefs',name:beat.deviceName,kind:'custom',deviceId:beat.deviceId,platform:beat.platform});
  const {id}=await sources.upsert('briefs',{externalId:'plan',revision:'1',observedAt:capturedAt,
    kind:'message',layer:'original',text:quote});
  async function publish(validity:{validFrom?:string;validUntil?:string}={}){
    const claim={title:'Generated plan',statement:quote+' ['+id+']',evidenceIds:[id],...validity};
    const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[claim]}),trace:[],runId:randomUUID(),
      citations:[{id,capturedAt,appName:beat.deviceName,excerpt:quote}]});
    const [draft]=(await memories.extract(result,'fixture')).items;
    return memories.publish(draft.id,draft.version);
  }
  const commit=(at?:string)=>commitments.publish({kind:'commitment',commitmentId:randomUUID(),eventId:randomUUID(),
    occurredAt:null,summary:quote,evidence:[{id,quote,offset:0}],evidenceDependencies:{version:1,complete:true,ids:[id]},
    changes:{title:'Send the brief',status:'confirmed',deadline:at?{text:'Agreed deadline',at}:null}},undefined,scope,()=>{});
  return {store,sources,files,reader,matters,commitments,create,read,publish,commit};
}

const statuses=(view:WorkspaceView)=>view.spec.components.filter(c=>c.type==='status');
function rows(view:WorkspaceView,key:'memories'|'commitments'):Record<string,unknown>[]{
  const items=view.data[key];
  assert.ok(Array.isArray(items),key);
  return items;
}

test('a repeat heartbeat updates device contact without rebuilding any warm project list',async t=>{
  const {store,files,reader,matters,commitments,read,publish,commit}=await fixture(t);
  const card=await publish(),item=await commit();
  await store.heartbeat(beat);
  const memory=t.mock.method(reader,'workbenchMemoryDetails'),timeline=t.mock.method(commitments,'page');
  const candidates=t.mock.method(files,'listCandidateIds'),choices=t.mock.method(matters,'page');
  const work=()=>({memories:memory.mock.callCount(),commitments:timeline.mock.callCount(),
    files:candidates.mock.callCount(),matters:choices.mock.callCount()});
  const cold=structuredClone(await read());
  assert.deepEqual(statuses(cold),[]);
  assert.deepEqual(rows(cold,'memories').map(row=>row.id),[card.id]);
  assert.deepEqual(rows(cold,'commitments').map(row=>row.id),[item.id]);
  const once={memories:1,commitments:1,files:1,matters:1};
  assert.deepEqual(work(),once);
  t.mock.timers.setTime(Date.now()+5000);
  assert.deepEqual(await read(),cold);
  assert.deepEqual(work(),once,'control read before the heartbeat');

  // Both reads bracketing the write see the same clock and exact request.
  const before=await readAllProjectionRevisions(store.db),revision=await store.publishedWorkspaceRevision();
  await store.heartbeat(beat);
  assert.deepEqual(await store.devices(),[{...beat,lastSeenAt:new Date().toISOString()}]);
  const after=await readAllProjectionRevisions(store.db);
  assert.ok(after.connections>before.connections&&after.nav>before.nav,'device subscribers still receive updates');
  assert.deepEqual(await read(),cold);
  t.diagnostic(JSON.stringify({changed:Object.keys(after).filter(k=>before[k]!==after[k]).sort(),
    workspaceRevisionChanged:!isDeepStrictEqual(revision,await store.publishedWorkspaceRevision()),calls:work()}));
  assert.deepEqual(work(),once,'only device lastSeenAt changed');
});

test('an unclassified connections write still invalidates the published workbench version',async t=>{
  const {store}=await fixture(t);
  const before=await store.publishedWorkspaceRevision();
  // Connections.persist uses this signal independently of source and content revisions.
  await store.invalidation.bumpProjection('connections');
  assert.notDeepEqual(await store.publishedWorkspaceRevision(),before);
});

test('publication, source rename and revocation reach the same warm project',async t=>{
  const {read,publish,commit,sources}=await fixture(t);
  const empty=structuredClone(await read());
  assert.deepEqual(empty.data.memories,[]);
  const card=await publish(),published=await read();
  assert.deepEqual(rows(published,'memories').map(row=>[row.id,row.source]),[[card.id,'Generated']]);
  assert.deepEqual(published.data.commitments,[]);
  const item=await commit();
  assert.deepEqual(rows(await read(),'commitments').map(row=>row.id),[item.id]);
  await sources.update('briefs',{name:'Renamed'});
  assert.deepEqual(rows(await read(),'memories').map(row=>[row.id,row.source]),[[card.id,'Renamed']]);
  await sources.update('briefs',{enabled:false});
  assert.deepEqual(await read(),empty);
});

test('a privacy exclusion withdraws warm evidence even before any projection bump',async t=>{
  const {store,publish,read}=await fixture(t);
  const card=await publish(),before=await read();
  assert.deepEqual(rows(before,'memories').map(row=>row.id),[card.id]);
  assert.ok(Array.isArray(before.data.evidence)&&before.data.evidence.length===1);
  const versions=await readAllProjectionRevisions(store.db);
  await store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1",
    [card.evidenceIds[0]]);
  assert.deepEqual(await readAllProjectionRevisions(store.db),versions);
  const next=await read();
  assert.deepEqual([next.data.memories,next.data.evidence,statuses(next)],[[],[],[]]);
});

for(const field of ['validFrom','validUntil','supersededAt'] as const){
  test('an unchanged workbench request crosses Memory '+field+' at the exact instant',async t=>{
    const {reader,read,publish,create}=await fixture(t);
    const card=await publish(field==='supersededAt'?{}:{[field]:boundary});
    if(field==='supersededAt')await reader.memories.correct(card.id,{version:card.version,
      title:'Generated correction',statement:'Updated plan',validFrom:boundary});
    // A future candidate is absent from the entire first page. Expiring targets also lose their commands.
    const starts=field==='validFrom',request:WorkspaceRequest=starts?project:{template:'person',scope,personMemoryId:card.id};
    const before=await read(request);
    assert.deepEqual(rows(before,'memories').map(row=>row.id),starts?[]:[card.id]);
    if(!starts)assert.ok(before.commands.some(c=>c.id==='memory.correct'));
    t.mock.timers.setTime(Date.parse(boundary));
    const next=await read(request),fresh=await create().read(request);
    assert.deepEqual(rows(fresh,'memories').map(row=>row.id),starts?[card.id]:[]);
    assert.ok(!fresh.commands.some(c=>c.id==='memory.correct'));
    assert.deepEqual(next,fresh);
  });
}

test('a confirmed commitment becomes overdue at Shanghai midnight without another write',async t=>{
  const {read,commit,commitments}=await fixture(t);
  const midnight='2026-09-03T00:00:00.000+08:00',item=await commit(midnight);
  t.mock.timers.setTime(Date.parse(midnight)-1);
  const before=await read();
  assert.deepEqual(rows(before,'commitments').map(row=>row.dueState),['upcoming']);
  t.mock.timers.setTime(Date.parse(midnight));
  assert.equal((await commitments.get(item.id,scope)).dueState,'overdue');
  const next=await read();
  const listed=next.spec.components.some(c=>c.type==='list'&&c.itemKey==='commitments'&&c.fields.some(f=>f.key==='dueState'));
  assert.deepEqual({items:rows(next,'commitments').map(row=>[row.id,row.state,row.dueState]),listed},
    {items:[[item.id,'confirmed','overdue']],listed:true});
});

test('a deadline crossed while assembling the first response is rechecked before delivery',async t=>{
  const {read,commit,commitments}=await fixture(t);
  await commit(boundary);
  const page=commitments.page.bind(commitments);
  let observed:string|undefined;
  t.mock.method(commitments,'page',async (args:Parameters<typeof page>[0])=>{
    const result=await page(args);
    observed=result.items[0]?.dueState;
    t.mock.timers.setTime(Date.parse(boundary));
    return result;
  },{times:1});
  const delivered=await read();
  assert.equal(observed,'upcoming');
  assert.deepEqual(rows(delivered,'commitments').map(row=>row.dueState),['overdue']);
});

test('one failed commitment read leaves Memory usable and retries on the very next identical read',async t=>{
  const {read,publish,commit,commitments,create}=await fixture(t);
  const card=await publish(),item=await commit();
  t.mock.method(commitments,'page',async()=>{throw Error('Generated transient failure');},{times:1});
  const partial=await read();
  assert.deepEqual(statuses(partial),[{type:'status',state:'error',textKey:'failed'}]);
  assert.deepEqual(rows(partial,'memories').map(row=>row.id),[card.id]);
  assert.deepEqual(partial.data.commitments,[]);
  const recovered=await read(),fresh=await create().read(project);
  assert.deepEqual(statuses(fresh),[]);
  assert.deepEqual(rows(fresh,'commitments').map(row=>row.id),[item.id]);
  assert.deepEqual(recovered,fresh);
});

const noLinks={currentEvidence:()=>[],currentTask:()=>undefined};
async function matterFixture(t:TestContext){
  const {store,matters,create,read}=await fixture(t);
  const command={type:'create',requestId:randomUUID(),goal:'Draft the brief',scope};
  const createMatter=()=>matters.command(command,noLinks);
  const revision=async()=>(await readAllProjectionRevisions(store.db)).assistant;
  const page=t.mock.method(matters,'page');
  return {store,matters,create,read,createMatter,revision,builds:()=>page.mock.callCount()};
}

function assertActiveMatter(view:WorkspaceView,{id,goal,revision}:{id:string;goal:string;revision:number}){
  assert.deepEqual(statuses(view),[]);
  assert.equal(view.data.goal,goal);
  assert.deepEqual(view.data.matters,[{id,title:goal,state:'active'}]);
  const edits=view.commands.filter(c=>c.id==='matter.edit');
  assert.deepEqual(edits,[{id:'matter.edit',apiVersion:'1',matterId:id,expectedRevision:revision}]);
  return edits[0];
}

for(const path of ['direct goal','direct goal and scope','workbench goal'] as const){
  test(path+' edit invalidates once and refresh stays current across a repeat heartbeat',async t=>{
    const {store,matters,create,createMatter,revision,builds}=await matterFixture(t);
    const initial=await createMatter(),request={...project,matterId:initial.id},workbench=create();
    await store.heartbeat(beat);
    const warm=await workbench.read(request),edit=assertActiveMatter(warm,initial);
    assert.deepEqual(await workbench.read(request),warm);
    assert.equal(builds(),1);

    const before=await revision(),goal='Send the brief';
    const newScope=path==='direct goal and scope'?{...scope,deviceId:beat.deviceId}:undefined;
    const expected={id:initial.id,goal,revision:initial.revision+1};
    if(path==='workbench goal'){
      assertActiveMatter(await workbench.command({request,command:edit,input:{goal}}),expected);
    }else{
      await matters.command({type:'edit',matterId:initial.id,expectedRevision:initial.revision,goal,
        ...(newScope?{scope:newScope}:{})},noLinks);
    }
    const saved=await matters.get(initial.id),after=await revision();
    assert.deepEqual([saved.goal,saved.revision,saved.scope],[goal,expected.revision,newScope??scope]);
    const fence=await store.publishedWorkspaceRevision();
    t.mock.timers.setTime(Date.parse(boundary));
    await store.heartbeat(beat);
    assert.deepEqual(await store.publishedWorkspaceRevision(),fence);

    const next=await workbench.read(request);
    const refreshed=await workbench.command({request,command:warm.commands.find(c=>c.id==='refresh')});
    const warmBuilds=builds(),cold=await create().read(request);
    assertActiveMatter(cold,expected);
    assert.deepEqual(next,cold);
    assert.deepEqual(refreshed,cold);
    assert.equal(after-before,1,'one assistant revision per edit');
    assert.equal(warmBuilds,2,'one initial build and one rebuild');
  });
}

test('creating a matter invalidates the project list once and replay keeps it warm',async t=>{
  const {read,createMatter,revision,builds}=await matterFixture(t);
  assert.deepEqual((await read()).data.matters,[]);
  const before=await revision(),matter=await createMatter(),after=await revision();
  const listed=await read();
  assert.deepEqual(await createMatter(),matter);
  assert.deepEqual(await read(),listed);
  assert.deepEqual(listed.data.matters,[{id:matter.id,title:matter.goal,state:'active'}]);
  assert.equal(after,before+1);
  assert.equal(await revision(),after,'replaying the request must not invalidate');
  assert.equal(builds(),2);
});

test('attaching a task updates the warm edit revision once even when the link is repeated',async t=>{
  const {store,matters,read,createMatter,revision,builds}=await matterFixture(t);
  const {TaskRecords}=await import('../src/task-records.js');
  const tasks=new TaskRecords(store),matter=await createMatter(),request={...project,matterId:matter.id};
  // Task creation publishes its own revision. Measure only the subsequent link.
  const task=await tasks.create({operationId:randomUUID(),requestId:randomUUID(),kind:'generated.matter',
    input:{goal:matter.goal},evidenceDependencies:{version:1,complete:true,ids:[]}},()=>{});
  const attach=(version:number)=>matters.attachTask(matter.id,version,task.id,{...noLinks,currentTask:id=>tasks.get(id)});
  assertActiveMatter(await read(request),matter);
  const before=await revision(),linked=await attach(matter.revision),after=await revision();
  assert.deepEqual(linked.taskIds,[task.id]);
  assert.deepEqual([linked.goal,linked.revision],[matter.goal,matter.revision+1]);
  const next=await read(request);
  assert.deepEqual(await attach(linked.revision),linked);
  assert.deepEqual(await read(request),next);
  assertActiveMatter(next,linked);
  assert.equal(after,before+1);
  assert.equal(await revision(),after,'repeating the link must not invalidate');
  assert.equal(builds(),2);
});

async function timedDrafts(t:TestContext){
  const {reader,matters,read,publish}=await fixture(t),{memories}=reader;
  const first=Date.parse(boundary),iso=(offset:number)=>new Date(first+offset).toISOString();
  // One original, three proposed boundaries, then a published card becomes visible.
  const card=await publish({validFrom:iso(3)});
  const claim={title:card.title,statement:card.statement,evidenceIds:card.evidenceIds};
  const claims=[{...claim,validFrom:boundary,validUntil:iso(1)},{...claim,validUntil:iso(2)}];
  const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:claims}),trace:[],runId:randomUUID(),
    citations:[{id:card.evidenceIds[0],capturedAt,appName:beat.deviceName,excerpt:card.evidence[0].quote??''}]});
  const {items}=await memories.extract(result,'fixture');
  const drafts=await Promise.all(items.map(item=>memories.get(item.id)));
  assert.deepEqual(drafts.map(d=>[d.status,d.validFrom,d.validUntil]),
    [['proposed',boundary,iso(1)],['proposed',undefined,iso(2)]]);
  const details=t.mock.method(reader,'workbenchMemoryDetails');
  return {read,matters,card,first,builds:()=>details.mock.callCount()};
}

test('a warm project ignores proposed validity boundaries but rebuilds once at published validFrom',async t=>{
  const {read,card,first,builds}=await timedDrafts(t);
  const before=structuredClone(await read());
  assert.deepEqual(statuses(before),[]);
  assert.deepEqual(before.data.memories,[]);
  for(const at of [first,first+1,first+2]){
    t.mock.timers.setTime(at);
    assert.deepEqual(await read(),before);
  }
  const throughDrafts=builds();
  t.mock.timers.setTime(first+3);
  const published=await read();
  assert.deepEqual(rows(published,'memories').map(row=>row.id),[card.id]);
  assert.deepEqual(await read(),published);
  assert.deepEqual([throughDrafts,builds()],[1,2]);
});

test('successive proposed Memory boundaries cannot exhaust retries during project assembly',async t=>{
  const {read,matters,first,builds}=await timedDrafts(t);
  const page=matters.page.bind(matters);
  // Each attempted build crosses one more draft boundary after reading Memory.
  t.mock.method(matters,'page',async (...args:Parameters<typeof page>)=>{
    const result=await page(...args);
    t.mock.timers.setTime(Date.now()+1);
    return result;
  },{times:3});
  const delivered=await read();
  assert.deepEqual(statuses(delivered),[]);
  assert.deepEqual(delivered.data.memories,[]);
  assert.equal(Date.now(),first);
  assert.deepEqual(await read(),delivered);
  assert.equal(builds(),1);
});

test('published expiries outside a source selection cannot exhaust a warm project read',async t=>{
  const {sources,publish,matters,create,read}=await fixture(t),first=Date.parse(boundary);
  await sources.register({id:'other',name:'Other',kind:'custom',deviceId:beat.deviceId,platform:beat.platform});
  for(const offset of [0,1,2])await publish({validUntil:new Date(first+offset).toISOString()});
  const select=(id:string):WorkspaceRequest=>({...project,scope:{...scope,kind:'selection',sourceIds:[id]}});
  const briefs=select('briefs'),other=select('other');
  assert.equal(rows(await read(briefs),'memories').length,3);
  const before=await read(other);
  assert.deepEqual(statuses(before),[]);
  assert.deepEqual(before.data.memories,[]);

  // Start both reads at the first expiry. Each rebuild crosses the next one after reading Memory.
  const page=matters.page.bind(matters);
  t.mock.method(matters,'page',async (...args:Parameters<typeof page>)=>{
    const result=await page(...args);
    if(Date.now()<first+2)t.mock.timers.setTime(Date.now()+1);
    return result;
  });
  t.mock.timers.setTime(first);
  const cold=await create().read(other);
  assert.deepEqual(cold,before);
  t.mock.timers.setTime(first);
  assert.deepEqual(await read(other),cold);
  t.mock.timers.setTime(first+2);
  const expired=await read(briefs);
  assert.deepEqual(statuses(expired),[]);
  assert.deepEqual(expired.data.memories,[]);
});
