import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantWorkbench} from '../src/assistant-workbench.js';
import {asyncFilter} from '../src/async-collections.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {createLocalMemoryOwnerPublication} from '../src/features/memory/publication.js';
import {FileStore} from '../src/files.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {PgTransaction} from '../src/pg-database.js';
import {SourceStore} from '../src/sources.js';
import {fixtureCaptureRefs} from './fixtures/evidence-refs.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const observedAt='2026-09-01T00:00:00.000Z';
const all={kind:'all'} as const;

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-evidence-'));
  const store=await openTestStore(dir),sources=new SourceStore(store);
  const files=new FileStore(store,sources),materials=new MaterialStore(store);
  const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials);
  reader.bindDerivedMaterials();
  t.after(async()=>{reader.dispose();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const workbench=new AssistantWorkbench(store,reader,new AssistantMatters(store),new AssistantCommitments(store,reader),
    createLocalMemoryOwnerPublication(reader.memories));
  for(const [id,kind] of [['docs','custom'],['raw','coding-agent'],['folder','local-files']]){
    await sources.register({id,name:'Generated '+id,kind,deviceId:'fixture',platform:'import'});
  }
  const put=async(externalId:string,{source='docs',layer='original',revision='1',at=observedAt}={})=>
    (await sources.upsert(source,{externalId,revision,observedAt:at,kind:'message',layer,text:'Generated '+externalId+' '+revision})).id;
  return {store,sources,files,materials,reader,workbench,put};
}

test('workbench evidence keeps the ordered, independently authorized records across revision and grant changes',async t=>{
  const {store,sources,reader,workbench,put}=await fixture(t);
  const first=await put('first'),old=await put('edited'),latest=await put('edited',{revision:'2',at:'2026-09-02T00:00:00.000Z'});
  const derived=await put('summary',{layer:'derived'}),restricted=await put('event',{source:'raw'}),hidden=await put('private');
  await store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true') WHERE id=$1",[hidden]);
  const ids=[latest,derived,old,restricted,hidden,latest,randomUUID(),first];
  const actual=await workbench['evidence'](ids,all);
  const candidates=await reader.evidence(fixtureCaptureRefs(ids));
  assert.deepEqual(candidates.map(r=>r.id),[latest,derived,restricted,first]);
  assert.equal(await reader.memories.isCurrentEvidence(derived),false);
  assert.equal(await reader.contextDependenciesAllowed([derived]),true);
  assert.equal(await reader.memories.isCurrentEvidence(restricted),true);
  assert.equal(await reader.contextDependenciesAllowed([restricted]),false);
  const expected=await asyncFilter(candidates,async r=>!r.privacy.excluded&&await reader.memories.isCurrentEvidence(r.id)&&
    await reader.contextDependenciesAllowed([r.id]));
  assert.deepEqual(actual.map(r=>r.id),[latest,first]);
  assert.deepEqual(actual,expected);
  assert.deepEqual((await workbench['evidence'](ids,{kind:'selection',evidenceIds:[first]})).map(r=>r.id),[first]);
  await sources.update('docs',{enabled:false});
  assert.deepEqual(await workbench['evidence'](ids,all),[]);
});

test('cold workbench evidence batches currentness and dependency SQL for file captures and Material anchors',async t=>{
  const {store,files,materials,reader,workbench,put}=await fixture(t);
  const original=await put('document'),fileIds:string[]=[];
  for(let i=0;i<26;i++){
    const name='generated-'+i+'.txt';
    fileIds.push((await files.revision({sourceId:'folder',sizeBytes:10,item:{externalId:name,title:name,
      kind:'file',layer:'reference',revision:'1',observedAt}},()=>{})).id);
  }
  const material=await materials.publish({id:materialId('docs','document'),kind:'mote.message',schemaVersion:1,title:'Generated document',
    origin:{sourceId:'docs',externalId:'document',deviceId:'fixture'},members:[{id:'doc',kind:'capture',ref:'capture:'+original}],
    blocks:fileIds.map((_,i)=>({id:'b'+i,kind:'text' as const,format:'plain',text:'Generated block '+i,memberIds:['doc']})),
    coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  const anchors=await materials.evidenceIds(material.ref);
  assert.equal(anchors.length,fileIds.length);
  const deniedSmall=await put('event-1',{source:'raw'}),deniedLarge=await put('event-2',{source:'raw'});
  const pool=t.mock.method(store.db,'query'),tx=t.mock.method(PgTransaction.prototype,'query');
  const count=()=>pool.mock.callCount()+tx.mock.callCount();
  // Measure the shared gate before the view cache or display limit can hide work.
  // Discount just the first real load in each call, even if later checks reload records.
  const load=reader.evidence.bind(reader);
  async function cold(from:number,to:number,blocked:string){
    const ids=[...fileIds.slice(from,to),blocked,...anchors.slice(from,to)];
    let hydration=0;
    t.mock.method(reader,'evidence',async (...args:Parameters<typeof load>)=>{
      const before=count();
      const records=await load(...args);
      hydration=count()-before;
      return records;
    },{times:1});
    const start=count();
    const actual=await workbench['evidence'](ids,all);
    const total=count()-start;
    assert.ok(total>0,'cold evidence read must reach PostgreSQL');
    const candidates=await load(fixtureCaptureRefs(ids));
    assert.deepEqual(candidates.map(r=>r.id),ids);
    assert.deepEqual(actual,candidates.filter(r=>r.id!==blocked));
    return total-hydration;
  }
  const small=await cold(0,2,deniedSmall),large=await cold(2,fileIds.length,deniedLarge);
  const selected=await workbench['evidence']([anchors[1],fileIds[0],anchors[0]],{kind:'selection',evidenceIds:[original]});
  assert.deepEqual(selected.map(r=>r.id),[anchors[1],anchors[0]],'a selected original admits its own anchors in reader order');
  // Same sources and Material. Even one extra query per file or anchor would add 22.
  assert.ok(large<=small+4,`authorization SQL grew from ${small} to ${large} for 5 vs 49 IDs`);
});
