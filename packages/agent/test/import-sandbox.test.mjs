import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {createImportAgent} from '../dist/index.js';

async function runToolSequence(t, workspace, toolCalls) {
  let step = 0;
  const toolOutputs = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const last = body.messages?.at(-1);
    if (last?.role === 'tool') toolOutputs.push(last.content);

    res.writeHead(200, {'Content-Type': 'application/json'});
    if (step < toolCalls.length) {
      const next = toolCalls[step++];
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: `call-${step}`,
              type: 'function',
              function: {name: next.name, arguments: JSON.stringify(next.args)},
            }],
          },
          finish_reason: 'tool_calls',
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({
            summary: 'Generated sandbox inspection',
            recordsPath: 'records.jsonl',
            warnings: [],
          }),
        },
        finish_reason: 'stop',
      }],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  writeFileSync(join(workspace, 'records.jsonl'), '');
  const agent = createImportAgent({
    model: 'generated-model',
    apiKey: 'generated-key',
    protocol: 'openai-completions',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    allowUnauthenticatedLocal: true,
  });
  t.after(() => agent.close());
  await agent.prepare({workspace, inputPaths: ['sample.txt'], instruction: 'Inspect workspace', helperPath: join(workspace, 'helper.mjs'), manifestSchema: {type: 'object'}});
  return toolOutputs;
}

test('import agent bash strips host secrets and runs inside workspace sandbox', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'mote-import-sb-ws-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'mote-import-sb-out-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(join(workspace, 'sample.txt'), 'inside-workspace-ok\n');
  writeFileSync(outsideFile, 'outside-secret\n');
  symlinkSync(outsideFile, join(workspace, 'escape-link.txt'));
  t.after(() => {
    rmSync(workspace, {recursive: true, force: true});
    rmSync(outsideDir, {recursive: true, force: true});
  });

  const prevSecret = process.env.MOTE_TEST_IMPORT_SECRET;
  const prevApiKey = process.env.OPENAI_API_KEY;
  process.env.MOTE_TEST_IMPORT_SECRET = 'super-secret-token-value';
  process.env.OPENAI_API_KEY = 'sk-generated-host-secret';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.MOTE_TEST_IMPORT_SECRET;
    else process.env.MOTE_TEST_IMPORT_SECRET = prevSecret;
    if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevApiKey;
  });

  const calls = [
    {name: 'bash', args: {command: 'cat sample.txt && echo created > nested.txt && cat nested.txt'}},
    {name: 'bash', args: {command: 'echo "MOTE=$MOTE_TEST_IMPORT_SECRET|OPENAI=$OPENAI_API_KEY|HOME=$HOME"'}},
    {name: 'read', args: {file_path: 'escape-link.txt'}},
  ];
  const isMacSandboxed = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
  const outsideWriteTarget = join(outsideDir, 'should-not-exist.txt');
  if (isMacSandboxed) {
    calls.push({name: 'bash', args: {command: `echo pwn > "${outsideWriteTarget}"`}});
    calls.push({name: 'bash', args: {command: `ls "${homedir()}"`}});
  }

  const outputs = await runToolSequence(t, workspace, calls);
  assert.match(outputs[0], /inside-workspace-ok/);
  assert.match(outputs[0], /created/);
  assert.doesNotMatch(outputs[1], /super-secret-token-value/);
  assert.doesNotMatch(outputs[1], /sk-generated-host-secret/);
  assert.match(outputs[1], /MOTE=\|OPENAI=\|HOME=/);
  // Symlink escaping workspace is rejected by the read tool.
  assert.match(outputs[2], /escapes the import workspace|error/i);

  if (isMacSandboxed) {
    assert.equal(existsSync(outsideWriteTarget), false, 'sandbox must block writes outside workspace');
    const writeErr = JSON.parse(outputs[3]);
    assert.notEqual(writeErr.exitCode, 0);
    const homeErr = JSON.parse(outputs[4]);
    assert.notEqual(homeErr.exitCode, 0, 'sandbox must block reading host home directory');
  }
});
