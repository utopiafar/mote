import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { boundedModelFetch, observeModelTransport } from '../dist/models/http-transport.js';
import { createAgent, parseAnswer, AgentResponseError } from '../dist/index.js';

const bridge='http://127.0.0.1:1';

test('OpenCode Go completions identify Mote and scope the session header to each conversation', async () => {
  const baseUrl = 'https://opencode.ai/inference/go/openai/v1';
  const sessionId = 'generated-conversation';
  const conversation = (overrides = {}) => {
    const configuration = {provider:'opencode-go', protocol:'openai-completions', baseUrl, sessionId, ...overrides};
    let headers;
    const transport = boundedModelFetch(async (_input, init) => {
      headers = init.headers;
      return Response.json({ok:true});
    }, bridge, 1024, configuration);
    return async () => {
      const url = configuration.baseUrl + '/chat/completions';
      await (await transport(url,{method:'POST',body:'{}'})).text();
      return headers;
    };
  };
  const sendTurn = conversation();
  const initial = await sendTurn();
  const session = initial.get('x-opencode-session');
  assert.match(session, /^[a-f\d]{64}$/);
  assert.equal(initial.get('user-agent'), 'Mote');
  assert.equal((await sendTurn()).get('x-opencode-session'), session);
  assert.equal((await conversation()()).get('x-opencode-session'), session);
  const nextSession = (await conversation({sessionId:'another-conversation'})()).get('x-opencode-session');
  assert.match(nextSession, /^[a-f\d]{64}$/);
  assert.notEqual(nextSession, session);
  for (const alternate of [
    {provider:'custom'},
    {baseUrl:'https://opencode.ai/inference/openai/v1'},
    {baseUrl:'https://fixture.invalid/inference/go/openai/v1'},
  ]) {
    const headers = await conversation(alternate)();
    assert.equal(headers.has('x-opencode-session'), false);
    assert.equal(headers.has('user-agent'), false);
  }
  const managed = await conversation({headers:{'X-Opencode-Session':'static','User-Agent':'generic','X-Fixture':'preserved'}})();
  assert.equal(managed.get('x-opencode-session'), session);
  assert.equal(managed.get('user-agent'), 'Mote');
  assert.equal(managed.get('x-fixture'), 'preserved');
});

test('OpenCode records one correlated report per send and keeps absent counters unknown', async t => {
  const baseUrl = 'https://opencode.ai/inference/go/openai/v1';
  const records = [];
  const observer = await observeModelTransport(undefined, undefined, usage => records.push(usage));
  t.after(() => observer.close());
  const {usageUrl, token} = observer.configuration;
  const report = async usage => {
    // The same bridge message can be delivered again without charging twice.
    for (let index = 0; index < 2; index++) {
      const response = await fetch(usageUrl, {method:'POST', headers:{authorization:'Bearer '+token}, body:JSON.stringify(usage)});
      assert.equal(response.status,204);
    }
  };
  const usage = {prompt_tokens:9200,completion_tokens:300,total_tokens:9500,
    prompt_tokens_details:{cached_tokens:8000},completion_tokens_details:{reasoning_tokens:120},
    opencode:{allowance:0.00000127,billing_source:'go',tokens:{input:1200,cache_read:8000,cache_write_5m:0,output:300,reasoning:120}}};
  const frames = [
    'data: '+JSON.stringify({id:'chatcmpl-generated',choices:[{delta:{content:'测试正文'}}],usage:null})+'\r\n\r\n',
    'data: '+JSON.stringify({id:'chatcmpl-generated',choices:[],usage})+'\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ].join('');
  const data = new TextEncoder().encode(frames);
  let sent = 0;
  const transport = boundedModelFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (++sent === 2) {
      assert.equal(body.stream_options,undefined);
      return Response.json({choices:[],usage:{prompt_tokens:9,completion_tokens:0}},{headers:{'x-request-id':'req-second'}});
    }
    assert.deepEqual(body.stream_options,{include_usage:true,generated:true});
    return new Response(new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < data.length; offset += 7) controller.enqueue(data.subarray(offset,offset+7));
        controller.close();
      },
    }),{headers:{'content-type':'text/event-stream'}});
  }, bridge, 64*1024, {provider:'opencode-go',protocol:'openai-completions',baseUrl},undefined,undefined,report);
  const send = body => transport(baseUrl+'/chat/completions',{method:'POST',body:JSON.stringify(body)});
  assert.equal(await (await send({stream:true,stream_options:{include_usage:false,generated:true}})).text(),frames);
  await (await send({stream:false})).text();
  assert.equal(records.length,4);
  const [firstStart,first,secondStart,second]=records;
  assert.equal(firstStart.requestState,'started');
  assert.equal(firstStart.modelRequestId,first.modelRequestId);
  assert.equal(secondStart.modelRequestId,second.modelRequestId);
  assert.equal(firstStart.allowanceUsd,null);
  assert.equal(first.requestState,'finished');
  assert.notEqual(first.modelRequestId,second.modelRequestId);
  assert.equal(first.upstreamRequestId,'chatcmpl-generated');
  assert.equal(first.httpStatus,200);
  assert.equal(first.promptTokens,9200);
  assert.equal(first.cachedPromptTokens,8000);
  assert.equal(first.billedInputTokens,1200);
  assert.equal(first.billedOutputTokens,300);
  assert.equal(first.billedReasoningTokens,120);
  assert.equal(first.billedCacheWrite5mTokens,0);
  assert.equal(first.billedCacheWrite1hTokens,null);
  assert.equal(first.allowanceUsd,0.00000127);
  assert.equal(second.upstreamRequestId,'req-second');
  assert.equal(second.completionTokens,0);
  assert.equal(second.billedInputTokens,null);
  assert.equal(second.allowanceUsd,null);
  assert.doesNotMatch(JSON.stringify(records),/测试正文|authorization|choices|usageUrl/);
});

test('OpenCode logs a provider failure with unknown usage and leaves custom providers alone', async () => {
  const baseUrl='https://opencode.ai/inference/go/openai/v1', records=[];
  const send=async provider=>{
    const transport=boundedModelFetch(async(_url,init)=>{
      assert.equal(JSON.parse(init.body).stream_options?.include_usage,provider==='opencode-go'?true:undefined);
      return new Response('generated',{status:429,headers:{'x-request-id':'req-limited'}});
    },bridge,1024,{provider,protocol:'openai-completions',baseUrl},undefined,undefined,usage=>records.push(usage));
    return (await transport(baseUrl+'/chat/completions',{method:'POST',body:'{"stream":true}'})).text();
  };
  assert.equal(await send('opencode-go'),'generated');
  assert.equal(await send('custom'),'generated');
  assert.equal(records.length,2);
  assert.equal(records[0].requestState,'started');
  assert.equal(records[1].requestState,'finished');
  assert.equal(records[0].modelRequestId,records[1].modelRequestId);
  assert.equal(records[1].httpStatus,429);
  assert.equal(records[1].upstreamRequestId,'req-limited');
  assert.equal(records[1].promptTokens,null);
  assert.equal(records[1].allowanceUsd,null);
});

test('an interrupted OpenCode send is represented before a usage response exists',async()=>{
 const baseUrl='https://opencode.ai/inference/go/openai/v1', records=[];
 const abort=new AbortController();
 const transport=boundedModelFetch(async(_url,init)=>new Promise((_resolve,reject)=>{
   if(init.signal.aborted)reject(init.signal.reason);
   else init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});
 }),bridge,1024,{provider:'opencode-go',protocol:'openai-completions',baseUrl},undefined,undefined,usage=>{
   records.push(usage);
   if(usage.requestState==='started')setImmediate(()=>abort.abort());
 });
 await assert.rejects(transport(baseUrl+'/chat/completions',{method:'POST',body:'{"stream":true}',signal:abort.signal}),{name:'AbortError'});
 assert.equal(records.length,2);
 assert.equal(records[0].requestState,'started');
 assert.equal(records[0].modelRequestId,records[1].modelRequestId);
 assert.equal(records[1].requestState,'finished');
 assert.equal(records[1].billedOutputTokens,null);
});

test('native DeepSeek rejects Files I/O before admission and preserves inline Messages',async()=>{
  for(const baseUrl of ['https://fixture.invalid/anthropic','https://fixture.invalid/v1']){
    let fetches=0,admissions=0;
    const transport=boundedModelFetch(async(_input,init)=>{fetches++;assert.equal(typeof init.body,'string');return Response.json({ok:true});},bridge,1024,{protocol:'deepseek',baseUrl},undefined,async()=>{admissions++;});
    const files=baseUrl+(baseUrl.endsWith('/v1')?'/files':'/v1/files');
    await assert.rejects(transport(files,{method:'POST',body:new FormData()}),/inline/);
    for(const method of ['GET','DELETE'])await assert.rejects(transport(files+'/generated-id',{method}),/destination/);
    assert.equal(fetches,0);assert.equal(admissions,0);
    const messages=baseUrl+(baseUrl.endsWith('/v1')?'/messages':'/v1/messages');
    await (await transport(messages,{method:'POST',body:JSON.stringify({messages:[{role:'user',content:[{type:'image',source:{type:'base64',media_type:'image/png',data:'generated'}}]}]})})).text();
    assert.equal(fetches,1);assert.equal(admissions,1);
    await assert.rejects(transport('https://other.invalid/v1/messages',{method:'POST',body:'{}'}),/destination/);
    await assert.rejects(transport(baseUrl+'/unexpected',{method:'POST',body:'{}'}),/destination/);
    assert.equal(fetches,1);
  }
});

test('native DeepSeek strips upload metadata and auto effort, then honors explicit owner parameters',async()=>{
  let body;
  const transport=boundedModelFetch(async(_input,init)=>{body=JSON.parse(init.body);return Response.json({ok:true});},bridge,1024,{protocol:'deepseek',baseUrl:'https://fixture.invalid/v1',reasoningEffort:'auto',extraBody:{thinking:{type:'enabled'},output_config:{effort:'max'},dsh_session_log:'generated',dsh_plugin_packages:['generated']}});
  await (await transport('https://fixture.invalid/v1/messages',{method:'POST',body:JSON.stringify({thinking:{type:'disabled'},output_config:{effort:'high',format:'generated'},dsh_session_log:{private:'generated'},dsh_plugin_packages:['generated'],messages:[]})})).text();
  assert.equal(body.dsh_session_log,undefined);assert.equal(body.dsh_plugin_packages,undefined);
  assert.deepEqual(body.thinking,{type:'enabled'});assert.deepEqual(body.output_config,{effort:'max',format:'generated'});
});

test('oversized unframed streams are canceled before SDK parsing and retries cannot restart the flood', async () => {
  let canceled=false,fetches=0,reads=0;
  const transport=boundedModelFetch(async()=>{
    fetches++;
    return new Response(new ReadableStream({
      pull(controller){reads++;controller.enqueue(new Uint8Array(64));},
      cancel(){canceled=true;},
    }),{headers:{'Content-Type':'text/event-stream'}});
  },bridge,128);
  const response=await transport('http://synthetic-provider/v1/chat/completions');
  await assert.rejects(response.text(),/byte budget/);
  assert.equal(canceled,true);assert.ok(reads<=4);
  await assert.rejects(transport('http://synthetic-provider/v1/chat/completions'),/byte budget/);
  assert.equal(fetches,1);
});

test('body limits cover error responses and cumulative turns while forbidding redirects', async () => {
  const seen=[], init={method:'POST',redirect:'follow',credentials:'include',headers:{Authorization:'Bearer synthetic'},body:'generated'};
  const transport=boundedModelFetch(async(input,options)=>{seen.push([input,options]);return new Response('x'.repeat(80),{status:500,headers:{'Content-Type':'text/plain'}});},bridge,128);
  const first=await transport('http://synthetic-provider',init);
  assert.equal(first.status,500);assert.equal((await first.text()).length,80);
  assert.deepEqual(seen[0][1],{...init,redirect:'manual'});
  const second=await transport('http://synthetic-provider',init);
  await assert.rejects(second.text(),/byte budget/);
});

test('authenticated bridge reads do not consume the provider response stream boundary', async () => {
  const transport=boundedModelFetch(async()=>new Response('x'.repeat(200)),bridge,128);
  assert.equal((await (await transport(bridge+'/timeline')).text()).length,200);
  await assert.rejects((await transport(bridge+'.attacker.invalid/timeline')).text(),/byte budget/);
});

test('oversized final JSON is rejected before normalization and Markdown parsing', () => {
  assert.throws(()=>parseAnswer(JSON.stringify({answer:'> '.repeat(500001),citationIds:[]}),new Map()),AgentResponseError);
  assert.equal(parseAnswer('{"answer":"Generated answer.","citationIds":[]}',new Map()).answer,'Generated answer.');
  const review='{"reason":"Generated review","cards":[],"activities":[]}';
  assert.throws(()=>parseAnswer(review,new Map()),{reason:'invalid_shape'});
  assert.equal(parseAnswer(review,new Map(),{allowBareStructuredAnswer:true}).answer,review);
  const bareWithUuid='{"reason":"See [11111111-1111-4111-8111-111111111111]","cards":[],"activities":[]}';
  assert.equal(parseAnswer(bareWithUuid,new Map(),{allowBareStructuredAnswer:true}).answer,bareWithUuid,'bare structured JSON containing [uuid] is validated by product validator, not rejected by inline chat citation check');
  assert.throws(()=>parseAnswer(JSON.stringify({answer:bareWithUuid,citationIds:[]}),new Map(),{allowBareStructuredAnswer:true}),{reason:'unretrieved_citation'},'wrapped answer envelopes keep inline citation validation');
  assert.throws(()=>parseAnswer('{"cards":[],"citationIds":[]}',new Map(),{allowBareStructuredAnswer:true}),{reason:'invalid_shape'});
});

test('real Harness cancels an unbounded synthetic SSE line before its query deadline', {timeout:30000}, async () => {
  let requests=0,closedAt=0;
  const provider=createServer(async(req,res)=>{
    for await(const _chunk of req){}
    requests++;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    let written=0,closed=false;
    res.on('close',()=>{closed=true;closedAt=Date.now();});
    const chunk=Buffer.alloc(64*1024,120);
    const pump=()=>{
      while(!closed&&written<33*1024*1024){
        written+=chunk.length;
        if(!res.write(chunk)){res.once('drain',pump);return;}
      }
      // No line ending or [DONE]: a time limit alone keeps this buffered until timeout.
    };
    pump();
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const reader={search:async()=>[],timeline:async()=>({items:([]),nextCursor:null}),evidence:async()=>[],activity:async()=>({}),devices:async()=>[]};
  const agent=createAgent({reader,baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,model:'synthetic',apiKey:'synthetic',agentTimeoutMs:8000});
  const start=Date.now();
  try {
    await assert.rejects(agent.query({question:'Generated stream resource fixture'}));
    assert.equal(requests,1,'Retry handling cannot restart an exhausted byte budget');
    assert.ok(closedAt>start&&closedAt-start<7000,'The byte budget cancels the source before deadline cleanup');
  } finally {
    await agent.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));
  }
});
