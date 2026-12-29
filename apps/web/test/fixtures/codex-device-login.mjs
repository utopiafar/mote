// Copied into a disposable Central profile as its only Codex executable.
// Empty markers stand in for Codex-owned state. Never read credential contents.
import {randomUUID} from 'node:crypto';
import {appendFileSync, existsSync, realpathSync, symlinkSync} from 'node:fs';
import {join, sep} from 'node:path';
import {createInterface} from 'node:readline';

if (process.argv[2] !== 'app-server') throw Error('Expected Codex App Server');
const root = realpathSync(import.meta.dirname);
const home = realpathSync(process.env.CODEX_HOME);
const marker = join(home, 'auth.json');
const approval = join(root, 'approve-device');
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const record = event => appendFileSync(join(root, 'events'), event + '\n');

function accountType() {
  if (!existsSync(marker)) return null;
  // The real query launcher uses a fresh home linked to the selected login.
  const source = realpathSync(marker);
  if (source === join(root, 'cli', 'auth.json')) return 'apiKey';
  if (source !== approval) return null;
  return existsSync(join(root, 'switch-to-key')) ? 'apiKey' : 'chatgpt';
}

let initialized = false, model;
const threadId = 'fixture-thread', turnId = 'fixture-turn';
createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === 'initialize') return reply({});
  if (method === 'initialized') { initialized = true; return; }
  if (!initialized) throw Error('Missing App Server handshake');
  const type = accountType();
  if (method === 'account/login/start') {
    if (params.type !== 'chatgptDeviceCode' || Object.keys(params).length !== 1 ||
        !home.startsWith(root + sep) || home === join(root, 'cli') || type) {
      throw Error('Expected device login in an empty, Central-owned home');
    }
    const loginId = randomUUID();
    record(method + ' ' + params.type);
    reply({type: params.type, loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'MOTE-7429'});
    const pending = setInterval(() => {
      if (!existsSync(approval)) return;
      clearInterval(pending);
      symlinkSync(approval, marker);
      send({method: 'account/login/completed', params: {loginId, success: true, error: null}});
      send({method: 'account/updated', params: {authMode: 'chatgpt', planType: 'plus'}});
    }, 20);
    pending.unref();
    return;
  }
  record(method + ' ' + type);
  if (method === 'account/read') {
    const account = type === 'chatgpt' ? {type, email: 'generated@example.invalid', planType: 'plus'} : type && {type};
    return reply({account, requiresOpenaiAuth: true});
  }
  if (method === 'model/list') {
    return reply({data: type ? [{model: 'fixture-' + type}] : [], nextCursor: null});
  }
  if (method === 'thread/start') {
    model = params.model;
    return reply({thread: {id: threadId}, model, serviceTier: params.serviceTier,
      approvalPolicy: 'never', sandbox: {type: 'readOnly'}});
  }
  if (method === 'turn/start') {
    reply({turn: {id: turnId}});
    const text = JSON.stringify({answer: 'Generated reply from ' + type + ' using ' + model, citationIds: []});
    send({method: 'item/completed', params: {threadId, turnId, item: {id: 'fixture-reply', type: 'agentMessage', text}}});
    return send({method: 'turn/completed', params: {threadId, turn: {id: turnId, status: 'completed'}}});
  }
  send({id, error: {code: -32601, message: 'Unsupported fixture method'}});
});
