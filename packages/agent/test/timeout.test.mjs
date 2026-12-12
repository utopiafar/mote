import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {createAgent,AgentTimeoutError,AgentResponseError,AgentProviderError} from '../dist/index.js';

const reader={search:async()=>[],timeline:async()=>({items:([]),nextCursor:null}),evidence:async()=>[],activity:async()=>({captures:0}),devices:async()=>[]};
const options={reader,model:'synthetic-model',apiKey:'synthetic-test-key',baseUrl:'http://127.0.0.1:9/v1'};
const marker='SYNTHETIC_PRIVATE_STDERR_OR_PROVIDER_TEXT';

test('a real local stalled provider reaches the explicit deadline and closes the connection', {timeout:20000},async()=>{
  let requests=0;const sockets=new Set();
  const provider=createServer(async(req,res)=>{for await(const _chunk of req){}requests++;res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();});
  provider.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const agent=createAgent({...options,baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,agentTimeoutMs:800});
  try{
    const started=Date.now();await assert.rejects(agent.query({question:'Synthetic stalled transport fixture'}),error=>error instanceof AgentTimeoutError&&error.statusCode===504);
    assert.ok(Date.now()-started>=750);assert.ok(requests>0,'The real runtime must reach the synthetic HTTP provider');
    await agent.close();for(let i=0;i<20&&sockets.size;i++)await delay(25);
    assert.equal(sockets.size,0,'Timeout cleanup closes the HTTP response stream');
  }finally{await agent.close();provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
});

test('per-request timeout converts to AgentTimeoutError without leaking private provider text', {timeout:15000}, async () => {
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.flushHeaders();
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const agent = createAgent({...options, baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, requestTimeoutMs: 5000, agentTimeoutMs: 10000});
  try {
    await assert.rejects(agent.query({question: 'Synthetic request timeout'}), error => error instanceof AgentTimeoutError && error.statusCode === 504 && !String(error).includes(marker));
  } finally {
    await agent.close(); provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  }
});

test('non-JSON provider error bodies are sanitized as AgentProviderError without leaking body text', async () => {
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(500, {'Content-Type': 'text/plain'}).end('Request timed out ' + marker);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const agent = createAgent({...options, baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, agentTimeoutMs: 5000});
  try {
    await assert.rejects(agent.query({question: 'Synthetic provider failure'}), error => error instanceof AgentProviderError && !(error instanceof AgentTimeoutError) && !String(error).includes(marker));
  } finally {
    await agent.close(); provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  }
});

test('invalid final JSON raises AgentResponseError after bounded repairs', async () => {
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
      id: 'msg_invalid', type: 'message', role: 'assistant', stop_reason: 'end_turn',
      content: [{type: 'text', text: 'Not valid JSON ' + marker}],
    }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const agent = createAgent({...options, baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, agentTimeoutMs: 5000});
  try {
    await assert.rejects(agent.query({question: 'Synthetic invalid output'}), error => error instanceof AgentResponseError && error.statusCode === 502);
  } finally {
    await agent.close(); provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  }
});
