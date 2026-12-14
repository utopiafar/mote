import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {Context} from '@deepseek-ai/cordis';
import {createAgent, moteAgentPlugin} from '../dist/index.js';

const recId = '11111111-1111-4111-8111-111111111111';
const record = {
  id: recId,
  capturedAt: '2026-09-15T00:00:00Z',
  appName: 'Notes',
  deviceId: 'dev-1',
  sourceType: 'note',
  ocrText: 'Project kickoff is scheduled for Friday morning at 10am.',
};
const reader = {
  search: async () => [record],
  timeline: async () => ({items: [record], nextCursor: null}),
  evidence: async ({ids}) => (ids.includes(recId) ? [record] : []),
  activity: async () => ({}),
  devices: async () => [],
};

function sendOpenAiSse(res, chunks, finish = 'stop') {
  res.writeHead(200, {'content-type': 'text/event-stream'});
  for (const content of chunks) {
    res.write(`data: ${JSON.stringify({id: 'stream', choices: [{index: 0, delta: {content}, finish_reason: null}]})}\n\n`);
  }
  res.write(`data: ${JSON.stringify({id: 'stream', choices: [{index: 0, delta: {}, finish_reason: finish}]})}\n\n`);
  res.end('data: [DONE]\n\n');
}

test('streamMarkdown streams Markdown chunks live via onTextDelta and Cordis events, auto-extracts citations, and strips mote-meta without leaking JSON', async t => {
  let step = 0;
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    requests.push(JSON.parse(raw));
    const idx = step++;
    if (idx === 0) {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.write(`data: ${JSON.stringify({id: 's0', choices: [{index: 0, delta: {content: 'Let me check your notes.'}, finish_reason: null}]})}\n\n`);
      res.write(`data: ${JSON.stringify({id: 's0', choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'call_1', type: 'function', function: {name: 'search_context', arguments: '{"query":"kickoff"}'}}]}, finish_reason: null}]})}\n\n`);
      res.write(`data: ${JSON.stringify({id: 's0', choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}]})}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    sendOpenAiSse(res, [
      '## Summary\n\n',
      'Kickoff is **Friday at 10am** ',
      `[${recId}].`,
      '\n\n```mote',
      '-meta\n',
      '{"draft":{"goal":"Prepare kickoff slides"},"rememberCurrentMessage":true}\n',
      '```',
    ]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const ctx = new Context();
  const fiber = ctx.plugin(moteAgentPlugin);
  await fiber;
  t.after(() => fiber.dispose());

  const cordisDeltas = [];
  ctx.on('mote/agent/text-delta', event => cordisDeltas.push(event.delta));

  const agent = createAgent({
    ctx,
    reader,
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  });
  t.after(() => agent.close());

  const deltas = [];
  let resets = 0;
  const answer = await agent.query({
    question: 'When is kickoff?',
    streamMarkdown: true,
    assistantDraft: true,
    selectChatMemory: true,
    onTextDelta: delta => deltas.push(delta),
    onTextReset: () => { resets++; deltas.length = 0; },
  });

  // System prompt instructs direct Markdown streaming, not outer JSON wrapper.
  const systemText = requests[0].messages.find(m => m.role === 'system').content;
  assert.match(systemText, /Respond directly in user-facing Markdown/);
  assert.doesNotMatch(systemText, /Return ONLY one JSON object with exactly answer/);

  // Tool turn interim text was reset cleanly before final streamed answer.
  assert.equal(resets, 1);
  const streamed = deltas.join('');
  assert.equal(streamed, `## Summary\n\nKickoff is **Friday at 10am** [${recId}].`);
  assert.doesNotMatch(streamed, /mote-meta|Prepare kickoff slides/);
  assert.ok(cordisDeltas.length >= 2, 'Cordis mote/agent/text-delta events should fire incrementally');

  // Final Answer has verified citation, parsed draftProposal, and rememberCurrentMessage.
  assert.equal(answer.answer, `## Summary\n\nKickoff is **Friday at 10am** [${recId}].`);
  assert.deepEqual(answer.citations.map(c => c.id), [recId]);
  assert.deepEqual(answer.draftProposal, {goal: 'Prepare kickoff slides'});
  assert.equal(answer.rememberCurrentMessage, true);
});

test('streamMarkdown rejects unretrieved inline citations and repairs them, and stays compatible with legacy JSON envelopes without leaking JSON', async t => {
  const fakeId = '99999999-9999-4999-8999-999999999999';
  let step = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    const idx = step++;
    if (idx === 0) {
      sendOpenAiSse(res, [`Fabricated claim [${fakeId}].`]);
      return;
    }
    if (idx === 1) {
      sendOpenAiSse(res, ['Corrected answer with no fabricated citations.']);
      return;
    }
    // Second query returns legacy JSON envelope.
    sendOpenAiSse(res, ['{"answer":"Legacy JSON reply","citationIds":[]}']);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const agent = createAgent({
    reader,
    protocol: 'openai-completions',
    model: 'fixture',
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  });
  t.after(() => agent.close());

  const deltas = [];
  let resets = 0;
  const repaired = await agent.query({
    question: 'Check repair',
    streamMarkdown: true,
    onTextDelta: d => deltas.push(d),
    onTextReset: () => { resets++; deltas.length = 0; },
  });
  assert.equal(repaired.answer, 'Corrected answer with no fabricated citations.');
  assert.equal(resets, 1, 'repair attempt should reset previous streamed text');
  assert.equal(deltas.join(''), 'Corrected answer with no fabricated citations.');

  const legacyDeltas = [];
  const legacy = await agent.query({
    question: 'Legacy JSON fallback',
    streamMarkdown: true,
    onTextDelta: d => legacyDeltas.push(d),
  });
  assert.equal(legacy.answer, 'Legacy JSON reply');
  assert.deepEqual(legacyDeltas, [], 'legacy JSON envelopes must never leak raw JSON to onTextDelta');
});
