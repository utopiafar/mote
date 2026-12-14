import test from 'node:test';
import assert from 'node:assert/strict';
import {parseAnswer, readAnswerEnvelope} from '../dist/answer-parser.js';
import {createHostRunSession} from '../dist/host/run-session.js';
import {createHostOutputProvider} from '../dist/host/output.js';
import {ActiveExecutionBudget} from '../dist/active-budget.js';
import {AgentResponseError} from '../dist/types.js';

const id1 = '11111111-1111-4111-8111-111111111111';
const id2 = '22222222-2222-4222-8222-222222222222';
const unretrieved = '33333333-3333-4333-8333-333333333333';

const rec1 = {id: id1, capturedAt: '2026-11-01T00:00:00Z', appName: 'Generated', ocrText: 'Alpha original text'};
const rec2 = {id: id2, capturedAt: '2026-11-01T00:05:00Z', appName: 'Generated', ocrText: 'Beta original text'};

test('readAnswerEnvelope handles trailing commas and single embedded JSON objects losslessly without accepting truncated or ambiguous input', () => {
  // Trailing commas outside strings are stripped while commas inside strings stay untouched.
  const trailing = '{"answer":"keep, } and ,] inside string","citationIds":[],}';
  assert.deepEqual(readAnswerEnvelope(trailing), {answer: 'keep, } and ,] inside string', citationIds: []});

  // Prose around a single fenced JSON block.
  const fenced = 'Here is the extracted result:\n```json\n{"summary":"ok","evidence":[{"id":"' + id1 + '","quote":"Alpha",}],}\n```\nDone.';
  assert.deepEqual(readAnswerEnvelope(fenced), {summary: 'ok', evidence: [{id: id1, quote: 'Alpha'}]});

  // Prose around a single balanced top-level JSON object (no fence).
  const proseWrapped = 'Result below:\n{"summary":"ok","items":[1,2,]}\nThank you.';
  assert.deepEqual(readAnswerEnvelope(proseWrapped), {summary: 'ok', items: [1, 2]});

  // Truncated JSON and multiple valid JSON objects remain rejected with invalid_json.
  for (const invalid of ['{', '{"summary":"truncated"', '{"a":1} {"b":2}', '```json\n{"a":1}\n```\n```json\n{"b":2}\n```']) {
    assert.throws(() => readAnswerEnvelope(invalid), error => error instanceof AgentResponseError && error.reason === 'invalid_json');
  }
});

test('parseAnswer derives verified citations from Host ledger for bare structured JSON without citing unretrieved UUIDs', () => {
  const records = new Map([[id1, rec1], [id2, rec2]]);
  const bare = JSON.stringify({
    summary: 'Generated summary',
    evidence: [{id: id1, quote: 'Alpha original text'}, {id: unretrieved, quote: 'Unknown'}],
  });
  const parsed = parseAnswer(bare, records, {allowBareStructuredAnswer: true, allowObjectStructuredAnswer: true});
  assert.equal(parsed.answer, bare);
  assert.deepEqual(parsed.citations.map(c => c.id), [id1], 'only records present in the Host ledger become citations');

  // Unwrapped object answer without citationIds in allowBare mode works identically.
  const unwrapped = JSON.stringify({answer: {summary: 'Wrapped without citationIds', evidence: [{id: id2, quote: 'Beta original text'}]}});
  const parsedUnwrapped = parseAnswer(unwrapped, records, {allowBareStructuredAnswer: true, allowObjectStructuredAnswer: true});
  assert.deepEqual(parsedUnwrapped.citations.map(c => c.id), [id2]);

  // Wrapped envelope WITH citationIds still strictly rejects unretrieved citations.
  assert.throws(
    () => parseAnswer(JSON.stringify({answer: `See [${unretrieved}]`, citationIds: [unretrieved]}), records, {allowBareStructuredAnswer: true}),
    error => error instanceof AgentResponseError && error.reason === 'unretrieved_citation',
  );
});

test('bare structured JSON supports scoped evidence repair and compact review edits end-to-end while keeping citation authority', async () => {
  const metrics = {unit: 'utf16_characters', system: 0, tools: 0, question: 0, conversation: 0, task: 0, evidence: 0, prompt: 0, outputTokenReserve: 100, toolResults: 0};
  const tools = [{name: 'generated_read', version: '1', fingerprint: 'a'.repeat(64), description: 'Generated read', inputSchema: {type: 'object'}}];
  const makeSession = (input, ledger, runFn, repairFn) => {
    const scope = new AbortController();
    const scopeIdentity = {packageId: 'generated', installationId: 'install', instanceId: 'instance', host: {kind: 'central', id: 'fixture'}, activationId: 'active'};
    const binding = service => ({service: {id: service, apiVersion: '1'}, provider: {scope: scopeIdentity, contributionId: service}, revision: 1});
    const lease = (service, value) => ({binding: binding(service), value, signal: scope.signal, assertCurrent() {}, release: () => Promise.resolve()});
    const modelSelection = {modelId: 'generated', modelRevision: 1, profileId: 'model-profile', profileRevision: 1, transport: 'fixture'};
    const runtime = lease('mote.agent.runtime', {
      capabilities: {},
      async prepare(_p, _m, host) {
        host.emit({type: 'tools.ready', tools}, null);
        return {
          run: req => host.runModel(req.attempt, () => runFn(req)),
          repair: req => host.runModel(req.attempt, () => repairFn(req)),
          cancel: async () => {},
          close: async () => {},
        };
      },
    });
    return createHostRunSession({
      scope: {identity: scopeIdentity, signal: scope.signal, assertCurrent() {}, defer() {}},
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
      systemPrompt: 'sys', prompt: 'prompt', contextUsage: metrics,
      evidence: () => ledger,
      async readTool() { return {payload: {text: ''}, confirm() {}, discard() {}}; },
      async close() {},
    });
  };

  // 1. Bare scoped evidence repair (`keepEvidence`).
  const ledger = {records: new Map([[id1, rec1]]), deliveredRanges: [], imageReadReceipts: [], sourceContextDependencies: [], evidenceDependencies: {version: 1, complete: true, ids: [id1]}, trace: [], deliveredCharacters: 0};
  const evidence = Array.from({length: 21}, (_, i) => ({id: id1, quote: 'Alpha ' + i}));
  const fullBare = {summary: 'ok', evidence, workRecords: [], memoryCandidates: []};
  let repairPromptSeen;
  const session = await makeSession(
    {
      question: 'Generated bare repair',
      responseMode: 'memory-extraction',
      structuredAnswer: {allowBare: true, instructions: 'Return bare JSON.'},
      validateOutput(answer) {
        const parsed = JSON.parse(answer.answer);
        if (parsed.evidence.length > 20) return {code: 'conversation_products', feedback: 'Max 20', memoryRepair: {section: 'evidence', maxItems: 20, feedback: 'Keep <= 20'}};
      },
    },
    ledger,
    async () => ({terminal: {kind: 'completed'}, candidate: {text: JSON.stringify(fullBare)}}),
    async req => {
      repairPromptSeen = JSON.parse(req.prompt);
      return {terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({keepEvidence: [0, 5]})}};
    },
  );
  const result = await session.execute();
  assert.match(repairPromptSeen.instruction, /Return ONLY \{"keepEvidence":\[zero-based indices\]\} directly/);
  assert.equal(JSON.parse(result.answer).evidence.length, 2);
  assert.deepEqual(result.citations.map(c => c.id), [id1]);

  // 2. Bare compact review edit introducing a newly read record succeeds, while unread record fails with unretrieved_citation.
  const draft = {
    memories: [{title: 'T', statement: `S [${id1}]`, evidenceIds: [id1], evidence: [{id: id1, quote: 'Alpha original text'}]}],
    coverage: [{key: 'k', state: 'checked', candidateIndexes: [0]}],
  };
  const ledgerBoth = {...ledger, records: new Map([[id1, rec1], [id2, rec2]])};
  const updatedCandidate = {title: 'T2', statement: `S [${id2}]`, evidenceIds: [id2], evidence: [{id: id2, quote: 'Beta original text'}]};
  const reviewSession = await makeSession(
    {
      question: 'Generated bare compact review',
      responseMode: 'memory-extraction',
      structuredAnswer: {allowBare: true, instructions: 'Return bare JSON.'},
      memoryReviewDraft: {answer: JSON.stringify(draft), citationIds: [id1]},
      validateOutput() {},
    },
    ledgerBoth,
    async () => ({terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({memoryChanges: [{index: 0, candidate: updatedCandidate}], coverageChanges: []})}}),
    async () => ({terminal: {kind: 'completed'}, candidate: {text: '{}'}}),
  );
  const reviewed = await reviewSession.execute();
  assert.deepEqual(reviewed.citations.map(c => c.id), [id2]);

  const unreadSession = await makeSession(
    {
      question: 'Generated bare compact review denied',
      responseMode: 'memory-extraction',
      structuredAnswer: {allowBare: true, instructions: 'Return bare JSON.'},
      memoryReviewDraft: {answer: JSON.stringify(draft), citationIds: [id1]},
      validateOutput() {},
    },
    {...ledger, records: new Map()},
    async () => ({terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({memoryChanges: [], coverageChanges: []})}}),
    async () => ({terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({memoryChanges: [], coverageChanges: []})}}),
  );
  await assert.rejects(unreadSession.execute(), error => error instanceof AgentResponseError && error.reason === 'unretrieved_citation');
});
