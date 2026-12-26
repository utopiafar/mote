import {ProviderFailure} from '@mote/shared';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createServer as createTcpServer} from 'node:net';
import {once} from 'node:events';
import {StoreError} from '../src/evidence-store.js';
import {requestLocalJson} from '../src/local-http.js';

test('direct local health requests remain bounded, abortable and reject redirects before following them',async t=>{
  let redirects=0;
  const server=createServer((req,res)=>{
    req.resume();
    if(req.url==='/redirect'){res.writeHead(302,{Location:'/destination'});res.end();return;}
    if(req.url==='/destination'){redirects++;res.end('{}');return;}
    if(req.url==='/large'){res.end(JSON.stringify({generated:'x'.repeat(5000)}));return;}
    if(req.url==='/held')return;
    if(req.url==='/missing-offline'){res.end('{}');return;}
    res.end(JSON.stringify({execution:'local'}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const endpoint=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  assert.deepEqual(await requestLocalJson(endpoint+'/health',{signal:AbortSignal.timeout(1000),limit:4096}),{execution:'local'});
  await assert.rejects(requestLocalJson(endpoint+'/large',{signal:AbortSignal.timeout(1000),limit:4096}),/exceeds limit/);
  await assert.rejects(requestLocalJson(endpoint+'/redirect',{signal:AbortSignal.timeout(1000),limit:4096}));assert.equal(redirects,0);
  await assert.rejects(requestLocalJson(endpoint+'/held',{signal:AbortSignal.timeout(30),limit:4096}),{name:'AbortError'});
  assert.deepEqual(await requestLocalJson(endpoint+'/missing-offline',{signal:AbortSignal.timeout(1000),requireOfflineExecution:true}),{});
  await assert.rejects(()=>requestLocalJson('file:///etc/passwd',{signal:AbortSignal.timeout(1000)}),/HTTP\(S\) endpoint/);
});

test('only explicit local not-started receipts release an unavailable-provider guard',async t=>{
 const server=createServer((req,res)=>{req.resume();res.writeHead(503,req.url==='/known'?{'X-Mote-Execution':'local','X-Mote-Execution-Started':'false'}:req.url==='/untrusted'?{'X-Mote-Execution-Started':'false'}:{});res.end('{}');});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise<void>(r=>server.close(()=>r())));
 const url='http://127.0.0.1:'+(server.address() as {port:number}).port;
 for(const [path,offline,known] of [['/known',true,true],['/known',false,true],['/untrusted',true,true],['/ambiguous',true,false]] as const)await assert.rejects(requestLocalJson(url+path,{signal:AbortSignal.timeout(1000),requireOfflineExecution:offline}),(error:any)=>error instanceof ProviderFailure&&error.details.code==='provider_unavailable'&&(error.details.executionStarted===false)===known);
});

test('an early worker busy response stops original streaming and retains its typed receipt',async t=>{
 let yielded=0,closed=false;
 const server=createServer((_req,res)=>{res.writeHead(429,{'X-Mote-Execution':'local','X-Mote-Execution-Started':'false','Retry-After':'5'});res.end('{}');});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
 const body=(async function*(){try{for(let i=0;i<100;i++){yielded++;yield Buffer.alloc(64*1024);await new Promise(r=>setTimeout(r,2));}}finally{closed=true;}})();
 await assert.rejects(requestLocalJson('http://127.0.0.1:'+(server.address() as {port:number}).port+'/ocr',{method:'POST',headers:{'Content-Length':String(100*64*1024)},body,signal:AbortSignal.timeout(2000)}),e=>e instanceof ProviderFailure&&e.details.code==='rate_limited'&&e.details.executionStarted===false&&e.details.retryAfterMs===5000);
 for(let i=0;i<20&&!closed;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(closed,true);assert.ok(yielded<100,'A rejected request must not continue consuming the original');
});

test('early worker 429/503 rejection preserves typed unstarted failure and waits for async onResponseHeaders across ECONNRESET and streaming EPIPE',async t=>{
 for(const [status,expectedCode] of [[429,'rate_limited'],[503,'provider_unavailable']] as const){
  let headersObserved=0,headersSettled=false,settled=false;
  let releaseHeaders!:()=>void;
  const headersStarted=new Promise<void>(r=>{releaseHeaders=r;});
  let unlockHook!:()=>void;
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const server=createTcpServer(socket=>{
   let head=Buffer.alloc(0);
   const onData=(chunk:Buffer)=>{
    head=Buffer.concat([head,chunk]);
    if(!head.includes('\r\n\r\n'))return;
    socket.off('data',onData);
    socket.pause();
    const payload='{"status":"waiting","execution":"not_started"}';
    const response=`HTTP/1.0 ${status} Reject\r\nContent-Type: application/json\r\nX-Mote-Execution: local\r\nX-Mote-Execution-Started: false\r\n${status===429?'Retry-After: 5\r\n':''}Content-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`;
    socket.write(response,()=>socket.resetAndDestroy());
   };
   socket.on('data',onData);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{unlockHook();await new Promise<void>(r=>server.close(()=>r()));});
  const payload=Buffer.alloc(32*1024+512,0x41);
  const pending=requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
   method:'POST',
   headers:{'Content-Type':'multipart/form-data; boundary=x','Content-Length':String(payload.length)},
   body:(async function*(){yield payload;})(),
   signal:AbortSignal.timeout(2000),
   requireOfflineExecution:true,
   onResponseHeaders:async()=>{headersObserved++;releaseHeaders();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await headersStarted;
  // Wait past TCP RST delivery to prove ECONNRESET cannot settle requestLocalJson before the async header hook finishes.
  await new Promise(r=>setTimeout(r,20));
  assert.equal(settled,false,'requestLocalJson must not settle before async onResponseHeaders completes');
  unlockHook();
  await assert.rejects(
   pending,
   (error:unknown)=>error instanceof ProviderFailure&&error.details.code===expectedCode&&error.details.executionStarted===false&&error.diagnostic?.httpStatus===status&&(status!==429||error.details.retryAfterMs===5000),
  );
  assert.equal(headersObserved,1);
  assert.equal(headersSettled,true,'async onResponseHeaders must settle before requestLocalJson rejects');
 }
 // Multi-chunk streaming upload: early 429 close must not turn into EPIPE and must still wait for async onResponseHeaders.
 {
  let yielded=0,closed=false,settled=false,headersSettled=false;
  let notifyHook!:()=>void,unlockHook!:()=>void;
  const hookEntered=new Promise<void>(r=>{notifyHook=r;});
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const streamServer=createTcpServer(socket=>{
   let head=Buffer.alloc(0);
   const onData=(chunk:Buffer)=>{
    head=Buffer.concat([head,chunk]);
    if(!head.includes('\r\n\r\n'))return;
    socket.off('data',onData);
    socket.pause();
    const body='{"status":"waiting","execution":"not_started"}';
    socket.write(`HTTP/1.0 429 Busy\r\nContent-Type: application/json\r\nX-Mote-Execution: local\r\nX-Mote-Execution-Started: false\r\nRetry-After: 5\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,()=>socket.resetAndDestroy());
   };
   socket.on('data',onData);
  });
  streamServer.listen(0,'127.0.0.1');await once(streamServer,'listening');
  t.after(async()=>{unlockHook();await new Promise<void>(r=>streamServer.close(()=>r()));});
  const streamingBody=(async function*(){try{for(let i=0;i<100;i++){yielded++;yield Buffer.alloc(64*1024);await new Promise(r=>setTimeout(r,2));}}finally{closed=true;}})();
  const pending=requestLocalJson(`http://127.0.0.1:${(streamServer.address() as {port:number}).port}/transcribe`,{
   method:'POST',headers:{'Content-Type':'application/octet-stream','Content-Length':String(100*64*1024)},
   body:streamingBody,signal:AbortSignal.timeout(2000),requireOfflineExecution:true,
   onResponseHeaders:async()=>{notifyHook();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await hookEntered;
  await new Promise(r=>setTimeout(r,20));
  assert.equal(settled,false,'streaming rejection must not settle via EPIPE before async onResponseHeaders finishes');
  unlockHook();
  await assert.rejects(
   pending,
   (error:unknown)=>error instanceof ProviderFailure&&error.details.code==='rate_limited'&&error.details.executionStarted===false&&error.details.retryAfterMs===5000&&error.diagnostic?.httpStatus===429,
  );
  for(let i=0;i<20&&!closed;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(headersSettled,true);
  assert.equal(closed,true);
  assert.ok(yielded<100,'early rejection must stop streaming the original body');
 }
 // Cancel path: aborting signal during async onRequest never opens HTTP, and aborting mid-stream stops reading body.
 {
  let requests=0;
  const cancelServer=createServer((req,_res)=>{requests++;req.resume();});
  cancelServer.listen(0,'127.0.0.1');await once(cancelServer,'listening');
  t.after(async()=>{cancelServer.closeAllConnections();await new Promise<void>(r=>cancelServer.close(()=>r()));});
  const base=`http://127.0.0.1:${(cancelServer.address() as {port:number}).port}`;
  const preAbort=new AbortController();
  await assert.rejects(
   requestLocalJson(base+'/transcribe',{
    method:'POST',signal:preAbort.signal,
    onRequest:async()=>{preAbort.abort();},
   }),
   {name:'AbortError'},
  );
  assert.equal(requests,0,'aborting during async onRequest must not transmit a request');
  let yielded=0,closed=false;
  const midAbort=new AbortController();
  const slowBody=(async function*(){try{for(let i=0;i<100;i++){yielded++;yield Buffer.alloc(16*1024);if(i===1)midAbort.abort();await new Promise(r=>setTimeout(r,5));}}finally{closed=true;}})();
  await assert.rejects(
   requestLocalJson(base+'/transcribe',{
    method:'POST',headers:{'Content-Length':String(100*16*1024)},body:slowBody,signal:midAbort.signal,
   }),
   {name:'AbortError'},
  );
  for(let i=0;i<20&&!closed;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(closed,true);assert.ok(yielded<100);
 }
 // A normal 200 JSON response must also retain its body while async onResponseHeaders settles.
 let okSettled=false;
 const okServer=createServer((req,res)=>{req.resume();req.on('end',()=>{res.writeHead(200,{'Content-Type':'application/json','X-Mote-Execution':'local'});res.end(JSON.stringify({ok:true}));});});
 okServer.listen(0,'127.0.0.1');await once(okServer,'listening');
 t.after(async()=>{okServer.closeAllConnections();await new Promise<void>(r=>okServer.close(()=>r()));});
 const okResult=await requestLocalJson(`http://127.0.0.1:${(okServer.address() as {port:number}).port}/transcribe`,{
  method:'POST',headers:{'Content-Type':'application/octet-stream','Content-Length':'4'},
  body:(async function*(){yield Buffer.from('test');})(),
  signal:AbortSignal.timeout(2000),requireOfflineExecution:true,
  onResponseHeaders:async()=>{await new Promise(r=>setTimeout(r,10));okSettled=true;},
 });
 assert.deepEqual(okResult,{ok:true});
 assert.equal(okSettled,true);
});

test('2xx async onResponseHeaders owns settlement across disconnect, abort, hook rejection and upload failure without uncaught errors',async t=>{
 const uncaught:unknown[]=[];
 const onUncaught=(error:unknown)=>{uncaught.push(error);};
 process.on('uncaughtException',onUncaught);
 t.after(()=>{process.off('uncaughtException',onUncaught);});

 // 1. 200 OK partial body + TCP RST or premature FIN during pending onResponseHeaders.
 for(const mode of ['rst','fin'] as const){
  let settled=false,headersSettled=false;
  let notifyHook!:()=>void,unlockHook!:()=>void;
  const hookEntered=new Promise<void>(r=>{notifyHook=r;});
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const server=createTcpServer(socket=>{
   socket.once('data',()=>{
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"partial":',()=>{
     setTimeout(()=>{if(mode==='rst')socket.resetAndDestroy();else socket.end();},5);
    });
   });
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{unlockHook();await new Promise<void>(r=>server.close(()=>r()));});
  const pending=requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
   method:'POST',headers:{'Content-Length':'4'},body:(async function*(){yield Buffer.from('test');})(),
   signal:AbortSignal.timeout(2000),
   onResponseHeaders:async()=>{notifyHook();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await hookEntered;
  await new Promise(r=>setTimeout(r,25));
  assert.equal(settled,false,`200+${mode} must not settle before async onResponseHeaders completes`);
  unlockHook();
  await assert.rejects(pending,(error:unknown)=>error instanceof Error&&(error as NodeJS.ErrnoException).code==='ECONNRESET');
  assert.equal(headersSettled,true);
 }

 // 2. 200 OK open body + signal.abort() during pending onResponseHeaders preserves AbortError and waits for hook.
 {
  let settled=false,headersSettled=false;
  let notifyHook!:()=>void,unlockHook!:()=>void;
  const hookEntered=new Promise<void>(r=>{notifyHook=r;});
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const server=createServer((req,res)=>{req.resume();res.writeHead(200,{'Content-Type':'application/json'});res.flushHeaders();});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{unlockHook();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const ac=new AbortController();
  const pending=requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
   method:'POST',headers:{'Content-Length':'4'},body:(async function*(){yield Buffer.from('test');})(),
   signal:ac.signal,
   onResponseHeaders:async()=>{notifyHook();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await hookEntered;
  ac.abort();
  await new Promise(r=>setTimeout(r,25));
  assert.equal(settled,false,'200 open + abort must wait for async onResponseHeaders before settling');
  unlockHook();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(headersSettled,true);
 }

 // 3. 200 OK already-completed body + signal.abort() during pending onResponseHeaders still rejects with AbortError.
 {
  let settled=false,headersSettled=false;
  let notifyHook!:()=>void,unlockHook!:()=>void;
  const hookEntered=new Promise<void>(r=>{notifyHook=r;});
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const server=createServer((req,res)=>{req.resume();req.on('end',()=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true}));});});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{unlockHook();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const ac=new AbortController();
  const pending=requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
   method:'POST',headers:{'Content-Length':'4'},body:(async function*(){yield Buffer.from('test');})(),
   signal:ac.signal,
   onResponseHeaders:async()=>{notifyHook();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await hookEntered;
  ac.abort();
  await new Promise(r=>setTimeout(r,25));
  assert.equal(settled,false,'200 complete + abort must wait for async onResponseHeaders before settling');
  unlockHook();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(headersSettled,true);
 }

 // 4. 200 OK + onResponseHeaders rejecting preserves the real hook error and stops/cleans up streaming upload & socket.
 {
  let yielded=0,closed=false,socketClosed=false;
  const server=createServer((req,res)=>{
   req.resume();
   res.socket?.once('close',()=>{socketClosed=true;});
   res.writeHead(200,{'Content-Type':'application/json'});
   res.flushHeaders();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const body=(async function*(){try{for(let i=0;i<100;i++){yielded++;yield Buffer.alloc(16*1024);await new Promise(r=>setTimeout(r,3));}}finally{closed=true;}})();
  await assert.rejects(
   requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
    method:'POST',headers:{'Content-Length':String(100*16*1024)},body,signal:AbortSignal.timeout(2000),
    onResponseHeaders:async()=>{await new Promise(r=>setTimeout(r,10));throw new Error('synthetic_header_hook_db_failure');},
   }),
   /synthetic_header_hook_db_failure/,
  );
  for(let i=0;i<30&&(!closed||!socketClosed);i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(closed,true,'rejected 200 onResponseHeaders must abort streaming upload');
  assert.ok(yielded<100);
  assert.equal(socketClosed,true,'rejected 200 onResponseHeaders must close the HTTP connection');
 }

 // 5. 200 OK headers while upload fails (Local upload size changed) preserves the real StoreError(409) after hook settles.
 {
  let settled=false,headersSettled=false;
  let notifyHook!:()=>void,unlockHook!:()=>void;
  const hookEntered=new Promise<void>(r=>{notifyHook=r;});
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const server=createTcpServer(socket=>{
   let head=Buffer.alloc(0);
   const onData=(chunk:Buffer)=>{
    head=Buffer.concat([head,chunk]);
    if(!head.includes('\r\n\r\n'))return;
    socket.off('data',onData);
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
   };
   socket.on('data',onData);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{unlockHook();await new Promise<void>(r=>server.close(()=>r()));});
  const shortBody=(async function*(){
   yield Buffer.from('0123456789');
   await hookEntered;
  })();
  const pending=requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
   method:'POST',headers:{'Content-Length':'1000'},body:shortBody,signal:AbortSignal.timeout(2000),
   onResponseHeaders:async()=>{notifyHook();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await hookEntered;
  await new Promise(r=>setTimeout(r,25));
  assert.equal(settled,false,'upload size mismatch during 200 headers must wait for async onResponseHeaders');
  unlockHook();
  await assert.rejects(pending,(error:unknown)=>error instanceof StoreError&&error.statusCode===409&&/Local upload size changed/.test(error.message));
  assert.equal(headersSettled,true);
 }

 // 6. Non-2xx (429/503) during pending onResponseHeaders: signal.abort() preserves typed ProviderFailure and hook rejection preserves DB error.
 {
  let settled=false,headersSettled=false;
  let notifyHook!:()=>void,unlockHook!:()=>void;
  const hookEntered=new Promise<void>(r=>{notifyHook=r;});
  const hookGate=new Promise<void>(r=>{unlockHook=r;});
  const server=createServer((req,res)=>{
   req.resume();
   res.writeHead(429,{'X-Mote-Execution':'local','X-Mote-Execution-Started':'false','Retry-After':'5'});
   res.end('{}');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{unlockHook();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const ac=new AbortController();
  const pending=requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
   method:'POST',headers:{'Content-Length':'4'},body:(async function*(){yield Buffer.from('test');})(),
   signal:ac.signal,
   onResponseHeaders:async()=>{notifyHook();await hookGate;headersSettled=true;},
  });
  pending.then(()=>{settled=true;},()=>{settled=true;});
  await hookEntered;
  ac.abort();
  await new Promise(r=>setTimeout(r,25));
  assert.equal(settled,false,'non-2xx + abort must wait for async onResponseHeaders before settling');
  unlockHook();
  await assert.rejects(
   pending,
   (error:unknown)=>error instanceof ProviderFailure&&error.details.code==='rate_limited'&&error.details.executionStarted===false&&error.details.retryAfterMs===5000&&error.diagnostic?.httpStatus===429,
  );
  assert.equal(headersSettled,true);

  await assert.rejects(
   requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
    method:'POST',headers:{'Content-Length':'4'},body:(async function*(){yield Buffer.from('test');})(),
    signal:AbortSignal.timeout(2000),
    onResponseHeaders:async()=>{await new Promise(r=>setTimeout(r,10));throw new Error('synthetic_non2xx_db_failure');},
   }),
   /synthetic_non2xx_db_failure/,
  );
 }

 // 7. 200 OK invalid JSON rejects with SyntaxError rather than hanging or masking the parse error.
 {
  const server=createServer((req,res)=>{req.resume();req.on('end',()=>{res.writeHead(200,{'Content-Type':'application/json'});res.end('{invalid');});});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  await assert.rejects(
   requestLocalJson(`http://127.0.0.1:${(server.address() as {port:number}).port}/transcribe`,{
    method:'POST',headers:{'Content-Length':'4'},body:(async function*(){yield Buffer.from('test');})(),
    signal:AbortSignal.timeout(2000),
    onResponseHeaders:async()=>{await new Promise(r=>setTimeout(r,10));},
   }),
   SyntaxError,
  );
 }

 assert.deepEqual(uncaught,[],'no uncaught error event may escape during async response header handling');
});
