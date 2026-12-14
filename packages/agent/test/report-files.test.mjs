import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createAgent, createHostReportFiles} from '../dist/index.js';
import {startBridge} from '../dist/bridge.js';
import {validateInlineCitations} from '../dist/citations.js';

const recId = '11111111-1111-4111-8111-111111111111';
const missingId = '22222222-2222-4222-8222-222222222222';
const record = {
  id: recId,
  capturedAt: '2026-12-10T10:00:00Z',
  appName: 'Generated Notes',
  ocrText: 'You finished the benchmark design and kept changes incremental.',
};
const reader = {
  search: async () => [record],
  timeline: async () => ({items: [record], nextCursor: null, totalCount: 1}),
  evidence: async ({ids}) => [record].filter(r => ids.includes(r.id)),
  activity: async () => ({}),
  devices: async () => [],
};

test('createHostReportFiles jails writes to markdown/html slots, supports unique edits, enforces limits, and cleans up', () => {
  const files = createHostReportFiles({markdown: 40, html: 80});
  try {
    assert.deepEqual(files.read(), {});
    assert.deepEqual(files.write('markdown', '# Title\nHello'), {ok: true, slot: 'markdown', chars: 13});
    assert.deepEqual(files.write('markdown', ' world', true), {ok: true, slot: 'markdown', chars: 19});
    assert.equal(files.read().markdown, '# Title\nHello world');
    assert.deepEqual(files.edit('markdown', 'Hello world', 'Hello Mote'), {ok: true, slot: 'markdown', chars: 18});
    assert.equal(files.read().markdown, '# Title\nHello Mote');
    assert.throws(() => files.write('../escape.md', 'bad'), /slot must be/);
    assert.throws(() => files.write('markdown', 'x'.repeat(41)), /exceeds the 40-character/);
    assert.throws(() => files.edit('html', 'a', 'b'), /has not been written/);
    files.write('html', '<p>dup dup</p>');
    assert.throws(() => files.edit('html', 'dup', 'one'), /multiple locations/);
  } finally {
    files.cleanup();
  }
  assert.deepEqual(files.read(), {});
  assert.throws(() => files.write('markdown', 'late'), /closed/);
});

test('ordinary sessions never expose report file tools and bridge rejects them', async t => {
  const bridge = await startBridge(reader, {question: 'Ordinary question'}, 8);
  t.after(() => bridge.close());
  const res = await fetch(`${bridge.url}/write_report_file`, {
    method: 'POST',
    headers: {authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json'},
    body: JSON.stringify({slot: 'markdown', content: 'nope'}),
  });
  assert.equal(res.status, 400);
});

test('personal-insight reportFiles flow writes raw markdown/html to host jail, derives verified citations, and repairs via edit_report_file', async t => {
  const reportFiles = createHostReportFiles();
  t.after(() => reportFiles.cleanup());
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const stage = requests.length - 1;
    let tool;
    let content;
    if (stage === 0) {
      tool = {name: 'search_context', args: {query: 'benchmark'}};
    } else if (stage === 1) {
      tool = {name: 'evidence', args: {ids: [recId]}};
    } else if (stage === 2) {
      tool = {name: 'write_report_file', args: {slot: 'markdown', content: `# Recap\n\nYou finished the benchmark design [${recId}].`}};
    } else if (stage === 3) {
      // Deliberately emit an unretrieved citation first to test edit_report_file repair!
      tool = {name: 'write_report_file', args: {slot: 'html', content: `<!doctype html><html><body><p>Ref [${missingId}]</p></body></html>`}};
    } else if (stage === 4) {
      content = JSON.stringify({title: 'Weekly Recap'});
    } else if (stage === 5) {
      // Repair turn fixes the single broken citation in place via edit_report_file.
      tool = {name: 'edit_report_file', args: {slot: 'html', old_text: `[${missingId}]`, new_text: `[${recId}]`}};
    } else {
      content = JSON.stringify({title: 'Weekly Recap'});
    }
    const delta = tool
      ? {role: 'assistant', tool_calls: [{index: 0, id: `call-${stage}`, type: 'function', function: {name: tool.name, arguments: JSON.stringify(tool.args)}}]}
      : {role: 'assistant', content};
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.write(`data: ${JSON.stringify({id: `gen-${stage}`, object: 'chat.completion.chunk', model: 'fixture', choices: [{index: 0, delta, finish_reason: null}]})}\n\n`);
    res.end(`data: ${JSON.stringify({id: `gen-${stage}`, choices: [{index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop'}], usage: {prompt_tokens: 50, completion_tokens: 20, total_tokens: 70}})}\n\ndata: [DONE]\n\n`);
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
    apiKey: 'generated-only',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    agentTimeoutMs: 30_000,
  });
  t.after(() => agent.close());

  const result = await agent.query({
    question: 'Generate a weekly insight report',
    skill: 'personal-insight',
    reportFiles,
    structuredAnswer: {allowBare: true, instructions: 'Write markdown & html via write_report_file, then return {"title":"..."}.'},
    validateOutput(answer) {
      const files = reportFiles.read();
      const ids = answer.citations.map(c => c.id);
      if (!files.markdown || !files.html) return {code: 'insight_shape', feedback: 'Write both markdown and html slots.'};
      const visibleHtml = files.html.replace(/<[^>]+>/g, ' ').trim();
      try {
        validateInlineCitations(files.markdown, ids, ids);
        validateInlineCitations(visibleHtml, ids, ids);
      } catch (err) {
        return {code: 'insight_citations', feedback: String(err.message) + ' Use edit_report_file to fix.'};
      }
    },
  });

  assert.equal(requests.length, 7);
  assert.deepEqual(JSON.parse(result.answer), {title: 'Weekly Recap'});
  assert.deepEqual(result.citations.map(c => c.id), [recId]);
  assert.match(reportFiles.read().markdown, new RegExp(recId));
  assert.match(reportFiles.read().html, new RegExp(recId));
  assert.ok(!reportFiles.read().html.includes(missingId));
  assert.deepEqual(result.trace.map(step => step.tool), ['search_context', 'evidence', 'write_report_file', 'write_report_file', 'edit_report_file']);
});
