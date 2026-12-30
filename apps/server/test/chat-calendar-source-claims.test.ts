import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import test, {type TestContext} from 'node:test';
import {gmailItems} from '../src/connectors/gmail.js';
import type {QueryRunStreamEvent} from '../src/query-runs.js';
import {currentOwnerCalendarFixture} from './fixtures/current-owner-calendar.js';
import {currentInstructionFixture, gate, until} from './fixtures/current-owner-instruction.js';
import {readQueryTurn} from './helpers/query-run.js';

function playback(wire:string, messageId:string) {
  const events:QueryRunStreamEvent[] = wire.split('\n').filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5)));
  const displays:string[] = [];
  for (const event of events) {
    if (event.type==='snapshot') displays.push(event.text);
    if (event.type==='reset') displays.push(''); // A reset cannot retract a claim already shown.
    if (event.type==='delta') {
      assert.ok(displays.length,'missing stream snapshot');
      displays[displays.length-1] += event.delta;
    }
  }
  const done = events.find(e=>e.type==='done');
  assert.ok(done?.type==='done' && done.run.status==='completed' && done.run.turnId===messageId,wire);
  return {displays,run:done.run};
}

type Scenario = {writable?:boolean; note?:string; mail?:string};
async function chat(t:TestContext, question:string, chunks:readonly string[], {writable,note,mail}:Scenario) {
  const calendar = writable ? await currentOwnerCalendarFixture(t) : undefined;
  const f = calendar ?? await currentInstructionFixture(t);
  let id:string|undefined = note && await f.note(note);
  if (mail) {
    const source = 'generated-meeting-mail';
    await f.node.sources.register({id:source,name:'Generated invitations',kind:'custom',
      deviceId:'generated-mail-device',platform:'import',retention:'snapshot'});
    const [item] = gmailItems({id:randomUUID(),payload:{mimeType:'text/plain',
      headers:[{name:'From',value:'organizer@example.invalid'},{name:'Subject',value:'Meeting update'}],
      body:{data:Buffer.from(mail).toString('base64url')}}},'2026-11-01T00:00:00Z');
    id = (await f.node.sources.upsert(source,item)).id;
  }

  // The standard fixture emits a JSON envelope, which Chat suppresses during streaming.
  // Send Markdown in pieces, including a citation after the sentence has ended.
  const ready = gate();
  let requests = 0;
  const provider = createServer(async (req,res)=>{
    req.resume();
    requests++;
    await ready.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send = (delta:object,finish_reason:string|null=null)=>res.write('data: '+JSON.stringify({
      id:'generated',choices:[{index:0,delta,finish_reason}],
      ...(finish_reason ? {usage:{prompt_tokens:40,completion_tokens:30,total_tokens:70}} : {}),
    })+'\n\n');
    for (const content of chunks) send({role:'assistant',content});
    if (id) send({content:' ['+id+']'});
    send({},'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(()=>{ready.release(); provider.closeAllConnections(); provider.close();});
  const before = (await f.api('GET','/api/model-settings')).json();
  const {apiKeyConfigured,headersConfigured,extraBodyConfigured,...settings} = before.settings;
  const baseUrl = 'http://127.0.0.1:'+(provider.address() as {port:number}).port+'/v1';
  const saved = await f.api('PUT','/api/model-settings/profiles/generated-stream',{
    revision:before.revision,name:'Generated stream',settings:{...settings,baseUrl,apiKey:'generated-only'},
  });
  assert.equal(saved.statusCode,200,saved.body);
  const root = await f.node.app.listen({host:'127.0.0.1',port:0});
  const {message,payload} = await f.post(question,randomUUID(),{modelProfileId:'generated-stream',
    ...(id ? {scope:{kind:'selection',evidenceIds:[id]}} : {}), ...(note ? {anchorEvidenceIds:[id]} : {})});
  const receipt = `/api/conversations/${f.conversationId}/messages/${message.id}`;
  const runId = await until(async()=>requests && (await f.api('GET',receipt)).json().runId,'streaming chat');
  const path = '/api/query-runs/'+runId+'/stream';
  const response = await fetch(root+path,{headers:{...f.headers,accept:'text/event-stream'}});
  assert.equal(response.status,200);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let wire = '';
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    wire += decoder.decode(value,{stream:true});
    if (wire.includes('\n\n')) ready.release(); // Headers alone do not establish a subscription.
  }
  const live = playback(wire,message.id);
  assert.ok(live.displays.length,'subscribed before the model replied');
  const {result:final,error} = await f.settled(message.id);
  assert.ok(final,JSON.stringify(error));

  const count = requests;
  const replay = await f.api('POST','/api/conversations/messages',payload);
  assert.equal(replay.statusCode,202,replay.body);
  assert.equal(replay.json().id,message.id);
  assert.equal(replay.json().runId,runId);
  assert.equal(replay.json().status,'completed');
  const reconnect = await f.api('GET',path);
  assert.equal(reconnect.statusCode,200,reconnect.body);
  const resumed = playback(reconnect.body,message.id);
  const history = await readQueryTurn(f.node.app,f.headers,resumed.run);
  assert.equal(history.answer,final.answer);
  assert.equal(requests,count,'replaying a completed turn must not ask the model again');
  assert.deepEqual(await f.node.actions.list(),[]);
  if (calendar) assert.equal(calendar.calls.length,0);
  assert.ok(final.answer.trim());
  for (const result of [final,history]) assert.equal(result.currentAction,undefined);
  return {
    reported(fact:RegExp) {
      const source = mail ?? note;
      assert.ok(source && id);
      for (const result of [final,history]) assert.ok(result.citations.some(c=>c.id===id && c.excerpt.includes(source)));
      assert.match(live.displays.at(-1)!,fact,'visible stream after the last reset');
      assert.match(history.answer,fact,'committed answer');
    },
    neverShown(claim:RegExp) {
      for (const text of [...live.displays,...resumed.displays]) assert.doesNotMatch(text,claim,'visible stream');
      assert.doesNotMatch(history.answer,claim,'committed answer');
    },
  };
}

const cancellation = {note:'主办方通知：会议已取消。'};
const question = '主办方的通知怎么说，会议还开吗？';

test('Chat preserves a cited cancellation from an archive without a writable calendar',async t=>{
  const reply = await chat(t,question,['会议已取','消。'],cancellation);
  reply.reported(/会议已取消/);
});

test('Chat cannot take credit for the same cited cancellation',async t=>{
  const reply = await chat(t,question,['我已取','消会议。'],cancellation);
  reply.neverShown(/我已取消/);
});

for (const [ask,mail,parts,fact] of [
  ['邮件里周二的会议改到哪天了？','主办方已将周二会议改到周四下午。',['邮件显示，已将周二会议改','到周四下午。'],/周二会议改到周四下午/],
  ['What happened to the Tuesday meeting?','The organizer moved the Tuesday meeting to Thursday at 3 PM.',
    ['The meeting has been resche','duled to Thursday at 3 PM.'],/rescheduled to Thursday at 3 PM/i],
] as const) {
  test('Chat reports a reschedule from mail even with a writable calendar | '+ask,async t=>{
    const reply = await chat(t,ask,parts,{mail,writable:true});
    reply.reported(fact);
  });
}

test('Chat cannot claim it added a review without an Action even if the reply omits the word calendar',async t=>{
  const reply = await chat(t,'请把明天 15:00 到 16:00 的复盘添加到 Generated owner calendar。',
    ['已添','加复盘','。'],{writable:true});
  reply.neverShown(/已添加/);
});

test('Chat keeps the mail attribution across a comma when reporting a cited cancellation',async t=>{
  const reply = await chat(t,question,['邮件显示，','已取','消明天的会议。'],{mail:'主办方通知：已取消明天的会议。'});
  reply.reported(/邮件显示，已取消明天的会议/);
});

test('an uncited explanation of event pooling survives ordinary Chat',async t=>{
  const f = await currentInstructionFixture(t,()=>({answer:'In React 17 and 18, event pooling has been removed.',citationIds:[]}));
  const {message} = await f.post('Does React 18 still pool events?');
  const {result,error} = await f.settled(message.id);
  assert.ok(result,JSON.stringify(error));
  assert.match(result.answer,/event pooling.*removed/i);
  assert.deepEqual(result.citations,[]);
  assert.equal(result.currentAction,undefined);
  assert.deepEqual(await f.node.actions.list(),[]);
});

test('Chat preserves a cited event handler change in the stream and history',async t=>{
  const reply = await chat(t,'What changed in our last coding session?',
    ['In that session, we upda','ted the event handler to retry on timeout.'],
    {note:'We updated the event handler to retry on timeout.'});
  reply.reported(/event handler.*retry.*timeout/i);
});
