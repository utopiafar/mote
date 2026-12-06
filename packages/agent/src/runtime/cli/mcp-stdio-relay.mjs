import {createInterface} from 'node:readline';

const endpoint = process.env.MOTE_MCP_BRIDGE_URL;
const token = process.env.MOTE_MCP_BRIDGE_TOKEN;
if (!endpoint || !token) process.exit(2);

let pending = 0;
let stdinClosed = false;
const writeLine = (payload) => {
  process.stdout.write(JSON.stringify(payload) + '\n');
};
const maybeExit = () => {
  if (stdinClosed && pending === 0) process.exit(0);
};

async function forward(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeLine({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}});
    return;
  }
  const hasId = parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(parsed),
    });
    if (response.status === 202 || response.status === 204) return;
    const text = await response.text();
    if (!text.trim()) return;
    if (hasId) process.stdout.write(text.trim() + '\n');
  } catch (error) {
    if (hasId) {
      writeLine({
        jsonrpc: '2.0',
        id: parsed.id,
        error: {code: -32000, message: error instanceof Error ? error.message : 'Host MCP bridge unavailable'},
      });
    }
  }
}

const rl = createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on('line', (line) => {
  pending++;
  void forward(line).finally(() => {
    pending--;
    maybeExit();
  });
});
rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
});
process.stdout.on('error', () => process.exit(0));
