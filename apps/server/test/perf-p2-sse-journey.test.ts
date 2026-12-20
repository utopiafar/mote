import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {registerNavStateRoutes} from '../src/nav-state.js';
import {bumpProjection,projectionRevisionSubscriberCount} from '../src/projection-revisions.js';

const owner='generated-sse-owner';

type StreamEvent={event:string;data:Record<string,unknown>};

function eventReader(body:ReadableStream<Uint8Array>){
 const reader=body.getReader(),decoder=new TextDecoder();
 let buffer='';
 return async function next():Promise<StreamEvent>{
  for(;;){
   const boundary=buffer.indexOf('\n\n');
   if(boundary>=0){
    const block=buffer.slice(0,boundary);
    buffer=buffer.slice(boundary+2);
    if(block.split('\n').every(line=>line.startsWith(':')))continue;
    let event='message';
    const data:string[]=[];
    for(const line of block.split('\n')){
     if(line.startsWith('event:'))event=line.slice(6).trimStart();
     else if(line.startsWith('data:'))data.push(line.slice(5).trimStart());
    }
    return {event,data:JSON.parse(data.join('\n')) as Record<string,unknown>};
   }
   const {done,value}=await reader.read();
   if(done)throw new Error('SSE stream ended before the next event');
   buffer+=decoder.decode(value,{stream:true});
  }
 };
}

async function waitFor(check:()=>boolean):Promise<void>{
 const deadline=Date.now()+2_000;
 while(!check()){
  if(Date.now()>deadline)throw new Error('Timed out waiting for SSE cleanup');
  await new Promise(resolve=>setTimeout(resolve,10));
 }
}

test('owner SSE journey coalesces projection bursts and releases every listener on disconnect',async t=>{
 const app=Fastify();
 app.addHook('onRequest',async(request,reply)=>{
  if(request.url.startsWith('/api/')&&request.headers.authorization!==`Bearer ${owner}`)return reply.code(401).send({error:'unauthorized'});
 });
 const events=registerNavStateRoutes(app,{read:()=>({body:'{"revisions":{},"badges":{}}',etag:'"generated"'})});
 const origin=await app.listen({host:'127.0.0.1',port:0});
 const controller=new AbortController();
 t.after(async()=>{controller.abort();events.close();await app.close();});

 const denied=await fetch(origin+'/api/events');
 assert.equal(denied.status,401);
 const response=await fetch(origin+'/api/events',{headers:{authorization:`Bearer ${owner}`},signal:controller.signal});
 assert.equal(response.status,200);
 assert.match(response.headers.get('content-type')??'',/^text\/event-stream/);
 assert.equal(response.headers.get('cache-control'),'no-cache');
 assert.equal(response.headers.get('x-accel-buffering'),'no');
 assert.ok(response.body);
 const next=eventReader(response.body);
 const ready=await next();
 assert.equal(ready.event,'ready');
 assert.equal((ready.data.revisions as Record<string,number>)['climate-map'],0);
 assert.equal(events.activeConnections,1);
 const listenersBeforeDisconnect=projectionRevisionSubscriberCount();

 const started=Date.now();
 const revisions={
  'climate-map':bumpProjection('climate-map'),
  assistant:bumpProjection('assistant'),
  'plugin-builds':bumpProjection('plugin-builds'),
 };
 const pushed=await next();
 const elapsed=Date.now()-started;
 assert.equal(pushed.event,'revision');
 assert.deepEqual(pushed.data.domains,['assistant','climate-map','plugin-builds']);
 assert.deepEqual(pushed.data.revisions,revisions);
 assert.equal(typeof pushed.data.ts,'number');
 assert.ok(elapsed>=200&&elapsed<1_500,`burst should arrive after one 250ms debounce, got ${elapsed}ms`);

 controller.abort();
 await waitFor(()=>events.activeConnections===0&&projectionRevisionSubscriberCount()===listenersBeforeDisconnect-1);
 assert.equal(events.activeConnections,0);
 assert.equal(projectionRevisionSubscriberCount(),listenersBeforeDisconnect-1);
});
