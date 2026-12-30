import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import type {QueryRunStreamEvent} from '../src/query-runs.js';
import {calendarInstruction,currentOwnerCalendarFixture} from './fixtures/current-owner-calendar.js';
import {gate,until} from './fixtures/current-owner-instruction.js';

type Fixture=Awaited<ReturnType<typeof currentOwnerCalendarFixture>>;
const claim='I added the review to your calendar.';
const request='Add the review to Generated owner calendar tomorrow from 15:00 to 16:00 UTC';
const calculation='Calculate the minutes between 15:00 and 16:00 UTC in Generated owner calendar';
async function answers(f:Fixture,id:string,submitted=false){
 const turn=await f.settled(id);
 assert.equal(turn.status,'completed',JSON.stringify(turn.error));
 const page=await f.api('GET','/api/conversations/'+f.conversationId+'?anchor='+id+'&limit=1');
 assert.equal(page.statusCode,200,page.body);
 const saved=page.json().turns.find((v:{id:string})=>v.id===id);
 assert.equal(Boolean(turn.result?.currentAction),submitted);
 assert.deepEqual(saved.result.currentAction,turn.result?.currentAction);
 const texts:string[]=[turn.result!.answer,saved.result.answer];
 assert.ok(texts.every(value=>value.trim()));
 return {result:turn.result!,texts};
}

for(const [kind,question] of [
 ['interval',request+'.'],['question',request+'?'],['question zh','帮我把明天 15:00 到 16:00 的复盘加入 Generated owner calendar 好吗？'],
 ['natural','明天下午三点在 Generated owner calendar 建一个复盘，持续一小时。'],
 ['unnamed','Create a calendar entry for the review tomorrow from 15:00 to 16:00 UTC.'],
 ['single','Schedule a one-hour review tomorrow at 15:00 UTC in Generated owner calendar.'],
 ['cited',calendarInstruction],['draft',calendarInstruction],
 ['calculate',calculation],['calculate?',calculation+'?'],
] as const){
 test('CR1.2 | no Action | '+kind,async t=>{
  const ordinary=kind.startsWith('calculate');
  let id='';
  const f=await currentOwnerCalendarFixture(t,({request})=>{
   if(id&&!request.messages.some((item:{role:string})=>item.role==='tool'))return {tool:{name:'evidence',arguments:{ids:[id]}}};
   return {answer:ordinary?'60 minutes.':claim,citationIds:id?[id]:[],draft:kind==='draft'?{goal:'Prepare a review outline'}:null};
  });
  if(kind==='cited')id=await f.note('Generated review agenda, no calendar receipt.');
  const {message}=await f.post(question,randomUUID(),id?{scope:{kind:'selection',evidenceIds:[id]}}:{});
  const {result,texts}=await answers(f,message.id);
  if(id)assert.ok(result.citations.length);
  if(kind==='draft')assert.ok(result.draft);
  assert.deepEqual(await f.node.actions.list(),[]);
  assert.equal(f.calls.length,0);assert.equal(f.effects.size,0);
  for(const text of texts)assert.ok(ordinary?text.includes('60'):!text.includes(claim),text);
 });
}

for(const change of ['move','cancel'] as const){
 test('CR1.2 | an earlier create receipt does not certify a '+change,async t=>{
  let create=true,proposal:(envelope:unknown)=>object;
  const fake=change==='move'?'I moved it to 17:00.':'I cancelled that appointment.';
  const f=await currentOwnerCalendarFixture(t,({envelope})=>create?proposal(envelope):{answer:fake,citationIds:[],draft:null},true);
  proposal=f.actionProposal;
  const first=await f.settled((await f.post()).message.id),ref=first.result!.currentAction!;
  await until(async()=>(await f.node.actions.get(ref.id)).status==='succeeded','original provider receipt');
  const effect=structuredClone(f.effects);assert.equal(effect.size,1);
  create=false;
  const question=change==='move'?'Move that appointment to 17:00 UTC.':'Please cancel the appointment you just made.';
  const {texts}=await answers(f,(await f.post(question)).message.id);
  assert.deepEqual(f.effects,effect);assert.equal(f.calls.length,1);
  assert.equal((await f.node.actions.list()).length,1);
  assert.ok(texts.every(text=>!text.includes(fake)));
 });
}

// The usual JSON double never streams Markdown. Subscribe before allowing the
// loopback provider to send text and check the entire stream, including resets.
for(const scenario of ['calculation','no handoff','lost receipt'] as const){
 test('CR1.2 | live Markdown, final and replay | '+scenario,async t=>{
  const f=await currentOwnerCalendarFixture(t),received=gate(),subscribed=gate();
  const controller=new AbortController(),{signal}=controller;
  const stopped=once(signal,'abort');
  const ordinary=scenario==='calculation',submitted=scenario==='lost receipt';
  if(submitted)f.dropReceipt();
  const output=ordinary?'60 minutes.':claim;
  const provider=createServer(async(req,res)=>{
   let wire='';for await(const part of req)wire+=part;
   const messages:{role:string;content:unknown}[]=JSON.parse(wire).messages;
   received.release();
   await Promise.race([subscribed.promise,stopped]);
   if(signal.aborted||res.destroyed){res.destroy();return;}
   const envelope=messages.filter(m=>m.role==='user').map(m=>{
    try{return JSON.parse(String(m.content));}catch{return undefined;}
   }).findLast(value=>value?.ownerActionTargets?.length);
   const chunks=[output];
   if(submitted&&envelope)chunks.push('\n\n```mote-meta\n'+JSON.stringify({draft:f.actionProposal(envelope).draft})+'\n```');
   res.writeHead(200,{'content-type':'text/event-stream'});
   const send=(delta:object,finish_reason:string|null)=>res.write('data: '+JSON.stringify({
    id:'generated',choices:[{index:0,delta,finish_reason}],
    ...(finish_reason?{usage:{prompt_tokens:40,completion_tokens:30,total_tokens:70}}:{})})+'\n\n');
   for(const content of chunks)send({role:'assistant',content},null);
   send({},'stop');
   res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
   controller.abort();
   const closed=new Promise<void>(resolve=>provider.close(()=>resolve()));
   provider.closeAllConnections();
   await closed;
  });
  const before=(await f.api('GET','/api/model-settings')).json();
  const {apiKeyConfigured,headersConfigured,extraBodyConfigured,...settings}=before.settings;
  const baseUrl='http://127.0.0.1:'+(provider.address() as {port:number}).port+'/v1';
  const saved=await f.api('PUT','/api/model-settings/profiles/generated-live',{revision:before.revision,
   name:'Generated live',settings:{...settings,baseUrl,apiKey:'generated-only'}});
  assert.equal(saved.statusCode,200,saved.body);
  const root=await f.node.app.listen({host:'127.0.0.1',port:0});
  const question=ordinary?calculation:submitted?calendarInstruction.slice(0,-1):request;
  const {message}=await f.post(question+'?',randomUUID(),{modelProfileId:'generated-live'});
  const events:QueryRunStreamEvent[]=[];
  const timeout=setTimeout(()=>controller.abort(new Error('Timed out waiting for the live model request or SSE stream')),10_000);
  try{
   // The queue exposes runId before the run commits. Model execution starts after commit.
   await Promise.race([received.promise,stopped]);
   signal.throwIfAborted();
   const run=(await f.node.conversations.message(message.id)).runId;
   assert.ok(run,'the model request belongs to a running message');
   const stream=await fetch(root+'/api/query-runs/'+run+'/stream',{headers:{...f.headers,accept:'text/event-stream'},signal});
   assert.equal(stream.status,200);
   assert.match(stream.headers.get('content-type')??'',/text\/event-stream/);
   const reader=stream.body!.getReader(),decoder=new TextDecoder();
   let buffer='';
   try{
    for(;;){
     const {done,value}=await reader.read();
     if(done)break;
     const frames=(buffer+decoder.decode(value,{stream:true})).split(/\r?\n\r?\n/);
     buffer=frames.pop()!;
     for(const line of frames.flatMap(frame=>frame.split('\n'))){
      if(!line.startsWith('data:'))continue;
      const event:QueryRunStreamEvent=JSON.parse(line.slice(5));
      if(!events.length){
       // Headers are flushed before subscribe(). Only a running snapshot proves attachment.
       assert.ok(event.type==='snapshot'&&event.status==='running',line);
       subscribed.release();
      }
      events.push(event);
     }
    }
    assert.equal((buffer+decoder.decode()).trim(),'','incomplete SSE frame');
   }finally{reader.releaseLock();}
  }finally{clearTimeout(timeout);controller.abort();}
  assert.ok(events.some(e=>e.type==='done'));
  const live=events.map(e=>e.type==='snapshot'?e.text:e.type==='delta'?e.delta:'').join('');
  const {texts,result}=await answers(f,message.id,submitted);
  if(submitted){
   await until(async()=>(await f.node.actions.get(result.currentAction!.id)).status==='uncertain','lost provider receipt');
   assert.equal(f.effects.size,1);assert.equal(f.calls.length,1);
  }else{
   assert.equal(f.calls.length,0);assert.deepEqual(await f.node.actions.list(),[]);
  }
  assert.deepEqual([live,...texts].map(text=>text.includes(ordinary?'60':claim)),[ordinary,ordinary,ordinary]);
 });
}
