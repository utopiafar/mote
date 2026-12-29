// Copied to a generated profile. Only empty markers represent Codex-owned state.
import {appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {join, sep} from 'node:path';
import {createInterface} from 'node:readline';

if (process.argv[2] !== 'app-server') throw Error('Expected App Server');
const root = realpathSync(import.meta.dirname);
const home = realpathSync(process.env.CODEX_HOME);
const mode = readFileSync(join(root, 'mode'), 'utf8');
const record = event => appendFileSync(join(root, 'events'), event + '\n');
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const marker = join(home, 'auth.json');
const threadId = 'generated-thread';
const input = createInterface({input: process.stdin});
let initialized = false, kind, turns = 0, turnId;

function account() {
  if (!existsSync(marker)) return null;
  if (realpathSync(marker) === join(root, 'cli', 'auth.json')) return {type: 'apiKey'};
  if (!home.startsWith(join(root, 'data', '.mote-chatgpt') + sep)) throw Error('Unexpected managed home');
  const planType = existsSync(join(home, 'replacement')) ? 'pro' : 'plus';
  return {type: 'chatgpt', planType, email: planType + '@example.invalid'};
}

// Only an explicit release advances a paused RPC. Losing the fixture directory
// closes stdin even if a failed test left a child waiting for another request.
let paused;
const poll = setInterval(() => {
  if (!existsSync(root)) {
    input.close();
    process.stdin.destroy();
  } else if (paused && existsSync(join(root, 'release'))) {
    const resume = paused;
    paused = undefined;
    resume();
  }
}, 10);
poll.unref();
input.once('close', () => clearInterval(poll));

function hold(event, resume) {
  if (existsSync(join(root, 'release'))) return resume();
  if (paused) throw Error('Unexpected overlapping pauses');
  paused = resume;
  record(event);
}

input.on('line', line => {
  const request = JSON.parse(line);
  const {id, method, params} = request;
  const reply = result => send({id, result});
  const reject = code => send({id, error: {code, message: 'Generated RPC rejection'}});
  if (method === 'initialize') return reply({});
  if (method === 'initialized') { initialized = true; return; }
  if (!initialized) throw Error('Missing App Server handshake');
  if (method === 'account/login/start') {
    if (params.type !== 'chatgptDeviceCode' || account() || !home.startsWith(join(root, 'data', '.mote-chatgpt', 'pending-')))
      throw Error('Expected an empty managed login directory');
    const replacement = existsSync(join(root, 'replace'));
    const loginId = replacement ? 'generated-replacement' : 'generated-initial';
    reply({type: params.type, loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'MOTE-1234'});
    writeFileSync(marker, '', {flag: 'wx', mode: 0o600});
    if (replacement) writeFileSync(join(home, 'replacement'), '');
    return send({method: 'account/login/completed', params: {loginId, success: true, error: null}});
  }
  if (method === 'account/logout') {
    if (account()?.type !== 'chatgpt') throw Error('Expected a managed account');
    if (mode === 'reject-logout') { record('logout rejected'); return reject(-32000); }
    // https://developers.openai.com/codex/app-server/#5-logout
    if (id == null || Object.hasOwn(request, 'params')) { record('logout malformed'); return reject(-32602); }
    record('logout accepted');
    reply({});
    return send({method: 'account/updated', params: {authMode: null, planType: null}});
  }
  if (method === 'account/read') {
    const snapshot = {account: account(), requiresOpenaiAuth: true};
    if (kind && ((mode === 'before-send' && turns === 0) || (mode === 'before-repair' && turns === 1))) {
      // Simulate both a stale successful read and a prepared process seeing a new login.
      return hold('held ' + kind + ' ' + snapshot.account?.planType, () => {
        if (existsSync(join(root, 'replace'))) snapshot.account = account();
        reply(snapshot);
      });
    }
    return reply(snapshot);
  }
  if (method === 'thread/start') {
    kind = params.sandbox === 'workspace-write' ? 'import' : 'query';
    record('thread/start ' + kind);
    return reply({thread: {id: threadId}, model: params.model, serviceTier: params.serviceTier,
      approvalPolicy: 'never', sandbox: {type: kind === 'import' ? 'workspaceWrite' : 'readOnly'}});
  }
  if (method === 'turn/start') {
    turnId = 'generated-turn-' + ++turns;
    record('turn/start ' + kind);
    if (params.input[0].text.includes('GENERATED-SELECTED-CONTEXT')) record('selected context delivered');
    reply({turn: {id: turnId}});
    const finish = () => {
      const answer = kind === 'import' ? {summary: 'Generated preview'} : {answer: 'Generated answer', citationIds: []};
      let text = JSON.stringify(answer);
      if (mode === 'before-repair' && turns === 1) {
        if (kind === 'import') text = 'Invalid candidate requiring repair';
        else {
          // Plain text is a valid streamed Ask answer. Both Ask and direct
          // queries validate citations in a structured answer against the ledger.
          const missing = '11111111-1111-4111-8111-111111111111';
          text = JSON.stringify({answer: 'Generated unverified answer [' + missing + ']', citationIds: [missing]});
          record('unretrieved citation returned');
        }
      }
      send({method: 'item/completed', params: {threadId, turnId, item: {id: turnId, type: 'agentMessage', text}}});
      send({method: 'turn/completed', params: {threadId, turn: {id: turnId, status: 'completed'}}});
    };
    if (mode === 'steer') return hold('held active turn', finish);
    return finish();
  }
  if (method === 'turn/steer') {
    record('turn/steer');
    if (params.expectedTurnId !== turnId) return reject(-32602);
    return reply({turnId});
  }
  reject(-32601);
});
