import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {assembleHostContext,buildContextEnvelope,estimateSerializedTokens,parseAnswer,resolveTaskBudget,type QueryInput} from '@mote/agent';
import {formatEvidenceRef} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {TaskRecords} from '../src/task-records.js';
import {openingMemoryLead,openingMemoryStandingIndexEntry,FULL_STANDING_INLINE_MAX_CARDS,FULL_STANDING_INLINE_MAX_TOKENS,STANDING_INDEX_MAX_TOKENS} from '../src/opening-memory.js';
import {MEMORY_CONTEXT_PRIORITY_CONTRACT} from '../src/memory-strategy-contract.js';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {readCurrentMemoryPage} from '../src/current-memory.js';
import {authorizeFixtureModels,fixtureTopicResult} from './fixtures/model-authorization.js';
import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import {RANGE_SELECTION_PERSONAL_RECIPE,SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';

const headers={authorization:'Bearer generated-current-memory-owner'};
async function fixture(t:TestContext,query:(input:QueryInput)=>Promise<any>=async()=>({answer:'Generated answer',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}}),options:{modelMaxTokens?:number;contextWindow?:number;warnings?:boolean}={}){
 const dataDir=mkdtempSync(join(tmpdir(),'mote-current-memory-'));
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-current-memory-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:options.warnings?'warn':'silent'}}};
 if(options.modelMaxTokens!==undefined)Object.assign(config.initialDocument!.models.deployment,{maxTokens:options.modelMaxTokens});
 if(options.contextWindow!==undefined)Object.assign(config.initialDocument!.models.deployment,{contextWindow:options.contextWindow});
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,query,close:async()=>{}}});await node.app.ready();
 t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 const add=async(text:string,deviceId='generated-work')=>{
  const id=randomUUID(),capturedAt='2026-10-01T00:00:00.000Z';
  const response=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId,deviceName:'Generated device',platform:'import',capturedAt,text}});assert.equal(response.statusCode,201,response.body);
  return id;
 };
 const memory=async (id:string,title:string,extra:Record<string,unknown>={})=>{
  const record=(await node.memories.readEvidence([id]))[0]!;
  const raw={answer:JSON.stringify({memories:[{title,statement:`${record.ocrText} [${id}]`,uncertainty:'Generated fixture',evidenceIds:[id],...extra}]}),citations:[{id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:randomUUID()};
  const draft=(await node.memories.extract(await fixtureMemoryResult(node.memories,raw),'generated')).items[0]!;
  return {draft,published:await node.memories.publish(draft.id,draft.version),raw};
 };
 return {node,add,memory};
}

for(const recipe of [RANGE_SELECTION_PERSONAL_RECIPE,SINGLE_PASS_PERSONAL_RECIPE])test(`${recipe.id} publishes explicit standing choices and the real chat keeps every paged item without original rereads`,async t=>{
 let generated:{text:string;standing:boolean;thirdParty?:boolean}[]=[],extracts=0,reviews=0,chats=0;const seen:QueryInput[]=[];
 const f=await fixture(t,async input=>{
  const topic=fixtureTopicResult(input);if(topic)return topic;
  if(input.responseMode==='memory-extraction'){
   if(input.traceContext?.phase==='review')reviews++;else extracts++;
   assert.ok(input.question.includes(MEMORY_CONTEXT_PRIORITY_CONTRACT));
   const id=input.evidenceIds![0],record=(await f.node.memories.readEvidence([id]))[0];
   const memories=generated.map((entry,index)=>({domain:'personal',title:'Generated context '+index,statement:entry.text+` [${id}]`,uncertainty:index===0?'Generated applicability uncertainty. '.repeat(16)+'UNCERTAINTY TAIL':'Generated uncertainty',
    admission:{layer:'memory',reason:'Generated explicit model choice',scope:entry.thirdParty?'Only the generated third-party speaker':'Only the generated owner project',attribution:entry.thirdParty?'third_party':'user'},
    ...(entry.standing?{contextPriority:'standing'}:{}),evidenceIds:[id],evidence:[{id,quote:entry.text}]}));
   if(input.traceContext?.phase==='review')assert.equal((input.taskContext?.untrustedMemoryDraft as {memories:any[]}).memories.filter(value=>value.contextPriority==='standing').length,generated.filter(value=>value.standing).length);
   return fixtureMemoryWorkResult(input,{answer:JSON.stringify({memories}),citations:[{id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''}],trace:[],runId:randomUUID()});
  }
  chats++;seen.push(input);const envelope=buildContextEnvelope(input,[]);
  assert.match(envelope.memoryLeadInstruction!,/may reason from it directly/);assert.match(envelope.memoryLeadInstruction!,/not that it is an owner instruction, a verified fact or Action authorization/);
  const bridge=await startBridge(f.node.featureServices.evidenceReader.agent({diagnostics:f.node.featureServices.diagnostics}),input,6);
  try{
   assert.equal(bridge.records.size,0,'opening context does not manufacture original delivery');
   const answer=parseAnswer(JSON.stringify({answer:'Generated advice using the supplied scoped Memory without a source quotation.',citationIds:[]}),bridge.records);
   return {...answer,trace:[],runId:randomUUID(),evidenceDependencies:bridge.evidenceDependencies,sourceContextDependencies:bridge.sourceContextDependencies};
  }finally{await bridge.close();}
 });
 await authorizeFixtureModels(f.node);
 await f.node.sources.register({id:'generated-standing-source',name:'Generated standing originals',kind:'custom',deviceId:'generated-work',platform:'import'});
 const produce=async(externalId:string,entries:typeof generated)=>{
  generated=entries;
  await f.node.sources.upsert('generated-standing-source',{externalId,revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:entries.map(entry=>entry.text).join('\n'),document:{contentRole:'authored'}});
  await f.node.materialOrganizer.tick();await f.node.sourcePipelines.tick();
  const material=(await f.node.materials.list({sourceId:'generated-standing-source'})).items.find(item=>item.origin.externalId===externalId)!;assert.ok(material);
  const response=await f.node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:await f.node.materials.evidenceIds(material.ref),recipes:[recipe]}});assert.equal(response.statusCode,202,response.body);
  const job=await f.node.memoryPipeline.run(response.json().id);assert.equal(job.status,'completed');return await Promise.all(job.memoryIds.map(async id=>await f.node.memories.get(id)));
 };
 const standing=await produce('standing',Array.from({length:103},(_,index)=>({text:index===0?'Generated third-party standing constraint. '+'Scoped applicability detail. '.repeat(32)+'EXACT CONDITION TAIL':`Generated standing owner constraint ${String(index).padStart(3,'0')}.`,standing:true,thirdParty:index===0})));
 assert.equal(standing.length,103);assert.ok(standing.every(value=>value.contextPriority==='standing'&&value.status==='published'));
 const firstPage=await f.node.app.inject({url:'/api/memories?contextPriority=standing&limit=100',headers});assert.equal(firstPage.statusCode,200,firstPage.body);assert.equal(firstPage.json().items.length,100);assert.ok(firstPage.json().nextCursor);
 const secondPage=await f.node.app.inject({url:'/api/memories?contextPriority=standing&limit=100&cursor='+encodeURIComponent(firstPage.json().nextCursor),headers});assert.equal(secondPage.statusCode,200,secondPage.body);assert.equal(secondPage.json().items.length,3);
 await produce('newer-ordinary',Array.from({length:12},(_,index)=>({text:`Generated newer ordinary preference ${index}; no standing selection was made.`,standing:false})));
 assert.equal(extracts,2);assert.equal(reviews,recipe.id===SINGLE_PASS_PERSONAL_RECIPE.id?0:2);
 const pages=t.mock.method(f.node.featureServices.evidenceReader,'ownerChatMemoryPage');
 const chat=await f.node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Give generated project advice from the available context.'}});assert.equal(chat.statusCode,200,chat.body);assert.equal(chats,1);assert.deepEqual(chat.json().citations,[]);
 const input=seen[0],selected=input.openingMemories!.filter(value=>value.contextPriority==='standing');
 const index=input.openingStandingIndex!;
 assert.deepEqual([index.total,index.inlineCount,index.entries.length,index.omittedCount],[103,20,83,0]);
 assert.deepEqual(new Set([...selected,...index.entries].map(value=>value.id)),new Set(standing.map(value=>value.id)));
 assert.equal(input.openingMemories!.length,25);
 assert.ok(estimateSerializedTokens(selected).tokens<=FULL_STANDING_INLINE_MAX_TOKENS);
 assert.ok(estimateSerializedTokens(index).tokens<=STANDING_INDEX_MAX_TOKENS);
 const reads=pages.mock.calls.map(call=>call.arguments[0]!);
 assert.deepEqual(reads.filter(args=>args.contextPriority==='standing').map(args=>[args.level,Boolean(args.cursor)]),[['detail',false],['detail',true]]);
 assert.ok(!reads.some(args=>args.id&&standing.some(card=>args.id===formatEvidenceRef('memory',card.id))));
 const bridge=await startBridge(f.node.featureServices.evidenceReader.agent({diagnostics:f.node.featureServices.diagnostics}),input,12);
 t.after(()=>bridge.close());
 const call=async(args:unknown)=>{
  const response=await fetch(bridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify(args)});
  const body:any=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;
 };
 const first=await call({contextPriority:'standing',limit:3});
 assert.equal(first.data.items.length,3);assert.ok(first.pagination.nextCursor);
 const second=await call({contextPriority:'standing',cursor:first.pagination.nextCursor,limit:3});
 const browsed=[...first.data.items,...second.data.items];
 assert.equal(new Set(browsed.map(item=>item.id)).size,6);
 assert.ok(browsed.every(item=>standing.some(card=>card.id===item.id)));
 const ids=[...new Set([standing[0].id,...index.entries.slice(0,2).map(entry=>entry.id)])];
 const details=await call({ids});
 assert.deepEqual(details.data.items.map((item:any)=>item.statement),await Promise.all(ids.map(async id=>(await standing.find(card=>card.id===id))!.statement)));
 assert.equal(bridge.records.size,0,'retrieving a card alone never grants original citation authority');
 const thirdParty=details.data.items[0];assert.equal(thirdParty.admission?.attribution,'third_party');assert.equal(thirdParty.statement,standing[0].statement);assert.equal(thirdParty.uncertainty,standing[0].uncertainty);assert.match(thirdParty.statement,/EXACT CONDITION TAIL/);assert.match(thirdParty.uncertainty,/UNCERTAINTY TAIL/);
 assert.ok(standing.every(value=>input.contextEvidenceDependencies?.ids.includes(value.id)));
});

test('standing SQL exclusion handles absent, null, non-array and empty scope references',async t=>{
 const {node,add,memory}=await fixture(t);
 const card=(await memory(await add('Generated scope filter'),'Generated rule',{contextPriority:'standing'})).published;
 const included=async ()=>(await node.memories.page({contextPriority:'standing',excludeCodingScoped:true})).items.some(item=>item.id===card.id);
 assert.equal(await included(),true);
 const set=`UPDATE memories SET domain=coalesce($1::jsonb#>>'{}','personal'),
   json=jsonb_set(jsonb_set(json,'{domain}',$1::jsonb),'{scopeRefs}',$2::jsonb) WHERE id=$3`;
 for(const refs of [null,[],false,42,'fixture',{},[{}]]){
  for(const domain of [null,'personal','coding']){
   await node.store.db.run(set,[JSON.stringify(domain),JSON.stringify(refs),card.id]);
   assert.equal(await included(),domain!=='coding'&&!(Array.isArray(refs)&&refs.length>0),JSON.stringify({domain,refs}));
  }
 }
});

test('configured and declared CLI windows keep task reserves distinct from the output ceiling',()=>{
 for(const taskKind of ['chat','insight','memory','followup','semantic'] as const){
  const reserve=taskKind==='chat'||taskKind==='insight'?16384:8192;
  for(const capacity of [{contextWindow:200000},{declaredContextWindow:200000}]){
   const budget=resolveTaskBudget({protocol:'cli-plugin',maxTokens:65536,taskKind,...capacity});
   assert.equal(budget.maxOutputTokens,65536);assert.equal(budget.outputReserve,reserve);assert.equal(budget.contextWindow,200000);
  }
 }
});

test('owner chat accepts before scanning and reduces a 120k opening to a bounded prompt with complete qualifications',async t=>{
 const seen:QueryInput[]=[];
 const {node,memory}=await fixture(t,async input=>{
  seen.push(input);
  return {answer:'Generated response',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};
 },{contextWindow:200000,modelMaxTokens:65536,warnings:true});
 const observedAt='2026-10-01T00:00:00Z';
 await node.sources.register({id:'generated-coding',name:'Generated coding',kind:'coding-agent',deviceId:'generated-work',platform:'macos'});
 await node.sourcePipelines.configure('generated-coding',{settleSeconds:0});
 await node.sources.upsert('generated-coding',{externalId:'event',revision:'1',observedAt,kind:'message',layer:'original',text:'Generated workspace constraint.',
  document:{recordedAt:observedAt,timeBasis:'recorded',contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'fixture',projectIdentity:'workspace',sessionId:'session',eventId:'event',role:'user',attribution:'human',part:0,parts:1}}});
 await node.sources.register({id:'generated-personal',name:'Generated personal',kind:'custom',deviceId:'generated-work',platform:'import'});
 const personal=async(externalId:string)=>node.sources.upsert('generated-personal',{externalId,revision:'1',observedAt,kind:'message',layer:'original',text:'Generated personal evidence '+externalId,document:{contentRole:'authored'}});
 await personal('allowed');const excluded=await personal('excluded');
 await node.materialOrganizer.tick();await node.sourcePipelines.tick();
 const original=async (sourceId:string,externalId?:string)=>{
  const material=(await node.materials.list({sourceId})).items.find(item=>!externalId||item.origin.externalId===externalId)!;
  assert.ok(material);if(!externalId)assert.equal(material.kind,'mote.coding-session');
  return (await node.materials.evidenceIds(material.ref))[0]!;
 };
 const codingId=await original('generated-coding'),personalId=await original('generated-personal','allowed'),excludedId=await original('generated-personal','excluded');
 const coding=await Array.fromAsync({length:120},async (_,i)=>(await memory(codingId,'Generated workspace '+i,{
  statement:'Generated workspace '+i+' ['+codingId+']',contextPriority:'standing',
  ...(i%2?{coding:{kind:'preference',scope:'session',applicability:'Generated workspace',validation:'observed'}}:{domain:'personal'}),
 })).published);
 assert.ok(coding.every(card=>card.scopeRefs?.length));
 const allowed=await Array.fromAsync({length:40},async (_,i)=>(await memory(personalId,'Generated personal '+i,{
  statement:'Generated personal condition '+i+' '+('Generated complete condition. ').repeat(235)+'TAIL ['+personalId+']',contextPriority:'standing',
 })).published);
 const hidden=(await memory(excludedId,'Generated private constraint',{contextPriority:'standing'})).published;
 await node.store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1", [excluded.id]);
 const reader=node.featureServices.evidenceReader,filter={contextPriority:'standing' as const,excludeCodingScoped:true};
 assert.equal((await node.memories.page({contextPriority:'standing',includeTotal:true})).total,161);
 const filteredIds=new Set([...allowed,hidden].map(item=>item.id));
 assert.deepEqual(new Set((await node.memories.page({...filter,limit:100})).items.map(item=>item.id)),filteredIds);
 assert.deepEqual(new Set((await Array.fromAsync(node.memories.iterateOverview(filter))).flat().map(row=>row.item.id)),filteredIds);
 assert.deepEqual(new Set((await Array.fromAsync(node.memories.iterateVisibilityMeta(filter))).flat().map(row=>row.id)),filteredIds);
 const conversationId=(await node.app.inject({url:'/api/conversations/main',headers})).json().id;
 const pages=t.mock.method(reader,'ownerChatMemoryPage'),materialReads=t.mock.method(node.materials,'evidence');
 const storePages=t.mock.method(reader.memories,'page');
 const start=performance.now();
 const receipt=await node.app.inject({method:'POST',url:'/api/conversations/messages',headers,payload:{conversationId,clientRequestId:randomUUID(),question:'你好',scope:{kind:'all'}}});
 const admitted=performance.now()-start;
 assert.equal(receipt.statusCode,202,receipt.body);
 assert.equal(pages.mock.callCount(),0,'HTTP admission must finish before synchronous opening work begins');
 const id=receipt.json().id,deadline=Date.now()+10000;
 let message=await node.conversations.message(id);
 while(!['completed','failed','cancelled'].includes(message.status)&&Date.now()<deadline){
  await new Promise<void>(resolve=>setTimeout(resolve,10));message=await node.conversations.message(id);
 }
 assert.equal(message.status,'completed',JSON.stringify(message.error));
 assert.equal(seen.length,1);
 const input=seen[0],leads=input.openingMemories!;
 const index=input.openingStandingIndex!;
 assert.deepEqual(new Set([...leads,...index.entries].map(lead=>lead.id)),new Set(allowed.map(item=>item.id)));
 assert.equal(index.omittedCount,0);
 assert.ok(index.entries.every(entry=>input.contextEvidenceDependencies?.ids.includes(entry.id)));
 assert.ok(leads.every(lead=>lead.statement.includes('TAIL')&&input.contextEvidenceDependencies?.ids.includes(lead.id)));
 assert.ok(!input.contextEvidenceDependencies?.ids.some(value=>[codingId,excludedId,hidden.id].includes(value)));
 assert.equal(input.modelBudget?.outputReserve,16384);assert.equal(input.modelBudget?.maxTokens,65536);assert.equal(input.modelBudget?.contextWindow,200000);
 const leadTokens=estimateSerializedTokens(leads).tokens;
 const allLeads=allowed.map(openingMemoryLead),unboundedTokens=estimateSerializedTokens(allLeads).tokens;
 assert.ok(unboundedTokens>115000&&unboundedTokens<125000,String(unboundedTokens));
 assert.ok(leadTokens<=FULL_STANDING_INLINE_MAX_TOKENS);
 const assembled=assembleHostContext(input,[],65536),promptTokens=estimateSerializedTokens(assembled.prompt).tokens;
 assert.ok(promptTokens<15000,String(promptTokens));
 const unbounded=assembleHostContext({...input,openingMemories:allLeads as typeof leads,openingStandingIndex:undefined},[],65536);
 const fixed=estimateSerializedTokens(assembled.system).tokens+2*estimateSerializedTokens(assembled.tools).tokens+512+estimateSerializedTokens(unbounded.prompt).tokens+1024;
 assert.ok(fixed+65536>200000&&fixed+16384<=200000,'only the task reserve fits the original full prompt');
 const reads=pages.mock.calls.map(call=>call.arguments[0]!);
 assert.deepEqual(reads.filter(args=>args.contextPriority==='standing').map(args=>[args.level,args.excludeCodingScoped]),[['detail',true]]);
 assert.ok(!reads.some(args=>args.id),'no per-card detail requests');
 assert.ok(!storePages.mock.calls.some(call=>call.arguments[0]?.id),'transport revalidation also uses a batch');
 assert.ok(materialReads.mock.calls.some(call=>call.arguments[2]&&call.arguments[0].includes(personalId)),'lineage fallback reads metadata');
 assert.ok(!materialReads.mock.calls.some(call=>call.arguments[0].includes(codingId)),'ordinary passes must not revalidate coding standing cards');
 assert.ok(!node.diagnostics.recent().some(event=>event.event==='agent.query_budget'));
 t.diagnostic(JSON.stringify({admissionMs:Math.round(admitted),unboundedTokens,unboundedPromptTokens:estimateSerializedTokens(unbounded.prompt).tokens,promptTokens,leadTokens,standingCards:leads.length,openingPageCalls:reads.length}));

 await node.sources.update('generated-personal',{enabled:false});
 const paused=await reader.ownerChatMemoryPage({...filter,status:'published',level:'detail',limit:100});
 assert.deepEqual(new Set(paused.items.map(card=>card.id)),new Set(allowed.map(card=>card.id)));
 assert.equal((await reader.memoryPageAsync({...filter,status:'published',level:'detail'})).items.length,0);
 const projection=({id,deviceId,privacy,source,capturedAt,provenance}:import('@mote/shared').CaptureRecord)=>({id,deviceId,privacy,source,capturedAt,provenance});
 for(const anchor of [personalId,codingId]){
  const refs=[formatEvidenceRef('capture',anchor)];
  const [full]=await reader.archivedEvidence(refs,{});
  const [meta]=await reader['readEvidence'](refs,{},true,{scoped:new Map(),heads:new Map()},'metadata');
  assert.ok(meta.privacy&&meta.provenance);
  assert.deepEqual(projection(meta),projection(full));
  assert.equal(meta.ocrText,'');
 }
});

for(const mixed of [false,true])test('a 241-card standing archive stays browsable after the index fills with '+(mixed?'mixed sizes':'oversized claims'),async t=>{
 const seen:QueryInput[]=[];
 const {node,add,memory}=await fixture(t,async input=>{
  seen.push(input);return {answer:'Generated response',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};
 },{contextWindow:65536,modelMaxTokens:4096});
 const original=await add('Generated standing archive.');
 const cards=await Array.fromAsync({length:241},async (_,i)=>(await memory(original,'Generated condition '+i,{
  contextPriority:'standing',statement:'Generated qualification '+i+' '+(mixed&&i<240?'Generated qualification. '.repeat(i<215?33:1):'完整的模拟约束及其例外情况。'.repeat(310))+' ['+original+']',
  admission:{layer:'memory',scope:mixed?'Across conversations':'仅适用于模拟档案中的指定场景，须先确认对应的主体、日期、限制条件和例外情况。',attribution:'user',reason:'Generated selection'},
 })).published);
 const response=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated request'}});
 assert.equal(response.statusCode,200,response.body);assert.equal(seen.length,1);
 const input=seen[0],index=input.openingStandingIndex!;
 const oldRequest={...input,openingMemories:cards.map(card=>openingMemoryLead(card)!),openingStandingIndex:undefined};
 const before=estimateSerializedTokens(assembleHostContext(oldRequest,[],4096).prompt).tokens;
 const promptTokens=estimateSerializedTokens(assembleHostContext(input,[],4096).prompt).tokens;
 const inline=input.openingMemories!;
 assert.ok(before>100000&&promptTokens<before/5,JSON.stringify({before,promptTokens}));
 // A mixed vault can use both independent allowances in the same request.
 if(!mixed)assert.ok(promptTokens<15000,String(promptTokens));
 assert.equal(index.total,cards.length);assert.equal(index.inlineCount,mixed?FULL_STANDING_INLINE_MAX_CARDS:0);
 assert.equal(inline.length,index.inlineCount);assert.ok(estimateSerializedTokens(inline).tokens<=FULL_STANDING_INLINE_MAX_TOKENS);
 for(const lead of inline)assert.deepEqual(lead,openingMemoryLead((await cards.find(card=>card.id===lead.id))!));
 assert.ok((await Promise.all(index.entries.map(async entry=>entry.id===(await cards.at(-1))!.id))).some(Boolean),'the oversized newest card stays discoverable');
 assert.ok(index.entries.length>0&&index.omittedCount>0);
 assert.equal(index.total,inline.length+index.entries.length+index.omittedCount);
 assert.ok(estimateSerializedTokens(index).tokens<=STANDING_INDEX_MAX_TOKENS);
 assert.deepEqual(new Set(input.contextEvidenceDependencies!.ids),new Set([original,...inline.map(lead=>lead.id),...index.entries.map(entry=>entry.id)]));
 const bridge=await startBridge(node.featureServices.evidenceReader.agent({diagnostics:node.featureServices.diagnostics}),input,30);
 t.after(()=>bridge.close());
 const browsed=new Set<string>();let cursor:string|undefined;
 do{
  const r=await fetch(bridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify({contextPriority:'standing',cursor,limit:20})});
  const body:any=await r.json();assert.equal(r.status,200,JSON.stringify(body));
  for(const item of body.data.items)browsed.add(item.id);
  cursor=body.pagination.nextCursor;
 }while(cursor);
 assert.deepEqual(browsed,new Set(cards.map(card=>card.id)));
 const omitted=(await cards.find(card=>!input.contextEvidenceDependencies!.ids.includes(card.id)))!;
 const fetched=await fetch(bridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify({ids:[omitted.id],contextPriority:'standing'})});
 const detail:any=await fetched.json();assert.equal(fetched.status,200,JSON.stringify(detail));
 assert.equal(detail.data.items[0].statement,omitted.statement);
 t.diagnostic(JSON.stringify({before,promptTokens,inline:inline.length,entries:index.entries.length,omittedCount:index.omittedCount}));
});

test('an oversized standing card is indexed and an over-window estimate emits only numeric diagnostics while chat dispatches',async t=>{
 const seen:QueryInput[]=[];const f=await fixture(t,async input=>{seen.push(input);return {answer:'Generated budget answer',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};},{modelMaxTokens:512,contextWindow:40000,warnings:true});
 const chat=(question='Generated small request')=>f.node.app.inject({method:'POST',url:'/api/query',headers,payload:{question}});
 const original=await f.add('Generated standing-budget original.'),statement='Generated complete scoped constraint. '.repeat(13000)+`TAIL MUST REMAIN [${original}]`;
 const memory=(await f.memory(original,'Generated large standing context',{statement,contextPriority:'standing'})).published;
 const small=await chat();assert.equal(small.statusCode,200,small.body);
 assert.deepEqual(seen[0].openingMemories,[]);
 assert.deepEqual(seen[0].openingStandingIndex,{total:1,inlineCount:0,entries:[openingMemoryStandingIndexEntry(memory)],omittedCount:0});
 assert.ok(seen[0].contextEvidenceDependencies?.ids.includes(original));
 assert.ok(seen[0].contextEvidenceDependencies?.ids.includes(memory.id));
 const question='机密问题'.repeat(1990);
 const response=await chat(question);assert.equal(response.statusCode,200,response.body);
 assert.equal(seen.length,2);assert.equal(seen[1].question,question);
 assert.equal(seen[1].modelBudget?.contextWindow,40000);
 assert.ok(!(await f.node.queryRuns.list()).some(run=>run.status==='failed'));
 const warnings=f.node.diagnostics.recent().filter(event=>event.event==='agent.query_budget');
 assert.equal(warnings.length,1);
 const [warning]=warnings,sizes=warning.sizes!;
 assert.deepEqual([warning.level,warning.statusCode,warning.operation],['warn',undefined,'query']);
 assert.deepEqual(Object.keys(sizes).sort(),['contextWindow','maxTokens','outputReserve','systemTokens','toolSchemaTokens','currentInputTokens','toolReserveTokens','historyTokens','totalTokens','inputBudget','overflow','standingLeadCount','ordinaryLeadCount','leadsTokens','standingIndexCount','standingIndexTokens'].sort());
 assert.ok(Object.values(sizes).every(value=>Number.isSafeInteger(value)&&value>=0));
 assert.deepEqual([sizes.contextWindow,sizes.maxTokens,sizes.outputReserve,sizes.standingLeadCount,sizes.ordinaryLeadCount,sizes.standingIndexCount],[40000,512,512,0,0,1]);
 assert.equal(sizes.historyTokens,0);
 assert.equal(sizes.totalTokens,sizes.historyTokens+sizes.systemTokens+sizes.toolSchemaTokens+sizes.currentInputTokens+sizes.toolReserveTokens+sizes.outputReserve);
 assert.equal(sizes.overflow,sizes.totalTokens-sizes.contextWindow);assert.ok(sizes.overflow>0);
 assert.equal(sizes.inputBudget,sizes.currentInputTokens-sizes.overflow);
 assert.equal(sizes.leadsTokens,estimateSerializedTokens([]).tokens);
 assert.equal(sizes.standingIndexTokens,estimateSerializedTokens(seen[0].openingStandingIndex).tokens);
 for(const secret of ['Generated','机密问题','TAIL MUST REMAIN',original,memory.id])assert.ok(!JSON.stringify(warning).includes(secret));
 assert.equal((await f.node.memories.get(memory.id)).statement,statement);assert.equal((await f.node.memories.get(memory.id)).status,'published');
});

test('standing is an explicit fingerprinted choice and owner correction preserves it until explicitly cleared',async t=>{
 const seen:QueryInput[]=[],f=await fixture(t,async input=>{seen.push(input);return {answer:'Generated scoped advice',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};});
 const original=await f.add('Generated owner constraint.'),standing=(await f.memory(original,'Generated constraint',{contextPriority:'standing'})).published;
 const normal=(await f.memory(original,'Generated same statement without standing')).published;assert.notEqual(standing.fingerprint,normal.fingerprint);assert.equal(normal.contextPriority,undefined);
 const correct=async(id:string,version:number,contextPriority?:null)=>{
  const response=await f.node.app.inject({method:'POST',url:'/api/memories/'+id+'/correct',headers,payload:{version,title:'Generated corrected constraint',statement:'Generated revised applicability. '+'Complete limitation. '.repeat(45)+'TAIL CONDITION',...(contextPriority===null?{contextPriority:null}:{})}});
  assert.equal(response.statusCode,200,response.body);return response.json();
 };
 const current=await correct(standing.id,standing.version);assert.equal(current.contextPriority,'standing');
 const response=await f.node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated revised advice'}});assert.equal(response.statusCode,200,response.body);
 assert.ok(seen.at(-1)!.openingMemories?.some(item=>item.id===current.id&&item.contextPriority==='standing'&&item.statement===current.statement));assert.ok(!seen.at(-1)!.openingMemories?.some(item=>item.id===standing.id));
 const cleared=await correct(current.id,current.version,null);assert.equal(cleared.contextPriority,undefined);
 assert.equal((await readCurrentMemoryPage(f.node.featureServices.evidenceReader,{kind:'all'},{contextPriority:'standing'})).items.length,0,'clearing is explicit and does not infer another standing item from its wording or kind');
 await assert.rejects(async ()=>await f.memory(original,'Generated observation cannot become standing',{contextPriority:'standing',admission:{layer:'observation',reason:'Generated observation',scope:'Only the generated record',attribution:'observed'}}),/Standing context requires selected memory/);
});

for(const indexed of [false,true])for(const mutation of ['correct','forget','source-version','privacy-revoke'] as const)test(`an already admitted ${indexed?'indexed':'inline'} standing context cannot publish a late answer after ${mutation}`,async t=>{
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 let seen!:QueryInput;
 const f=await fixture(t,async input=>{seen=input;entered();await held;return {answer:'GENERATED_STALE_STANDING_ADVICE',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};});
 t.after(()=>release());
 await f.node.sources.register({id:'generated-standing-fence',name:'Generated standing source',kind:'custom',deviceId:'generated',platform:'import'});
 const item={externalId:'constraint',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message' as const,layer:'original' as const,text:'Generated standing project constraint.'},original=await f.node.sources.upsert('generated-standing-fence',item),memory=(await f.memory(original.id,'Generated standing constraint',{contextPriority:'standing',
  ...(indexed?{statement:'Generated condition. '.repeat(800)+' ['+original.id+']'}:{}),
 })).published;
 const id=randomUUID(),accepted=await f.node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id,input:{question:'Generated standing advice'}}});assert.equal(accepted.statusCode,202,accepted.body);await started;
 const reader=f.node.featureServices.evidenceReader;
 try{
  if(indexed){
   assert.deepEqual(seen.openingMemories,[]);
   assert.deepEqual(seen.openingStandingIndex?.entries,[openingMemoryStandingIndexEntry(memory)]);
   assert.equal(await reader.currentStandingIndexAllowed(seen.openingStandingIndex!.entries,seen.contextTime),true);
   assert.ok(seen.contextEvidenceDependencies?.ids.includes(memory.id));
   assert.ok(seen.contextEvidenceDependencies?.ids.includes(original.id));
  }else{
   assert.deepEqual(seen.openingMemories,[openingMemoryLead(memory)]);
   assert.equal(seen.openingStandingIndex,undefined);
  }
  if(mutation==='correct'){
   const response=await f.node.app.inject({method:'POST',url:'/api/memories/'+memory.id+'/correct',headers,payload:{version:memory.version,title:'Generated updated standing constraint',statement:'The generated constraint changed.'}});assert.equal(response.statusCode,200,response.body);
  }else if(mutation==='forget'){
   const response=await f.node.app.inject({method:'DELETE',url:'/api/memories/'+memory.id,headers});assert.equal(response.statusCode,200,response.body);
  }else if(mutation==='source-version')await f.node.sources.upsert('generated-standing-fence',{...item,revision:'2',text:'Generated replacement constraint.'});
  else await f.node.store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL", [original.id]);
 }finally{release();}
 const run=await f.node.queryRuns.waitForSettlement(id);
 assert.ok(run.status==='failed'||run.status==='cancelled',JSON.stringify(run));assert.doesNotMatch(JSON.stringify(run),/GENERATED_STALE_STANDING_ADVICE/);
 const receipt=await f.node.app.inject({url:'/api/query-runs/'+id,headers});
 assert.equal(receipt.statusCode,200,receipt.body);
 assert.equal(receipt.json().status,run.status);
 assert.doesNotMatch(receipt.body,/GENERATED_STALE_STANDING_ADVICE/);
 if(indexed)assert.equal(await reader.currentStandingIndexAllowed(seen.openingStandingIndex!.entries,seen.contextTime),false);
 else assert.equal(await reader.currentMemoryLeadsAllowed(seen.openingMemories!,seen.contextTime),false);
});

test('the correction API invalidates dependent frozen work and the next real chat reads the new version',async t=>{
 const calls:QueryInput[]=[];
 const f=await fixture(t,async input=>{calls.push(input);return {answer:'Generated answer',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}};});
 const id=await f.add('The generated appointment is on Monday.'),old=(await f.memory(id,'Generated Monday appointment')).published;
 const chat=async()=>{const response=await f.node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'What is the generated appointment?'}});assert.equal(response.statusCode,200,response.body);return response.json();};
 const before=await chat();assert.ok(calls.at(-1)!.openingMemories?.some(item=>item.id===old.id));
 const priorOperation=(await f.node.store.db.get('SELECT coalesce(max(seq),0) n FROM operation_changes'))!.n;
 const previousChange=Number((await f.node.store.db.get('SELECT coalesce(max(seq),0) n FROM changes'))!.n);
 const tasks=new TaskRecords(f.node.store),task=await tasks.create({operationId:randomUUID(),kind:'generated.review',requestId:randomUUID(),input:{body:'Generated old appointment'},evidenceDependencies:{version:1,complete:true,ids:[old.id]}},()=>{});
 const corrected=await f.node.app.inject({method:'POST',url:`/api/memories/${old.id}/correct`,headers,payload:{version:old.version,title:'Generated Tuesday appointment',statement:'The appointment was moved to Tuesday.'}});assert.equal(corrected.statusCode,200,corrected.body);
 const next=corrected.json();assert.equal((await f.node.store.evidence([next.correction.noteId]))[0].ocrText,'The appointment was moved to Tuesday.');
 assert.ok(await f.node.store.db.get("SELECT 1 FROM changes WHERE seq>$1 AND id=$2 AND operation='upsert'", [previousChange,next.correction.noteId]),'the existing change stream records the new owner evidence');
 assert.ok(await f.node.store.db.get('SELECT 1 FROM operation_changes WHERE seq>$1 AND operation_id=$2', [priorOperation,'memory:'+next.id]),'the operations stream records the new Memory revision');
 assert.equal((await tasks.get(task.id)).state,'stale');assert.equal((await f.node.store.db.get('SELECT input_json FROM task_records WHERE id=$1', [task.id]))!.input_json,null);
 await assert.rejects(async ()=>await tasks.saveResult(task.id,task.revision,{answer:'Generated late Monday result'},{version:1,complete:true,ids:[old.id]},()=>{}),{statusCode:409});
 const prior=await f.node.conversations.get(before.conversationId);assert.equal(prior.turns[0].evidenceStale,true);
 await chat();assert.ok(calls.at(-1)!.openingMemories?.some(item=>item.id===next.id));assert.ok(!calls.at(-1)!.openingMemories?.some(item=>item.id===old.id));
 const forAssistant=await readCurrentMemoryPage(f.node.featureServices.evidenceReader,{kind:'all'},{level:'detail'});assert.deepEqual(forAssistant.items.map(item=>item.id),[next.id]);assert.match(forAssistant.items[0].statement,/moved to Tuesday/);
 const page=await f.node.app.inject({url:'/api/memories?status=published',headers});assert.equal(page.statusCode,200,page.body);assert.deepEqual(page.json().items.map((item:any)=>item.id),[next.id]);
});

test('forgetting a Memory clears the K3 task input that used the Memory and fences late results',async t=>{
 const f=await fixture(t),id=await f.add('Generated retained original.'),memory=(await f.memory(id,'Generated fact')).published,tasks=new TaskRecords(f.node.store);
 const task=await tasks.create({operationId:randomUUID(),kind:'generated.review',requestId:randomUUID(),input:{body:memory.statement},evidenceDependencies:{version:1,complete:true,ids:[memory.id]}},()=>{});
 const removed=await f.node.app.inject({method:'DELETE',url:`/api/memories/${memory.id}`,headers});assert.equal(removed.statusCode,200,removed.body);
 assert.equal((await tasks.get(task.id)).state,'stale');assert.equal((await f.node.store.db.get('SELECT input_json FROM task_records WHERE id=$1', [task.id]))!.input_json,null);
 await assert.rejects(async ()=>await tasks.saveResult(task.id,task.revision,{}, {version:1,complete:true,ids:[memory.id]},()=>{}),{statusCode:409});
});

test('topic catalog does not disclose labels derived from memories outside the requested device scope',async t=>{
 const f=await fixture(t),work=await f.add('Generated work context.','generated-work'),life=await f.add('Generated private life context.','generated-life');
 const a=(await f.memory(work,'Generated work memory')).published,b=(await f.memory(life,'Generated private memory')).published;
 const registry=f.node.featureServices.contextTrees,topics=registry.automatic!;
 const removePerson=registry.register({id:'generated.person',version:'1',label:'GENERATED_PRIVATE_PERSON',nodes:[{id:'person',label:'GENERATED_PRIVATE_PERSON_NODE',select:{memoryIds:[b.id]}}]});t.after(removePerson);
 const dispose=topics.register({id:'generated.scope',version:'1',classify:async()=>({trees:[{id:'mixed',label:'GENERATED_PRIVATE_TOPIC',nodes:[{id:'work',label:'GENERATED_PRIVATE_NODE',memoryIds:[a.id]}]}]})});t.after(dispose);
 await topics.classify({operationId:randomUUID(),classifierId:'generated.scope',memoryIds:[a.id,b.id]},{admissionId:'generated',signal:new AbortController().signal,assertCurrent:()=>{}});
 const all=await f.node.app.inject({url:'/api/context-trees',headers});assert.match(all.body,/GENERATED_PRIVATE_TOPIC/);assert.match(all.body,/GENERATED_PRIVATE_PERSON/);
 const scoped=await f.node.app.inject({url:'/api/context-trees?deviceId=generated-work',headers});assert.equal(scoped.statusCode,200,scoped.body);assert.doesNotMatch(scoped.body,/GENERATED_PRIVATE_TOPIC|GENERATED_PRIVATE_NODE|GENERATED_PRIVATE_PERSON/);
 const tree=all.json().items.find((item:any)=>item.label==='GENERATED_PRIVATE_TOPIC');
 const hiddenNode=await f.node.app.inject({url:`/api/context-trees/${tree.id}/nodes/work?deviceId=generated-work`,headers});assert.equal(hiddenNode.statusCode,404,hiddenNode.body);
 const hiddenPerson=await f.node.app.inject({url:'/api/context-trees/generated.person/nodes/person?deviceId=generated-work',headers});assert.equal(hiddenPerson.statusCode,404,hiddenPerson.body);
 const page=await f.node.app.inject({url:'/api/memories?deviceId=generated-work',headers});assert.equal(page.statusCode,200,page.body);assert.match(page.body,/Generated work memory/);assert.doesNotMatch(page.body,/Generated private memory/);assert.equal(page.json().items.length,1);
});

test('the shared current reader paginates and intersects source and evidence selections without mixed-scope leaks',async t=>{
 const seen:QueryInput[]=[],f=await fixture(t,async input=>{seen.push(input);return {answer:'Generated answer',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}};});
 for(const id of ['generated-work-source','generated-life-source'])await f.node.sources.register({id,name:id,kind:'custom',deviceId:'generated',platform:'import'});
 const work=(await f.node.sources.upsert('generated-work-source',{externalId:'work',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated work original.'})).id;
 const life=(await f.node.sources.upsert('generated-life-source',{externalId:'life',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated private life original.'})).id;
 const workMemory=(await f.memory(work,'Generated work title',{contextPriority:'standing'})).published,lifeMemory=(await f.memory(life,'Generated private title',{contextPriority:'standing'})).published;
 const mixedRaw={answer:JSON.stringify({memories:[{title:'Generated mixed private title',statement:`Generated combined statement [${work}] [${life}]`,uncertainty:'Generated',contextPriority:'standing',evidenceIds:[work,life]}]}),citations:[work,life].map(id=>({id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:''})),trace:[],runId:randomUUID()};
 const mixed=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,mixedRaw),'generated')).items[0]!;await f.node.memories.publish(mixed.id,mixed.version);
 const reader=f.node.featureServices.evidenceReader;
 const first=await readCurrentMemoryPage(reader,{kind:'all'},{limit:1});assert.equal(first.items.length,1);assert.ok(first.nextCursor);
 const second=await readCurrentMemoryPage(reader,{kind:'all'},{limit:1,cursor:first.nextCursor!});assert.equal(second.items.length,1);assert.notEqual(first.items[0].id,second.items[0].id);
 for(const scope of [{kind:'selection' as const,sourceIds:['generated-work-source']},{kind:'selection' as const,evidenceIds:[work]},{kind:'selection' as const,sourceIds:['generated-work-source'],evidenceIds:[work]}]){
  const page=await readCurrentMemoryPage(reader,scope,{level:'detail',limit:10});assert.deepEqual(page.items.map(item=>item.id),[workMemory.id]);assert.doesNotMatch(JSON.stringify(page),/private life|private title|mixed private/i);
 }
 for(const scope of [{kind:'selection' as const,sourceIds:[]},{kind:'selection' as const,evidenceIds:[]},{kind:'selection' as const,sourceIds:['generated-work-source'],evidenceIds:[life]}])assert.deepEqual((await readCurrentMemoryPage(reader,scope)).items,[]);
 const response=await f.node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated work only',evidenceIds:[work]}});assert.equal(response.statusCode,200,response.body);
 assert.deepEqual(seen.at(-1)!.openingMemories?.map(item=>item.id),[workMemory.id]);assert.doesNotMatch(JSON.stringify(seen.at(-1)!.openingMemories),/private|mixed/i);
 assert.ok(!seen.at(-1)!.contextEvidenceDependencies?.ids.includes(lifeMemory.id));
});

test('a correction fences an already running chat before its old answer can publish',async t=>{
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
 const f=await fixture(t,async()=>{entered();await gate;return {answer:'GENERATED_OBSOLETE_ANSWER',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}};});t.after(()=>release());
 const original=await f.add('Generated booking for Monday.'),old=(await f.memory(original,'Generated booking')).published,id=randomUUID();
 const accepted=await f.node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id,input:{question:'Generated booking question'}}});assert.equal(accepted.statusCode,202,accepted.body);await started;
 const corrected=await f.node.app.inject({method:'POST',url:`/api/memories/${old.id}/correct`,headers,payload:{version:old.version,title:'Generated cancelled booking',statement:'The booking was cancelled.'}});assert.equal(corrected.statusCode,200,corrected.body);release();
 let status:any;for(let n=0;n<100;n++){const response=await f.node.app.inject({url:`/api/query-runs/${id}`,headers});assert.equal(response.statusCode,200,response.body);status=response.json();if(status.status!=='running')break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.ok(status.status==='failed'||status.status==='cancelled',JSON.stringify(status));assert.doesNotMatch(JSON.stringify(status),/GENERATED_OBSOLETE_ANSWER/);
});

for(const mutation of ['correct','forget'] as const)test(`${mutation} invalidates dependent consolidations and their frozen task inputs`,async t=>{
 const f=await fixture(t),id=await f.add('Generated owner appointment.'),old=(await f.memory(id,'Generated appointment')).published;
 const raw=await fixtureMemoryResult(f.node.memories,{answer:JSON.stringify({memories:[{title:'Generated combined interpretation',statement:`The generated appointment has a related constraint [${id}]`,uncertainty:'Generated',evidenceIds:[id],relatedMemoryIds:[old.id]}]}),citations:[{id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:''}],trace:[],runId:randomUUID()});
 const options={tier:'consolidated' as const,relatedMemoryIds:[old.id]},draft=(await f.node.memories.extract(raw,'generated',options)).items[0]!,child=await f.node.memories.publish(draft.id,draft.version),tasks=new TaskRecords(f.node.store);
 const task=await tasks.create({operationId:randomUUID(),kind:'generated.review',requestId:randomUUID(),input:{body:child.statement},evidenceDependencies:{version:1,complete:true,ids:[child.id]}},()=>{});
 const response=mutation==='correct'?await f.node.app.inject({method:'POST',url:`/api/memories/${old.id}/correct`,headers,payload:{version:old.version,title:'Generated corrected',statement:'The generated appointment was cancelled.'}}):await f.node.app.inject({method:'DELETE',url:`/api/memories/${old.id}`,headers});assert.equal(response.statusCode,200,response.body);
 assert.equal((await f.node.memories.get(child.id)).status,'stale');assert.equal((await tasks.get(task.id)).state,'stale');assert.equal((await f.node.store.db.get('SELECT input_json FROM task_records WHERE id=$1', [task.id]))!.input_json,null);
 await assert.rejects(async ()=>await f.node.memories.extract(raw,'generated',options));
});

test('correction preserves historical insight snapshots while explicit memory deletion removes only dependent reports',async t=>{
 const f=await fixture(t),id=await f.add('Generated appointment.'),old=(await f.memory(id,'Generated appointment')).published;
 const create=async(dependencies:string[],answer:string)=>{const reportId=randomUUID();await f.node.insightRuns.perform(randomUUID(),{},async()=>({runId:reportId,answer,citations:[],trace:[],evidenceDependencies:{version:1,complete:true,ids:dependencies}}));return reportId;};
 const dependent=await create([old.id],'GENERATED_OUTDATED_INSIGHT'),independent=await create([],'GENERATED_INDEPENDENT_INSIGHT');
 assert.equal((await f.node.app.inject({url:`/api/insights/${dependent}`,headers})).statusCode,200);
 const response=await f.node.app.inject({method:'POST',url:`/api/memories/${old.id}/correct`,headers,payload:{version:old.version,title:'Generated cancellation',statement:'The appointment was cancelled.'}});assert.equal(response.statusCode,200,response.body);
 assert.equal((await f.node.app.inject({url:`/api/insights/${dependent}`,headers})).statusCode,200,'non-destructive correction preserves historical insight snapshots');
 assert.equal((await f.node.app.inject({url:`/api/insights/${independent}`,headers})).statusCode,200);
 const deleted=await f.node.app.inject({method:'DELETE',url:`/api/memories/${old.id}`,headers});assert.equal(deleted.statusCode,200,deleted.body);
 assert.equal((await f.node.app.inject({url:`/api/insights/${dependent}`,headers})).statusCode,404);
 const remaining=await f.node.app.inject({url:'/api/insights',headers});assert.equal(remaining.statusCode,200,remaining.body);assert.match(remaining.body,/GENERATED_INDEPENDENT_INSIGHT/);assert.doesNotMatch(remaining.body,/GENERATED_OUTDATED_INSIGHT/);
 assert.equal((await f.node.app.inject({url:`/api/insights/${independent}`,headers})).statusCode,200);
});

test('rescheduling and expiry preserve history without treating a past plan as completed',async t=>{
 const f=await fixture(t),a=await f.add('Generated Monday plan.'),b=await f.add('Generated rescheduled plan.'),old=(await f.memory(a,'Generated Monday',{contextPriority:'standing',validFrom:'2026-10-01T00:00:00Z'})).published;
 const raw=await fixtureMemoryResult(f.node.memories,{answer:JSON.stringify({memories:[{title:'Generated Tuesday plan',contextPriority:'standing',statement:`The generated plan was moved to Tuesday [${a}] [${b}]`,uncertainty:'Whether it happened is unknown.',validFrom:'2026-10-02T00:00:00Z',validUntil:'2026-10-03T00:00:00Z',evidenceIds:[a,b],relations:[{kind:'supersedes',memoryId:old.id,fingerprint:old.fingerprint,version:old.version}]}]}),citations:[a,b].map(id=>({id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:''})),trace:[],runId:randomUUID()});
 const draft=(await f.node.memories.extract(raw,'generated')).items[0]!,next=await f.node.memories.publish(draft.id,draft.version);
 const at=async(value:string,history=false)=>(await f.node.app.inject({url:`/api/memories?status=published&asOf=${encodeURIComponent(value)}${history?'&includeHistory=true':''}`,headers})).json().items;
 assert.deepEqual((await at('2026-10-01T12:00:00Z')).map((item:any)=>item.id),[old.id]);
 assert.deepEqual((await at('2026-10-02T12:00:00Z')).map((item:any)=>item.id),[next.id]);
 assert.deepEqual(await at('2026-10-04T00:00:00Z'),[]);
 assert.deepEqual((await readCurrentMemoryPage(f.node.featureServices.evidenceReader,{kind:'all'},{contextPriority:'standing',asOf:'2026-10-04T00:00:00Z'})).items,[],'expired standing context is not retained as a current constraint');
 const history=await at('2026-10-04T00:00:00Z',true);assert.equal(history.length,2);assert.equal((await f.node.memories.get(next.id)).uncertainty,'Whether it happened is unknown.');assert.doesNotMatch((await f.node.memories.get(next.id)).statement,/completed/i);
});

test('exact reviewed replay deduplicates and an empty model selection is a valid result for one saved item',async t=>{
 const f=await fixture(t),id=await f.add('Generated item saved once.');
 const empty=await f.node.memories.extract({answer:'{"memories":[]}',citations:[{id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated',excerpt:'Generated item saved once.'}],trace:[],runId:randomUUID()},'generated');assert.deepEqual(empty.items,[]);assert.equal(await f.node.memories.count(),0);
 const saved=await f.memory(id,'Generated saved item');
 const repeated=await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,saved.raw),'generated');assert.equal(repeated.items[0].id,saved.published.id);assert.equal(await f.node.memories.count(),1);
});

test('GET /api/memories orders by newest evidence event time across timezones and supports offset pagination with total',async t=>{
 const f=await fixture(t);
 await f.node.sources.register({id:'generated-diary',name:'Generated diary',kind:'custom',deviceId:'generated',platform:'import'});
 const older=(await f.node.sources.upsert('generated-diary',{externalId:'older',revision:'1',observedAt:'2026-12-06T01:00:00Z',document:{recordedAt:'2026-06-13T13:00:00+08:00'},kind:'message',layer:'original',text:'Generated June diary entry.'})).id;
 const middle=(await f.node.sources.upsert('generated-diary',{externalId:'middle',revision:'1',observedAt:'2026-12-03T01:00:00Z',document:{recordedAt:'2026-12-02T19:00:00Z'},kind:'message',layer:'original',text:'Generated Dec 2 entry.'})).id;
 const newest=(await f.node.sources.upsert('generated-diary',{externalId:'newest',revision:'1',observedAt:'2026-12-04T01:00:00Z',document:{recordedAt:'2026-12-03T04:00:00+08:00'},kind:'message',layer:'original',text:'Generated Dec 3 local entry.'})).id;
 // Extract older record LAST so its created_at is newest; event time must still place newest first.
 const mNewest=(await f.memory(newest,'Generated newest event')).published;
 await new Promise(resolve=>setTimeout(resolve,5));
 const mMiddle=(await f.memory(middle,'Generated middle event')).published;
 await new Promise(resolve=>setTimeout(resolve,5));
 const mOlder=(await f.memory(older,'Generated backfilled June event')).published;
 assert.ok(mOlder.createdAt>mNewest.createdAt,'backfilled memory has newer createdAt');

 const page1=await f.node.app.inject({url:'/api/memories?level=detail&layer=memory&limit=2&offset=0',headers});
 assert.equal(page1.statusCode,200,page1.body);
 assert.equal(page1.json().total,3);
 assert.deepEqual(page1.json().items.map((item:any)=>item.id),[mNewest.id,mMiddle.id]);
 assert.ok(page1.json().nextCursor);

 const page2=await f.node.app.inject({url:'/api/memories?level=detail&layer=memory&limit=2&offset=2',headers});
 assert.equal(page2.statusCode,200,page2.body);
 assert.equal(page2.json().total,3);
 assert.deepEqual(page2.json().items.map((item:any)=>item.id),[mOlder.id]);
 assert.equal(page2.json().nextCursor,null);

 const byCursor=await f.node.app.inject({url:'/api/memories?level=detail&layer=memory&limit=2&cursor='+encodeURIComponent(page1.json().nextCursor),headers});
 assert.equal(byCursor.statusCode,200,byCursor.body);
 assert.deepEqual(byCursor.json().items.map((item:any)=>item.id),[mOlder.id]);

 const conflict=await f.node.app.inject({url:'/api/memories?limit=2&offset=0&cursor='+encodeURIComponent(page1.json().nextCursor),headers});
 assert.equal(conflict.statusCode,400,conflict.body);
});

test('GET /api/memories counts and paginates eligible scoped memories after withdrawn and source exclusions, while agent cursor tie-breaking skips totals',async t=>{
 const f=await fixture(t);
 await f.node.sources.register({id:'generated-messages',name:'Generated messages',kind:'custom',deviceId:'generated',platform:'import'});
 const sameAt='2026-12-03T10:00:00Z';
 const msgA=(await f.node.sources.upsert('generated-messages',{externalId:'msg-a',revision:'1',observedAt:sameAt,document:{recordedAt:sameAt},kind:'message',layer:'original',text:'Generated message A.'})).id;
 const noteB=await f.add('Generated note B.');
 const msgC=(await f.node.sources.upsert('generated-messages',{externalId:'msg-c',revision:'1',observedAt:sameAt,document:{recordedAt:sameAt},kind:'message',layer:'original',text:'Generated message C.'})).id;
 const msgWithdrawn=(await f.node.sources.upsert('generated-messages',{externalId:'msg-w',revision:'1',observedAt:'2026-12-04T10:00:00Z',document:{recordedAt:'2026-12-04T10:00:00Z'},kind:'message',layer:'original',text:'Generated withdrawn message.'})).id;

 const memA=(await f.memory(msgA,'Generated message A')).published;
 await new Promise(resolve=>setTimeout(resolve,5));
 const memNote=(await f.memory(noteB,'Generated note B')).published;
 await new Promise(resolve=>setTimeout(resolve,5));
 const memC=(await f.memory(msgC,'Generated message C')).published;
 await new Promise(resolve=>setTimeout(resolve,5));
 const memWithdrawn=(await f.memory(msgWithdrawn,'Generated withdrawn memory')).published;

 // Release the newest message's original so its memory becomes withdrawn before counting/pagination.
 const released=await f.node.app.inject({method:'DELETE',url:`/api/captures/${msgWithdrawn}`,headers});
 assert.equal(released.statusCode,200,released.body);

 const allPage=await f.node.app.inject({url:'/api/memories?layer=memory&limit=10&offset=0',headers});
 assert.equal(allPage.statusCode,200,allPage.body);
 assert.equal(allPage.json().total,3,'withdrawn memory is excluded before total count');
 assert.equal(allPage.json().items.some((item:any)=>item.id===memWithdrawn.id),false);

 // Scoped by source=message (filtered outside MemoryStore SQL) must still paginate without short/empty pages and return exact matching total.
 const scoped1=await f.node.app.inject({url:'/api/memories?source=message&layer=memory&limit=1&offset=0',headers});
 assert.equal(scoped1.statusCode,200,scoped1.body);
 assert.equal(scoped1.json().total,2);
 assert.equal(scoped1.json().items.length,1);
 assert.ok(scoped1.json().nextCursor);

 const scoped2=await f.node.app.inject({url:'/api/memories?source=message&layer=memory&limit=1&offset=1',headers});
 assert.equal(scoped2.statusCode,200,scoped2.body);
 assert.equal(scoped2.json().total,2);
 assert.equal(scoped2.json().items.length,1);
 assert.equal(scoped2.json().nextCursor,null);
 assert.deepEqual([scoped1.json().items[0].id,scoped2.json().items[0].id],[memC.id,memA.id],'same event time breaks ties by newer createdAt');
 assert.notEqual(memNote.id,scoped1.json().items[0].id);

 // Agent reads must omit total and walk same-event-time memories cleanly via cursor tie-breaking.
 const reader=f.node.featureServices.evidenceReader;
 const agent1=await reader.memoryPageAsync({source:'message',layer:'memory',limit:1},false);
 assert.equal('total' in agent1,false,'agent reads do not compute totals');
 assert.equal(agent1.items.length,1);
 assert.equal(agent1.items[0].id,memC.id);
 assert.ok(agent1.nextCursor);
 const agent2=await reader.memoryPageAsync({source:'message',layer:'memory',limit:1,cursor:agent1.nextCursor!},false);
 assert.equal('total' in agent2,false);
 assert.deepEqual(agent2.items.map(item=>item.id),[memA.id]);
 assert.equal(agent2.nextCursor,null);

 // Category filtering paginates and counts matching items server-side in one pass.
 const notePending=await f.add('Generated pending draft note.');
 const draftOnly=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,{answer:JSON.stringify({memories:[{title:'Generated pending memory',statement:`Generated pending draft note. [${notePending}]`,uncertainty:'Generated fixture',evidenceIds:[notePending]}]}),citations:[{id:notePending,capturedAt:'2026-10-01T00:00:00.000Z',appName:'Generated',excerpt:'Generated pending draft note.'}],trace:[],runId:randomUUID()}),'generated')).items[0]!;
 const standingOnly=(await f.memory(noteB,'Generated standing memory',{contextPriority:'standing'})).published;
 f.node.featureServices.evidenceReader.memoryCategoryMembers=async()=>({personIds:new Set([memC.id]),matterEvidenceIds:new Set([msgA])});
 const byCategory=async(category:string)=>(await f.node.app.inject({url:`/api/memories?layer=memory&category=${category}&limit=10&offset=0`,headers})).json();
 assert.deepEqual((await byCategory('proposed')).items.map((item:any)=>item.id),[draftOnly.id]);
 assert.equal((await byCategory('proposed')).total,1);
 assert.deepEqual((await byCategory('standing')).items.map((item:any)=>item.id),[standingOnly.id]);
 assert.equal((await byCategory('standing')).total,1);
 assert.deepEqual((await byCategory('people')).items.map((item:any)=>item.id),[memC.id]);
 assert.equal((await byCategory('people')).total,1);
 assert.deepEqual((await byCategory('matters')).items.map((item:any)=>item.id),[memA.id]);
 assert.equal((await byCategory('matters')).total,1);
 assert.deepEqual((await byCategory('preference')).items.map((item:any)=>item.id),[memNote.id]);
 assert.equal((await byCategory('preference')).total,1);
});
