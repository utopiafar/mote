import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {SourceItemRecord} from '@mote/shared';
import type {MaterialReadPage,MaterialRecord} from '../src/materials.js';
import {connectBrowser} from './helpers/browser-collector.js';
import {discovery,turn} from './helpers/browser-discovery.js';

type Fixture=Awaited<ReturnType<typeof discovery>>;

async function messages(f:Fixture,sourceId:string):Promise<MaterialRecord[]>{
  return (await f.owner('GET','/api/materials?'+new URLSearchParams({sourceId,kind:'mote.message'}))).items;
}

function conversation(feed:{material:MaterialRecord}[]){
  assert.equal(feed.length,1,'Library should group the two received messages');
  assert.equal(feed[0].material.kind,'mote.browser-conversation');
  return feed[0].material;
}

test('Context withdraws both published Browser body links after an edit while Sources keeps the old revision',async t=>{
  const f=await discovery(t);
  const prompt=turn('user','Glimmerfoil original question',1);
  const old=await f.put(prompt);
  const reply=await f.put(turn('assistant','Glimmerfoil unchanged reply',2));
  const read=(refs:string[])=>f.owner('POST','/api/context/read',{refs});

  // Save the links an owner could open at each publication. Neither material
  // uses the intake receipt as its body evidence ID.
  async function publishedLinks(id:string,text:string){
    await f.publish();
    const single=(await messages(f,f.sourceId)).find(item=>item.origin.externalId===prompt.externalId);
    assert.ok(single);
    const group=conversation(await f.library('Glimmerfoil'));
    const refs=['capture:'+id];
    for(const material of [single,group]){
      const page:MaterialReadPage=await f.owner('GET','/api/materials/'+material.id+'/read?revision='+material.revision);
      const body=page.spans.find(span=>span.memberIds.includes(id)&&
        page.text.slice(span.pageRange.start,span.pageRange.end).trimEnd()===text);
      assert.ok(body?.evidenceId,material.kind+' must expose the selected message body');
      refs.push('capture:'+body.evidenceId);
    }
    assert.equal(new Set(refs).size,3);
    const opened=await read(refs);
    assert.deepEqual(opened.items.map((item:{ref:string;text:string})=>[item.ref,item.text]),refs.map(ref=>[ref,text]));
    return refs;
  }

  const stale=await publishedLinks(old.id,prompt.text);
  const text='Glimmerfoil corrected question';
  const edited=await f.put({...prompt,text,revision:'2',observedAt:new Date().toISOString()});
  const current=await publishedLinks(edited.id,text);
  assert.equal(new Set([...stale,...current]).size,6);
  const history:SourceItemRecord[]=(await f.owner('GET','/api/sources/'+f.sourceId+'/history?externalId='+prompt.externalId)).items;
  assert.deepEqual(new Map(history.map(row=>[row.captureId,[row.text,row.current]])),
    new Map([[edited.id,[text,true]],[old.id,[prompt.text,false]]]));

  const result=await read([...stale,'capture:'+reply.id]);
  assert.deepEqual(result.items.map((item:{id:string})=>item.id),[reply.id],
    'the old original, single-message body and conversation body must all be unavailable in Context');
  assert.deepEqual(result.missingRefs,stale);
  assert.ok(!JSON.stringify(result).includes(prompt.text));
});

test('resuming a source restores unorganized messages and their conversation with automatic Memory paused',async t=>{
  const f=await discovery(t),other=await connectBrowser(f,'uninterrupted');
  const binding='/api/memory-spaces/default/binding';
  const {revision}=await f.owner('GET',binding);
  const paused=await f.owner('POST',binding+'/pause',{expectedRevision:revision,operationId:randomUUID()});
  assert.equal(paused.admission.desired,false);

  async function receive(source:Pick<Fixture,'put'>,word:string){
    const question=await source.put(turn('user',word+' question',1));
    const answer=await source.put(turn('assistant',word+' reply',2));
    return [question.id,answer.id] as string[];
  }
  async function checkLibrary(sourceId:string,word:string,ids:string[]){
    const singles=await messages(f,sourceId);
    const feed=await f.library(word,sourceId);
    const view=async (material:MaterialRecord)=>
      (await f.owner('GET','/api/materials/'+material.id+'/source-view?revision='+material.revision)).items;
    const texts=[];
    for(const single of singles){
      const blocks:{type:string;text:string}[]=await view(single);
      texts.push(blocks.filter(block=>block.type==='text').map(block=>block.text).join(''));
    }
    assert.deepEqual({messages:texts.sort(),groups:feed.map((row:{material:MaterialRecord})=>row.material.kind)},
      {messages:[word+' question',word+' reply'],groups:['mote.browser-conversation']});
    const group=await view(conversation(feed));
    assert.deepEqual(group.map((row:{sourceRef:string;text:string})=>[row.sourceRef,row.text]),
      [['capture:'+ids[0],word+' question'],['capture:'+ids[1],word+' reply']]);
  }

  const target=await receive(f,'Amberglass');
  const control=await receive(other,'Silverglass');
  const path='/api/sources/'+f.sourceId;
  await f.owner('PATCH',path,{enabled:false});
  await f.publish();
  assert.deepEqual(await f.search('Amberglass'),[]);
  assert.deepEqual(await f.library('Amberglass'),[]);
  await checkLibrary(other.sourceId,'Silverglass',control);

  await f.owner('PATCH',path,{enabled:true});
  await f.publish();
  assert.deepEqual((await f.search('Amberglass')).map((row:{id:string})=>row.id).sort(),[...target].sort());
  await f.node.sourcePipelines.drainMemory(f.node.memoryPipeline,true,64);
  assert.deepEqual((await f.owner('GET','/api/memory-jobs')).items,[]);
  assert.equal(f.calls.length,0);
  await checkLibrary(f.sourceId,'Amberglass',target);
});
