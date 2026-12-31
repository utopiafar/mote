import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {noteCapture} from '@mote/shared';
import {cardFromMemory,type ContextBundle} from '../src/context-query.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {sha256} from '../src/evidence-store.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {memorySchema,type Memory} from '../src/memory-schema.js';
import {createContextQuery} from '../src/plugins/query-context.js';
import {SourceStore} from '../src/sources.js';
import {seedPublishedMemory} from './fixtures/generated-history.js';
import {openTestStore} from './helpers/pg-test-harness.js';

const at=(seconds:number)=>new Date(Date.UTC(2025,0,1,0,0,seconds)).toISOString();

async function fixture(t:TestContext,body='Generated claim'){
  const dir=await mkdtemp(join(tmpdir(),'mote-context-bundle-')),store=await openTestStore(dir);
  const sources=new SourceStore(store),reader=new EvidenceReader(store,sources);
  t.after(async()=>{reader.dispose();await store.close();await rm(dir,{recursive:true,force:true});});
  const note=async (n:number)=>(await store.ingest(noteCapture({id:randomUUID(),deviceId:'fixture',
    deviceName:'Generated',platform:'import',capturedAt:at(n),text:'Generated note '+n}))).id;
  const original=await note(1),[record]=await store.evidence([original]);
  const proof={id:original,deviceId:record.deviceId,capturedAt:record.capturedAt,receivedAt:record.receivedAt,
    offset:0,length:record.ocrText.length,quote:record.ocrText,contentHash:memoryEvidenceFingerprint(record)};
  let sequence=0;
  async function add(created:number,event?:number){
    const id='00000000-0000-4000-8000-'+String(++sequence).padStart(12,'0');
    const card=memorySchema.parse({id,version:2,status:'published',domain:'personal',tier:'episode',kind:'episodic',
      title:'MemoryToken '+sequence,statement:body+' '+sequence+' ['+original+']',uncertainty:'Fixture',
      createdAt:at(1000+created),eventTime:event===undefined?undefined:{start:at(event)},
      admission:{layer:'memory',reason:'Generated fixture',scope:'Fixture',attribution:'observed'},
      evidenceIds:[original],evidence:[proof],fingerprint:sha256(id),model:'fixture',runId:id});
    await seedPublishedMemory(store,card);
    return card;
  }
  return {reader,query:createContextQuery(store,sources,reader),original,note,add};
}

function checkPage(page:ContextBundle,memories:Memory[],records:string[],position:{memories:string|null;records?:string|null}|null){
  assert.deepEqual(page.stableMemories,memories.map(cardFromMemory));
  assert.deepEqual(page.recentRecords.map(item=>item.id),records);
  assert.deepEqual(page.recentSessions,[]);
  assert.equal(page.coverage.memoriesReturned,memories.length);
  assert.equal(page.coverage.recordsReturned,records.length);
  assert.equal(page.coverage.truncated,position!==null);
  assert.equal(page.truncated,position!==null);
  if(!position)return assert.equal(page.nextCursor,null);
  assert.ok(page.nextCursor);
  const cursor=JSON.parse(Buffer.from(page.nextCursor,'base64url').toString());
  assert.deepEqual(cursor,{kind:'context',hash:sha256('{}').slice(0,24),...position});
}

test('context bundle bounds catalog reads and hydrated Memory rows for 20 of 120 eligible cards',async t=>{
  const {query,reader,add}=await fixture(t),cards:Memory[]=[];
  for(let i=0;i<120;i++)cards.unshift(await add(i,i));
  const pages=t.mock.method(reader.memories,'page'),loads=t.mock.method(reader.memories,'getMany');
  const gets=t.mock.method(reader.memories,'get');
  const page=await query.contextAsync({limit:20,maxCharacters:16000});
  checkPage(page,cards.slice(0,20),[],{memories:await reader.memories.cursorFor(cards[19].id)});

  const batches=await Promise.all(loads.mock.calls.map(call=>call.result!));
  const ids=batches.flatMap(batch=>[...batch.keys()]);
  const work={pages:pages.mock.callCount(),batches:batches.length,loaded:ids.length,distinct:new Set(ids).size,gets:gets.mock.callCount()};
  // Allow two full 100-candidate windows, including a fresh verification pass.
  assert.ok(work.pages<=2&&work.batches<=2&&work.loaded<=200&&work.distinct>=20&&work.gets===0,JSON.stringify(work));
});

test('a budget cut inside a Memory tie resumes both channels at the last delivered cards',async t=>{
  const {query,reader,add,original,note}=await fixture(t,'\n"\\'.repeat(85)+'合成🌿'.repeat(24));
  const middle=await note(2),latest=await note(3);
  // The first three share the evidence time. Break ties by creation time, then descending ID.
  const b=await add(2),a=await add(2),c=await add(1),d=await add(3,0);
  const maxCharacters=2500,first=await query.contextAsync({limit:6,maxCharacters});
  checkPage(first,[a],[latest],{memories:await reader.memories.cursorFor(a.id),records:(await query.search({limit:1})).nextCursor});
  const json=JSON.stringify(first);
  assert.ok(json.length<=maxCharacters);
  assert.ok(Buffer.byteLength(json,'utf8')<=2600,'UTF-8 budget includes coverage and both encoded cursors');
  await assert.rejects(query.contextAsync({cursor:first.nextCursor!,source:'note'}),/Invalid context cursor/);

  const second=await query.contextAsync({cursor:first.nextCursor!,limit:4});
  checkPage(second,[b,c,d],[middle],{memories:null,records:(await query.search({limit:2})).nextCursor});
  checkPage(await query.contextAsync({cursor:second.nextCursor!}),[],[original],null);
  await assert.rejects(query.contextAsync({query:'MemoryToken',maxCharacters:1000}),{statusCode:413});
});

test('a Memory deleted at the final presence check leaves its place for the next visible Memory',async t=>{
  const {query,reader,add,original}=await fixture(t);
  const a=await add(5),b=await add(4),c=await add(3),d=await add(2),e=await add(1);
  const present=reader.memoryListStillPresent.bind(reader);
  let deleted=0;
  t.mock.method(reader,'memoryListStillPresent',async <T extends {id:string}>(items:T[],owner:boolean)=>{
    if(!deleted&&items.some(item=>item.id===b.id))deleted=(await reader.memories.delete(b.id)).deleted;
    return present(items,owner);
  });
  const first=await query.contextAsync({limit:3});
  assert.equal(deleted,1);
  checkPage(first,[a,c,d],[],{memories:await reader.memories.cursorFor(d.id)});
  checkPage(await query.contextAsync({limit:3,cursor:first.nextCursor!}),[e],[original],null);
});

// Share one real source and proof. Keep the production page size, ordering and cursors.
async function pausedCatalog(reader:EvidenceReader,count:number){
  const {store,sources}=reader,sourceId='bundle-messages',externalId='brief',revision='1';
  await sources.register({id:sourceId,name:'Generated messages',kind:'custom',deviceId:'fixture',platform:'import'});
  const {id}=await sources.upsert(sourceId,{externalId,revision,kind:'message',layer:'original',
    observedAt:at(2),text:'Generated brief'});
  const [record]=await store.evidence([id]);
  const prefix='10000000-0000-4000-8000-',key=(n:number)=>prefix+String(n).padStart(12,'0');
  const seed=memorySchema.parse({id:key(1),version:2,status:'published',domain:'personal',tier:'episode',kind:'episodic',
    title:'MemoryToken',statement:'Brief ['+id+']',uncertainty:'Fixture',createdAt:at(1002),
    admission:{layer:'memory',reason:'Generated fixture',scope:'Fixture',attribution:'observed'},
    evidenceIds:[id],evidence:[{id,deviceId:record.deviceId,sourceId,externalId,revision,capturedAt:record.capturedAt,
      receivedAt:record.receivedAt,offset:0,length:record.ocrText.length,quote:record.ocrText,contentHash:memoryEvidenceFingerprint(record)}],
    fingerprint:sha256(key(1)),model:'fixture',runId:key(1)});
  await seedPublishedMemory(store,seed);
  // The seed sorts last in this tie. Only the copies also match "Generated".
  const inserted=await store.db.run(`WITH copies AS (
    SELECT $4::text||lpad(n::text,12,'0') id,'Generated MemoryToken '||n title,n FROM generate_series(2,$1::int) n
  ), added AS (
    INSERT INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis,kind,status,tier,title,statement,search_text)
    SELECT c.id,m.created_at,m.json||jsonb_build_object('id',c.id,'title',c.title,'fingerprint',lpad(c.n::text,64,'0')),
      m.sort_at,m.event_start,m.event_end,m.event_time_basis,m.kind,m.status,m.tier,c.title,m.statement,c.title||chr(10)||m.statement
    FROM copies c CROSS JOIN memories m WHERE m.id=$2 RETURNING id
  ) INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
    SELECT 'memory',id,'item',$3,'evidence' FROM added`,[count,seed.id,id,prefix]);
  assert.equal(inserted.changes,count-1);
  const enabled=await reader.memoryPageAsync({level:'detail',status:'published',limit:1});
  assert.deepEqual(enabled.items.map(item=>item.id),[key(count)]);
  await sources.update(sourceId,{enabled:false});
  return seed;
}

function catalogWork(t:TestContext,reader:EvidenceReader){
  const pages=t.mock.method(reader.memories,'page');
  return async (maxPages:number)=>{
    const results=await Promise.all(pages.mock.calls.map(call=>call.result!));
    pages.mock.resetCalls();
    const candidates=results.reduce((sum,page)=>sum+page.items.length,0);
    assert.ok(candidates>0&&results.length<=maxPages&&candidates<=100*maxPages,
      JSON.stringify({pages:results.length,candidates,maxPages}));
  };
}

test('limit=1 bounds Memory discovery to 20 catalog pages across filtered windows',async t=>{
  const {reader,query,add,original}=await fixture(t);
  const boundary=await pausedCatalog(reader,2000),tail=await add(0,0);
  const cursor=await reader.memories.cursorFor(boundary.id);
  assert.ok(cursor);

  await t.test('candidate 2000 still wins over the original',async()=>{
    const args={limit:1,query:'Generated'},first=await query.contextAsync(args);
    assert.deepEqual(first.stableMemories,[cardFromMemory(tail)]);
    assert.deepEqual(first.recentRecords,[]);
    assert.ok(first.nextCursor);
    checkPage(await query.contextAsync({...args,cursor:first.nextCursor}),[],[original],null);
  });

  await t.test('an entirely filtered catalog yields an advancing continuation',async t=>{
    // The final note also passes the catalog query but falls outside the message scope.
    const bounded=catalogWork(t,reader),args={limit:1,source:'message'} as const;
    checkPage(await query.contextAsync({...args,query:'Generated'}),[],[],null);
    await bounded(20);
    const first=await query.contextAsync(args);
    assert.deepEqual([first.stableMemories,first.recentRecords],[[],[]]);
    await bounded(20);
    assert.ok(first.truncated&&first.nextCursor);
    assert.equal(JSON.parse(Buffer.from(first.nextCursor,'base64url').toString()).memories,cursor);
    checkPage(await query.contextAsync({...args,cursor:first.nextCursor}),[],[],null);
  });

  await t.test('the original fills the first page and candidate 2001 resumes on the next',async t=>{
    const bounded=catalogWork(t,reader);
    const first=await query.contextAsync({limit:1});
    await bounded(20);
    checkPage(first,[],[original],{memories:cursor,records:null});
    checkPage(await query.contextAsync({limit:1,cursor:first.nextCursor!}),[tail],[],null);
  });
});

test('an oversized first Memory stops before a second catalog page even with two slots',async t=>{
  // JSON escaping alone takes 1,800 characters inside the 400-character snippet.
  const {reader,query,add}=await fixture(t,'\u001f'.repeat(300));
  await pausedCatalog(reader,100);
  const first=await add(3,3),maxCharacters=1600;
  assert.ok(JSON.stringify(cardFromMemory(first)).length>maxCharacters);
  checkPage(await query.contextAsync({query:'MemoryToken',limit:2}),[first],[],null);
  const bounded=catalogWork(t,reader);
  for(const limit of [1,2]){
    await assert.rejects(query.contextAsync({query:'MemoryToken',limit,maxCharacters}),{statusCode:413});
    await bounded(1);
  }
});

for(const change of ['correction','expiry'] as const){
  test('context rechecks a Memory after '+change+' during the final presence check',async t=>{
    const {query,reader,add}=await fixture(t),{memories}=reader;
    const initial=await add(1),until=at(2000);
    t.mock.timers.enable({apis:['Date'],now:Date.parse(until)-1});
    const current=change==='expiry'?await memories.correct(initial.id,{version:initial.version,
      title:'MemoryToken temporary',statement:'Temporary claim',validUntil:until}):initial;
    const read=()=>query.contextAsync({query:'MemoryToken',limit:2});
    checkPage(await read(),[current],[],null);

    // Both passes have hydrated the same card. Intervene before the second presence query.
    const present=reader.memoryListStillPresent.bind(reader);
    let checks=0;
    t.mock.method(reader,'memoryListStillPresent',async <T extends {id:string}>(items:T[],owner:boolean)=>{
      if(!owner&&items.some(item=>item.id===current.id)&&++checks===2){
        if(change==='expiry')t.mock.timers.setTime(Date.parse(until));
        else await memories.correct(current.id,{version:current.version,title:'MemoryToken corrected',statement:'Updated claim'});
      }
      return present(items,owner);
    });
    const delivered=await read();
    assert.equal(checks,2);
    const old=await memories.get(current.id);
    if(change==='correction'){
      assert.equal(old.version,current.version+1);
      assert.ok(old.supersededBy);
    }else assert.equal(old.validUntil,new Date().toISOString());
    const expected=old.supersededBy?[await memories.get(old.supersededBy)]:[];
    checkPage(await read(),expected,[],null);
    checkPage(delivered,expected,[],null);
  });
}

test('a full Memory scan cannot strand a note that fits without the continuation',async t=>{
  const {reader,query,original}=await fixture(t),{store,sources}=reader;
  await store.delete(original);
  // The 534-character note card fits alone, but the nested cursor would put it over 1050.
  const text='n'.repeat(171),{id}=await store.ingest(noteCapture({id:randomUUID(),deviceId:'fixture',
    deviceName:'Generated',platform:'import',capturedAt:at(3),text}));
  await pausedCatalog(reader,2001);
  await sources.update('bundle-messages',{enabled:true}); // Only the note filter excludes these cards.
  const args={source:'note',limit:2,maxCharacters:1050} as const;
  const control=await query.contextAsync({...args,includeMemories:false});
  checkPage(control,[],[id],null);
  assert.ok(JSON.stringify(control).length<=args.maxCharacters);
  assert.equal(control.recentRecords[0].snippet,text);

  const bounded=catalogWork(t,reader);
  const read=async (cursor?:string)=>{
    const page=await query.contextAsync({...args,cursor});
    await bounded(20);
    assert.ok(JSON.stringify(page).length<=args.maxCharacters);
    assert.deepEqual(page.stableMemories,[]);
    assert.equal(page.truncated,Boolean(page.nextCursor));
    return page;
  };
  const first=await read();
  assert.ok(first.nextCursor);
  const last=await read(first.nextCursor);
  assert.equal(last.nextCursor,null);
  assert.deepEqual([...first.recentRecords,...last.recentRecords],control.recentRecords);
});

test('an unrelated correction during discovery still delivers candidate 2000 after rechecking it',async t=>{
  const {reader,query,add,original}=await fixture(t);
  const other=await pausedCatalog(reader,2000),tail=await add(0,0);
  const bounded=catalogWork(t,reader),present=reader.memoryListStillPresent.bind(reader);
  const details=t.mock.method(reader.memories,'getMany');
  let checks=0;
  t.mock.method(reader,'memoryListStillPresent',async <T extends {id:string}>(items:T[],owner:boolean)=>{
    if(!owner&&items.some(item=>item.id===tail.id)){
      // Neither the seed nor its replacement matches the catalog query.
      if(++checks===1)await reader.memories.correct(other.id,{version:other.version,title:'Revised brief',statement:'Updated brief'});
      details.mock.resetCalls();
    }
    return present(items,owner);
  });
  const args={limit:1,query:'Generated'},first=await query.contextAsync(args);
  await bounded(20);
  assert.ok(checks>=2,'the selected Memory must pass a fresh presence check after the correction');
  assert.ok(details.mock.calls.some(call=>call.arguments[0].includes(tail.id)),'recheck current details after final presence');
  assert.deepEqual(first.stableMemories,[cardFromMemory(tail)]);
  assert.deepEqual(first.recentRecords,[]);
  assert.ok(first.nextCursor);
  checkPage(await query.contextAsync({...args,cursor:first.nextCursor}),[],[original],null);
});

test('a keyword-free note bundle rechecks publications after 20 filtered Memory pages',async t=>{
  const {reader,query,original}=await fixture(t),{store,sources,memories}=reader;
  const {admission,uncertainty}=await pausedCatalog(reader,2000);
  await sources.update('bundle-messages',{enabled:true});
  const args={deviceId:'fixture',source:'note',limit:1} as const;
  const {id:other}=await store.ingest(noteCapture({id:randomUUID(),deviceId:'other',deviceName:'Generated',
    platform:'import',capturedAt:at(1),text:'Other device note'}));

  for(const id of [other,original])await t.test(id===other?'other device delivers the original':'same device returns 409',async t=>{
    const [{deviceId,capturedAt,appName,ocrText:quote}]=await store.evidence([id]);
    // A matching publication would sort ahead of all 2,000 messages.
    const claim={title:quote,statement:quote+' ['+id+']',admission,uncertainty,eventTime:{start:at(3)},evidence:[{id,quote}]};
    const [draft]=(await memories.extract({answer:JSON.stringify({memories:[claim]}),trace:[],runId:randomUUID(),
      citations:[{id,capturedAt,appName,excerpt:quote}]},'fixture')).items;
    assert.equal(draft.status,'proposed');

    const bounded=catalogWork(t,reader),page=reader.memoryPageAsync.bind(reader);
    let pages=0;
    t.mock.method(reader,'memoryPageAsync',async (...params:Parameters<typeof page>)=>{
      const result=await page(...params);
      if(++pages===20){
        assert.deepEqual(result.items,[]);
        await memories.publish(draft.id,draft.version);
        const saved=await memories.get(draft.id);
        assert.equal(saved.status,'published');
        assert.deepEqual(saved.evidence.map(proof=>proof.deviceId),[deviceId]);
      }
      return result;
    });
    const read=query.contextAsync(args);
    if(id===original)await assert.rejects(read,{statusCode:409,message:'Context memories changed during read'});
    else{
      const bundle=await read;
      checkPage(bundle,[],[original],null);
      assert.equal(bundle.recentRecords[0].snippet,'Generated note 1');
    }
    assert.equal(pages,20);
    await bounded(20);
    const fresh=await query.contextAsync({...args,deviceId});
    assert.deepEqual(fresh.stableMemories.map(card=>card.id),[draft.id]);
  });
});
