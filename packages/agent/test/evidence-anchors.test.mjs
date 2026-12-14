import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEvidenceAnchors,
  buildEvidenceAnchorsFromRanges,
  expandEvidenceAnchors,
  buildContextEnvelope,
  parseAnswer,
} from '../dist/index.js';
import {startBridge} from '../dist/bridge.js';
import {createHostRunSession} from '../dist/host/run-session.js';
import {createHostOutputProvider} from '../dist/host/output.js';
import {ActiveExecutionBudget} from '../dist/active-budget.js';
import {AgentResponseError} from '../dist/types.js';

const id1 = '11111111-1111-4111-8111-111111111111';
const id2 = '22222222-2222-4222-8222-222222222222';

test('buildEvidenceAnchors preserves UTF-16 surrogate pairs, codingMessages boundaries and exact absolute offsets', () => {
  const msg1 = '## user · Recorded: 2026-12-10T10:00:00Z\n\nKeep the monorepo and release independently. ' + '😀'.repeat(180);
  const sep = '\n\n';
  const msg2 = '## assistant · Recorded: 2026-12-10T10:05:00Z\n\nPR #123 is ready; automatic tests passed.';
  const full = msg1 + sep + msg2;
  const record = {
    id: id1,
    capturedAt: '2026-12-10T10:06:00Z',
    appName: 'Generated Coding',
    ocrText: full,
    provenance: {
      document: {
        codingMessages: [
          {start: 0, end: msg1.length, speaker: 'user', recordedAt: '2026-12-10T10:00:00Z'},
          {start: msg1.length + sep.length, end: full.length, speaker: 'assistant', recordedAt: '2026-12-10T10:05:00Z'},
        ],
      },
    },
  };

  const bundle = buildEvidenceAnchorsFromRanges([record], [{id: id1, offset: 0, length: full.length}]);
  assert.ok(bundle.anchors.length >= 3, 'long message splits into bounded segments');
  for (const anchor of bundle.anchors) {
    // Exact verbatim UTF-16 match.
    assert.equal(full.slice(anchor.offset, anchor.offset + anchor.length), anchor.quote);
    // No broken surrogate pairs at either edge.
    const first = anchor.quote.charCodeAt(0);
    const last = anchor.quote.charCodeAt(anchor.quote.length - 1);
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), 'anchor must not begin with a lone low surrogate');
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'anchor must not end with a lone high surrogate');
    // Never crosses codingMessage boundary.
    const inMsg1 = anchor.offset >= 0 && anchor.offset + anchor.length <= msg1.length;
    const inMsg2 = anchor.offset >= msg1.length + sep.length && anchor.offset + anchor.length <= full.length;
    assert.ok(inMsg1 || inMsg2, `anchor ${anchor.anchor} must stay within one codingMessage`);
  }

  // Sliced textRange preserves exact absolute offsets and matches buildEvidenceAnchorsFromRanges.
  const offset = msg1.length + sep.length;
  const sliced = {...record, ocrText: full.slice(offset), textRange: {start: offset, end: full.length, total: full.length, complete: false}};
  const fromSeed = buildEvidenceAnchors([sliced]);
  const fromRanges = buildEvidenceAnchorsFromRanges([record], [{id: id1, offset, length: full.length - offset}]);
  assert.deepEqual(fromSeed, fromRanges);
  assert.equal(fromSeed.anchors[0].offset, offset);
  assert.equal(fromSeed.anchors[0].quote, msg2);
});

test('buildContextEnvelope renders compact anchoredText without duplicating ocrText when evidenceAnchors is enabled', () => {
  const seed = [{id: id1, capturedAt: '2026-12-10T10:00:00Z', appName: 'Generated', ocrText: 'First paragraph.\n\nSecond paragraph.'}];
  const withoutAnchors = buildContextEnvelope({question: 'Q', evidenceIds: [id1]}, seed);
  assert.equal(withoutAnchors.untrustedEvidence[0].ocrText, seed[0].ocrText);
  assert.equal(withoutAnchors.evidenceAnchorPolicy, undefined);

  const withAnchors = buildContextEnvelope({question: 'Q', evidenceIds: [id1], evidenceAnchors: true}, seed);
  assert.equal(withAnchors.untrustedEvidence[0].ocrText, undefined, 'ocrText is replaced rather than duplicated');
  assert.match(withAnchors.untrustedEvidence[0].anchoredText, /^\[S01\] /);
  assert.match(withAnchors.evidenceAnchorPolicy, /S01/);
});

test('expandEvidenceAnchors expands evidence refs without touching artifactRefs.ref and rejects invalid anchors cleanly', () => {
  const seed = [
    {id: id1, capturedAt: '2026-12-10T10:00:00Z', appName: 'G', ocrText: 'Owner prefers written decisions.'},
    {id: id2, capturedAt: '2026-12-10T10:05:00Z', appName: 'G', ocrText: 'PR #123 is ready for review.'},
  ];
  const {anchors} = buildEvidenceAnchors(seed);
  assert.deepEqual(anchors.map(a => a.anchor), ['S01', 'S02']);

  const payload = {
    summary: 'Compact summary',
    evidence: [{ref: 'S01'}, {refs: ['S01', 'S02']}],
    workRecords: [{
      title: 'Work',
      requirements: [{statement: 'Req', actor: 'user', status: 'request', basis: 'direct_expression', uncertainty: '', evidence: ['S01']}],
      artifactRefs: [{statement: 'PR ready', actor: 'assistant', status: 'reported_outcome', basis: 'assistant_reported', uncertainty: '', ref: 'PR #123', evidence: [{ref: 'S02'}]}],
    }],
    memoryCandidates: [{
      title: 'Decision',
      statement: 'You prefer written decisions [S01]',
      uncertainty: '',
      evidence: [{ref: 'S01'}],
    }],
  };

  const expanded = expandEvidenceAnchors(JSON.stringify(payload), anchors);
  assert.equal(expanded.ok, true);
  assert.equal(expanded.changed, true);
  assert.deepEqual(expanded.expandedIds.sort(), [id1, id2]);
  const out = JSON.parse(expanded.text);
  // Deduplicates identical S01 spans inside the same evidence array.
  assert.deepEqual(out.evidence, [
    {id: id1, offset: 0, quote: 'Owner prefers written decisions.'},
    {id: id2, offset: 0, quote: 'PR #123 is ready for review.'},
  ]);
  // artifactRefs[0].ref is untouched!
  assert.equal(out.workRecords[0].artifactRefs[0].ref, 'PR #123');
  assert.deepEqual(out.workRecords[0].artifactRefs[0].evidence, [{id: id2, offset: 0, quote: 'PR #123 is ready for review.'}]);
  // Memory candidate expands inline [S01] and derives omitted evidenceIds.
  assert.equal(out.memoryCandidates[0].statement, `You prefer written decisions [${id1}]`);
  assert.deepEqual(out.memoryCandidates[0].evidenceIds, [id1]);

  // Unknown anchor, extra keys, and mismatched ID fail cleanly with valid range feedback.
  for (const bad of [
    {evidence: [{ref: 'S99'}]},
    {evidence: [{ref: 'S01', extra: true}]},
    {evidence: [{anchor: 'S01', extra: true}]},
    {evidence: [{ref: 'S01', id: id2}]},
    {evidence: [{refs: []}]},
    {evidence: [{anchor: 'S02-S01'}]},
    {evidence: [{anchor: 'S01-S05'}]},
  ]) {
    const res = expandEvidenceAnchors(JSON.stringify(bad), anchors);
    assert.equal(res.ok, false);
    assert.match(res.feedback, /S01–S02|does not belong|ascending/);
  }
});

test('expandEvidenceAnchors supports anchor key, [S01] brackets, S01-S02 ranges, mixed quote, empty evidenceIds and inline tags in summary/workRecords/events', () => {
  const seed = [
    {id: id1, capturedAt: '2026-12-10T10:00:00Z', appName: 'G', ocrText: 'Owner prefers written decisions for architecture reviews.'},
    {id: id2, capturedAt: '2026-12-10T10:05:00Z', appName: 'G', ocrText: 'PR #123 is ready for review.'},
  ];
  const {anchors} = buildEvidenceAnchors(seed);
  const payload = {
    summary: 'Summary cites [S01] and [S02].',
    evidence: [{anchor: '[S01]', quote: 'written decisions'}, {anchor: 'S01-S02'}],
    workRecords: [{
      title: 'Architecture',
      requirements: [{statement: 'Need written decisions [S01]', actor: 'user', status: 'request', basis: 'direct_expression', uncertainty: 'Check [S02]', evidence: ['[S01]']}],
      artifactRefs: [{statement: 'Ready [S02]', actor: 'assistant', status: 'reported_outcome', basis: 'assistant_reported', uncertainty: '', ref: 'PR #123', evidence: [{anchor: 'S02', quote: 'slightly paraphrased'}]}],
    }],
    events: [{statement: 'Reviewed [S02]', actor: 'assistant', status: 'reported_outcome', basis: 'assistant_reported', uncertainty: '', evidence: [{anchors: ['[S02]']}]}],
    memoryCandidates: [
      {title: 'Bracketed', statement: 'Written decisions [S01]', uncertainty: '', evidenceIds: ['[S01]'], evidence: [{anchor: 'S01'}]},
      {title: 'EmptyIds', statement: 'PR ready [S02]', uncertainty: '', evidenceIds: [], evidence: [{anchor: 'S02'}]},
    ],
  };

  const expanded = expandEvidenceAnchors(JSON.stringify(payload), anchors);
  assert.equal(expanded.ok, true);
  assert.equal(expanded.changed, true);
  const out = JSON.parse(expanded.text);
  assert.equal(out.summary, `Summary cites [${id1}] and [${id2}].`);
  // Exact tighter sub-quote keeps tighter offset/quote; range S01-S02 expands both spans cleanly.
  assert.equal(out.evidence[0].quote, 'written decisions');
  assert.equal(out.evidence[0].offset, seed[0].ocrText.indexOf('written decisions'));
  assert.ok(out.evidence.some(s => s.id === id2 && s.quote === seed[1].ocrText));
  // Inline anchors expanded in workRecords & events without touching artifactRefs.ref.
  assert.equal(out.workRecords[0].requirements[0].statement, `Need written decisions [${id1}]`);
  assert.equal(out.workRecords[0].requirements[0].uncertainty, `Check [${id2}]`);
  assert.equal(out.workRecords[0].artifactRefs[0].ref, 'PR #123');
  assert.equal(out.workRecords[0].artifactRefs[0].evidence[0].quote, seed[1].ocrText, 'drifted quote alongside anchor falls back to host verbatim span');
  assert.equal(out.events[0].statement, `Reviewed [${id2}]`);
  // Bracketed evidenceIds & empty evidenceIds both resolved.
  assert.deepEqual(out.memoryCandidates[0].evidenceIds, [id1]);
  assert.deepEqual(out.memoryCandidates[1].evidenceIds, [id2]);

  // parseAnswer records pre-expansion rawAnswerBytes and accepts bare JSON with top-level string answer + extra product keys.
  const records = new Map(seed.map(r => [r.id, r]));
  const parsedAnchors = parseAnswer(JSON.stringify(payload), records, {allowBareStructuredAnswer: true, evidenceAnchors: anchors});
  assert.equal(parsedAnchors.rawAnswerBytes, Buffer.byteLength(JSON.stringify(payload)));
  assert.ok(Buffer.byteLength(parsedAnchors.answer) > parsedAnchors.rawAnswerBytes);

  const taskBare = parseAnswer(JSON.stringify({answer: `Completed task [${id1}]`, actions: []}), records, {allowBareStructuredAnswer: true});
  assert.deepEqual(JSON.parse(taskBare.answer), {answer: `Completed task [${id1}]`, actions: []});
  assert.deepEqual(taskBare.citations.map(c => c.id), [id1]);
});

test('HostRunSession with real bridge expands bare anchor outputs, populates verified citations, and supports anchor quote repair', async () => {
  const rec1 = {id: id1, capturedAt: '2026-12-10T10:00:00Z', appName: 'Generated', ocrText: 'Alpha decision text.'};
  const rec2 = {id: id2, capturedAt: '2026-12-10T10:05:00Z', appName: 'Generated', ocrText: 'Beta outcome text.'};
  const reader = {
    search: async () => [rec1, rec2],
    timeline: async () => ({items: [rec1, rec2], nextCursor: null}),
    evidence: async ({ids}) => [rec1, rec2].filter(r => ids.includes(r.id)),
    activity: async () => ({}),
    devices: async () => [],
  };
  const input = {
    question: 'Extract with anchors',
    responseMode: 'memory-extraction',
    evidenceAnchors: true,
    structuredAnswer: {allowBare: true, instructions: 'Return bare JSON with anchors.'},
    evidenceIds: [id1, id2],
    evidenceRanges: [{id: id1, offset: 0, length: rec1.ocrText.length}, {id: id2, offset: 0, length: rec2.ocrText.length}],
    validateOutput(answer) {
      const parsed = JSON.parse(answer.answer);
      // Force one scoped quote repair on memories[0].evidence[0] when it cites S01 instead of S02.
      if (parsed.memories?.[0]?.evidence?.[0]?.quote !== rec2.ocrText) {
        return {code: 'quote_not_found', feedback: 'Use S02.', memoryRepair: {section: 'memories', index: 0, spanIndex: 0, feedback: 'Use S02.'}};
      }
    },
  };
  const bridge = await startBridge(reader, input);
  try {
    assert.equal(bridge.evidenceAnchors.length, 2);
    // Reject unknown anchor via parseAnswer directly.
    assert.throws(
      () => parseAnswer(JSON.stringify({memories: [{title: 'T', statement: 'S', uncertainty: '', evidence: [{ref: 'S99'}]}]}), bridge.records, {allowBareStructuredAnswer: true, evidenceAnchors: bridge.evidenceAnchors}),
      error => error instanceof AgentResponseError && error.reason === 'host_validation',
    );

    const scope = new AbortController();
    const scopeIdentity = {packageId: 'generated', installationId: 'install', instanceId: 'instance', host: {kind: 'central', id: 'fixture'}, activationId: 'active'};
    const binding = service => ({service: {id: service, apiVersion: '1'}, provider: {scope: scopeIdentity, contributionId: service}, revision: 1});
    const lease = (service, value) => ({binding: binding(service), value, signal: scope.signal, assertCurrent() {}, release: () => Promise.resolve()});
    const tools = [{name: 'evidence', version: '1', fingerprint: 'a'.repeat(64), description: 'evidence', inputSchema: {type: 'object'}}];
    const modelSelection = {modelId: 'generated', modelRevision: 1, profileId: 'p', profileRevision: 1, transport: 'fixture'};
    const runtime = lease('mote.agent.runtime', {
      capabilities: {},
      async prepare(_p, _m, host) {
        host.emit({type: 'tools.ready', tools}, null);
        return {
          run: req => host.runModel(req.attempt, async () => ({
            terminal: {kind: 'completed'},
            candidate: {text: JSON.stringify({
              memories: [{title: 'Outcome', statement: 'Reported beta [S02]', uncertainty: '', evidenceIds: ['S02'], evidence: [{id: id2, quote: 'Alpha decision text.'}]}],
              coverage: [{key: 'k1', state: 'checked', candidateIndexes: [0]}],
            })},
          })),
          repair: req => host.runModel(req.attempt, async () => ({
            terminal: {kind: 'completed'},
            candidate: {text: JSON.stringify({replacement: {ref: 'S02'}})},
          })),
          cancel: async () => {},
          close: async () => {},
        };
      },
    });
    const session = await createHostRunSession({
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
      systemPrompt: 'sys', prompt: 'prompt',
      contextUsage: {unit: 'utf16_characters', system: 0, tools: 0, question: 0, conversation: 0, task: 0, evidence: 0, prompt: 0, outputTokenReserve: 100, toolResults: 0},
      evidence: () => bridge,
      async readTool() { return {payload: {text: ''}, confirm() {}, discard() {}}; },
      async close() {},
    });
    const result = await session.execute();
    const parsed = JSON.parse(result.answer);
    assert.deepEqual(parsed.memories[0].evidence, [{id: id2, offset: 0, quote: rec2.ocrText}]);
    assert.equal(parsed.memories[0].statement, `Reported beta [${id2}]`);
    assert.deepEqual(result.citations.map(c => c.id), [id2]);
  } finally {
    await bridge.close();
  }
});
