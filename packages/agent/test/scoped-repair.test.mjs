import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgent, validateCliRuntimeDriver} from '../dist/index.js';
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

test('background extraction with complete inline seeds omits skill/evidence tools and skips CLI MCP bridge completely', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-zero-mcp-cli-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const scriptPath = join(dir, 'fake-cli.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node
const mcpConfigPath = process.argv[2] ?? '';
if (mcpConfigPath) {
  console.error('Expected zero MCP bridge when all seeds are delivered inline');
  process.exit(14);
}
for await (const _ of process.stdin) {}
console.log(JSON.stringify({type: 'text', text: JSON.stringify({summary: 'Zero-MCP extraction', evidence: [{anchor: 'S01'}], events: [{statement: 'PR ready', evidence: [{anchor: 'S02'}]}]})}));
`, {mode: 0o755});
  chmodSync(scriptPath, 0o755);

  let seenMcp;
  const driver = validateCliRuntimeDriver({
    apiVersion: 1,
    id: 'test.zeromcp.cli',
    name: 'Zero-MCP Fake CLI',
    description: 'Generated CLI driver proving zero-tool runs skip ephemeral MCP.',
    defaultModel: 'efficient',
    capabilities: {tools: true, images: false, importWorkspace: false, resumeRepair: false},
    async probe() { return {ok: true, loggedIn: true, version: '1.0.0'}; },
    buildInvocation(req) {
      seenMcp = req.mcp;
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
    pluginInstanceId: 'inst-zero-mcp-1',
    model: 'efficient',
    cliRuntime: {instanceId: 'inst-zero-mcp-1', packageId: 'test.zeromcp.cli', driver, configuration: {}},
    agentTimeoutMs: 15_000,
  });
  try {
    let observedTools;
    const result = await agent.query({
      executionLane: 'background',
      question: 'Extract structured conversation',
      responseMode: 'memory-extraction',
      evidenceAnchors: true,
      structuredAnswer: {allowBare: true, instructions: 'Return bare JSON.'},
      evidenceIds: [id1, id2],
      evidenceRanges: [{id: id1, offset: 0, length: rec1.ocrText.length}, {id: id2, offset: 0, length: rec2.ocrText.length}],
      onTrace(event) {
        if (event.type === 'instructions.assembled') observedTools = event.payload.tools;
      },
      validateOutput(answer) {
        const parsed = JSON.parse(answer.answer);
        if (!parsed.summary || parsed.events?.[0]?.evidence?.[0]?.quote !== rec2.ocrText) {
          return {code: 'invalid', feedback: 'Missing expected event quote'};
        }
      },
    });
    assert.equal(seenMcp, undefined, 'no ephemeral MCP bridge should start when definitions.length === 0');
    assert.deepEqual(observedTools, [], 'background extraction with complete inline seeds exposes zero tools');
    const final = JSON.parse(result.answer);
    assert.equal(final.summary, 'Zero-MCP extraction');
    assert.deepEqual(final.evidence, [{id: id1, offset: 0, quote: rec1.ocrText}]);
    assert.deepEqual(result.citations.map(c => c.id).sort(), [id1, id2]);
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
