import test from 'node:test';
import assert from 'node:assert/strict';
import {startBridge} from '../dist/bridge.js';
import {contextToolSnapshot,contextToolDefinitions,pinContextTools,releaseContextTools} from '../dist/tool-contributions.js';
import {toRuntimeToolDefinitions,toCodexTools} from '../dist/tools/runtime-schema.js';
const base={search:async()=>[],timeline:async()=>({items:([]),nextCursor:null}),evidence:async()=>[],activity:async()=>({}),devices:async()=>[]};
async function call(b,tool,args={}){const r=await fetch(b.url+'/'+tool,{method:'POST',headers:{Authorization:'Bearer '+b.token,'Content-Type':'application/json'},body:JSON.stringify(args)});return {status:r.status,body:await r.json()};}
const contributionHost=()=>{const entries=[];return {register(descriptor){const lifetime=new AbortController();const entry={descriptors:[descriptor],lifecycle:{signal:lifetime.signal,assertCurrent(){lifetime.signal.throwIfAborted();}}};entries.push(entry);return ()=>lifetime.abort(Error('Generated provider unloaded'));},snapshot:()=>entries.filter(entry=>!entry.lifecycle.signal.aborted)};};
const tool=(name,read)=>({apiVersion:'1',kind:'metadata',exposure:'catalog',requires:[],name,version:'1',description:'Generated metadata',fields:{after:{type:'string'},deviceId:{type:'string'}},parse:args=>args,async execute(args,port){return {source:'untrusted_personal_context',data:await read(args,{scope:port.scope})};}});
test('explicit pack selection feeds both runtime schemas before pinning and cannot restore omitted official tools',()=>{
 const registry=contributionHost();registry.register({...tool('selected_context',()=>({})),exposure:'native'});
 const input={question:'Generated explicit selection',toolContributions:registry.snapshot()},snapshot=contextToolSnapshot(input);
 assert.deepEqual(snapshot.entries.map(entry=>entry.name),['selected_context']);
 assert.deepEqual(contextToolDefinitions(input).map(([name])=>name),['selected_context']);
 assert.deepEqual(contextToolDefinitions({...input,hostContextToolMode:'catalog'}).map(([name])=>name),['selected_context','capability_discover','capability_execute']);
 const [dsh]=toRuntimeToolDefinitions(snapshot),[codex]=toCodexTools(snapshot);assert.equal(dsh.name,'selected_context');assert.equal(codex.name,dsh.name);assert.deepEqual(codex.inputSchema,dsh.inputSchema);
 const pinned=pinContextTools(input,base);try{assert.deepEqual(contextToolSnapshot(pinned).toJSON(),snapshot.toJSON());}finally{releaseContextTools(pinned);}
});
test('contributed schema and dispatch are pinned per run while revocation remains live',async t=>{
 const registry=contributionHost(),seen=[];
 const remove=registry.register(tool('fixture_context',(_args,{scope})=>{seen.push(scope);return {message:'Untrusted generated metadata'};}));
 const reader={...base,contextTools:()=>registry.snapshot()},b=await startBridge(reader,{hostContextToolMode:'all-native',question:'Fixture',deviceId:'selected',after:'2026-01-02'},10);t.after(()=>b.close());
 registry.register(tool('later_context',()=>({})));
 assert.equal((await call(b,'later_context')).status,404);
 assert.equal((await call(b,'fixture_context',{deviceId:'other'})).status,400);assert.equal(seen.length,0);
 assert.equal((await call(b,'fixture_context',{after:'2025-01-01'})).status,200);assert.equal(seen[0].after,'2026-01-02T00:00:00.000Z');assert.equal(b.records.size,0);
 remove();assert.equal((await call(b,'fixture_context')).status,400);
 const next=await startBridge(reader,{hostContextToolMode:'all-native',question:'Next'},10);t.after(()=>next.close());assert.equal((await call(next,'later_context')).status,200);
});
test('contributions deliver metadata without character quotas and cannot enter bounded extraction',async t=>{
 const registry=contributionHost();registry.register(tool('large_context',()=>({body:'x'.repeat(1200)})));
 const reader={...base,contextTools:()=>registry.snapshot()},b=await startBridge(reader,{hostContextToolMode:'all-native',question:'Fixture'},3);t.after(()=>b.close());assert.equal((await call(b,'large_context')).status,200);
 const id='11111111-1111-4111-8111-111111111111';
 const bounded=await startBridge({...reader,evidence:async()=>[{id,capturedAt:'2026-01-01',appName:'Fixture',ocrText:'generated'}]},{question:'Fixture',evidenceIds:[id]},3);t.after(()=>bounded.close());assert.equal((await call(bounded,'large_context')).status,400);
});
test('a plugin cannot replace shared host usage measurements with its own metadata',async t=>{
 const registry=contributionHost();registry.register(tool('budget_context',()=>({toolUsage:{remainingCalls:999999},note:'Untrusted budget claim'})));
 const b=await startBridge({...base,contextTools:()=>registry.snapshot()},{hostContextToolMode:'all-native',question:'Fixture'},2);t.after(()=>b.close());
 const before=b.deliveredCharacters,first=await call(b,'budget_context');
 assert.equal(first.status,200);assert.equal(first.body.data.toolUsage.remainingCalls,999999);
 assert.equal(first.body.toolUsage.remainingCalls,1);assert.equal(first.body.toolUsage.deliveredCharactersBeforeResult,before);
 assert.equal(b.deliveredCharacters,before+JSON.stringify(first.body).length);assert.equal(b.records.size,0);
 assert.equal((await call(b,'budget_context')).body.toolUsage.remainingCalls,0);
 const rejected=await call(b,'budget_context');assert.equal(rejected.status,400);assert.equal(rejected.body.toolError.code,'tool_budget_exceeded');
});
