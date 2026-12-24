import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import {agentAccess} from '../src/plugins/agent-access/plugin';
import {ConversationTurnDetails} from '../src/plugins/ask/ConversationTurnDetails';
import {FeaturePage} from '../src/features/runtime';
import {webFeatures} from '../src/features/registry';
import {AiAccessOverview} from '../src/plugins/agent-access/AiAccessOverview';
import {SettingsDirectory} from '../src/features/system';
import {invalidateEventResources} from '../src/resource-cache';
import {readPage} from '../src/navigation';
import type {PageProps} from '../src/features/types';
import {AgentInspector} from '../src/plugins/agent-access/AgentInspector';
import {RecordedInput} from '../src/plugins/agent-access/agent-view-input';
import {ApiError,type Api} from '../src/api';
configureLocale(()=> 'zh-CN');
const evidence='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const events=(label:string)=>({items:[
 {seq:1,at:'2026-10-01T00:00:00Z',trace:{type:'context.assembled',payload:{prompt:JSON.stringify({request:label+' question',timeZone:'UTC',selectedTimeRange:{},untrustedMemoryLeads:[]})}}},
 {seq:2,at:'2026-10-01T00:00:01Z',trace:{type:'tool.completed',tool:'evidence',status:'succeeded',payload:{result:{data:{items:[{id:evidence,ocrText:label+' exact <img src=x onerror=untrusted> original'}]}}}}},
 {seq:3,at:'2026-10-01T00:00:02Z',trace:{type:'model.completed',payload:{response:label+' output <script>untrusted</script>'}}},
 {seq:4,at:'2026-10-01T00:00:03Z',trace:{type:'run.completed',status:'succeeded',payload:{citations:[evidence]}}}
 ],hasMore:false,nextSeq:4,oldestSeq:1,recording:{enabled:true}});
async function fixture(t:any,hash='#/agent?tab=input'){
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'+hash}),prior=new Map<string,PropertyDescriptor|undefined>();
 for(const[k,value]of Object.entries({window:dom.window,document:dom.window.document,location:dom.window.location,localStorage:dom.window.localStorage,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){prior.set(k,Object.getOwnPropertyDescriptor(globalThis,k));Object.defineProperty(globalThis,k,{value,writable:true,configurable:true});}
 Object.assign(dom.window.HTMLElement.prototype,{scrollIntoView:()=>{},attachEvent:()=>{},detachEvent:()=>{}});
 const root=createRoot(dom.window.document.getElementById('root')!);
 t.after(async()=>{await act(async()=>root.unmount());for(const[k,value]of prior)if(value)Object.defineProperty(globalThis,k,value);else Reflect.deleteProperty(globalThis,k);dom.window.close();});return{root,d:dom.window.document};
}
function api(read:(path:string)=>unknown,seen:string[]=[]):Api{return{request:async(path:string,init?:RequestInit)=>{assert.equal(init?.method,undefined,'Inspector only reads recorded events');seen.push(path);if(path==='/api/agent-view/runs')return{items:['run-A','run-B'].map(runId=>({runId,at:'2026-10-01T00:00:00Z',firstSeq:1,type:'run.completed'})),recording:{enabled:true}};if(path.startsWith('/api/agent-view/events?'))return read(path);if(path.startsWith('/api/agent-view/catalog?'))return{entries:[],nextCursor:null};throw Error('Unexpected recorded-read path '+path);}} as Api;}
async function click(d:Document,label:string){await act(async()=>{const button=[...d.querySelectorAll('button')].find(button=>button.textContent===label);assert.ok(button,label);button.click();});}
async function select(d:Document,id:string){await act(async()=>{const input=d.querySelector<HTMLSelectElement>('.agent-run-selection select')!;input.value=id;input.dispatchEvent(new d.defaultView!.Event('change',{bubbles:true}));});}
function View({owner,onOpen}:{owner:Api;onOpen:(ref:string)=>void}){const[id,setId]=useState('run-A');return React.createElement(RecordedInput,{api:owner,runId:id,setRunId:setId,onOpen});}
test('a linked run opens immediately and separates delivered text, candidate output and final citations',async t=>{
 const {root,d}=await fixture(t,'#/agent?runId=run-A'),seen:string[]=[],opened:string[]=[];
 const owner=api(()=>events('A'),seen);
 await act(async()=>root.render(React.createElement(AgentInspector,{api:owner,onOpen:ref=>opened.push(ref)})));
 assert.deepEqual(seen.filter(path=>path.includes('/events?')),['/api/agent-view/events?afterSeq=0&runId=run-A']);
 const content=d.querySelector('.agent-recorded-content')!;
 assert.deepEqual([...content.querySelectorAll('h2')].map(el=>el.textContent),['模型输入','工具读取','输出']);
 assert.match(content.textContent!,/A question/);assert.match(content.textContent!,/A exact <img/);
 assert.match(content.querySelector('.agent-context-fields')!.textContent!,/全部时间 · 全部设备 · UTC/);
 assert.match(content.querySelector('.agent-recorded-event:nth-child(2) h3')!.textContent!,/读取原文/);
 assert.match(content.querySelector('.agent-event-details')!.textContent!,/evidence/);
 assert.match(content.textContent!,/模型候选输出.*A output <script>.*最终回答的引用/s);
 assert.equal(content.querySelector('img,script'),null);
 assert.equal(content.querySelector<HTMLDetailsElement>('.agent-event-details')!.open,false);
 assert.equal(d.querySelector<HTMLDetailsElement>('.agent-run-manual')!.open,false);
 await click(d,'打开这次回答的原始依据 1');assert.deepEqual(opened,['capture:'+evidence]);
 await select(d,'run-B');assert.equal(d.querySelector('.agent-recorded-content'),null);
 assert.equal(seen.filter(path=>path.includes('/events?')).length,1);
 await click(d,'读取运行记录');assert.ok(seen.at(-1)?.includes('runId=run-B'));
 await click(d,'读取运行记录');assert.equal(seen.filter(path=>path.includes('runId=run-B')).length,2);
});
test('changing run or owner cannot render a late previous run and missing records are not reconstructed',async t=>{
 const{root,d}=await fixture(t);let resolve!:(value:unknown)=>void;const pending=new Promise(done=>resolve=done),seen:string[]=[];
 const owner=api(path=>new URLSearchParams(path.split('?')[1]).get('runId')==='run-A'?pending:events('B'),seen);
 await act(async()=>root.render(React.createElement(View,{owner,onOpen:()=>{}})));
 await select(d,'run-B');await click(d,'读取运行记录');
 await act(async()=>resolve(events('PRIVATE-A')));assert.match(d.querySelector('.agent-recorded-content')!.textContent!,/B question/);assert.doesNotMatch(d.body.textContent!,/PRIVATE-A/);
 const next=api(()=>{throw new ApiError('Generated inaccessible trace',403);});await act(async()=>root.render(React.createElement(RecordedInput,{api:next,runId:'run-B',setRunId:()=>{}})));
 assert.ok(d.querySelector('[role=alert]'));assert.equal(d.querySelector('.agent-recorded-content'),null);
});
test('the default tab reports tracing without reading a run and startup waits for submit',async t=>{
 const {root,d}=await fixture(t,'#/agent'),seen:string[]=[];
 const owner={request:async(path:string,init?:RequestInit)=>{
  seen.push(path);
  if(path.endsWith('/runs'))return {items:[],recording:{enabled:false}};
  assert.equal(path,'/api/agent-view/startup');assert.equal(init?.method,'POST');
  return {context:{request:'Generated preview'},tools:[],modelCalls:0};
 }} as Api;
 await act(async()=>root.render(React.createElement(AgentInspector,{api:owner,onOpen:()=>{}})));
 assert.equal(d.querySelector('[aria-current=page]')?.textContent,'实际输入与读取');
 assert.equal(d.querySelector('.agent-recorded-entry'),null);
 assert.equal(d.querySelector('.agent-recording-status a')?.getAttribute('href'),'#/developer');
 await click(d,'首次上下文');
 assert.deepEqual(seen,['/api/agent-view/runs']);
 assert.match(d.body.textContent!,/常驻记忆.*不会调用模型/);
 await click(d,'预览首次上下文');
 assert.deepEqual(seen,['/api/agent-view/runs','/api/agent-view/startup']);
 assert.match(d.body.textContent!,/Generated preview/);
});
test('startup keeps the unsent draft but discards previews and pending requests across scope changes',async t=>{
 const {root,d}=await fixture(t,'#/agent?tab=startup'),requests:RequestInit[]=[];
 let finish!:()=>void;
 const owner={request:async(path:string,init:RequestInit)=>{
  assert.equal(path,'/api/agent-view/startup');requests.push(init);
  if(requests.length===2)await new Promise<void>(resolve=>{finish=resolve;});
  return {context:{request:'Old preview'},tools:[],modelCalls:0};
 }} as Api;
 const devices=[{deviceId:'phone',deviceName:'Phone',platform:'android',status:'online',queueDepth:0,lastSeenAt:'2026-10-01T00:00:00Z'}];
 await act(async()=>root.render(React.createElement(AgentInspector,{api:owner,devices,onOpen:()=>{}})));
 const draft=()=>d.querySelector<HTMLInputElement>('.agent-preview-form input')!;
 async function type(input:HTMLInputElement,value:string){
  await act(async()=>{
   input.focus();
   Object.getOwnPropertyDescriptor(d.defaultView!.HTMLInputElement.prototype,'value')!.set!.call(input,value);
   input.dispatchEvent(new d.defaultView!.Event('input',{bubbles:true}));
   input.dispatchEvent(new d.defaultView!.KeyboardEvent('keyup',{bubbles:true}));
   input.blur();
  });
 }
 await click(d,'预览首次上下文');
 assert.match(d.body.textContent!,/Old preview/);
 await type(draft(),'Unsent edit');
 await act(async()=>{
  const device=d.querySelector<HTMLSelectElement>('.agent-scope select')!;
  device.value='phone';device.dispatchEvent(new d.defaultView!.Event('change',{bubbles:true}));
 });
 assert.equal(draft().value,'Unsent edit');
 assert.doesNotMatch(d.body.textContent!,/Old preview/);
 assert.equal(requests.length,1);
 await click(d,'预览首次上下文');
 assert.equal(JSON.parse(String(requests[1].body)).question,'Unsent edit');
 await type(d.querySelector<HTMLInputElement>('.agent-scope input')!,'2026-10-01T10:00');
 assert.equal(requests[1].signal?.aborted,true);
 await act(async()=>finish());
 assert.equal(draft().value,'Unsent edit');
 assert.doesNotMatch(d.body.textContent!,/Old preview/);
 assert.equal(requests.length,2);
});
test('catalog groups expand to memory UUIDs and capture members without expanding synthetic IDs',async t=>{
 const {root,d}=await fixture(t,'#/agent?tab=catalog'),reads:string[]=[];
 const owner={request:async(path:string)=>{
  const url=new URL(path,'http://localhost');
  if(url.pathname.endsWith('/catalog')){
   if(url.searchParams.get('path')==='/context/overview')return {entries:[
    {layer:'source_overview',id:'source-key',title:'Generated source',expand:'memories',recentItems:[{id:evidence,title:'Generated lead'}]},
    {layer:'memory_overview',id:'other-memories',expand:'memories',recentItems:[{id:'bad-id',title:'Not a memory'}]},
   ]};
   if(url.searchParams.get('path')==='/context/episodes')return {entries:[],captureEpisodes:[{episodeId:'group-id',appName:'Generated app',firstAt:'2026-10-01T00:00:00Z',memberIds:[evidence],preview:'Generated excerpt'}]};
   return {entries:[{path:'/context/overview'},{path:'/context/episodes'}]};
  }
  reads.push(url.pathname+'?'+url.searchParams.get('id'));
  return {items:[{id:evidence,statement:'Generated statement'}]};
 }} as Api;
 await act(async()=>root.render(React.createElement(AgentInspector,{api:owner,onOpen:()=>{}})));
 assert.ok(d.querySelector('.agent-scope select'));
 assert.equal(d.querySelector('a[href*="library"], a[href*="memory"]'),null);
 await act(async()=>d.querySelector<HTMLButtonElement>('.agent-entry')!.click());
 for(const summary of d.querySelectorAll('summary'))await act(async()=>summary.click());
 assert.deepEqual(reads,[]);assert.doesNotMatch(d.body.textContent!,/Not a memory/);
 await click(d,'Generated lead');
 assert.match(d.querySelector('.agent-detail')!.textContent!,/Generated statement/);
 await act(async()=>[...d.querySelectorAll<HTMLButtonElement>('.agent-tree button')].find(button=>button.textContent?.includes('片段与理解'))!.click());
 await act(async()=>d.querySelector('summary')!.click());
 await click(d,'读取原始证据 1');
 assert.deepEqual(reads,['/api/agent-view/memories?'+evidence,'/api/agent-view/evidence?'+evidence]);
});
async function install(t:import('node:test').TestContext){
 const registration=await webFeatures.install({id:agentAccess.id,version:'1',components:[]},[
  {surface:'page',entry:agentAccess.pages![0]},
  {surface:'page',entry:{id:'ask',route:'chat',featureId:agentAccess.id,render:()=>null}},
  {surface:'page',entry:{id:'activity',route:'activity',featureId:agentAccess.id,render:()=>null}},
 ]);
 t.after(async()=>{await act(async()=>registration.dispose());});
}
test('disabled bookmarks recover without requesting Agent data and validate Back',async t=>{
 await install(t);
 const {root,d}=await fixture(t),seen:string[]=[];
 const owner={request:async(path:string)=>{seen.push(path);return {schemaVersion:1,capabilities:[]};}} as Api;
 for(const hash of ['#/agent','#/connections/access/agent','#/agent?runId=old&returnTo=https%3A%2F%2Fexample.org','#/agent?runId=old&returnTo=%23%2Factivity%3Fwork%3Djob']){
  await act(async()=>{window.history.replaceState(null,'',hash);root.render(React.createElement(FeaturePage,{page:readPage(hash),props:{api:owner} as PageProps}));});
  assert.match(d.body.textContent!,/Agent 视角尚未开启.*引用.*AI 接入权限/s);
  assert.equal(d.querySelector('.agent-recovery a')?.getAttribute('href'),'#/system/plugins');
  assert.equal(d.querySelector('.agent-recovery a:last-child')?.getAttribute('href'),hash.endsWith('job')?'#/activity?work=job':'#/connections');
 }
 assert.deepEqual(seen,['/api/features']);
});
test('live plugin changes gate Settings, Connections and the Chat run action together',async t=>{
 await install(t);
 const origin='#/chat?conversation=generated&turn=first';
 const {root,d}=await fixture(t,origin);
 let enabled=false,closed=0;
 const owner={request:async(path:string)=>path==='/api/features'?{
  schemaVersion:1,capabilities:['catalog','runs'].map(name=>({id:'http:GET:/api/agent-view/'+name,version:'1',state:enabled?'active':'unavailable'})),
 }:new Promise(()=>{})} as Api;
 const render=async(runId:string)=>act(async()=>root.render(React.createElement(React.Fragment,null,
  React.createElement(SettingsDirectory,{api:owner} as PageProps),
  React.createElement(AiAccessOverview,{api:owner,items:[],onRevoked:()=>{}}),
  React.createElement(ConversationTurnDetails,{api:owner,id:'first',question:'Generated',conversationId:'generated',
   answer:{answer:'Generated',runId,citations:[],trace:[]},open:true,onClose:()=>closed++,onOpen:()=>{},pollError:''}),
 )));
 const check=(visible:boolean)=>{
  assert.equal(d.body.textContent!.includes('Agent 能看到什么'),visible);
  assert.equal(!!d.querySelector('.connection-ai a[href="#/connections/access/agent"]'),visible);
  assert.equal(d.body.textContent!.includes('查看详细读取记录'),visible);
  assert.ok(d.querySelector('.conversation-read-evidence'));assert.ok(d.querySelector('.conversation-run-details'));
  assert.ok(d.querySelector('.connection-ai a[href*="connection=new"]'));
 };
 await render('run &1');check(false);
 for(const active of [true,false,true]){
  enabled=active;await act(async()=>invalidateEventResources(owner,['plugin-builds']));check(active);
 }
 await render(' ');assert.doesNotMatch(d.body.textContent!,/查看详细读取记录/);
 await render('run &1');await click(d,'查看详细读取记录');
 assert.equal(closed,1);
 assert.equal(location.hash,'#/connections/access/agent?'+new URLSearchParams({tab:'input',runId:'run &1',returnTo:origin}));
 await act(async()=>root.render(React.createElement(AgentInspector,{api:api(()=>events('A')),onOpen:()=>{}})));
 assert.equal(d.querySelector('.agent-final-heading a')?.getAttribute('href'),origin);
});
