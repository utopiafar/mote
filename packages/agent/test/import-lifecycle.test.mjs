import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createImportAgent} from '../dist/import-agent.js';
import {AgentTimeoutError,AgentResponseError,AgentProviderError,ImportCapabilityError,ImportCapabilityRegistry} from '../dist/index.js';
import {parseImportPreview} from '../dist/runtime/import-capability.js';

const input={workspace:process.cwd(),inputPaths:[],hostMedia:[{path:'inputs/photo.png',relativePath:'photo.png',mimeType:'image/png',contentAvailable:false,processing:'after_confirmation'}],instruction:'Generated lifecycle fixture',helperPath:'generated-only',manifestSchema:{}};

async function startFixtureServer(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    await handler(JSON.parse(raw), res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test('import close aborts an in-flight preparation and rejects later requests',async t=>{
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const baseUrl = await startFixtureServer(t, async (_body, res) => {
    startedResolve();
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.flushHeaders();
  });
  const agent = createImportAgent({protocol: 'openai-completions', model: 'synthetic-model', apiKey: 'synthetic-key', baseUrl});
  const preparation = agent.prepare(input);
  void preparation.catch(() => {});
  await started;
  await agent.close();
  await assert.rejects(preparation, error => error instanceof AgentProviderError);
  await assert.rejects(agent.prepare(input), error => error instanceof AgentProviderError);
});

test('import repairs final formatting with a bounded budget in the same session and isolates observer failures',async t=>{
  const calls=[];let alwaysInvalid=false;
  const baseUrl = await startFixtureServer(t, async (body, res) => {
    calls.push(body);
    const content = alwaysInvalid || calls.length === 1
      ? 'Analysis is finished.'
      : JSON.stringify({summary: 'Generated preview', recordsPath: 'records.jsonl'});
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
      choices: [{message: {role: 'assistant', content}, finish_reason: 'stop'}],
      usage: {prompt_tokens: 15, completion_tokens: 2, total_tokens: 17},
    }));
  });
  const agent=createImportAgent({protocol:'openai-completions',model:'synthetic-model',apiKey:'synthetic-key',baseUrl});t.after(()=>agent.close());
  const result=await agent.prepare(input,()=>{throw Error('Synthetic observer failed');});
  assert.equal(result.recordsPath,'records.jsonl');assert.equal(calls.length,2);
  const firstPrompt = JSON.parse(calls[0].messages.find(m => m.role === 'user').content);
  const repairPrompt = JSON.parse(calls[1].messages.filter(m => m.role === 'user').at(-1).content);
  assert.equal(firstPrompt.requiredSkill,'document-import');assert.match(repairPrompt.instruction,/Do not repeat analysis/);assert.ok(!('observer'in firstPrompt));
  assert.deepEqual(firstPrompt.hostMedia,input.hostMedia);
  alwaysInvalid=true;await assert.rejects(agent.prepare(input),error=>error instanceof AgentResponseError);assert.equal(calls.length,6,'Initial output plus at most three formatting corrections per preparation');
});

test('import formatting correction shares the initial admitted budget without resetting it',async t=>{
  let calls=0;
  const baseUrl = await startFixtureServer(t, async (_body, res) => {
    calls++;
    if (calls === 1) {
      await new Promise(resolve => setTimeout(resolve, 60));
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        choices: [{message: {role: 'assistant', content: 'Generated non-JSON preview'}, finish_reason: 'stop'}],
      }));
      return;
    }
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.flushHeaders();
  });
  const agent=createImportAgent({protocol:'openai-completions',model:'synthetic-model',apiKey:'synthetic-key',baseUrl,agentTimeoutMs:200});t.after(()=>agent.close());
  const started=Date.now();
  await assert.rejects(agent.prepare(input),error=>error instanceof AgentTimeoutError);
  assert.equal(calls,2);
  assert.ok(Date.now()-started < 1000,'The repair receives only the remaining budget');
});

test('import transports share one bounded preview contract',()=>{
  const fixture=()=>JSON.stringify({summary:'Generated preview',recordsPath:null,warnings:['Generated warning'],reviewDecision:null});
  assert.deepEqual(parseImportPreview(fixture(),process.cwd()),{summary:'Generated preview',warnings:['Generated warning']});
  assert.throws(()=>parseImportPreview(JSON.stringify({summary:'Generated',recordsPath:'../outside.jsonl'}),process.cwd()),AgentResponseError);
  assert.throws(()=>parseImportPreview(JSON.stringify({summary:'Generated',unexpected:true}),process.cwd()),AgentResponseError);
  assert.throws(()=>parseImportPreview(JSON.stringify({summary:'Generated',reviewDecision:{confidence:'certain',ambiguous:true}}),process.cwd()),AgentResponseError);
  const decision={confidence:'low',ambiguous:true,requiresConfirmation:false,reason:'A generated date-only interpretation is reversible and does not establish an observation.'};
  assert.deepEqual(parseImportPreview(JSON.stringify({summary:'Generated',reviewDecision:decision}),process.cwd()).reviewDecision,decision);
  assert.deepEqual(parseImportPreview(JSON.stringify({summary:'Generated',reviewDecision:{...decision,requiresConfirmation:true}}),process.cwd()).reviewDecision,{...decision,requiresConfirmation:true});
  for(const requiresConfirmation of [undefined,'false',null,0])assert.throws(()=>parseImportPreview(JSON.stringify({summary:'Generated',reviewDecision:{...decision,requiresConfirmation}}),process.cwd()),AgentResponseError);
});

test('import capability registry selects an implementation only from explicit protocol configuration and retires it',async()=>{
  const registry=new ImportCapabilityRegistry();let disposed=0,created=[];
  const remove=registry.register({apiVersion:'1',id:'generated-import',version:'1.0.0',protocols:['generated-transport'],
    create:options=>{created.push(options.protocol);return {prepare:async()=>({summary:'Generated preview'}),close:async()=>{}};},
    dispose:()=>{disposed++;}});
  const capability=registry.create({protocol:'generated-transport',model:'generated-model'});
  assert.equal(typeof capability.prepare,'function');assert.deepEqual(created,['generated-transport']);
  const create=()=>({prepare:async()=>({summary:'Generated preview'}),close:async()=>{}});
  assert.throws(()=>registry.register({apiVersion:'1',id:'generated-import',version:'1.0.0',protocols:['other-transport'],create}),error=>error instanceof ImportCapabilityError&&error.code==='duplicate_import_capability');
  assert.throws(()=>registry.register({apiVersion:'1',id:'other-import',version:'1.0.0',protocols:['generated-transport'],create}),error=>error instanceof ImportCapabilityError&&error.code==='duplicate_import_capability');
  assert.throws(()=>registry.descriptor('generated-missing'),error=>error instanceof ImportCapabilityError&&error.code==='unknown_import_capability');
  await remove();assert.equal(disposed,1);assert.throws(()=>registry.descriptor('generated-transport'),error=>error instanceof ImportCapabilityError&&error.code==='unknown_import_capability');
});

test('import usage includes the formatting repair and stays outside model input',async t=>{
  let turn=0;const usage=[];
  const baseUrl = await startFixtureServer(t, async (body, res) => {
    const parsed=JSON.parse(body.messages.find(m => m.role === 'user').content);
    assert.equal(parsed.onUsage,undefined);assert.equal(parsed.observer,undefined);
    turn++;
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
      id: `msg_${turn}`, type: 'message', role: 'assistant', stop_reason: 'end_turn',
      content: [{type: 'text', text: turn === 1 ? 'Generated invalid JSON' : JSON.stringify({summary: 'Generated repair'})}],
      usage: {input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 2},
    }));
  });
  const agent=createImportAgent({protocol:'deepseek',model:'synthetic-model',apiKey:'synthetic-key',baseUrl});t.after(()=>agent.close());
  const result=await agent.prepare(input,()=>{throw Error('Observer failure');},v=>{usage.push(v);throw Error('Usage observer failure');});
  assert.equal(result.summary,'Generated repair');
  assert.deepEqual(usage.at(-1),{requests:2,reportedRequests:2,inputTokens:30,outputTokens:4,totalTokens:34,cacheReadTokens:10,cacheWriteTokens:0});
});
