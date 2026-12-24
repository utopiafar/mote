import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import type {ServerConfiguration} from '@mote/shared';
import type {Status} from '../src/api.js';
import type {Api} from '../src/api.js';
import {SettingsDirectory} from '../src/features/system.js';
import {Diagnostics} from '../src/features/DiagnosticsView.js';
import {pages as diagnosticsPages} from '../src/features/diagnostics.js';
import {Notifications,notificationSettings} from '../src/features/notifications.js';
import {ModelSettingsEditor} from '../src/plugins/models-processing/ModelSettingsEditor.js';
import {AssistantNotifications} from '../../server/src/assistant-notifications.js';
import {modelView} from './fixtures/model-settings.js';

configureLocale(()=> 'zh-CN');
async function fixture(t:import('node:test').TestContext,hash='#/preferences'){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'+hash,pretendToBeVisual:true}),before=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value] of Object.entries({window:dom.window,location:dom.window.location,document:dom.window.document,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){before.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 const root=createRoot(dom.window.document.getElementById('root')!);
 t.after(async()=>{await act(async()=>root.unmount());for(const [key,value] of before){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}dom.window.close();});
 return {root,d:dom.window.document,w:dom.window};
}
const button=(d:Document,label:string)=>Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(value=>value.textContent?.includes(label))!;
const configuration=(notifications:{enabled:boolean;timeZone:string;quietHours:{start:string;end:string}|null},revision=4):ServerConfiguration=>({
 version:1,revision,configFile:'/generated/mote.yaml',lastError:null,
 domains:[{id:'notifications',saved:notifications,effective:notifications,fields:[],status:'applied'}],
 profile:'fixture',runtime:'native',hostConfigFile:null,ownerCredential:{configured:true,source:'programmatic'},baseDir:'/generated',readOnly:false,restartRequired:false,description:'shared-configuration',
 storage:{dataDir:'/generated/data',assetDir:'/generated/assets',logDir:'/generated/logs',kind:'local-directory',source:null,mountPath:null,description:'host-storage'},
});
const status={profile:'fixture',agent:{configured:true,model:'generated-model',provider:'generated'},storage:{captures:3,blobs:0,bytes:41200000000,imageBytes:0,logicalBytes:0,indexing:[{status:'text_ready',count:3}]},index:{mode:'text',model:null},insightIntervalHours:0,serverTime:'2026-11-21T09:00:00+08:00'} as Status;

test('ST1-01 the settings landing groups destinations without sending a model probe',async t=>{
 const {root,d,w}=await fixture(t),reads:string[]=[],destinations:string[]=[];
 const api={request:async(path:string)=>{reads.push(path);if(path==='/api/configuration')return configuration({enabled:true,timeZone:'Asia/Shanghai',quietHours:{start:'22:00',end:'08:00'}});if(path==='/api/model-authorization')return {authorization:{revision:2,state:'on',excludedSourceIds:[]}};if(path.startsWith('/api/work-activity?'))return {items:[],nextCursor:null,counts:{running:2,waiting:3,attention:1,completed:12}};return {};}} as Api;
 await act(async()=>root.render(React.createElement(SettingsDirectory,{api,status,onPage:(page:string)=>destinations.push(page)} as never)));
 assert.equal(reads.some(path=>path.endsWith('/models')||path.endsWith('/test')),false,'the landing must not probe model providers');
 const labels=Array.from(d.querySelectorAll('.processing-entry-row strong')).map(value=>value.textContent);
 assert.deepEqual(labels,['模型','后台任务','后台处理','插件与扩展','外观','语言','通知','存储','使用统计','诊断','关于与更新']);
 assert.match(d.body.textContent!,/2 运行 · 3 排队 · 1 需处理/);
 assert.match(d.body.textContent!,/22:00–08:00 安静/);
 assert.match(d.body.textContent!,/38\.37 GB/);
 await act(async()=>button(d,'后台任务').click());assert.deepEqual(destinations,['activity']);
 await act(async()=>button(d,'插件与扩展').click());assert.deepEqual(destinations,['activity','extensions']);
 await act(async()=>button(d,'通知').click());assert.deepEqual(destinations,['activity','extensions','notifications']);
 await act(async()=>button(d,'诊断').click());assert.deepEqual(destinations,['activity','extensions','notifications','developer']);
 await act(async()=>button(d,'后台处理').click());assert.equal(w.location.hash,'#/system/models?category=processing');
});

test('the optional HTTP context window appears only in advanced settings and the configured value summary',async t=>{
 const {root,d}=await fixture(t,'#/system/models');
 const view=modelView();view.settings.contextWindow=200000;
 const api={request:async(path:string)=>path==='/api/model-settings'?view:{items:[]}} as Api;
 await act(async()=>root.render(React.createElement(ModelSettingsEditor,{api,revision:1,onApplied:()=>{}})));
 const inputs=d.querySelectorAll<HTMLInputElement>('input[aria-label="上下文窗口（tokens）"]');
 assert.equal(inputs.length,1);const input=inputs[0];
 assert.ok(input.closest('details.model-advanced'));
 assert.deepEqual([input.type,input.required,input.min,input.max,input.step,input.placeholder,input.value],['number',false,'4096','10000000','1','留空自动检测','200000']);
 assert.match(d.querySelector('.model-effective-settings')!.textContent!,/上下文窗口（tokens）200,000/);
});

test('saving a model profile shows localized validation errors without sending a PUT',async t=>{
 const {root,d,w}=await fixture(t,'#/system/models');
 const view=modelView();
 view.profiles.push({id:'fixture',name:'Fixture',settings:view.settings});
 let puts=0;
 const api={request:async(path:string,init?:RequestInit)=>{
  if(init?.method==='PUT')puts++;
  return path==='/api/model-settings'?view:{items:[]};
 }} as Api;
 await act(async()=>root.render(React.createElement(ModelSettingsEditor,{api,revision:1,profileId:'fixture',onApplied:()=>{}})));
 Object.assign(w.HTMLInputElement.prototype,{attachEvent(){},detachEvent(){}});
 const edit=async(label:string,value:string)=>act(async()=>{
  const input=d.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  input.focus();
  Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value')!.set!.call(input,value);
  input.dispatchEvent(new w.Event('input',{bubbles:true}));
  input.dispatchEvent(new w.KeyboardEvent('keyup',{bubbles:true}));
 });
 const expectError=async(message:string)=>{
  await act(async()=>button(d,'保存并应用').click());
  assert.equal(d.querySelector('[role="alert"]')?.textContent,message);
  assert.equal(puts,0);
 };
 for(const value of ['4095','160000.5']){
  await edit('上下文窗口（tokens）',value);
  await expectError('上下文窗口须为空，或为 4096–10000000 之间的整数。');
 }
 await edit('上下文窗口（tokens）','160000');
 await edit('连接名称','');
 await expectError('请填写连接名称。');
});

test('ST1-02 opening the model subpage probes with loading, a bounded failure and retry',async t=>{
 const {root,d}=await fixture(t,'#/system/models'),probes:{signal:AbortSignal|undefined}[]=[];let rejectFirst!:(error:unknown)=>void,resolveRetry!:(value:unknown)=>void;
 const first=new Promise((_,reject)=>{rejectFirst=reject;}),retry=new Promise(resolve=>{resolveRetry=resolve;});
 const api={request:async(path:string,init?:RequestInit)=>{if(path==='/api/model-settings')return modelView();if(path==='/api/model-settings/models'){probes.push({signal:init?.signal as AbortSignal});return probes.length===1?first:retry;}return {};}} as Api;
 await act(async()=>root.render(React.createElement(ModelSettingsEditor,{api,revision:1,onApplied:()=>{}})));
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,650));});
 assert.equal(probes.length,1,'the probe starts only after the model subpage opens');
 const probeButton=()=>Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(value=>value.textContent?.includes('读取模型列表'))!;
 assert.equal(probeButton().getAttribute('aria-busy'),'true');
 assert.equal(probeButton().disabled,true);
 assert.ok(probes[0].signal,'the probe carries an abortable signal');
 await act(async()=>{rejectFirst(new DOMException('generated timeout','TimeoutError'));await new Promise(resolve=>setTimeout(resolve,0));});
 assert.match(d.querySelector('[role=status]')!.textContent!,/请求等待超时/);
 assert.equal(probeButton().disabled,false);
 await act(async()=>probeButton().click());
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,650));});
 assert.equal(probes.length,2,'retry sends the probe again');
 assert.equal(probeButton().getAttribute('aria-busy'),'true');
 await act(async()=>{resolveRetry({items:[{id:'generated-model',name:'Generated catalog model'}]});await new Promise(resolve=>setTimeout(resolve,0));});
 assert.equal(d.querySelector('datalist option')!.getAttribute('value'),'generated-model');
});

test('ST1-03 diagnostics shows compact task summary, folds browser logs, and excludes GitHub plugin install',async t=>{
 const {root,d}=await fixture(t,'#/system/diagnostics');
 const snapshot={enabled:true,level:'info',instanceId:'fixture',lastSeq:1,retainedEvents:0,droppedEvents:0,writeFailures:0,readFailures:0,limits:{maxFileBytes:1024,maxEvents:100},retention:{totalBytes:0,maxTotalBytes:1024,files:[],channels:[],lastCleanup:null},runtime:{uptimeMs:60000,rssBytes:1024,cpuUserMicros:0,cpuSystemMicros:0},services:{agentConfigured:true,embeddingConfigured:false,activeQueries:1},queue:{index:{pending:3,failed:1,indexed:10,textReady:10},devices:1,reportedPending:0}};
 const api={request:async(path:string)=>{
  if(path==='/api/diagnostics')return snapshot;
  if(path==='/api/configuration')return configuration({enabled:true,timeZone:'Asia/Shanghai',quietHours:null});
  if(path.startsWith('/api/diagnostics/log-pages'))return {items:[],page:1,pageSize:100,totalLines:0,totalPages:1,hasPrevious:false,hasNext:false};
  if(path.startsWith('/api/work-activity?'))return {items:[],nextCursor:null,counts:{running:1,waiting:4,attention:2,completed:15}};
  return {};
 }} as Api;
 await act(async()=>root.render(React.createElement(Diagnostics,{api,profile:'fixture'})));
 assert.match(d.body.textContent!,/运行中 1 · 排队中 4 · 需处理 2 · 已完成 15/);
 assert.equal(d.querySelector<HTMLAnchorElement>('a[href="#/activity"]')!.textContent,'查看后台任务');
 assert.equal(d.querySelector<HTMLAnchorElement>('a[href="#/system/processing"]')!.textContent,'技术执行记录');
 assert.equal(d.querySelector('.trusted-github-plugin-install'),null,'GitHub plugin install is not inside diagnostics');
 const browserLogDisclosure=Array.from(d.querySelectorAll<HTMLDetailsElement>('.owner-disclosure')).find(el=>el.querySelector('summary')?.textContent?.includes('当前浏览器日志'));
 assert.ok(browserLogDisclosure,'browser logs live inside a collapsed disclosure');
 assert.equal(browserLogDisclosure.open,false);
 assert.equal(diagnosticsPages.length,1);
});

test('ST1-05 ST1-06 the notification subpage writes the existing configuration and quiet hours gate assistant cards',async t=>{
 const writes:{revision:number;value:{enabled?:boolean;timeZone?:string;quietHours?:{start:string;end:string}|null}}[]=[];
 let current=configuration({enabled:true,timeZone:'Asia/Shanghai',quietHours:null});
 const api={request:async(path:string,init?:RequestInit)=>{if(path==='/api/configuration'&&!init?.method)return current;if(path==='/api/configuration/notifications'&&init?.method==='PUT'){const body=JSON.parse(String(init.body));writes.push(body);const saved={...current.domains[0].saved as object,...body.value};current={...current,revision:current.revision+1,domains:[{...current.domains[0],saved,effective:saved}]};return current;}return {};}} as Api;
 const settings={enabled:true,timeZone:'Asia/Shanghai',quietHours:{start:'22:00',end:'08:00'},minIntervalMinutes:60};
 assert.deepEqual(notificationSettings(configuration(settings)).quietHours,{start:'22:00',end:'08:00'});
 const card={id:'generated-card',revision:'generated-revision',title:'Generated card',reason:'Generated reason',origin:'2026-11-20T15:00:00Z',currentVersionAt:'2026-11-20T15:00:00Z',state:'open',readAt:null,feedback:[]};
 const notifications=(candidate:unknown,now:string)=>new AssistantNotifications({notificationCandidates:async()=>[candidate]} as never,()=>settings as never,()=>Date.parse(now)).snapshot({kind:'all'});
 assert.deepEqual((await notifications(card,'2026-11-20T15:30:00Z')).items,[],'a card raised at 23:00 stays quiet until 08:00');
 assert.equal((await notifications(card,'2026-11-21T00:00:00Z')).items.length,1,'the same card appears when quiet hours end');

 const {root,d}=await fixture(t,'#/preferences/notifications');
 await act(async()=>root.render(React.createElement(Notifications,{api,onPage:()=>{}})));
 await act(async()=>d.querySelector<HTMLInputElement>('input[aria-label="安静时段"]')!.click());
 assert.equal(d.querySelector<HTMLInputElement>('input[aria-label="开始时间"]')!.value,'22:00');
 assert.equal(d.querySelector<HTMLInputElement>('input[aria-label="结束时间"]')!.value,'08:00');
 await act(async()=>button(d,'保存').click());
 assert.deepEqual(writes[0].value.quietHours,{start:'22:00',end:'08:00'});
 assert.match(d.body.textContent!,/已保存/);

 await act(async()=>d.querySelector<HTMLInputElement>('input[aria-label="助理通知"]')!.click());
 await act(async()=>button(d,'保存').click());
 assert.equal(writes.at(-1)!.value.enabled,false);
 const disabled={...settings,enabled:false};
 assert.deepEqual((await new AssistantNotifications({notificationCandidates:async()=>[card]} as never,()=>disabled as never,()=>Date.parse('2026-11-21T00:00:00Z')).snapshot({kind:'all'})).items,[],'disabling notifications empties the assistant snapshot');
});
