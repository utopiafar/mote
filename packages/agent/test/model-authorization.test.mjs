import test from 'node:test';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createServer} from 'node:http';
import {createAgent, createHttpConversation} from '../dist/index.js';
import {ProviderFailure} from '@mote/shared';

test('every outbound model attempt is authorized before transport, including repeated turns', async t => {
  let calls = 0, admissions = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{id: 'call-1', type: 'function', function: {name: 'ping', arguments: '{}'}}],
        },
        finish_reason: 'tool_calls',
      }],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const conversation = createHttpConversation({
    model: 'fixture',
    apiKey: 'generated',
    protocol: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    systemPrompt: 'Fixture',
    tools: [{name: 'ping', version: '1', fingerprint: 'p', description: 'ping', inputSchema: {type: 'object', properties: {}, additionalProperties: false}}],
    authorizeRequest: () => {
      if (++admissions === 2) throw new ProviderFailure({category: 'blocked', code: 'context_evidence_restricted'});
    },
    executeTool: async () => ({text: '{"ok":true}'}),
  });
  await assert.rejects(
    conversation.run('run', new AbortController().signal),
    error => error.details?.code === 'context_evidence_restricted',
  );
  assert.equal(admissions, 2);
  assert.equal(calls, 1);
});

test('real Harness authorization preserves host scope and rejects before sending evidence', async () => {
  let calls = 0, admissions = 0;
  const scope = new AsyncLocalStorage();
  const server = createServer((_req, res) => { calls++; res.writeHead(500).end(); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const agent = createAgent({
    reader: {search: async () => [], timeline: async () => ({items: [], nextCursor: null}), evidence: async () => [], activity: async () => ({}), devices: async () => []},
    model: 'fixture',
    apiKey: 'generated',
    protocol: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    authorizeModelRequest: () => {
      admissions++;
      assert.equal(scope.getStore(), 'generated-operation');
      throw new ProviderFailure({category: 'blocked', code: 'context_evidence_restricted'});
    },
  });
  try {
    await assert.rejects(
      scope.run('generated-operation', () => agent.query({question: 'Generated authorization fixture'})),
      error => error.details?.code === 'context_evidence_restricted',
    );
    assert.equal(admissions, 1);
    assert.equal(calls, 0);
  } finally {
    await agent.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});
