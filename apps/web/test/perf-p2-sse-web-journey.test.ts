import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import type {ClimateDayRecord,ClimateMonthResponse} from '@mote/shared/climate-map';
import {ApiError,createApi,type Api} from '../src/api.js';
import {ActivityMemoryResults} from '../src/ActivityMemoryResults.js';
import {ClimateMapPage} from '../src/plugins/climate-map/ClimateMapPage.js';
import {eventsStream} from '../src/lib/events-stream.js';
import {resources} from '../src/resource-cache.js';

configureLocale(()=> 'zh-CN');
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const settle=async()=>{await flush();await flush();await flush();};

function setupDom(t:import('node:test').TestContext){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/#/climate-map',pretendToBeVisual:true});
 let hidden=false;
 Object.defineProperty(dom.window.document,'hidden',{get:()=>hidden,configurable:true});
 const prior=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){
  prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
  Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 }
 const root=createRoot(dom.window.document.getElementById('root')!);
 t.after(async()=>{
  await act(async()=>root.unmount());
  dom.window.close();
  for(const [key,value] of prior){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}
 });
 return{
  dom,d:dom.window.document,root,
  async setHidden(next:boolean){hidden=next;await act(async()=>{dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));await settle();});},
 };
}

class MockSseHub{
 readonly connections:Array<{controller:ReadableStreamDefaultController<Uint8Array>;signal?:AbortSignal;url:string;headers:Headers}>=[];
 private readonly encoder=new TextEncoder();
 readonly raw=async(path:string,init?:RequestInit):Promise<Response>=>{
  assert.equal(path,'/api/events');
  let controller!:ReadableStreamDefaultController<Uint8Array>;
  const stream=new ReadableStream<Uint8Array>({start:value=>{controller=value;}});
  const connection={controller,signal:init?.signal??undefined,url:path,headers:new Headers(init?.headers)};
  this.connections.push(connection);
  init?.signal?.addEventListener('abort',()=>{try{controller.error(new DOMException('Aborted','AbortError'));}catch{/* Already closed. */}},{once:true});
  return new Response(stream,{status:200,headers:{'Content-Type':'text/event-stream'}});
 };
 send(index:number,event:string,data:unknown){
  this.connections[index]!.controller.enqueue(this.encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
 }
 fail(index:number){this.connections[index]!.controller.error(new Error('generated disconnect'));}
}

function makeDay(date:string,overrides:Partial<ClimateDayRecord>={}):ClimateDayRecord{
 return {
  date,weather:'blank',keyword:'',energy:null,pressure:null,summary:'',highlight:null,ownerNote:'',source:'empty',
  activityMix:{create:0,collab:0,life:0,chores:0},activities:[],evidence:[],evidenceCount:0,analyzedAt:null,updatedAt:'',analysisState:'quiet',...overrides,
 };
}

function monthResponse(days:Map<string,ClimateDayRecord>):ClimateMonthResponse{
 const list=[...days.values()];
 return {
  year:2026,month:12,timeZone:'Asia/Shanghai',today:'2026-12-21',modelConfigured:true,days:list,
  summary:{recordedDays:list.filter(day=>day.weather!=='blank').length,blankDays:list.filter(day=>day.weather==='blank').length,sunnyDays:0,stormDays:0,avgEnergy:null,avgPressure:null,counts:{flow:0,bright:0,calm:0,steady:0,tense:0,drained:0,blank:list.length}},
 };
}

test('Climate Map SSE journey: push under 500ms, offline fallback, reconnect and hidden pause',async t=>{
 const {d,root,setHidden}=setupDom(t);
 t.mock.timers.enable({apis:['setTimeout']});
 t.after(()=>t.mock.timers.reset());
 const hub=new MockSseHub();
 const days=new Map<string,ClimateDayRecord>([
  ['2026-12-19',makeDay('2026-12-19',{analysisState:'pending',evidenceCount:1})],
  ['2026-12-21',makeDay('2026-12-21')],
 ]);
 let monthCalls=0;
 const api={
  raw:hub.raw,
  request:async(path:string)=>{
   if(path.startsWith('/api/climate-map/month')){monthCalls++;return monthResponse(days);}
   if(path.startsWith('/api/climate-map/day/')){
    const date=path.split('/')[4]!.split('?')[0]!;
    return days.get(date)??makeDay(date);
   }
   throw new Error(`Unexpected path: ${path}`);
  },
 } as unknown as Api;

 await act(async()=>{root.render(React.createElement(ClimateMapPage,{api,onOpen:()=>{},onPage:()=>{}}));await settle();});
 assert.equal(monthCalls,1);
 assert.equal(hub.connections.length,1);
 hub.send(0,'ready',{revisions:{'climate-map':1},ts:Date.now()});
 await act(async()=>{await settle();});
 assert.equal(eventsStream(api).getStatus(),'online');
 assert.equal(d.querySelector('[data-climate-day="2026-12-19"]')!.getAttribute('data-analysis-state'),'pending');

 await act(async()=>{t.mock.timers.tick(15_000);await settle();});
 assert.equal(monthCalls,1,'online SSE must not run the old 8–15s pending poller');

 hub.fail(0);
 await act(async()=>{await settle();});
 assert.equal(eventsStream(api).getStatus(),'offline');
 await act(async()=>{t.mock.timers.tick(1_000);await settle();});
 assert.equal(hub.connections.length,2,'disconnect reconnects after the first 1s backoff');
 assert.equal(eventsStream(api).getStatus(),'connecting');
 await act(async()=>{t.mock.timers.tick(8_000);await settle();});
 assert.equal(monthCalls,2,'without a ready SSE connection the Phase 1 8s fallback returns');

 hub.send(1,'ready',{revisions:{'climate-map':1},ts:Date.now()});
 await act(async()=>{await settle();});
 assert.equal(eventsStream(api).getStatus(),'online');
 await act(async()=>{t.mock.timers.tick(15_000);await settle();});
 assert.equal(monthCalls,2,'reconnected stream suppresses high-frequency polling again');

 days.set('2026-12-19',makeDay('2026-12-19',{weather:'bright',keyword:'转晴',energy:82,source:'inferred',analysisState:'analyzed',evidenceCount:1,updatedAt:'generated-analyzed'}));
 const pushedAt=Date.now();
 hub.send(1,'revision',{domains:['climate-map'],revisions:{'climate-map':2},ts:Date.now()});
 await act(async()=>{await settle();});
 const pushElapsed=Date.now()-pushedAt;
 assert.equal(monthCalls,3,'revision push immediately revalidates the month');
 assert.equal(d.querySelector('[data-climate-day="2026-12-19"]')!.getAttribute('data-analysis-state'),'analyzed');
 assert.ok(pushElapsed<500,`pending to analyzed should take under 500ms, got ${pushElapsed}ms`);

 await setHidden(true);
 assert.equal(eventsStream(api).getStatus(),'offline');
 const hiddenConnections=hub.connections.length,hiddenMonthCalls=monthCalls;
 await act(async()=>{t.mock.timers.tick(60_000);await settle();});
 assert.equal(hub.connections.length,hiddenConnections,'hidden document keeps SSE disconnected with no reconnect loop');
 assert.equal(monthCalls,hiddenMonthCalls,'hidden document has no fallback polling either');
 await setHidden(false);
 assert.equal(hub.connections.length,hiddenConnections+1,'foreground return opens one shared replacement stream');
 hub.send(hiddenConnections,'ready',{revisions:{'climate-map':2},ts:Date.now()});
 await act(async()=>{await settle();});
 assert.equal(eventsStream(api).getStatus(),'online');
});

test('shared SSE reader preserves Bearer auth for same-origin and explicit native base URLs',async t=>{
 setupDom(t);
 const originalFetch=globalThis.fetch;
 const requests:Array<{url:string;authorization:string|null}>=[];
 globalThis.fetch=async(input,init)=>{
  const stream=new ReadableStream<Uint8Array>({
   start(controller){
    controller.enqueue(new TextEncoder().encode('event: ready\ndata: {"revisions":{"assistant":1},"ts":1}\n\n'));
   },
  });
  requests.push({url:String(input),authorization:new Headers(init?.headers).get('authorization')});
  return new Response(stream,{status:200,headers:{'Content-Type':'text/event-stream'}});
 };
 t.after(()=>{globalThis.fetch=originalFetch;});
 for(const connection of [{token:'generated-same-origin'},{token:'generated-native',baseUrl:'http://127.0.0.1:47832/central'}]){
  const api=createApi(connection);
  const stopStatus=eventsStream(api).subscribe(()=>{}),stopRevision=eventsStream(api).onRevision(()=>{});
  const deadline=Date.now()+1_000;
  while(eventsStream(api).getStatus()!=='online'){
   if(Date.now()>deadline)throw new Error('SSE did not become ready');
   await flush();
  }
  stopStatus();stopRevision();
 }
 assert.deepEqual(requests,[
  {url:'/api/events',authorization:'Bearer generated-same-origin'},
  {url:'http://127.0.0.1:47832/central/api/events',authorization:'Bearer generated-native'},
 ]);
});

test('plugin-builds revisions refresh the build list and Plugin Center inventory together',async t=>{
 setupDom(t);
 const hub=new MockSseHub(),requests:string[]=[];
 const api={raw:hub.raw,request:async(path:string)=>{requests.push(path);return {};}} as unknown as Api;
 const inventory=['/api/plugin-builds','/api/plugin-builds/bundled%3Aclimate-map','/api/plugins','/api/plugin-instances','/api/plugin-center','/api/features','/api/library/descriptor'];
 const paths=[...inventory,'/api/library/browse','/api/owner-questions','/api/memories'];
 const stops=paths.map(path=>resources(api).get(path).subscribe(()=>{}));
 stops.push(eventsStream(api).subscribe(()=>{}));
 t.after(()=>{for(const stop of stops)stop();});
 hub.send(0,'ready',{revisions:{'plugin-builds':17},ts:Date.now()});
 await settle();
 assert.deepEqual(requests.splice(0),paths,'ready establishes the initial baseline');
 const update={domains:['plugin-builds'],revisions:{'plugin-builds':18},ts:Date.now()};
 hub.send(0,'revision',update);
 await settle();
 assert.deepEqual(requests.splice(0),inventory,'all mounted plugin reads refresh and unrelated reads stay cached');
 hub.send(0,'revision',update);
 await settle();
 assert.deepEqual(requests,[],'duplicate revisions do not issue another read');
});

test('memory-results rechecks access when the activity still lists the same memory ID',async t=>{
 const {root,d}=setupDom(t);
 const hub=new MockSseHub();
 let withdrawn=false;
 const api={raw:hub.raw,request:async(path:string)=>{
  if(path.startsWith('/api/work-activity/memory%3Agenerated/memory-results?'))return {ids:['fixture'],total:1,nextCursor:null};
  assert.equal(path,'/api/memories/fixture');
  if(withdrawn)throw new ApiError('Generated withdrawal',410);
  return {id:'fixture',title:'Generated private result',status:'published'};
 }} as unknown as Api;
 await act(async()=>{
  root.render(React.createElement(ActivityMemoryResults,{api,workId:'memory:generated',cursors:[undefined],onCursors:()=>{},onOpen:()=>{},revision:0,onSettled:()=>{},live:false,version:'1'}));
  await settle();
 });
 assert.match(d.body.textContent!,/Generated private result/);
 await act(async()=>{hub.send(0,'ready',{revisions:{'memory-results':1},ts:Date.now()});await settle();});
 withdrawn=true;
 await act(async()=>{hub.send(0,'revision',{domains:['memory-results'],revisions:{'memory-results':2},ts:Date.now()});await settle();});
 assert.doesNotMatch(d.body.textContent!,/Generated private result/);
 assert.equal(d.querySelector('[data-activity-memory-id]'),null);
 assert.match(d.body.textContent!,/暂不可用/);
});
