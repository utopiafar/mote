import {trackRequests,settleRequests} from './fixtures/injected-requests.js';
import {generatedCaptureCount,generatedTaskCount} from '../../server/test/fixtures/generated-history.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {configureLocale} from '@mote/shared/i18n';
import {TaskRecords} from '../../server/src/task-records.js';
import {buildApp} from '../../server/src/app';
import type {ConfigurationPlatformOptions} from '../../server/src/config';
import {AssistantDraftActions} from '../src/plugins/ask/AssistantDraftActions';
import {AnswerView} from '../src/shell-components';
import type {Api} from '../src/api';
import {assistantQuestionFixture} from '../../server/test/fixtures/assistant-owner-question';
import {AssistantTaskResults} from '../src/plugins/ask/AssistantTaskResults';
import {OwnerQuestionConversation} from '../src/plugins/memory/OwnerQuestions';
import {featuresReady} from '../src/features/bootstrap';
import {ownerQuestionRoute} from '../src/owner-question-route';
import {currentInstructionFixture} from '../../server/test/fixtures/current-owner-instruction';

configureLocale(()=> 'zh-CN');
const token='generated-task-web-contract',headers={authorization:'Bearer '+token};
async function until(check:()=>boolean|Promise<boolean>){const end=Date.now()+10000;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw Error('Timed out waiting for generated task');}

test('the actual server task response is rendered by the conversation result component',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-task-web-contract-')),evidenceId=randomUUID();
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',baseUrl:'https://generated.invalid',apiKey:'generated-only',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,level:'silent'}}};
 const query=async(input:QueryInput)=>({answer:input.executionLane==='background'?JSON.stringify({answer:'Generated persisted task result',actions:[]}):'Generated initial answer',
  citations:input.executionLane==='background'?[{id:evidenceId,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated source',excerpt:'Generated original content'}]:[],
  trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]},
  ...(input.assistantDraft?{draftProposal:{goal:'Generated follow-up task'}}:{})} as QueryResult);
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,query,close:async()=>{}}});
 // A controlled in-process fake is used only for this producer/consumer
 // contract; the assembled production budget guard is verified separately.
 (node.batchProcessing as unknown as {modelAdmission:()=>undefined}).modelAdmission=()=>undefined;
 await node.app.ready();t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const created=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id:evidenceId,deviceId:'generated-device',deviceName:'Generated',platform:'android',capturedAt:'2026-10-01T00:00:00Z',text:'Generated original content'}});assert.equal(created.statusCode,201,created.body);
 const initial=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated question'}});assert.equal(initial.statusCode,200,initial.body);const turn=initial.json();assert.ok(turn.draft.capabilities.includes('assistant.task.start'));
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/#/ask'}),prior=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){
  prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 }
 const root=createRoot(dom.window.document.getElementById('root')!);t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of prior){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}});
 const api=trackRequests({request:async(path:string,options?:RequestInit)=>{
  const response=await node.app.inject({method:(options?.method??'GET') as 'GET'|'POST',url:path,headers,...(options?.body?{payload:JSON.parse(String(options.body))}:{})});
  assert.equal(response.statusCode,200,response.body);const value=response.json();
  if(options?.method==='POST'&&path==='/api/assistant/commands')await until(async()=>(await new TaskRecords(node.store).get(value.taskId)).state==='succeeded');
  return value;
 }} as Api);
 const opened:string[]=[];
 await act(async()=>root.render(React.createElement(AssistantDraftActions,{api,conversationId:turn.conversationId,turnId:turn.turnId,draft:turn.draft,onOpen:ref=>opened.push(ref),renderAnswer:(answer,open)=>React.createElement(AnswerView,{answer,onOpen:open,compact:true})})));
 await settleRequests(api);
 await act(async()=>{dom.window.document.querySelector<HTMLButtonElement>('.assistant-draft-actions .primary')!.click();
  await until(async()=>Boolean(await generatedTaskCount(node.store,'assistant.task','succeeded')));});
 await settleRequests(api);
 assert.match(dom.window.document.body.textContent!,/Generated follow-up task/);assert.match(dom.window.document.body.textContent!,/Generated persisted task result/);
 assert.match(dom.window.document.body.textContent!,/Generated original content/);assert.match(dom.window.document.body.textContent!,/已完成/);
 await act(async()=>dom.window.document.querySelector<HTMLButtonElement>('.citation')!.click());await settleRequests(api);assert.deepEqual(opened,['capture:'+evidenceId]);
});

test('the actual assistant question projection reaches the existing inbox and reply UI',async t=>{
 const f=await assistantQuestionFixture(t),taskId=await f.start(),question=await f.question();await featuresReady;
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/#/ask'}),prior=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){
  prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 }
 const root=createRoot(dom.window.document.getElementById('root')!);
 t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of prior){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}});
 const api=trackRequests({request:async(path:string,options?:RequestInit)=>{
  const response=await f.api(options?.method==='POST'?'POST':'GET',path,options?.body?JSON.parse(String(options.body)):undefined);
  assert.equal(response.statusCode,200,response.body);return response.json();
 }} as Api);
 await act(async()=>root.render(React.createElement(AssistantTaskResults,{api,conversationId:f.command.conversationId,turnId:f.command.turnId,scope:f.command.scope,
  refresh:0,onFound:()=>{},onOpen:()=>{},renderAnswer:()=>null})));
 await settleRequests(api);
 const link=dom.window.document.querySelector<HTMLAnchorElement>('.owner-question-links a');assert.ok(link);assert.equal(link.getAttribute('href'),ownerQuestionRoute(question.id));
 await act(async()=>root.render(React.createElement(OwnerQuestionConversation,{api,id:question.id,onOpen:()=>{}})));
 await settleRequests(api);
 const d=dom.window.document;assert.match(d.body.textContent!,/资料范围和行动授权保持不变/);
 await act(async()=>Array.from(d.querySelectorAll('button')).find(button=>button.textContent==='Generated first option')!.click());
 await act(async()=>{d.querySelector<HTMLButtonElement>('button[aria-label="回答并继续"]')!.click();
  await until(async()=>(await new TaskRecords(f.node.store).get(taskId)).state==='succeeded');});
 await settleRequests(api);
 assert.match(d.body.textContent!,/回答已记录/);assert.doesNotMatch(d.body.textContent!,/成果审核完成后才会保存/);
 assert.equal((await f.read(taskId)).result.answer,'Generated continued task result');
});


test('a real current-owner instruction response shows its automatic Task result without another start control',async t=>{
 const f=await currentInstructionFixture(t),admitted=await f.post(),message=await f.settled(admitted.message.id),taskId=await f.taskFor(message.id);
 assert.equal(message.status,'completed');await until(async()=>(await f.task(taskId)).state==='succeeded');
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/#/ask'}),prior=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){
  prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 }
 const root=createRoot(dom.window.document.getElementById('root')!);t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of prior){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}});
 const paths:string[]=[],api=trackRequests({request:async(path:string)=>{paths.push(path);const response=await f.api('GET',path);assert.equal(response.statusCode,200,response.body);return response.json();}} as Api);
 await act(async()=>root.render(React.createElement(AssistantDraftActions,{api,conversationId:f.conversationId,turnId:message.id,draft:message.result!.draft!,onOpen:()=>{},renderAnswer:(answer,open)=>React.createElement(AnswerView,{answer,onOpen:open,compact:true})})));
 await settleRequests(api);
 assert.ok(paths.some(path=>path.includes(`/messages/${message.id}/assistant-tasks?`)));assert.match(dom.window.document.body.textContent!,/Generated current-input task result/);assert.match(dom.window.document.body.textContent!,/已完成/);
 assert.equal(dom.window.document.querySelector('.assistant-draft-actions'),null);assert.equal(dom.window.document.querySelector('textarea'),null);assert.doesNotMatch(dom.window.document.body.textContent!,/任务服务尚未接通|这份草稿可以修改后再开始/);
 assert.equal(await generatedTaskCount(f.node.store,'assistant.task'),1);assert.equal(await generatedCaptureCount(f.node.store),0);
});
