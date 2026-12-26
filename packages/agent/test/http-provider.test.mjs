import test from 'node:test';
import assert from 'node:assert/strict';
import * as httpRuntime from '@mote/agent/runtime/http';
const {createHttpRuntimeProvider, HTTP_RUNTIME_ID, prepareHttpRun} = httpRuntime;
import {contextToolPayload} from '../dist/models/http-runner.js';
import {runtimeService} from '../dist/runtime/contracts.js';
import {createDirectBinding, createDirectLease, createDirectScope} from '../dist/runtime/direct-scope.js';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {writeMessagesResponse} from '../../../scripts/fixtures/messages-provider.ts';
import {resolveRunSelection} from '../dist/runtime/profile.js';
import {createHostOutputProvider} from '../dist/host/output.js';
import {hostOutputService} from '../dist/host/run-contracts.js';
import {assembleHostContext} from '../dist/host/run-session.js';
import {ActiveExecutionBudget} from '../dist/active-budget.js';
import {startBridge} from '../dist/bridge.js';
import {contextToolDefinitions, pinContextTools} from '../dist/tool-contributions.js';
import {taskTools} from '../dist/task-context.js';
import {parameterSchemaSpecToJsonSchema} from '../dist/tools/json-schema.js';
import {SYSTEM_PROMPT} from '../dist/instructions.js';
import {createAgent, AgentResponseError} from '@mote/agent';
import {ProviderFailure} from '@mote/shared';
import {ContextToolError} from '../dist/tool-errors.js';

const scope = {packageId: 'generated.runtime', installationId: 'generated-install', instanceId: 'generated-instance', activationId: 'generated-active', host: {kind: 'central', id: 'generated-host'}};
const profile = () => ({binding: {service: {id: 'mote.agent.runtime', apiVersion: '1'}, provider: {scope, contributionId: HTTP_RUNTIME_ID}, revision: 1}, runtimeId: HTTP_RUNTIME_ID, profileId: 'generated-profile', profileRevision: 1, assemblyFingerprint: 'b'.repeat(64), taskKind: 'query', configuration: {assembly: {packages: [], hooks: []}, allowedHostCapabilities: ['tools', 'images'], launch: {}}});

test('official HTTP provider exposes capabilities, quiesces admissions and closes cleanly', async () => {
  const provider = createHttpRuntimeProvider();
  assert.ok(provider.capabilities.modelTransports.includes('deepseek'));
  assert.equal(provider.capabilities.replacement, 'restart');
  provider.quiesce();
  await assert.rejects(provider.prepare({}, {}, {}), error => error.details?.code === 'runtime_unavailable');
  await provider.close();
  await assert.rejects(provider.prepare({}, {}, {}), error => error.details?.code === 'runtime_unavailable');
});

test('an unconfigured HTTP model fails cleanly before running', async t => {
  const provider = createHttpRuntimeProvider(); t.after(() => provider.close());
  const model = {value: {model: 'generated-model', apiKey: ''}, assertCurrent() {}};
  await assert.rejects(provider.prepare(profile(), model, {assertCurrent() {}, systemPrompt: 'Generated Host policy'}), {name: 'AgentNotConfiguredError'});
});

test('public initialization keeps caller cancellation when close also stops its internal scope', async () => {
  const reader = {search: async () => [], timeline: async () => ({items: [], nextCursor: null}), evidence: async () => [], activity: async () => ({}), devices: async () => []};
  const agent = createAgent({reader, protocol: 'deepseek', model: 'generated', apiKey: 'generated-key', baseUrl: 'http://127.0.0.1:9'});
  const controller = new AbortController(), reason = new DOMException('Generated caller cancellation', 'AbortError');
  const query = agent.query({question: 'Generated cancelled setup', signal: controller.signal}); controller.abort(reason);
  const closing = agent.close();
  await assert.rejects(query, error => error === reason); await closing;
});

test('public close at the Host assembly boundary does not expose an internal lease error', async () => {
  const reader = {search: async () => [], timeline: async () => ({items: [], nextCursor: null}), evidence: async () => [], activity: async () => ({}), devices: async () => []};
  const agent = createAgent({reader, protocol: 'deepseek', model: 'generated', apiKey: 'generated-key', baseUrl: 'http://127.0.0.1:9'});
  let closing;
  const query = agent.query({question: 'Generated shutdown at Host assembly', onTrace(event) { if (event.type === 'instructions.assembled') closing = agent.close(); }});
  await assert.rejects(query, /Agent is closed/); assert.ok(closing); await closing;
});

test('Host image payload keeps private preparation tokens and pixels out of model text', () => {
  const payload = contextToolPayload({id: 'generated-image', image: {mimeType: 'image/png', data: 'generated-base64'}, imageDelivery: 'private-preparation-token', imageView: {delivery: 'pending'}, imageBudget: {remaining: 1}});
  assert.deepEqual(payload.images, [{mimeType: 'image/png', data: 'generated-base64'}]);
  assert.deepEqual(JSON.parse(payload.text), {id: 'generated-image', imageView: {delivery: 'prepared'}, imageBudget: {remaining: 1}});
  assert.doesNotMatch(payload.text, /generated-base64|private-preparation-token|imageDelivery/);
  assert.throws(() => contextToolPayload({image: {mimeType: 'image/png', data: 'generated-base64'}}), {reason: 'tools_unverified'});
});

async function selectedJourney(t, options = {}) {
  const requests = [], events = [];
  const record = {id: '22222222-2222-4222-8222-222222222222', capturedAt: '2026-11-01T10:00:00.000Z', appName: 'Generated notes', ocrText: 'The generated observatory review finished on Sunday.'};
  let reads = 0, validations = 0;
  const reader = {search: async () => { reads++; return [record]; }, timeline: async () => ({items: [record], nextCursor: null}), evidence: async () => { reads++; return [record]; }, activity: async () => ({captures: 0}), devices: async () => []};
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part; requests.push(JSON.parse(raw));
    await options.beforeResponse?.(requests.length);
    writeMessagesResponse(res, {stage: requests.length - 1, model: 'generated', ...(requests.length === 1 ? {tool: {name: 'search_context', args: {query: 'generated observatory'}}} : {}), text: JSON.stringify({answer: `The generated observatory review finished on Sunday. [${record.id}]`, citationIds: [record.id]}), reasoning: true});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const model = {model: 'generated', protocol: 'deepseek', apiKey: 'generated-key', baseUrl: `http://127.0.0.1:${server.address().port}`, maxTokens: 1024, requestTimeoutMs: 10000};
  const hostIdentity = {kind: 'central', id: randomUUID()}, runtimeIdentity = {...scope, host: hostIdentity, activationId: randomUUID()}, foundationIdentity = {...runtimeIdentity, packageId: 'generated.foundation', activationId: randomUUID()};
  const provider = createHttpRuntimeProvider(); t.after(() => provider.close());
  const runtimeBinding = createDirectBinding(runtimeService, runtimeIdentity);
  const modelContract = {id: 'generated.model', apiVersion: '1'};
  const modelBinding = createDirectBinding(modelContract, foundationIdentity);
  const outputBinding = createDirectBinding(hostOutputService, foundationIdentity);
  const runtime = createDirectLease(provider, runtimeBinding), modelLease = createDirectLease(model, modelBinding), output = createDirectLease(createHostOutputProvider(), outputBinding);
  const selection = resolveRunSelection({revision: 1, profile: {id: 'generated-http', name: 'Generated HTTP', revision: 1, runtimeProviderId: HTTP_RUNTIME_ID, providerRef: {service: runtimeService, revision: runtimeBinding.revision, provider: {instance: {packageId: runtimeIdentity.packageId, installationId: runtimeIdentity.installationId, instanceId: runtimeIdentity.instanceId}, contributionId: runtimeBinding.provider.contributionId}}, assembly: {packages: [], hooks: []}, allowedHostCapabilities: ['tools', 'images', 'hostDelegation']}, providers: [{id: HTTP_RUNTIME_ID, binding: runtimeBinding, capabilities: runtime.value.capabilities, availability: {state: 'active'}}], installedModules: [], model: {profile: {id: 'generated-model', name: 'Generated model', settings: {...model, provider: 'custom', reasoningEffort: 'off', headers: {}, extraBody: {}, allowUnauthenticatedLocal: true, agentTimeoutMs: null, modelRequestTimeoutMs: 10000}}, profileRevision: 1, modelRevision: 1, connectionFingerprint: 'd'.repeat(64), capabilities: {tools: true, images: false}}, requirements: {taskKind: 'query', capabilities: ['tools']}});
  const input = pinContextTools({question: 'Summarize the generated observatory review', skill: 'memory-extraction', ...(options.signal ? {signal: options.signal} : {}), validateOutput(answer) { validations++; assert.equal(answer.citations[0].id, record.id); }}, reader);
  const bridge = await startBridge(reader, input); let bridgeClosing;
  const closeBridge = () => bridgeClosing ??= bridge.close(); t.after(closeBridge);
  const definitions = contextToolDefinitions(input).filter(([name]) => taskTools(input).includes(name)).map(([name, description, fields]) => ({name, description, inputSchema: {...parameterSchemaSpecToJsonSchema(fields), additionalProperties: false}, version: '1', fingerprint: input.contextCapabilitySnapshot.find(tool => tool.name === name)?.fingerprint ?? 'e'.repeat(64)}));
  const context = assembleHostContext(input, bridge.seedEvidence, 1024);
  const runScope = createDirectScope({...foundationIdentity, activationId: randomUUID()}); t.after(() => runScope.close());
  const assembly = {systemPrompt: context.system, prompt: context.prompt, contextUsage: {...context.metrics, toolResults: 0}, maxTokens: 1024, evidence: () => bridge,
    async readTool(call, signal) {
      const staged = await bridge.prepareDelivery(call.name, call.arguments, signal);
      try { return {payload: contextToolPayload(staged.value), confirm: staged.confirm, discard: staged.discard}; }
      catch (error) { staged.discard(); throw error; }
    }, close: closeBridge, observe: event => events.push(event)};
  return {requests, record, context, bridge, input, events, model, selection, runtime, modelLease, output, runScope, assembly, get reads() { return reads; }, get validations() { return validations; },
    prepare: () => prepareHttpRun(selection, {runId: randomUUID(), scope: runScope, input, runtime, model: {...modelLease, selection: selection.modelSelection}, output, tools: {definitions, bindings: [], assertCurrent() {}}, commitFence: {assertCurrent() {}}, budget: {activeTimeoutMs: 15000}, activeBudget: new ActiveExecutionBudget(15000)}, assembly),
  };
}

test('in-process HTTP journey delivers original evidence and validates only in Host', {timeout: 15000}, async t => {
  const f = await selectedJourney(t), session = await f.prepare();
  assert.notEqual(f.context.system, SYSTEM_PROMPT);
  const result = await session.execute();
  assert.equal(f.reads, 1); assert.equal(f.validations, 1); assert.equal(result.citations[0].id, f.record.id); assert.equal(result.trace.length, 1);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests[1].messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result' && JSON.stringify(block).includes(f.record.ocrText))));
  const system = f.requests[0].system;
  assert.ok((typeof system === 'string' ? system : system.map(block => block.text).join('\n')).includes(f.context.system));
  assert.equal(f.events.filter(({event}) => event.type === 'tools.ready').length, 1);
  assert.equal(f.events.at(-1).event.terminal.kind, 'completed');
});

test('in-process HTTP cancellation releases the Host barrier before a late model response', {timeout: 15000}, async t => {
  const controller = new AbortController(), reason = new DOMException('Generated HTTP cancellation', 'AbortError');
  let requestSeen, releaseResponse;
  const seen = new Promise(resolve => { requestSeen = resolve; }), held = new Promise(resolve => { releaseResponse = resolve; });
  const f = await selectedJourney(t, {signal: controller.signal, async beforeResponse(count) {
    if (count === 1) { requestSeen(); await held; }
  }});
  const session = await f.prepare(), execution = session.execute().then(() => undefined, error => error);
  try {
    await seen;
    controller.abort(reason);
    const rejected = await execution;
    assert.equal(rejected, reason);
    const late = {id: 'generated-late-attempt', index: 0};
    assert.throws(() => session.port.emit({type: 'usage', usage: {requests: 1, reportedRequests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15}}, late));
    assert.throws(() => session.port.emit({type: 'progress', progress: {stage: 'model'}}, late));
    await assert.rejects(session.port.tools.deliver(late, {callId: 'generated-late', name: 'search_context', arguments: {query: 'generated late'}}, async () => { throw Error('Late tool delivery must not send'); }));
    releaseResponse();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.validations, 0, 'the cancelled run committed no product answer');
    assert.equal(f.events.filter(({event}) => event.type === 'attempt.terminal').length, 0, 'no late runtime terminal was observed');
    assert.deepEqual(f.events.at(-1).event.terminal, {kind: 'cancelled', cause: 'cancelled'});
  } finally {
    releaseResponse();
    try { await session.close(); }
    catch (error) { if (error !== reason) throw error; }
  }
});

async function publicFixture(t, options = {}) {
  const record = {id: '66666666-6666-4666-8666-666666666666', capturedAt: '2026-11-01T00:00:00Z', appName: 'Generated source', ocrText: 'Generated authorized original text.'};
  const requests = []; let imageReads = 0, validations = 0;
  const reader = {search: async () => [record], timeline: async () => ({items: [record], nextCursor: null}), evidence: async () => [record], activity: async () => ({}), devices: async () => [], readImage: async () => { imageReads++; throw new ContextToolError('image_disclosure_disabled', 'Generated image policy is off.', 'stop'); }};
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk; requests.push(JSON.parse(body));
    const step = requests.length - 1, tool = step === 0 ? {name: 'search_context', args: {query: 'generated'}} : step === 1 ? {name: 'evidence', args: {ids: [record.id]}} : step === 2 ? {name: 'read_image', args: {id: record.id}} : undefined;
    writeMessagesResponse(res, {stage: step, model: 'generated', tool, text: JSON.stringify({answer: `Generated supported text [${record.id}]`, citationIds: [record.id]}), reasoning: true});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agent = createAgent({reader, protocol: 'deepseek', model: 'generated', apiKey: 'generated-key', baseUrl: `http://127.0.0.1:${server.address().port}`, agentTimeoutMs: 10000, ...options});
  t.after(async () => { try { await agent.close(); } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });
  return {agent, requests, get imageReads() { return imageReads; }, get validations() { return validations; }, input: {question: 'Generated image policy regression', validateOutput() { validations++; }}};
}

test('public createAgent preserves an image policy stop instead of accepting later text', {timeout: 15000}, async t => {
  const f = await publicFixture(t);
  await assert.rejects(f.agent.query(f.input), error => error instanceof AgentResponseError && error.reason === 'image_disclosure_disabled');
  assert.equal(f.imageReads, 1); assert.equal(f.validations, 0); assert.equal(f.requests.length, 3, 'the stopped run must not make another outbound model request');
});

test('public admission and outbound authorization retain exact provider recovery facts', {timeout: 15000}, async t => {
  for (const boundary of ['admission', 'authorization']) {
    const details = boundary === 'admission' ? {category: 'transient', code: 'rate_limited', retryAfterMs: 23000, executionStarted: false, admissionWaiting: true} : {category: 'blocked', code: 'context_evidence_restricted', executionStarted: false};
    const failure = new ProviderFailure(details);
    const f = await publicFixture(t, boundary === 'admission' ? {runModel: async () => { throw failure; }} : {authorizeModelRequest: async () => { throw failure; }});
    await assert.rejects(f.agent.query(f.input), error => { assert.ok(error instanceof ProviderFailure); assert.deepEqual(error.details, details); return true; });
    assert.equal(f.requests.length, 0); assert.equal(f.validations, 0); await f.agent.close();
  }
});

test('retired mote.runtime.dsh profile ID is rejected and no legacy alias exports remain', async t => {
  assert.equal('LEGACY_DSH_RUNTIME_ID' in httpRuntime, false);
  assert.equal('isHttpRuntimeId' in httpRuntime, false);
  const hostIdentity = {kind: 'central', id: randomUUID()}, runtimeIdentity = {...scope, host: hostIdentity, activationId: randomUUID()};
  const provider = createHttpRuntimeProvider(); t.after(() => provider.close());
  const runtimeBinding = createDirectBinding(runtimeService, runtimeIdentity);
  assert.throws(() => resolveRunSelection({
    revision: 1,
    profile: {id: 'retired-profile', name: 'Retired DSH', revision: 1, runtimeProviderId: 'mote.runtime.dsh', providerRef: {service: runtimeService, revision: runtimeBinding.revision, provider: {instance: {packageId: runtimeIdentity.packageId, installationId: runtimeIdentity.installationId, instanceId: runtimeIdentity.instanceId}, contributionId: runtimeBinding.provider.contributionId}}, assembly: {packages: [], hooks: []}, allowedHostCapabilities: ['tools']},
    providers: [{id: HTTP_RUNTIME_ID, binding: runtimeBinding, capabilities: provider.capabilities, availability: {state: 'active'}}],
    installedModules: [],
    model: {profile: {id: 'generated-model', name: 'Generated model', settings: {model: 'generated', protocol: 'deepseek', apiKey: 'generated-key', baseUrl: 'http://127.0.0.1:9', maxTokens: 1024, provider: 'custom', reasoningEffort: 'off', headers: {}, extraBody: {}, allowUnauthenticatedLocal: true, agentTimeoutMs: null, modelRequestTimeoutMs: 10000}}, profileRevision: 1, modelRevision: 1, connectionFingerprint: 'd'.repeat(64), capabilities: {tools: true, images: false}},
    requirements: {taskKind: 'query', capabilities: ['tools']},
  }), error => error?.code === 'runtime_provider_missing');
  const dshSelection = resolveRunSelection({
    revision: 1,
    profile: {id: 'retired-profile', name: 'Retired DSH', revision: 1, runtimeProviderId: 'mote.runtime.dsh', providerRef: {service: runtimeService, revision: runtimeBinding.revision, provider: {instance: {packageId: runtimeIdentity.packageId, installationId: runtimeIdentity.installationId, instanceId: runtimeIdentity.instanceId}, contributionId: runtimeBinding.provider.contributionId}}, assembly: {packages: [], hooks: []}, allowedHostCapabilities: ['tools']},
    providers: [{id: 'mote.runtime.dsh', binding: runtimeBinding, capabilities: provider.capabilities, availability: {state: 'active'}}],
    installedModules: [],
    model: {profile: {id: 'generated-model', name: 'Generated model', settings: {model: 'generated', protocol: 'deepseek', apiKey: 'generated-key', baseUrl: 'http://127.0.0.1:9', maxTokens: 1024, provider: 'custom', reasoningEffort: 'off', headers: {}, extraBody: {}, allowUnauthenticatedLocal: true, agentTimeoutMs: null, modelRequestTimeoutMs: 10000}}, profileRevision: 1, modelRevision: 1, connectionFingerprint: 'd'.repeat(64), capabilities: {tools: true, images: false}},
    requirements: {taskKind: 'query', capabilities: ['tools']},
  });
  assert.throws(() => prepareHttpRun(dshSelection, {runId: randomUUID(), model: {selection: dshSelection.modelSelection}}, {}), error => error?.code === 'http_profile_invalid');
});
