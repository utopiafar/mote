import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createHostRunSession, settleHostCleanup, assembleHostContext} from '../dist/host/run-session.js';
import {createHostOutputProvider} from '../dist/host/output.js';
import {ActiveExecutionBudget} from '../dist/active-budget.js';
import {AgentProviderError, AgentResponseError, AgentTimeoutError} from '../dist/types.js';
import {RuntimeContractError} from '../dist/runtime/contracts.js';
import {ContextToolError} from '../dist/tool-errors.js';
import {startBridge} from '../dist/bridge.js';
import {catalogRequest} from './catalog-request.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const unread = '22222222-2222-4222-8222-222222222222';
const record = {id, capturedAt: '2026-11-01T00:00:00Z', appName: 'Generated notes', ocrText: 'READ_ONLY\nUNREAD_SECRET_TAIL', provenance: {sourceId: 'generated-source', revision: 'v1'}};
const reader = {search: async () => [record], timeline: async () => ({items: [record], nextCursor: null}), evidence: async ({ids}) => ids.includes(id) ? [record] : [], activity: async () => ({}), devices: async () => []};
const empty = () => ({records: new Map(), deliveredRanges: [], imageReadReceipts: [], sourceContextDependencies: [], evidenceDependencies: {version: 1, complete: true, ids: []}, trace: [], deliveredCharacters: 0});
const metrics = {unit: 'utf16_characters', system: 0, tools: 0, question: 0, conversation: 0, task: 0, evidence: 0, prompt: 0, outputTokenReserve: 100, toolResults: 0};
const tools = [{name: 'generated_read', version: '1', fingerprint: 'a'.repeat(64), description: 'Generated read', inputSchema: {type: 'object'}}];
const outcome = (text = JSON.stringify({answer: 'Generated answer', citationIds: []})) => ({terminal: {kind: 'completed'}, candidate: {text}});
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return {promise, resolve}; };
function fixture(overrides = {}) {
  const calls = [], events = [], cleanupErrors = [], scope = new AbortController(), disposers = [], leaseControllers = new Map();
  let active = true, port;
  const scopeIdentity = {packageId: 'generated', installationId: 'install', instanceId: 'instance', host: {kind: 'central', id: 'fixture'}, activationId: 'active'};
  const binding = service => ({service: {id: service, apiVersion: '1'}, provider: {scope: scopeIdentity, contributionId: service}, revision: 1});
  const lease = (service, value) => {
    let live = true; const provider = new AbortController(), released = new AbortController(); leaseControllers.set(service, provider);
    return {binding: binding(service), value, signal: AbortSignal.any([scope.signal, provider.signal, released.signal]), assertCurrent() { if (!live || provider.signal.aborted) throw new Error('released/revoked lease'); }, release() { if (live) { live = false; calls.push(`release:${service}`); released.abort(); } return Promise.resolve(); }};
  };
  const modelSelection = {modelId: 'generated', modelRevision: 1, profileId: 'model-profile', profileRevision: 1, transport: 'fixture'};
  const provider = {capabilities: {}, async prepare(_profile, _model, host) {
    calls.push('prepare'); port = host;
    if (overrides.prepare) return overrides.prepare(host, calls);
    if (overrides.ready !== false) host.emit({type: 'tools.ready', tools: overrides.loadedTools ?? tools}, null);
    return {
      async run(request) { calls.push('run'); return host.runModel(request.attempt, () => overrides.run?.(request, host) ?? Promise.resolve(outcome())); },
      async repair(request) { calls.push('repair'); return host.runModel(request.attempt, () => overrides.repair?.(request, host) ?? Promise.resolve(outcome())); },
      async cancel() { calls.push('cancel'); await overrides.cancel?.(); },
      async close() { calls.push('runtime.close'); await overrides.runtimeClose?.(); },
    };
  }};
  const runtime = lease('mote.agent.runtime', provider);
  const input = {question: 'Generated question', ...overrides.input};
  const deps = {
    scope: {identity: scopeIdentity, signal: scope.signal, assertCurrent() { if (!active) throw new Error('revoked grant'); }, defer(dispose) { disposers.push(dispose); }},
    identity: {runId: 'generated-run', runtime: {id: 'fixture', revision: 1, profileId: 'runtime-profile', profileRevision: 1, assemblyFingerprint: 'a'.repeat(64)}, model: modelSelection},
    input, profile: {binding: runtime.binding, runtimeId: 'fixture', profileId: 'runtime-profile', profileRevision: 1, assemblyFingerprint: 'a'.repeat(64), taskKind: 'query', configuration: {}},
    runtime, model: {...lease('generated.model', {}), selection: modelSelection}, output: lease('mote.agent.host-output', overrides.output ?? createHostOutputProvider()),
    tools: {definitions: tools, bindings: [], assertCurrent() {}},
    budget: {activeTimeoutMs: null, ...overrides.budget}, activeBudget: overrides.activeBudget ?? new ActiveExecutionBudget(null),
    commitFence: {assertCurrent() { if (!active) throw new Error('revoked grant'); }},
  };
  const assembly = {
    systemPrompt: 'Generated Host system policy', prompt: 'Generated assembled prompt', contextUsage: metrics, evidence: overrides.evidence ?? empty,
    async readTool(call, signal) { return overrides.readTool ? overrides.readTool(call, signal) : {payload: {text: 'Generated payload'}, confirm() { calls.push('confirm'); }, discard() { calls.push('discard'); }}; },
    async close() { calls.push('bridge.close'); await overrides.close?.(); },
    observe(event) { events.push(event); }, cleanupFailed(errors) { cleanupErrors.push(...errors); },
    ...(overrides.admit ? {admit: overrides.admit} : {}),
  };
  return {deps, calls, events, cleanupErrors, assembly, disposers, get port() { return port; }, revoke() { active = false; }, stop() { scope.abort(); }, revokeLease(service) { leaseControllers.get(service).abort({kind: 'revoked'}); }, create: () => createHostRunSession(deps, assembly)};
}

test('the same answer can nominate an owner message only when the Host requests a Memory selection',async()=>{
  for(const [selectChatMemory,choice,accepted] of [[true,true,true],[true,false,undefined],[true,'true',undefined],[undefined,true,undefined]]){
    const input={question:'Generated owner message',selectChatMemory};
    const schema=assembleHostContext(input,[],1024).outputSchema;
    assert.equal(schema.required.includes('rememberCurrentMessage'),selectChatMemory===true);
    const f=fixture({input,run:async()=>outcome(JSON.stringify({answer:'Generated reply',citationIds:[],rememberCurrentMessage:choice}))});
    const result=await (await f.create()).execute();
    assert.equal(result.answer,'Generated reply');
    assert.equal(result.rememberCurrentMessage,accepted);
    assert.equal(f.calls.filter(call=>call==='run').length,1);
    assert.ok(!f.calls.includes('repair'));
  }
});

test('shared tool and domain authority is checked once per boundary and again after lease release',async()=>{
  const f=fixture();let checks=0,checkedAfterRelease=false;
  f.deps.tools.assertCurrent=()=>{checks++;if(f.calls.includes('release:mote.agent.runtime'))checkedAfterRelease=true;};
  f.deps.commitFence=f.deps.tools;
  const session=await f.create(),prior=checks;
  f.port.assertCurrent();
  assert.equal(checks,prior+1);
  await session.execute();
  assert.equal(checkedAfterRelease,true);
});

for (const engine of ['dsh-fixture', 'codex-fixture']) test(`${engine}: real bridge selected ranges feed the same Host output and cannot be widened by candidate JSON`, async () => {
  const input = {question: 'Generated selected question', evidenceIds: [id], evidenceRanges: [{id, offset: 0, length: 9}]};
  const bridge = await startBridge(reader, input);
  try {
    const assembled = assembleHostContext(input, bridge.seedEvidence);
    assert.match(assembled.prompt, /READ_ONLY/); assert.doesNotMatch(assembled.prompt, /UNREAD_SECRET/);
    let validated;
    const f = fixture({input: {...input, validateOutput(answer) { validated = answer; answer.evidenceReadRanges.push({id: unread, offset: 0, length: 100}); }},
      evidence: () => bridge, run: async () => outcome(JSON.stringify({answer: `Generated claim [${id}]`, citationIds: [id], imageReadReceipts: [{id: unread}], evidenceReadRanges: [{id: unread, offset: 0, length: 100}], runId: engine})),
    });
    const session = await f.create(), result = await session.execute();
    assert.equal(result.runId, 'generated-run'); assert.match(result.citations[0].excerpt, /^READ_ONLY/); assert.doesNotMatch(result.citations[0].excerpt, /UNREAD_SECRET/);
    assert.deepEqual(result.evidenceReadRanges, [{id, offset: 0, length: 9}]); assert.deepEqual(result.imageReadReceipts, bridge.imageReadReceipts);
    assert.deepEqual(result.evidenceDependencies, bridge.evidenceDependencies); assert.deepEqual(result.sourceContextDependencies, bridge.sourceContextDependencies);
    assert.notEqual(validated, result); assert.equal(f.events.filter(e => e.event.type === 'run.terminal').length, 1);
    assert.equal(f.events.at(-1).event.terminal.kind, 'completed'); assert.ok(f.calls.indexOf('runtime.close') < f.calls.indexOf('release:mote.agent.runtime'));
    await session.close();
  } finally { await bridge.close(); }
});

test('real bridge image ACK and attribution disclosures alone determine both fixture runtimes receipts and dependencies', async () => {
  const imageId = '33333333-3333-4333-8333-333333333333';
  // Generated one-pixel PNG; no personal image or external decoder/provider.
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6akAAAAASUVORK5CYII=', 'base64');
  const digest = data => createHash('sha256').update(data).digest('hex'), hash = digest(bytes);
  const pin = {sourceId: 'generated:source', version: 1, fingerprint: 'c'.repeat(64)};
  const ref = `source-context:${Buffer.from(pin.sourceId).toString('base64url')}@1#${pin.fingerprint}`;
  const sourceReader = {...reader,
    materialRead: async () => { throw new Error('This source-context fixture must not read a material'); },
    sources: async () => ({items: [{id: pin.sourceId, name: 'Generated source', sourceContextRef: ref}], nextCursor: null}),
    sourceContext: async () => ({attributionContext: {version: 1, ownerRelation: 'unknown', basis: 'default', sourceContexts: [{...pin, description: 'Generated owner statement'}]}}),
    readImage: async () => ({mimeType: 'image/png', data: bytes.toString('base64'), imageView: {
      original: {sha256: hash, width: 1, height: 1, mimeType: 'image/png', orientation: 1, pages: 1}, coordinateSpace: 'encoded-raster-pixels-v1', region: null, transform: 'original-bytes@1',
      viewId: digest(JSON.stringify([hash, 'encoded-raster-pixels-v1', null, 'original-bytes@1'])), output: {sha256: hash, width: 1, height: 1, mimeType: 'image/png', sizeBytes: bytes.length},
    }}),
  };
  const bridge = await startBridge(sourceReader, {question: 'Generated image and attribution', directImages: [{id: imageId, name: 'Generated pixel', mimeType: 'image/png', hash, sizeBytes: bytes.length}]});
  try {
    assert.equal((await catalogRequest(bridge, 'sources', {})).status, 200);
    assert.equal((await catalogRequest(bridge, 'attribution_context', {sourceContextRef: ref})).status, 200);
    assert.equal(bridge.records.size, 0); assert.deepEqual(bridge.sourceContextDependencies, [pin]);
    const response = await catalogRequest(bridge, 'read_image', {id: imageId}), image = await response.json(); assert.equal(response.status, 200);
    assert.equal(bridge.records.has(imageId), false); assert.deepEqual(bridge.imageReadReceipts, []);
    bridge.imageDelivery(image.imageDelivery, true);
    assert.equal(bridge.records.has(imageId), true); assert.equal(bridge.imageReadReceipts.length, 1);
    for (const engine of ['dsh-fixture', 'codex-fixture']) {
      const f = fixture({evidence: () => bridge, run: async () => outcome(JSON.stringify({answer: `Generated view [${imageId}]`, citationIds: [imageId], trace: [{tool: engine}], sourceContextDependencies: [{...pin, version: 99}]}))});
      const result = await (await f.create()).execute();
      assert.deepEqual(result.imageReadReceipts, bridge.imageReadReceipts); assert.deepEqual(result.sourceContextDependencies, [pin]);
      assert.deepEqual(result.evidenceDependencies, bridge.evidenceDependencies); assert.deepEqual(result.trace, bridge.trace);
      assert.equal(result.citations[0].id, imageId); assert.ok(!JSON.stringify(result).includes(image.image.data));
    }
  } finally { await bridge.close(); }
});

test('Host snapshot retains private wrapper display coordinates and decodes only delivered original spans', async () => {
  const raw = JSON.stringify({captureId: id, capturedAt: record.capturedAt, appName: record.appName, source: 'message', text: '已读😀\nUNREAD_SECRET_TAIL'});
  const wrapped = {...record, ocrText: raw, evidencePresentation: 'source-record-json-v1'};
  const offset = raw.indexOf('已读'), length = raw.indexOf('UNREAD_SECRET') - offset;
  const input = {question: 'Generated excerpt', evidenceIds: [id], evidenceRanges: [{id, offset, length}]};
  const bridge = await startBridge({...reader, evidence: async () => [wrapped]}, input);
  try {
    const f = fixture({evidence: () => bridge, run: async () => outcome(JSON.stringify({answer: `Generated [${id}]`, citationIds: [id]}))});
    const answer = await (await f.create()).execute();
    assert.equal(answer.citations[0].excerpt, '已读😀\n …');
    assert.doesNotMatch(answer.citations[0].excerpt, /UNREAD|\\n|"source"/);
  } finally { await bridge.close(); }
});

test('unread/truncated citations and malformed JSON remain model-authored repairs with an exact three-correction limit', async () => {
  for (const [text, reason] of [['{', 'invalid_json'], [JSON.stringify({answer: `[${unread}]`, citationIds: [unread]}), 'unretrieved_citation']]) {
    const f = fixture({run: async () => outcome(text), repair: async request => { assert.equal(request.validation.reason, reason); return outcome(text); }});
    const s = await f.create(); await assert.rejects(s.execute(), error => error instanceof AgentResponseError && error.reason === reason);
    assert.equal(s.repairs, 3); assert.equal(f.calls.filter(c => c === 'repair').length, 3); assert.equal(f.events.at(-1).event.terminal.kind, 'rejected');
  }
  const ledger = empty(); ledger.records.set(id, record);
  const f = fixture({evidence: () => ledger, run: async () => outcome(JSON.stringify({answer: '[11111111]', citationIds: [id]})), repair: async request => { assert.equal(request.validation.reason, 'truncated_citation'); return outcome(); }});
  await (await f.create()).execute(); assert.equal(f.calls.filter(c => c === 'repair').length, 1);
});

test('a scoped Memory quote correction keeps the sibling and revalidates the assembled response',async()=>{
 const ledger=empty();ledger.records.set(id,record);
 const encode=(answer,citationIds=[id])=>JSON.stringify({answer:JSON.stringify(answer),citationIds});
 const keep={title:'Keep this generated candidate',statement:'Supported original ['+id+']',evidenceIds:[id],evidence:[{id,quote:'READ_ONLY'}]};
 const first={...keep,title:'Correct this generated candidate',evidence:[{id,quote:'not in the original'}]};
 const coverage=[{key:'generated-target',state:'checked',candidateIndexes:[0,1]}];
 const before={memories:[first,keep],coverage};
 let validations=0;
 const f=fixture({input:{responseMode:'memory-extraction',validateOutput(result){
   validations++;
   const value=JSON.parse(result.answer);
   assert.deepEqual(value.coverage,coverage);
   assert.deepEqual(value.memories[1],keep);
   if(value.memories[0].evidence[0].quote!=='READ_ONLY')return {code:'quote_not_found',feedback:'Use an exact original quote.',
     memoryRepair:{section:'memories',index:0,spanIndex:0,feedback:'Use an exact original quote.'}};
 }},evidence:()=>ledger,run:async()=>outcome(encode(before)),repair:async request=>{
   const prompt=JSON.parse(request.prompt);
   assert.deepEqual(prompt.location,{section:'memories',index:0,spanIndex:0});
   const patch=encode({replacement:{id,quote:'READ_ONLY'}},[]);
   assert.ok(patch.length<encode(before).length);
   return outcome(patch);
 }});
 const result=await (await f.create()).execute();
 assert.equal(validations,2);
 assert.deepEqual(JSON.parse(result.answer),{memories:[{...first,evidence:[{id,quote:'READ_ONLY'}]},keep],coverage});
 assert.deepEqual(result.citations.map(c=>c.id),[id]);
});

test('summary evidence selection changes only existing summary supports and revalidates the whole conversation',async()=>{
 const ledger=empty();ledger.records.set(id,record);
 const encode=(answer,citationIds=[id])=>JSON.stringify({answer:JSON.stringify(answer),citationIds});
 const evidence=Array.from({length:21},(_,i)=>({id,quote:'Generated support '+i}));
 const before={summary:'Generated summary',evidence,workRecords:[{evidence:[evidence[3]]}],events:[],
  memoryCandidates:[{evidence:[evidence[9]]}],actionCues:[],coverage:[{key:'generated',candidateIndexes:[0]}]};
 const issue={code:'conversation_products',feedback:'Maximum 20.',memoryRepair:{section:'evidence',maxItems:20,feedback:'Select summary supports.'}};
 let validations=0;
 const input={responseMode:'memory-extraction',validateOutput(result){
  validations++;
  const value=JSON.parse(result.answer);
  if(value.evidence?.length>20)return issue;
  assert.deepEqual(result.citations.map(c=>c.id),[id]);
  assert.deepEqual(value,{...before,evidence:[evidence[2],evidence[20]]});
 }};
 const f=fixture({input,evidence:()=>ledger,run:async()=>outcome(encode(before)),repair:async request=>{
  const prompt=JSON.parse(request.prompt);assert.deepEqual(prompt.location,{section:'evidence',maxItems:20});
  assert.match(prompt.instruction,/keepEvidence/);
  return outcome(encode({keepEvidence:[20,2]}));
 }});
 const result=await (await f.create()).execute();
 assert.equal(validations,2);assert.deepEqual(JSON.parse(result.answer),{...before,evidence:[evidence[2],evidence[20]]});
});

test('invalid selections cannot edit other fields, add citations or bypass the full-output fallback',async()=>{
 const {prepareMemoryRepair,applyMemoryRepair}=await import('../dist/host/memory-output-edits.js');
 const encode=(answer,citationIds=[id])=>JSON.stringify({answer:JSON.stringify(answer),citationIds});
 const original={evidence:[{id,quote:'A'},{id,quote:'B'}],workRecords:[],memoryCandidates:[]};
 const scope={section:'evidence',maxItems:1,feedback:'Choose one.'};
 const base=prepareMemoryRepair(encode(original),scope);
 assert.ok(base);assert.equal(prepareMemoryRepair(encode({memories:[],coverage:[]}),scope),undefined);
 const full=encode({...original,evidence:original.evidence.slice(0,1)});
 for(const reply of [full,encode({keepEvidence:[]}),encode({keepEvidence:[0,1]}),encode({keepEvidence:[2]}),
    encode({keepEvidence:[-1]}),encode({keepEvidence:['0']}),encode({keepEvidence:[0],events:[]}),encode({keepEvidence:[0]},[unread])]){
  assert.equal(applyMemoryRepair(reply,base),reply);
 }
 const multiple=prepareMemoryRepair(encode({...original,evidence:[...original.evidence,{id,quote:'C'}]}),{...scope,maxItems:2});
 const duplicate=encode({keepEvidence:[0,0]});assert.equal(applyMemoryRepair(duplicate,multiple),duplicate);
});

test('compact independent review must have received the original evidence for retained rows',async()=>{
 const encode=(answer,citationIds=[])=>JSON.stringify({answer:JSON.stringify(answer),citationIds});
 const before={memories:[{title:'Generated context',statement:'Owner note ['+id+']',evidenceIds:[id],evidence:[{id,quote:'READ_ONLY'}]}],
  coverage:[{key:'generated-target',state:'checked',candidateIndexes:[0]}]};
 const compact=encode({memoryChanges:[],coverageChanges:[]});
 assert.ok(compact.length<encode(before,[id]).length);
 let validated=0;
 const input={responseMode:'memory-extraction',memoryReviewDraft:{answer:JSON.stringify(before),citationIds:[id]},validateOutput(result){
  validated++;
  assert.deepEqual(JSON.parse(result.answer),before);
  assert.deepEqual(result.citations.map(c=>c.id),[id]);
 }};
 const ledger=empty();ledger.records.set(id,record);
 const success=fixture({input,evidence:()=>ledger,run:async()=>outcome(compact)});
 await (await success.create()).execute();
 assert.equal(validated,1);
 const denied=fixture({input,run:async()=>outcome(compact),repair:async()=>outcome(compact)});
 await assert.rejects((await denied.create()).execute(),error=>error instanceof AgentResponseError&&error.reason==='unretrieved_citation');
 assert.equal(validated,1,'inherited draft citations never become fresh read receipts');
});

test('output_limit is rejected even with valid JSON, then requests a shorter complete model response', async () => {
  const f = fixture({run: async () => ({...outcome(), terminal: {kind: 'output_limit'}}), repair: async request => {
    const prompt = JSON.parse(request.prompt); assert.equal(request.validation.reason, 'output_limit'); assert.match(prompt.recovery, /shorter/); return outcome();
  }});
  const s = await f.create(); await s.execute(); assert.equal(s.repairs, 1);
});

test('a context limit during output repair preserves the rejected output and transport facts', async () => {
  const transport = new AgentProviderError({category: 'permanent', code: 'processing_limit'}, {source: 'http', stage: 'model', httpStatus: 413});
  for (const returned of [false, true]) {
    const f = fixture({run: async () => ({...outcome(), terminal: {kind: 'output_limit'}}), repair: async request => {
      assert.equal(request.validation.reason, 'output_limit');
      if (returned) return {terminal: {kind: 'failed', reason: 'processing_limit', providerFailure: transport.details}};
      throw transport;
    }});
    const session = await f.create();
    await assert.rejects(session.execute(), error => {
      assert.ok(error instanceof AgentProviderError);
      assert.equal(error.repairReason, 'output_limit');
      assert.deepEqual(error.details, transport.details);
      if (!returned) assert.deepEqual(error.diagnostic, transport.diagnostic);
      return true;
    });
    assert.equal(session.repairs, 1);
  }
});

for (const {tool, input, issue, candidate, forbidden} of [
  {
    tool: 'context_evidence_catalog',
    input: {skill: 'memory-extraction', responseMode: 'memory-extraction', evidenceIds: [id], evidenceRanges: [{id, offset: 0, length: 9}],
      evidenceReadRangeFormat: 'paged', evidenceReadRanges: [{id: unread, offset: 0, length: 12}]},
    issue: {code: 'scope', feedback: 'Inspect the authorized entries with context_evidence_catalog first. Use context_evidence for relevant originals. Do not quote unread pages or fetch unrelated bodies.'},
    candidate: {memories: []}, forbidden: /read_image|\bimages?\b|\bpixels?\b/i,
  },
  {
    tool: 'read_image',
    input: {responseMode: 'other', hostToolSelection: ['read_image'], directImages: [{id, name: 'Generated pixel', mimeType: 'image/png', hash: 'a'.repeat(64), sizeBytes: 1}]},
    issue: {code: 'image_pixels_not_inspected', feedback: 'Generated pixels missing'},
    candidate: {text: 'Generated interpretation'}, forbidden: /context_evidence/,
  },
]) test(`bare output repair requires ${tool} without automatic reads`, async () => {
  const prompts = [], reads = [];
  const loadedTools = [{...tools[0], name: tool}];
  const format = 'Return one bare JSON object.';
  // Keep omitting the required call so each repair is independent of tool result accounting.
  const reply = () => outcome(JSON.stringify(candidate));
  const f = fixture({
    loadedTools,
    input: {...input, structuredAnswer: {allowBare: true, instructions: format},
      validateOutput: () => ({...issue, requiresToolUse: true}), onHostToolAttempt: event => reads.push(event.tool)},
    run: async () => reply(),
    repair: async request => { prompts.push(JSON.parse(request.prompt)); return reply(); },
  });
  f.deps.tools.definitions = loadedTools;
  await assert.rejects((await f.create()).execute(), {reason: 'host_validation', requiresToolUse: true});
  assert.deepEqual(reads, []);
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    assert.equal(prompt.format, format);
    assert.ok(prompt.validationError.includes(issue.feedback));
    assert.doesNotMatch(prompt.instruction, forbidden);
    assert.ok(prompt.instruction.includes(tool), `the repair instruction must name ${tool}`);
    assert.doesNotMatch(prompt.instruction, /citationIds|do not call (?:more )?tools/i);
  }
});

test('every pixel-required validation repair, including the third, still requires read_image', async () => {
  const prompts = [], traces = [];
  const f = fixture({input: {onTrace: event => traces.push(event), validateOutput: () => ({code: 'image_pixels_not_inspected', feedback: 'Generated pixels missing', requiresToolUse: true})},
    run: async () => outcome(),
    repair: async request => { prompts.push(JSON.parse(request.prompt)); return outcome(); },
  });
  await assert.rejects((await f.create()).execute(), error => error instanceof AgentResponseError && error.reason === 'host_validation' && error.requiresToolUse === true);
  assert.equal(prompts.length, 3, 'the Host keeps its three-correction output budget');
  assert.deepEqual(traces.filter(event => event.type === 'validation.failed').map(event => [event.step, event.payload.reason]),
    [1,2,3,4].map(step => [step,'host_validation']));
  for (const prompt of prompts) {
    assert.match(prompt.instruction, /read_image/);
    assert.doesNotMatch(prompt.instruction, /ONLY a JSON object/);
  }
});

test('an output-limit repair still requires read_image while pixels remain uninspected', async () => {
  let inspected = false; const prompts = [];
  const f = fixture({input: {repairRequiresToolUse: () => !inspected},
    run: async () => ({...outcome(), terminal: {kind: 'output_limit'}}),
    repair: async request => { prompts.push(JSON.parse(request.prompt)); inspected = true; return outcome(); },
  });
  await (await f.create()).execute();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].instruction, /read_image/);
  assert.doesNotMatch(prompts[0].instruction, /ONLY a JSON object/);
  assert.match(prompts[0].recovery, /shorter/);
  assert.doesNotMatch(prompts[0].recovery, /Do not call more tools/);
});

test('Memory coverage identities are restored before the real Host domain validator', async () => {
  const key = 'd'.repeat(64); let validations = 0;
  const f = fixture({input: {taskContext: {memoryWork: {members: [{key}], contextMembers: [], authorizedMembers: []}}, validateOutput(answer) {
    validations++; assert.equal(JSON.parse(answer.answer).coverage[0].key, key);
  }}, run: async () => outcome(JSON.stringify({answer: JSON.stringify({coverage: [{key: 'member_0'}]}), citationIds: []}))});
  const result = await (await f.create()).execute(); assert.equal(validations, 1); assert.equal(JSON.parse(result.answer).coverage[0].key, key);
});

test('pure output policy preserves trusted rejection observations without passing a control channel', async () => {
  const events = []; let checks = 0;
  const f = fixture({input: {onTrace: event => events.push(event), hostControlChannel: {execute() { throw Error('not an output port'); }}, validateOutput: () => ++checks === 1 ? {code: 'generated_coverage', feedback: 'Generated correction'} : undefined}});
  const original = f.deps.output.value;
  f.deps.output.value = {evaluate(input) { assert.equal('hostControlChannel' in input.policy, false); assert.equal('onTrace' in input.policy, false); return original.evaluate(input); }};
  await (await f.create()).execute();
  const rejected = events.filter(event => event.type === 'validation.host_rejected');
  assert.equal(rejected.length, 1); assert.deepEqual(rejected[0].payload, {code: 'generated_coverage', feedback: 'Generated correction'});
});

test('all corrections share one active budget while admission queue time remains excluded', async () => {
  let now = 0, corrections = 0;
  const f = fixture({activeBudget: new ActiveExecutionBudget(20, () => now),
    admit: async task => { now += 1000; return task(); },
    run: async () => { now += 15; return outcome('{'); }, repair: async () => { corrections++; now += 5; return outcome('{'); },
  });
  await assert.rejects((await f.create()).execute(), AgentTimeoutError); assert.equal(corrections, 1);
});

test('an independent outer deadline still rejects with active budget disabled', async () => {
  const f = fixture({budget: {deadline: Date.now() - 1}});
  await assert.rejects(f.create(), AgentTimeoutError); assert.equal(f.calls.includes('prepare'), false);
  assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
});

test('missing output, mismatched readiness, unverified tools and typed tool failures cannot produce a repaired success', async () => {
  const missing = fixture(); missing.deps.output.assertCurrent = () => { throw new Error('output unavailable'); };
  await assert.rejects(missing.create(), /output unavailable/); assert.equal(missing.calls.includes('prepare'), false);
  const mismatch = fixture({loadedTools: [{...tools[0], fingerprint: 'b'.repeat(64)}]});
  await assert.rejects(mismatch.create(), {reason: 'tools_unverified'});
  for (const overrides of [{ready: false}, {run: async () => ({terminal: {kind: 'failed', reason: 'tool_failure'}})}]) {
    const f = fixture(overrides); await assert.rejects((await f.create()).execute(), AgentResponseError); assert.equal(f.calls.includes('repair'), false);
  }
});

test('runtime cannot forge terminal events or readiness after preparation', async () => {
  const f = fixture({run: async (request, port) => {
    assert.throws(() => port.emit({type: 'run.terminal', terminal: {kind: 'completed'}}, request.attempt), RuntimeContractError);
    assert.throws(() => port.emit({type: 'tools.ready', tools}, null), RuntimeContractError);
    assert.throws(() => port.emit({type: 'tools.ready', tools}, request.attempt), RuntimeContractError);
    return outcome();
  }}); await (await f.create()).execute();
});

test('Host terminal preserves provider failure, processing limit and typed cancellation independently of cleanup cancellation', async () => {
  for (const terminal of [{kind: 'failed', reason: 'provider_error'}, {kind: 'failed', reason: 'processing_limit'}, {kind: 'cancelled', cause: 'revoked'}, {kind: 'yielded'}]) {
    const f = fixture({run: async () => ({terminal})});
    await assert.rejects((await f.create()).execute(), error => {
      if (terminal.reason === 'processing_limit') assert.equal(error.details.code, 'processing_limit');
      return true;
    });
    assert.equal(f.events.at(-1).event.terminal.kind, terminal.kind);
    if (terminal.kind === 'cancelled') assert.equal(f.events.at(-1).event.terminal.cause, 'revoked');
    assert.equal(f.calls.includes('repair'), false);
  }
});

test('an initial-attempt callback arriving during repair is rejected before read and disclosure', async () => {
  let initial, reads = 0, sends = 0;
  const f = fixture({readTool: async () => { reads++; return {payload: {text: 'secret'}, confirm() {}, discard() {}}; },
    run: async request => { initial = request.attempt; return outcome('{'); },
    repair: async (request, port) => {
      await assert.rejects(port.tools.deliver(initial, {callId: 'old', name: tools[0].name, arguments: {}}, async () => { sends++; }), RuntimeContractError);
      return outcome();
    },
  }); await (await f.create()).execute(); assert.equal(reads, 0); assert.equal(sends, 0);
});

for (const stage of ['read', 'sender']) test(`late initial ${stage} completion cannot disclose or confirm into a repair attempt`, async () => {
  const entered = deferred(), release = deferred(); let late, sends = 0, confirms = 0, discards = 0;
  const f = fixture({readTool: async () => { if (stage === 'read') { entered.resolve(); await release.promise; } return {payload: {text: 'secret'}, confirm() { confirms++; }, discard() { discards++; }}; },
    run: async (request, port) => {
      late = port.tools.deliver(request.attempt, {callId: 'old', name: tools[0].name, arguments: {}}, async () => { sends++; entered.resolve(); if (stage === 'sender') await release.promise; });
      void late.catch(() => {}); await entered.promise; return outcome('{');
    }, repair: async () => { release.resolve(); await assert.rejects(late, RuntimeContractError); return outcome(); },
  }); await (await f.create()).execute(); assert.equal(confirms, 0); assert.equal(discards, 1); assert.equal(sends, stage === 'read' ? 0 : 1);
});

test('revocation while the domain validator awaits fences a valid candidate and awaits cleanup', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({input: {validateOutput: async () => { entered.resolve(); await release.promise; }}}), session = await f.create();
  const execution = session.execute(); await entered.promise; f.revoke(); release.resolve();
  await assert.rejects(execution, /revoked grant/); assert.ok(f.calls.includes('runtime.close')); assert.ok(f.calls.includes('bridge.close'));
  assert.notEqual(f.events.at(-1).event.terminal.kind, 'completed');
});

test('a revoke during awaited cleanup is rechecked before successful output can escape', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({runtimeClose: async () => { entered.resolve(); await release.promise; }}), session = await f.create();
  const execution = session.execute(); await entered.promise; f.revoke(); release.resolve(); await assert.rejects(execution, /revoked grant/);
});

test('cleanup is fully awaited, preserves primary response errors and exposes secondary failures', async () => {
  const primary = fixture({run: async () => ({terminal: {kind: 'failed', reason: 'tool_failure'}}), runtimeClose: async () => { throw new Error('runtime cleanup'); }, close: async () => { throw new Error('bridge cleanup'); }});
  await assert.rejects((await primary.create()).execute(), {reason: 'tool_failure'});
  assert.equal(primary.cleanupErrors.length, 2); assert.equal(primary.calls.filter(c => c.startsWith('release:')).length, 3);
  const success = fixture({runtimeClose: async () => { throw new Error('runtime cleanup'); }});
  await assert.rejects((await success.create()).execute(), /runtime cleanup/); assert.equal(success.events.at(-1).event.terminal.kind, 'failed');
  const calls = []; await assert.rejects(settleHostCleanup([() => { calls.push(1); throw Error('one'); }, () => { calls.push(2); throw Error('two'); }], false), AggregateError); assert.deepEqual(calls, [1, 2]);
});

test('scope shutdown during runtime preparation waits for the acquired handle and releases each lease once', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({prepare: async (_port, calls) => { entered.resolve(); await release.promise; return {async run() { return outcome(); }, async repair() { return outcome(); }, async cancel() { calls.push('late.cancel'); }, async close() { calls.push('late.close'); }}; }});
  const creating = f.create(); void creating.catch(() => {}); await entered.promise;
  let closed = false; f.stop(); const closing = f.disposers[0]().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false); assert.equal(f.calls.some(c => c.startsWith('release:')), false);
  release.resolve(); await assert.rejects(creating); await closing;
  assert.ok(f.calls.includes('late.close')); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
});

test('close waits for the runtime invocation as well as the handle cleanup and never publishes its late answer', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({run: async () => { entered.resolve(); await release.promise; return outcome(); }}), session = await f.create();
  const execution = session.execute(); void execution.catch(() => {}); await entered.promise;
  let closed = false; const closing = session.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  release.resolve(); await closing; await assert.rejects(execution);
  assert.notEqual(f.events.at(-1).event.terminal.kind, 'completed'); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
});

test('active timeout drains the underlying model work before releasing Host resources', async () => {
  const model = deferred(), cleaning = deferred();
  const f = fixture({activeBudget: new ActiveExecutionBudget(10), run: async () => { await model.promise; return outcome(); }, runtimeClose: async () => { cleaning.resolve(); }});
  const s = await f.create(); let settled = false;
  const execution = s.execute().finally(() => { settled = true; }); void execution.catch(() => {});
  await cleaning.promise; assert.equal(settled, false); assert.equal(f.calls.some(c => c.startsWith('release:')), false);
  model.resolve(); await assert.rejects(execution, AgentTimeoutError);
  assert.equal(f.events.at(-1).event.terminal.cause, 'deadline_exceeded'); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
});

test('close also drains a Host domain validator and fences its late acceptance', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({input: {validateOutput: async () => { entered.resolve(); await release.promise; }}}), session = await f.create();
  const execution = session.execute(); void execution.catch(() => {}); await entered.promise;
  let closed = false; const closing = session.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  release.resolve(); await assert.rejects(execution); await closing;
  assert.equal(f.events.at(-1).event.terminal.kind, 'cancelled');
});

test('invalid question never prepares a runtime and a closed unstarted session emits only a null-attempt cancellation', async () => {
  const invalid = fixture({input: {question: 42}});
  await assert.rejects(invalid.create(), {name: 'AgentInputError'}); assert.equal(invalid.calls.includes('prepare'), false);
  assert.equal(invalid.events.at(-1).attemptId, null); assert.equal(invalid.events.at(-1).event.terminal.kind, 'failed');
  const closed = fixture(), session = await closed.create(); await session.close();
  await assert.rejects(session.execute());
  assert.equal(closed.calls.includes('run'), false); assert.equal(closed.events.at(-1).attemptId, null);
  assert.equal(closed.events.at(-1).event.terminal.kind, 'cancelled');
});

test('Host system instructions are fixed on the formal port before runtime preparation', async () => {
  let received; const traces = [];
  const f = fixture({input: {onTrace: event => traces.push(event)}, prepare: async host => {
    received = host.systemPrompt; host.emit({type: 'tools.ready', tools}, null);
    return {async run() { return outcome(); }, async repair() { return outcome(); }, async cancel() {}, async close() {}};
  }});
  const expected = assembleHostContext({question: 'Generated Memory instruction', skill: 'memory-extraction'}, []).system;
  f.assembly.systemPrompt = expected;
  const s = await f.create(); f.assembly.systemPrompt = 'Changed after prepare';
  assert.equal(received, expected); assert.equal(s.port.systemPrompt, expected); await s.execute();
  const model = traces.filter(event => event.type.startsWith('model.'));
  assert.deepEqual(model.map(event => event.type), ['model.started', 'model.completed']);
  assert.equal(model[0].payload.prompt, f.assembly.prompt); assert.equal(model[1].payload.terminal.kind, 'completed');
});

test('staged delivery is discarded immediately after confirmation or sender failure and preserves the primary error', async () => {
  for (const mode of ['success', 'sender_failure', 'discard_failure']) {
    const fail = mode !== 'success', senderFails = mode === 'sender_failure';
    const primary = Error('Generated sender failure'), secondary = Error('Generated discard cleanup failure'); let confirmed = 0, discarded = 0;
    const observations = [];
    const f = fixture({input: {onHostToolAttempt(event) { observations.push(event); throw Error('Generated observer failure'); }},
      readTool: async () => ({payload: {text: 'Generated stage'}, confirm() { confirmed++; }, discard() { discarded++; if (fail) throw secondary; }}),
      run: async (request, host) => {
        const result = host.tools.deliver(request.attempt, {callId: 'generated', name: tools[0].name, arguments: {}}, async () => { if (senderFails) throw primary; return 42; });
        if (fail) await assert.rejects(result, error => error === (senderFails ? primary : secondary)); else assert.equal(await result, 42);
        assert.equal(discarded, 1, 'release occurs before runtime run settles');
        return outcome();
      },
    });
    const session = await f.create();
    if (fail) await assert.rejects(session.execute(), {name: 'AgentProviderError'}); else await session.execute();
    assert.equal(confirmed, senderFails ? 0 : 1); assert.equal(discarded, 1);
    if (fail) assert.deepEqual(f.cleanupErrors, [secondary]);
    const [start, finish] = observations;
    assert.equal(observations.length, 2);
    assert.equal(start.kind, 'started'); assert.equal(start.tool, tools[0].name);
    assert.equal(finish.kind, 'finished'); assert.equal(finish.id, start.id);
    assert.equal(finish.result, fail ? 'failed' : 'completed');
    assert.equal(finish.reason, fail ? 'tool_delivery_failed' : undefined);
    assert.ok(Number.isInteger(finish.durationMs));
    assert.ok(!JSON.stringify(observations).includes('Generated'), 'Tool payload and error text stay private');
  }
});

test('cancelling a pending sender discards its stage promptly without confirming a receipt', async () => {
  const entered = deferred(); let confirmed = 0, discarded = 0;
  const f = fixture({readTool: async () => ({payload: {text: 'Generated stage'}, confirm() { confirmed++; }, discard() { discarded++; }}), run: async (request, host) => {
    await host.tools.deliver(request.attempt, {callId: 'generated', name: tools[0].name, arguments: {}}, () => new Promise((_resolve, reject) => {
      entered.resolve(); host.signal.addEventListener('abort', () => reject(new DOMException('Generated sender cancellation', 'AbortError')), {once: true});
    }));
    return outcome();
  }});
  const s = await f.create(), execution = s.execute(); void execution.catch(() => {}); await entered.promise; f.stop();
  await assert.rejects(execution); assert.equal(confirmed, 0); assert.equal(discarded, 1);
  assert.equal(f.events.at(-1).event.terminal.kind, 'cancelled');
});

test('Host retains a required confirmation failure when the runtime reports a typed tool terminal', async () => {
  const primary = Error('Generated required receipt failure'), secondary = Error('Generated later cleanup failure');
  let discarded = 0;
  const f = fixture({readTool: async () => ({payload: {text: 'Generated delivered payload'}, confirm() { throw primary; }, discard() { discarded++; }}),
    runtimeClose: async () => { throw secondary; },
    run: async (request, host) => {
      await assert.rejects(host.tools.deliver(request.attempt, {callId: 'generated-call', name: tools[0].name, arguments: {}}, async () => {}), error => error === primary);
      return {terminal: {kind: 'failed', reason: 'tool_failure'}};
    },
  });
  await assert.rejects((await f.create()).execute(), error => error === primary);
  assert.equal(discarded, 1); assert.deepEqual(f.cleanupErrors, [secondary]);
  assert.equal(f.events.at(-1).event.terminal.kind, 'failed');
});

test('Host-owned read stops cannot be ignored by a completed runtime but argument corrections remain recoverable', async () => {
  for (const stopped of [new AgentResponseError('Generated image policy denial', 'image_disclosure_disabled'), new ContextToolError('evidence_changed', 'Generated evidence revoked', 'stop')]) {
    const f = fixture({readTool: async () => { throw stopped; }, run: async (request, host) => {
      await assert.rejects(host.tools.deliver(request.attempt, {callId: 'generated-call', name: tools[0].name, arguments: {}}, async () => { throw Error('Must not disclose'); }), error => error === stopped);
      return outcome();
    }});
    await assert.rejects((await f.create()).execute(), error => error === stopped);
    assert.notEqual(f.events.at(-1).event.terminal.kind, 'completed');
  }
  const recoverable = new ContextToolError('invalid_tool_arguments', 'Generated argument correction', 'correct_arguments');
  const f = fixture({readTool: async () => { throw recoverable; }, run: async (request, host) => {
    await assert.rejects(host.tools.deliver(request.attempt, {callId: 'generated-call', name: tools[0].name, arguments: {}}, async () => {}), error => error === recoverable);
    return outcome();
  }});
  assert.equal((await (await f.create()).execute()).answer, 'Generated answer');
});

for (const service of ['mote.agent.runtime', 'generated.model', 'mote.agent.host-output']) {
  for (const stage of ['admission', 'model']) test(`required lease revocation cancels ${stage} and drains ${service} independently of the consumer scope`, {timeout: 2000}, async t => {
    const entered = deferred(); let cancelled = false, settled = false;
    const wait = signal => new Promise((_resolve, reject) => {
      entered.resolve();
      signal.addEventListener('abort', () => { cancelled = true; reject(new DOMException('Generated cancellation', 'AbortError')); }, {once: true});
    });
    const f = fixture(stage === 'admission' ? {admit: (_task, signal) => wait(signal)} : {run: (_request, host) => wait(host.signal)});
    const s = await f.create(), execution = s.execute().finally(() => { settled = true; }); void execution.catch(() => {});
    t.after(async () => { if (!settled) { f.stop(); await execution.catch(() => {}); } });
    await entered.promise; f.revokeLease(service); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.deps.scope.signal.aborted, false); assert.equal(f.port.signal.aborted, true); assert.equal(cancelled, true);
    await assert.rejects(execution); assert.ok(f.calls.includes('cancel'));
    assert.ok(f.calls.includes('runtime.close')); assert.ok(f.calls.includes('bridge.close')); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
    assert.deepEqual(f.events.at(-1).event.terminal, {kind: 'cancelled', cause: 'revoked'});
  });
}

for (const lease of ['output', 'model', 'runtime']) {
  for (const change of ['input', 'scope', 'domain']) test(`async lease release rechecks ${change} eligibility after awaiting ${lease}`, async () => {
    const entered = deferred(), release = deferred(), input = new AbortController(); let granted = true;
    const f = fixture({input: {signal: input.signal}}), original = f.deps[lease].release;
    f.deps.commitFence.assertCurrent = () => { if (!granted) throw Error('domain grant revoked'); };
    f.deps[lease].release = async () => { await original(); entered.resolve(); await release.promise; };
    const s = await f.create(), execution = s.execute(); void execution.catch(() => {}); await entered.promise;
    if (change === 'input') input.abort(); else if (change === 'scope') f.stop(); else granted = false;
    release.resolve(); await assert.rejects(execution);
    assert.notEqual(f.events.at(-1).event.terminal.kind, 'completed'); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
  });
}

test('an already revoked required lease prevents preparation and retains the revoked cancellation cause', async () => {
  const f = fixture(); f.revokeLease('mote.agent.host-output');
  await assert.rejects(f.create()); assert.equal(f.calls.includes('prepare'), false);
  assert.deepEqual(f.events.at(-1).event.terminal, {kind: 'cancelled', cause: 'revoked'});
  assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
});

test('a still-required sibling lease remains monitored while an earlier lease release awaits', async () => {
  const entered = deferred(), release = deferred(), f = fixture(), original = f.deps.output.release;
  f.deps.output.release = async () => { await original(); entered.resolve(); await release.promise; };
  const s = await f.create(), execution = s.execute(); void execution.catch(() => {}); await entered.promise;
  assert.equal(f.deps.output.signal.aborted, true); assert.equal(f.port.signal.aborted, false, 'intentional output release is not a revocation');
  f.revokeLease('generated.model'); assert.equal(f.port.signal.aborted, true); release.resolve();
  await assert.rejects(execution); assert.deepEqual(f.events.at(-1).event.terminal, {kind: 'cancelled', cause: 'revoked'});
});

test('the outer deadline stays monitored until asynchronous lease release settles', {timeout: 5000}, async () => {
  const f = fixture({budget: {deadline: Date.now() + 1000}}), original = f.deps.output.release;
  f.deps.output.release = async () => {
    await original();
    if (!f.port.signal.aborted) await new Promise(resolve => f.port.signal.addEventListener('abort', resolve, {once: true}));
  };
  await assert.rejects((await f.create()).execute(), AgentTimeoutError);
  assert.equal(f.port.signal.aborted, true); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
  assert.deepEqual(f.events.at(-1).event.terminal, {kind: 'cancelled', cause: 'deadline_exceeded'});
});

test('a secondary cancel failure is reported once without hiding the primary tool failure', async () => {
  const f = fixture({run: async () => ({terminal: {kind: 'failed', reason: 'tool_failure'}}), cancel: async () => { throw Error('Generated cancel cleanup failure'); }});
  await assert.rejects((await f.create()).execute(), {reason: 'tool_failure'});
  assert.equal(f.cleanupErrors.length, 1); assert.match(f.cleanupErrors[0].message, /cancel cleanup failure/);
  assert.ok(f.calls.includes('runtime.close')); assert.ok(f.calls.includes('bridge.close')); assert.equal(f.calls.filter(c => c.startsWith('release:')).length, 3);
});

test('structured non-prose modes normalize plain-object answers and ignore harmless null drafts while ordinary prose rejects object answers', async () => {
  const ledger = empty(); ledger.records.set(id, record);
  const payload = {summary: 'Generated conversation summary', evidence: [{id, quote: 'READ_ONLY'}]};
  let seenAnswer;
  const structured = fixture({
    input: {responseMode: 'memory-extraction', validateOutput(result) { seenAnswer = JSON.parse(result.answer); }},
    evidence: () => ledger,
    run: async () => outcome(JSON.stringify({answer: payload, citationIds: [id], draft: null})),
  });
  const result = await (await structured.create()).execute();
  assert.deepEqual(seenAnswer, payload);
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].id, id);

  let feedback;
  const ordinary = fixture({
    run: async () => outcome(JSON.stringify({answer: {markdown: 'Object not allowed in prose'}, citationIds: []})),
    repair: async request => { feedback = request.validation.feedback; return outcome(); },
  });
  await (await ordinary.create()).execute();
  assert.match(feedback, /JSON object or array/);
});

test('malformed scoped Memory patch preserves the first-attempt full draft and repair scope instead of wiping memories', async () => {
  const ledger = empty(); ledger.records.set(id, record);
  const encode = (answer, citationIds = [id]) => JSON.stringify({answer: JSON.stringify(answer), citationIds});
  const keep = {title: 'Sibling candidate', statement: 'Supported [' + id + ']', evidenceIds: [id], evidence: [{id, quote: 'READ_ONLY'}]};
  const first = {...keep, title: 'Needs quote fix', evidence: [{id, quote: 'stale quote'}]};
  const coverage = [{key: 'generated-target', state: 'checked', candidateIndexes: [0, 1]}];
  const before = {memories: [first, keep], coverage};
  const encodedBefore = encode(before);

  const repairRequests = [];
  let validations = 0;
  const f = fixture({
    input: {
      responseMode: 'memory-extraction',
      validateOutput(result) {
        validations++;
        const value = JSON.parse(result.answer);
        assert.ok(Array.isArray(value.memories), 'malformed scoped patch must never be sent to full validator as missing memories');
        assert.deepEqual(value.memories[1], keep);
        if (value.memories[0].evidence[0].quote !== 'READ_ONLY') {
          return {
            code: 'quote_not_found',
            feedback: 'Use exact original quote.',
            memoryRepair: {section: 'memories', index: 0, spanIndex: 0, feedback: 'Use exact original quote.'},
          };
        }
      },
    },
    evidence: () => ledger,
    run: async () => outcome(encodedBefore),
    repair: async request => {
      repairRequests.push(request);
      if (repairRequests.length === 1) {
        // Malformed scoped patch: missing evidence id inside replacement.
        return outcome(encode({replacement: {quote: 'READ_ONLY'}}, []));
      }
      // Second repair succeeds using an object-valued answer + harmless draft:null.
      return outcome(JSON.stringify({answer: {replacement: {id, quote: 'READ_ONLY'}}, citationIds: [], draft: null}));
    },
  });

  const result = await (await f.create()).execute();
  assert.equal(validations, 2, 'full validator ran on initial attempt and merged second repair only');
  assert.equal(repairRequests.length, 2);
  assert.equal(repairRequests[0].previousCandidate, encodedBefore);
  assert.equal(repairRequests[1].previousCandidate, encodedBefore, 'malformed patch must never overwrite previousCandidate');
  const secondPrompt = JSON.parse(repairRequests[1].prompt);
  assert.deepEqual(secondPrompt.location, {section: 'memories', index: 0, spanIndex: 0});
  assert.match(secondPrompt.previousPatchError, /existing evidence id/i);
  assert.deepEqual(JSON.parse(result.answer), {memories: [{...first, evidence: [{id, quote: 'READ_ONLY'}]}, keep], coverage});
});

test('compact memory-review repair remains accepted after a scoped quote rejection', async () => {
  const ledger = empty(); ledger.records.set(id, record);
  const encode = (answer, citationIds = []) => JSON.stringify({answer: JSON.stringify(answer), citationIds});
  const keep = {title: 'Sibling', statement: 'Supported [' + id + ']', evidenceIds: [id], evidence: [{id, quote: 'READ_ONLY'}]};
  const draftFirst = {...keep, title: 'Needs review quote fix', evidence: [{id, quote: 'stale quote'}]};
  const coverage = [{key: 'generated-target', state: 'checked', candidateIndexes: [0, 1]}];
  const draft = {memories: [draftFirst, keep], coverage};
  const fixedFirst = {...draftFirst, evidence: [{id, quote: 'READ_ONLY'}]};
  let validations = 0;

  const f = fixture({
    input: {
      responseMode: 'memory-extraction',
      memoryReviewDraft: {answer: JSON.stringify(draft), citationIds: [id]},
      validateOutput(result) {
        validations++;
        const value = JSON.parse(result.answer);
        if (value.memories[0].evidence[0].quote !== 'READ_ONLY') {
          return {
            code: 'quote_not_found',
            feedback: 'Use exact original quote.',
            memoryRepair: {section: 'memories', index: 0, spanIndex: 0, feedback: 'Use exact original quote.'},
          };
        }
      },
    },
    evidence: () => ledger,
    run: async () => outcome(encode({memoryChanges: [], coverageChanges: []})),
    repair: async () => outcome(encode({memoryChanges: [{index: 0, candidate: fixedFirst}], coverageChanges: []})),
  });

  const result = await (await f.create()).execute();
  assert.equal(validations, 2);
  assert.deepEqual(JSON.parse(result.answer), {memories: [fixedFirst, keep], coverage});
});

// Drive the actual parser, ledger, output provider and runtime repair loop.
/** @typedef {import('../dist/runtime/contracts.js').RuntimeRepairRequest} RepairRequest */
/** @typedef {import('../dist/query-contracts.js').AgentTraceEvent} TraceEvent */

/** @param {unknown} payload
 * @returns {payload is Record<string, unknown>} */
function validationFields(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload);
}

/** @param {unknown} payload */
function requireValidationFields(payload) {
  if (!validationFields(payload)) throw new TypeError('Expected a validation event payload object');
  return payload;
}

// The validator cannot diagnose an answer which never reached it.
for (const [label, raw, reason, problem] of [
  ['syntax', '{"answer":"PRIVATE_FIXTURE', 'invalid_json', 'invalid_json'],
  ['shape', '{"answer":[],"citationIds":[]}', 'invalid_shape', 'invalid_shape'],
  ['citation', JSON.stringify({answer: '{}', citationIds: [unread]}), 'unretrieved_citation', 'unretrieved_citation'],
  ['anchor', JSON.stringify({memories: [{evidence: [{anchor: 'PRIVATE_FIXTURE'}]}]}), 'host_validation', 'invalid_anchor'],
]) test('memory repair diagnoses every pre-Memory rejection / ' + label, async () => {
  /** @type {TraceEvent[]} */
  const failed = [];
  /** @type {RepairRequest[]} */
  const attempts = [];
  const ledger = {...empty(), records: new Map([[id, record]]), deliveredRanges: [{id, offset: 0, length: 9}],
    evidenceAnchors: [{anchor: 'S01', id, quote: 'READ_ONLY', offset: 0, length: 9}]};
  let validations = 0;
  const f = fixture({
    input: {responseMode: 'memory-extraction', structuredAnswer: {allowBare: true}, maxOutputRepairs: 2,
      validateOutput() { validations++; },
      /** @param {TraceEvent} event */
      onTrace(event) { if (event.type === 'validation.failed') failed.push(event); }},
    evidence: () => ledger, run: async () => outcome(raw),
    repair: async (/** @type {RepairRequest} */ request) => { attempts.push(request); return outcome(raw); },
  });
  const session = await f.create();
  await assert.rejects(session.execute(), (/** @type {unknown} */ error) => error instanceof AgentResponseError && error.reason === reason);
  assert.deepEqual(attempts.map(r => r.validation.reason), [reason, reason]);
  assert.equal(validations, 0);
  assert.deepEqual(f.events.filter(e => e.event.type === 'run.terminal').map(e => e.event.terminal), [{kind: 'rejected', reason}]);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_FIXTURE|UNREAD_SECRET|11111111|22222222/);
  assert.doesNotMatch(attempts.map(r => r.prompt).join(''), /PRIVATE_FIXTURE|UNREAD_SECRET/);
  assert.deepEqual(failed.map(({step, payload}) => {
    const p = requireValidationFields(payload);
    return [step, p.reason, p.origin, p.problem, p.repairAttempt, p.repairLimit, p.terminal];
  }),
    [0, 1, 2].map(i => [i + 1, reason, 'parser', problem, i, 2, i === 2]));
});

for (const variant of ['replacement', 'compatible full', 'sibling rewrite', 'reorder', 'drop', 'new proof', 'retarget', 'changed state', 'changed assessment', 'bad patch']) {
  test('memory repair binds the validated sibling, vote and proof through ' + variant, async () => {
    /** @type {RepairRequest[]} */
    const requests = [];
    /** @type {unknown[]} */
    const seen = [];
    /** @type {unknown[]} */
    const failures = [];
    const ledger = {...empty(), deliveredRanges: [{id, offset: 0, length: 9}, {id: unread, offset: 0, length: 5}]};
    ledger.records.set(id, record);
    ledger.records.set(unread, {...record, id: unread, ocrText: 'OTHER'}); // delivered, different target
    const key = 'a'.repeat(64), other = 'b'.repeat(64);
    const members = [{key, id}, {key: other, id: unread}];
    const proof = {id, quote: 'READ_ONLY'}, second = {id: unread, quote: 'OTHER'};
    const candidate = {title: 'First', evidence: [proof]}, keep = {title: 'Second', evidence: [second]};
    const good = {memories: [candidate, keep], coverage: [{key: 'T02', state: 'checked'}, {key: 'member_0', state: 'checked'}],
      attributionAssessments: [{target: 'T01', disposition: 'attribution_only'}]};
    const initial = {...good, memories: [{...candidate, evidence: [{id, quote: 'missing'}]}, keep]};
    const patch = {replacement: proof};
    const first = {
      replacement: patch, 'compatible full': good,
      'sibling rewrite': {...good, memories: [candidate, {...keep, title: 'Changed'}]},
      reorder: {...good, memories: [keep, candidate]},
      drop: {...good, memories: [candidate]},
      'new proof': {...good, memories: [{...candidate, evidence: [second]}, keep]},
      retarget: {...good, coverage: [good.coverage[0], {...good.coverage[1], key: 'T02'}]},
      'changed state': {...good, coverage: [{key: 'T02', state: 'incomplete', reason: 'Changed'}, good.coverage[1]]},
      'changed assessment': {...good, attributionAssessments: []},
      'bad patch': {replacement: second},
    }[variant];
    const f = fixture({input: {responseMode: 'memory-extraction', maxOutputRepairs: 2, structuredAnswer: {allowBare: true},
      taskContext: {turns: [], memoryWork: {members, contextMembers: [], authorizedMembers: members}},
      /** @param {TraceEvent} event */
      onTrace(event) { if (event.type === 'validation.failed') failures.push(event.payload); },
      /** @param {import('../dist/types.js').AgentAnswer} result */
      validateOutput(result) {
        const body = JSON.parse(result.answer);
        seen.push(body);
        if (body.memories[0].evidence[0].quote === 'missing') return {code: 'quote_not_found', feedback: 'Fix this span.',
          memoryRepair: {section: 'memories', index: 0, spanIndex: 0, feedback: 'Fix this span.'}};
      }},
      evidence: () => ledger, run: async () => outcome(JSON.stringify(initial)),
      repair: async (/** @type {RepairRequest} */ request) => { requests.push(request); return outcome(JSON.stringify(requests.length === 1 ? first : patch)); },
    });
    const result = await (await f.create()).execute();
    const expected = {...good, coverage: [{key: other, state: 'checked'}, {key, state: 'checked'}]};
    assert.deepEqual(JSON.parse(result.answer), expected);
    assert.deepEqual(seen.at(-1), expected, 'the whole merged object must reach domain validation');
    assert.deepEqual(result.citations.map(c => c.id), [id, unread]);
    const compatible = first === patch || first === good;
    assert.equal(requests.length, compatible ? 1 : 2);
    if (!compatible) {
      assert.equal(requests[1].previousCandidate, requests[0].previousCandidate);
      assert.deepEqual(failures.map(payload => {
        const p = requireValidationFields(payload);
        return [p.origin, p.repairAttempt, p.terminal];
      }), [['memory', 0, false], ['repair', 1, false]]);
    }
  });
}

for (const quote of ['READ', 'R', 'READ_MISSING']) test('memory repair never broadens a supplied anchor quote / ' + quote, async () => {
  const text = 'READ OR RETURN';
  const ledger = {...empty(), records: new Map([[id, {...record, ocrText: text}]]),
    deliveredRanges: [{id, offset: 0, length: text.length}],
    evidenceAnchors: [{anchor: 'S01', id, quote: text, offset: 0, length: text.length}]};
  let validations = 0;
  const f = fixture({input: {responseMode: 'memory-extraction', maxOutputRepairs: 0, structuredAnswer: {allowBare: true},
    validateOutput() { validations++; }}, evidence: () => ledger,
    run: async () => outcome(JSON.stringify({memories: [{evidence: [{anchor: 'S01', quote}]}]}))});
  const session = await f.create();
  if (quote === 'READ') {
    assert.deepEqual(JSON.parse((await session.execute()).answer).memories[0].evidence, [{id, offset: 0, quote}]);
    assert.equal(validations, 1);
  } else {
    await assert.rejects(session.execute(), {reason: 'host_validation'});
    assert.equal(validations, 0);
  }
  assert.ok(!f.calls.includes('repair'));
});

for (const crosses of [false, true]) test('repair review 2 / explicit offset inside a multi-speaker anchor / crosses ' + crosses, async () => {
  const text = 'Speaker A: left\nSpeaker B: right';
  const ledger = {...empty(), records: new Map([[id, {...record, ocrText: text}]]),
    deliveredRanges: [{id, offset: 0, length: text.length}],
    evidenceAnchors: [{anchor: 'S01', id, quote: text, offset: 0, length: text.length}]};
  const offset = text.indexOf(crosses ? 'left' : 'right');
  const value = {memories: [{evidence: [{anchor: 'S01', quote: 'right', offset}]}]};
  const f = fixture({input: {responseMode: 'memory-extraction', maxOutputRepairs: 0, structuredAnswer: {allowBare: true}, validateOutput() {}},
    evidence: () => ledger, run: async () => outcome(JSON.stringify(value))});
  const session = await f.create();
  if (crosses) await assert.rejects(session.execute(), {reason: 'host_validation'});
  else assert.deepEqual(JSON.parse((await session.execute()).answer).memories[0].evidence, [{id, offset, quote: 'right'}]);
  assert.ok(!f.calls.includes('repair'));
});
