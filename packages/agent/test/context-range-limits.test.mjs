import {fixtureCaptureId} from './capture-fixture-id.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startBridge} from '../dist/bridge.js';
import {CONTEXT_TOOLS,CONTEXT_RANGE_DEFAULT_LIMIT,CONTEXT_RANGE_INSIGHT_DEFAULT_LIMIT,CONTEXT_RANGE_MAX_LIMIT} from '../dist/context-tools.js';
import {createSourceReadPack} from '../dist/tools/packs/sources.js';
import {ToolRegistry} from '../dist/tools/registry.js';

const record={id:fixtureCaptureId('generated-range-limit-original'),capturedAt:'2026-01-01T00:00:00.000Z',appName:'Generated fixture',ocrText:'Generated range limit evidence.'};
const reader=received=>({
  search:async args=>{received.push(args);return [record];},
  timeline:async args=>{received.push(args);return {items:[record],nextCursor:null,totalCount:1};},
  evidence:async()=>[record],activity:async()=>({}),devices:async()=>[],
});
async function request(bridge,tool,args={}){
  const response=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{Authorization:'Bearer '+bridge.token,'Content-Type':'application/json'},body:JSON.stringify(args)});
  return {status:response.status,body:await response.json()};
}
const limitDescription=`Maximum records, from 1 to ${CONTEXT_RANGE_MAX_LIMIT}; default ${CONTEXT_RANGE_DEFAULT_LIMIT}`;

test('the declared range limit and the enforced host clamp are the same contract',async t=>{
  for(const name of ['timeline','search_context','segments','activity','media_activity','sources','source_items','memories','material_catalog','context_index']){
    const entry=CONTEXT_TOOLS.find(([candidate])=>candidate===name);
    assert.ok(entry,`${name} must remain a registered context tool`);
    assert.equal(entry[2].limit.description,limitDescription,`${name} advertises the clamp it actually gets`);
  }
  const registry=new ToolRegistry();
  for(const descriptor of createSourceReadPack())registry.register(descriptor);
  for(const entry of registry.snapshot(registry.registered()).entries){
    const [,description,fields]=CONTEXT_TOOLS.find(([name])=>name===entry.name);
    assert.equal(entry.description,description);
    assert.deepEqual(entry.fields,fields,`${entry.name} keeps schema parity with the context tool catalog`);
  }
  assert.ok(CONTEXT_RANGE_DEFAULT_LIMIT<=CONTEXT_RANGE_MAX_LIMIT);
  assert.ok(CONTEXT_RANGE_INSIGHT_DEFAULT_LIMIT<=CONTEXT_RANGE_MAX_LIMIT);

  const received=[];
  const bridge=await startBridge(reader(received),{question:'Generated range limit contract'});t.after(()=>bridge.close());
  assert.equal((await request(bridge,'search_context',{query:'generated'})).status,200);
  assert.equal(received.at(-1).limit,CONTEXT_RANGE_DEFAULT_LIMIT,'an omitted limit uses the advertised default, not a hidden smaller one');
  assert.equal((await request(bridge,'search_context',{query:'generated',limit:999})).status,200);
  assert.equal(received.at(-1).limit,CONTEXT_RANGE_MAX_LIMIT,'an absurd model limit clamps to the advertised maximum');
  assert.equal((await request(bridge,'timeline',{limit:1})).status,200);
  assert.equal(received.at(-1).limit,1,'an explicit small limit is still honored exactly');
  assert.equal((await request(bridge,'timeline')).status,200);
  assert.equal(received.at(-1).limit,CONTEXT_RANGE_DEFAULT_LIMIT);
});

test('personal-insight keeps its larger default under the same maximum',async t=>{
  const received=[];
  const bridge=await startBridge(reader(received),{question:'Generated insight contract',skill:'personal-insight'});t.after(()=>bridge.close());
  assert.equal((await request(bridge,'timeline')).status,200);
  assert.equal(received.at(-1).limit,CONTEXT_RANGE_INSIGHT_DEFAULT_LIMIT);
  assert.equal((await request(bridge,'timeline',{limit:999})).status,200);
  assert.equal(received.at(-1).limit,CONTEXT_RANGE_MAX_LIMIT);
});

test('an explicit tool budget converges on existing evidence instead of idling',async t=>{
  const received=[];
  const bridge=await startBridge(reader(received),{question:'Generated bounded chat'},2);t.after(()=>bridge.close());
  const found=await request(bridge,'search_context',{query:'generated'});
  assert.equal(found.status,200);
  assert.equal(found.body.toolUsage.remainingCalls,1);
  const expanded=await request(bridge,'evidence',{ids:[record.id]});
  assert.equal(expanded.status,200);
  assert.equal(expanded.body.toolUsage.remainingCalls,0);
  const denied=await request(bridge,'search_context',{query:'generated'});
  assert.equal(denied.status,400);
  assert.equal(denied.body.toolError.code,'tool_budget_exceeded');
  assert.equal(denied.body.toolError.recovery,'use_existing_evidence','the model is told to answer, not to keep paging');
  assert.equal(denied.body.toolUsage.remainingCalls,0);
  assert.equal(received.length,1,'a denied call never reaches the reader');
  assert.ok(bridge.records.has(record.id),'already delivered evidence survives the exhausted budget');
});

test('the bridge itself still imposes no default call quota',async t=>{
  const received=[];
  const bridge=await startBridge(reader(received),{question:'Generated uncapped default'});t.after(()=>bridge.close());
  for(let index=0;index<25;index++){
    const page=await request(bridge,'search_context',{query:'generated'});
    assert.equal(page.status,200);
    assert.equal('remainingCalls' in page.body.toolUsage,false);
  }
  assert.equal(received.length,25,'only an explicit caller budget bounds ordinary tool execution');
});
