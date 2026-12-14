import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  createAgent,
  createVirtualDraftBuffer,
  isDraftCompleteSignal,
  validateCliRuntimeDriver,
} from '../dist/index.js';
import {startBridge} from '../dist/bridge.js';
import {createHostRunSession} from '../dist/host/run-session.js';
import {createHostOutputProvider} from '../dist/host/output.js';
import {applyMemoryRepair, prepareMemoryRepair} from '../dist/host/memory-output-edits.js';
import {ActiveExecutionBudget} from '../dist/active-budget.js';

const id1 = '11111111-1111-4111-8111-111111111111';
const id2 = '22222222-2222-4222-8222-222222222222';
const rec1 = {id: id1, capturedAt: '2026-12-10T10:00:00Z', appName: 'Generated', ocrText: 'Owner requests concise written decisions.'};
const rec2 = {id: id2, capturedAt: '2026-12-10T10:05:00Z', appName: 'Generated', ocrText: 'PR #123 is ready; device validation remains pending.'};
const reader = {
  search: async () => [rec1, rec2],
  timeline: async () => ({items: [rec1, rec2], nextCursor: null, totalCount: 2}),
  evidence: async ({ids}) => [rec1, rec2].filter(r => ids.includes(r.id)),
  activity: async () => ({}),
  devices: async () => [],
};

test('VirtualDraftBuffer stages section operations transactionally and enforces bounds and key safety', () => {
  const buf = createVirtualDraftBuffer();
  assert.equal(buf.hasContent(), false);

  // Uncommitted stage never mutates state.
  const uncommitted = buf.stage({section: 'summary', operation: 'set', valueJson: '"Uncommitted"'});
  assert.equal(uncommitted.payload.ok, true);
  assert.equal(buf.hasContent(), false);

  // Commit set, append, replace_at, remove_at, merge.
  const s1 = buf.stage({section: 'summary', operation: 'set', valueJson: 'Plain summary string'});
  assert.equal(s1.payload.ok, true);
  s1.commit();
  const s2 = buf.stage({section: 'events', operation: 'append', valueJson: '{"statement":"e0"}'});
  s2.commit();
  const s3 = buf.stage({section: 'events', operation: 'append', valueJson: '{"statement":"e1"}'});
  s3.commit();
  const s4 = buf.stage({section: 'events', operation: 'replace_at', index: 1, valueJson: '{"statement":"e1-fixed"}'});
  s4.commit();
  const s5 = buf.stage({section: 'events', operation: 'remove_at', index: 0});
  s5.commit();
  const s6 = buf.stage({operation: 'merge', valueJson: '{"actionCues":[]}'});
  s6.commit();
  assert.deepEqual(JSON.parse(buf.serialize()), {summary: 'Plain summary string', events: [{statement: 'e1-fixed'}], actionCues: []});

  // Rejects forbidden keys, out-of-range indices, and oversized payloads.
  assert.equal(buf.stage({section: '__proto__', operation: 'set', valueJson: '{}'}).payload.ok, false);
  assert.equal(buf.stage({section: 'events', operation: 'remove_at', index: 5}).payload.ok, false);
  assert.equal(buf.stage({section: 'summary', operation: 'set', valueJson: JSON.stringify('x'.repeat(140_000))}).payload.ok, false);

  // Completion signal detector.
  assert.equal(isDraftCompleteSignal('{"draftComplete":true}'), true);
  assert.equal(isDraftCompleteSignal('{"answer":{"draftComplete":true},"citationIds":[]}'), true);
  assert.equal(isDraftCompleteSignal('{"summary":"not a signal"}'), false);
});

test('CLI runtime stages sections via ephemeral MCP draft_write/draft_validate, fixes a rejected item, and finalizes with draftComplete', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-vdraft-cli-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const scriptPath = join(dir, 'fake-cli.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';

const mcpConfigPath = process.argv[2];
for await (const _ of process.stdin) {}
const cfg = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
const server = cfg.mcpServers.mote;
const relay = spawn(server.command, server.args, {env: {...process.env, ...server.env}, stdio: 'pipe'});
const rl = createInterface({input: relay.stdout});
const pending = new Map();
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
let nextId = 1;
const rpc = (method, params) => new Promise(resolve => {
  const id = nextId++;
  pending.set(id, resolve);
  relay.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\\n');
});

await rpc('initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'fake-cli', version: '1'}});
relay.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized', params: {}}) + '\\n');
const listed = await rpc('tools/list', {});
const toolNames = listed.result.tools.map(t => t.name);
if (!toolNames.includes('draft_write') || !toolNames.includes('draft_validate')) process.exit(11);

// 1. Stage sections with one intentionally invalid item.
await rpc('tools/call', {name: 'draft_write', arguments: {section: 'summary', operation: 'set', valueJson: '"Compact virtual draft summary"'}});
await rpc('tools/call', {name: 'draft_write', arguments: {section: 'evidence', operation: 'set', valueJson: '[{"ref":"S01"}]'}});
await rpc('tools/call', {name: 'draft_write', arguments: {section: 'events', operation: 'append', valueJson: '{"statement":"Bad item","evidence":[{"ref":"S99"}]}'}});

// 2. Validate inside tool loop -> should fail cleanly on unknown anchor S99.
const badCheck = await rpc('tools/call', {name: 'draft_validate', arguments: {}});
const badPayload = JSON.parse(badCheck.result.content[0].text);
if (badPayload.ok !== false || !String(badPayload.feedback).includes('S99')) process.exit(12);

// 3. Patch only events[0] with valid anchor S02 and re-validate -> ready=true.
await rpc('tools/call', {name: 'draft_write', arguments: {section: 'events', operation: 'replace_at', index: 0, valueJson: '{"statement":"PR ready","evidence":[{"ref":"S02"}]}'}});
const goodCheck = await rpc('tools/call', {name: 'draft_validate', arguments: {}});
const goodPayload = JSON.parse(goodCheck.result.content[0].text);
if (goodPayload.ok !== true || goodPayload.ready !== true) process.exit(13);

relay.stdin.end();
await new Promise(resolve => relay.once('close', resolve));
console.log(JSON.stringify({type: 'text', text: JSON.stringify({draftComplete: true})}));
`, {mode: 0o755});
  chmodSync(scriptPath, 0o755);

  const driver = validateCliRuntimeDriver({
    apiVersion: 1,
    id: 'test.vdraft.cli',
    name: 'Virtual Draft Fake CLI',
    description: 'Generated CLI driver for virtual draft staging test.',
    defaultModel: 'efficient',
    capabilities: {tools: true, images: false, importWorkspace: false, resumeRepair: false},
    async probe() { return {ok: true, loggedIn: true, version: '1.0.0'}; },
    buildInvocation(req) {
      return {command: process.execPath, args: [scriptPath, req.mcp?.configPath ?? ''], cwd: req.cwd, stdin: req.prompt};
    },
    parseStdoutLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return undefined;
      const obj = JSON.parse(trimmed);
      if (obj.type === 'text') return {type: 'text', text: obj.text, mode: 'replace'};
      return undefined;
    },
  });

  const agent = createAgent({
    reader,
    provider: 'cli-plugin',
    protocol: 'cli-plugin',
    pluginInstanceId: 'inst-vdraft-1',
    model: 'efficient',
    cliRuntime: {
      instanceId: 'inst-vdraft-1',
      packageId: 'test.vdraft.cli',
      driver,
      configuration: {},
    },
    agentTimeoutMs: 20_000,
  });
  try {
    let validationPasses = 0;
    const result = await agent.query({
      question: 'Extract structured conversation using virtual draft',
      responseMode: 'memory-extraction',
      evidenceAnchors: true,
      virtualDraft: true,
      structuredAnswer: {allowBare: true, instructions: 'Return bare JSON or stage via draft_write + draft_validate.'},
      evidenceIds: [id1, id2],
      evidenceRanges: [{id: id1, offset: 0, length: rec1.ocrText.length}, {id: id2, offset: 0, length: rec2.ocrText.length}],
      validateOutput(answer) {
        validationPasses++;
        const parsed = JSON.parse(answer.answer);
        if (!parsed.summary || !Array.isArray(parsed.events) || parsed.events[0]?.evidence?.[0]?.quote !== rec2.ocrText) {
          return {code: 'invalid_event', feedback: 'events[0] must quote rec2'};
        }
      },
    });
    const final = JSON.parse(result.answer);
    assert.equal(final.summary, 'Compact virtual draft summary');
    assert.deepEqual(final.evidence, [{id: id1, offset: 0, quote: rec1.ocrText}]);
    assert.deepEqual(final.events[0].evidence, [{id: id2, offset: 0, quote: rec2.ocrText}]);
    assert.deepEqual(result.citations.map(c => c.id).sort(), [id1, id2]);
    assert.ok(validationPasses >= 2, 'draft_validate and final Host evaluation both ran the real validator');
  } finally {
    await agent.close();
  }
});

test('conversation_claims scoped repair patches and drops only host-selected paths and expands anchors', async () => {
  const original = {
    summary: 'Summary',
    evidence: [{id: id1, offset: 0, quote: 'bad'}, {id: id1, offset: 0, quote: rec1.ocrText}],
    workRecords: [{
      title: 'Work',
      requirements: [], constraints: [], decisions: [],
      results: [{statement: 'Result 0', actor: 'assistant', status: 'confirmed_outcome', basis: 'assistant_reported', uncertainty: '', evidence: [{id: id2, offset: 0, quote: rec2.ocrText}]}],
      validation: [], openItems: [], artifactRefs: [],
    }],
    events: [{statement: 'Bad event', actor: 'user', status: 'decision', basis: 'direct_expression', uncertainty: '', evidence: [{id: id1, offset: 0, quote: rec1.ocrText}]}],
    memoryCandidates: [],
    actionCues: [],
  };
  const scope = {
    section: 'conversation_claims',
    targets: ['evidence[0]', 'workRecords[0].results[0]', 'events[0]'],
    feedback: 'Fix listed paths',
  };
  const base = prepareMemoryRepair(JSON.stringify(original), scope, true);
  assert.ok(base);

  // Unauthorized path is ignored (returns raw text so diagnoseMemoryRepairPatch catches it).
  const unauthorized = JSON.stringify({patches: [{path: 'workRecords[0].decisions[0]', drop: true}]});
  assert.equal(applyMemoryRepair(unauthorized, base, undefined, true), unauthorized);

  // End-to-end through HostRunSession with real bridge + anchor expansion on evidence[0] patch.
  const input = {
    question: 'Conversation scoped patch',
    responseMode: 'memory-extraction',
    evidenceAnchors: true,
    structuredAnswer: {allowBare: true, instructions: 'Return bare JSON.'},
    evidenceIds: [id1, id2],
    evidenceRanges: [{id: id1, offset: 0, length: rec1.ocrText.length}, {id: id2, offset: 0, length: rec2.ocrText.length}],
    validateOutput(answer) {
      const val = JSON.parse(answer.answer);
      if (val.evidence[0].quote === 'bad' || val.workRecords[0].results[0].status === 'confirmed_outcome') {
        return {code: 'conversation_products', feedback: 'Fix evidence[0], results[0], events[0]', memoryRepair: scope};
      }
    },
  };
  const bridge = await startBridge(reader, input);
  try {
    const ctrl = new AbortController();
    const scopeIdentity = {packageId: 'g', installationId: 'i', instanceId: 'n', host: {kind: 'central', id: 'f'}, activationId: 'a'};
    const binding = service => ({service: {id: service, apiVersion: '1'}, provider: {scope: scopeIdentity, contributionId: service}, revision: 1});
    const lease = (service, value) => ({binding: binding(service), value, signal: ctrl.signal, assertCurrent() {}, release: () => Promise.resolve()});
    const tools = [{name: 'evidence', version: '1', fingerprint: 'a'.repeat(64), description: 'evidence', inputSchema: {type: 'object'}}];
    const modelSelection = {modelId: 'g', modelRevision: 1, profileId: 'p', profileRevision: 1, transport: 'fixture'};
    let sawRepairPrompt;
    const runtime = lease('mote.agent.runtime', {
      capabilities: {},
      async prepare(_p, _m, host) {
        host.emit({type: 'tools.ready', tools}, null);
        return {
          run: req => host.runModel(req.attempt, async () => ({terminal: {kind: 'completed'}, candidate: {text: JSON.stringify(original)}})),
          repair: req => host.runModel(req.attempt, async () => {
            sawRepairPrompt = JSON.parse(req.prompt);
            return {
              terminal: {kind: 'completed'},
              candidate: {text: JSON.stringify({
                patches: [
                  {path: 'evidence[0]', value: {ref: 'S02'}},
                  {path: 'workRecords[0].results[0]', value: {...original.workRecords[0].results[0], status: 'reported_outcome'}},
                  {path: 'events[0]', drop: true},
                ],
              })},
            };
          }),
          cancel: async () => {},
          close: async () => {},
        };
      },
    });
    const session = await createHostRunSession({
      scope: {identity: scopeIdentity, signal: ctrl.signal, assertCurrent() {}, defer() {}},
      identity: {runId: 'generated-run', runtime: {id: 'fixture', revision: 1, profileId: 'p', profileRevision: 1, assemblyFingerprint: 'a'.repeat(64)}, model: modelSelection},
      input,
      profile: {binding: runtime.binding, runtimeId: 'fixture', profileId: 'p', profileRevision: 1, assemblyFingerprint: 'a'.repeat(64), taskKind: 'query', configuration: {}},
      runtime,
      model: {...lease('generated.model', {}), selection: modelSelection},
      output: lease('mote.agent.host-output', createHostOutputProvider()),
      tools: {definitions: tools, bindings: [], assertCurrent() {}},
      budget: {activeTimeoutMs: null},
      activeBudget: new ActiveExecutionBudget(null),
      commitFence: {assertCurrent() {}},
    }, {
      systemPrompt: 'sys', prompt: 'prompt',
      contextUsage: {unit: 'utf16_characters', system: 0, tools: 0, question: 0, conversation: 0, task: 0, evidence: 0, prompt: 0, outputTokenReserve: 100, toolResults: 0},
      evidence: () => bridge,
      async readTool() { return {payload: {text: ''}, confirm() {}, discard() {}}; },
      async close() {},
    });
    const res = await session.execute();
    assert.deepEqual(sawRepairPrompt.location.targets, scope.targets);
    const out = JSON.parse(res.answer);
    assert.deepEqual(out.evidence[0], {id: id2, offset: 0, quote: rec2.ocrText});
    assert.equal(out.workRecords[0].results[0].status, 'reported_outcome');
    assert.deepEqual(out.events, []);
  } finally {
    await bridge.close();
  }
});
