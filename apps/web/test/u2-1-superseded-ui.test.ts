import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale,getLocale} from '@mote/shared/i18n';
import type {Api} from '../src/api.js';
import {CodingUploads} from '../src/CodingUploads.js';
import {failureMessage} from '../src/failure-message.js';
import {FileProcessingControls} from '../src/FileProcessingControls.js';
import {webFeatures} from '../src/features/registry.js';
import {ImageProgress} from '../src/ImageProgress.js';
import {MemoryProgress,memoryJobLabel,type MemoryJob} from '../src/plugins/memory/MemoryProgress.js';
import {WorkStateBadge} from '../src/plugins/work/WorkProgress.js';
import {operationReasonLabels,operationStateLabels} from '../src/plugins/work/operation-labels.js';

async function fixture(t:TestContext){
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'}),prior=new Map<string,PropertyDescriptor|undefined>(),locale=getLocale();
  configureLocale(()=> 'zh-CN');
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){
    prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{
    await act(async()=>root.unmount());
    dom.window.close();
    for(const [key,value] of prior){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}
    configureLocale(()=>locale);
  });
  return {root,d:dom.window.document};
}

function baseJob(overrides:Partial<MemoryJob>):MemoryJob{
  return {
    id:'job-u21',
    status:'superseded',
    createdAt:'2026-12-17T08:00:00Z',
    updatedAt:'2026-12-17T08:01:00Z',
    evidenceIds:['e1'],
    totalBatches:1,
    completedBatches:0,
    failedBatches:0,
    supersededBatches:1,
    skippedChunks:0,
    memoryIds:[],
    memoryCount:0,
    inputPlans:{total:1,waiting:0,blocked:0,stale:1,completed:0},
    ...overrides,
  };
}

test('failureMessage and operation labels present superseded reasons as neutral updates',()=>{
  for(const code of ['input_changed','superseded','memory_job_superseded','shadowed_duplicate','understanding_input_changed','evidence_changed']){
    const text=failureMessage(code);
    assert.ok(text.length>0,code);
    assert.doesNotMatch(text,/失败|错误/,code+': '+text);
  }
  assert.equal(operationStateLabels.superseded,'已更新至新版本');
  assert.ok(operationReasonLabels.superseded);
  assert.ok(operationReasonLabels.shadowed_duplicate);
  assert.ok(operationReasonLabels.memory_job_superseded);
});

test('MemoryProgress renders superseded quietly with no alert icon, retry, or cancel; real failed stays actionable',async t=>{
  const {root,d}=await fixture(t);
  const supersededJob=baseJob({status:'superseded',errorCode:'evidence_changed'});
  assert.equal(memoryJobLabel(supersededJob),'已更新至新版本');
  await act(async()=>root.render(React.createElement(MemoryProgress,{job:supersededJob,onRetry:()=>{},onAction:()=>{}})));
  assert.match(d.body.textContent!,/已更新至新版本/);
  assert.equal(d.querySelector('[role="alert"]'),null);
  assert.equal(d.querySelector('.lucide-circle-alert'),null);
  assert.equal([...d.querySelectorAll('button')].filter(b=>/重试|重新检查|取消/.test(b.textContent??'')).length,0);

  const failedJob=baseJob({status:'failed',failedBatches:1,supersededBatches:0,errorCode:'invalid_model_output'});
  await act(async()=>root.render(React.createElement(MemoryProgress,{job:failedJob,onRetry:()=>{},onAction:()=>{}})));
  assert.ok([...d.querySelectorAll('button')].some(b=>/重试|重新检查/.test(b.textContent??'')),'real failure offers retry');
  assert.ok(d.querySelector('.lucide-circle-alert')||d.querySelector('[role="alert"]'),'real failure keeps alert indicator');
});

test('WorkStateBadge renders superseded as muted (never amber) and failed as amber',async t=>{
  const {root,d}=await fixture(t);
  await act(async()=>root.render(React.createElement(WorkStateBadge,{state:'superseded'})));
  const badge=d.querySelector('.badge')!;
  assert.equal(badge.className,'badge muted');
  assert.equal(badge.textContent,'已更新至新版本');

  await act(async()=>root.render(React.createElement(WorkStateBadge,{state:'failed'})));
  assert.equal(d.querySelector('.badge')!.className,'badge amber');
});

test('ImageProgress omits error/retry suffix for superseded job and memory rows',async t=>{
  const {root,d}=await fixture(t);
  const view={
    original:{state:'ready'},
    automatic:false,
    understandingEnabled:true,
    wait:null,
    jobs:[{name:'ocr',state:'superseded',error:'input_changed'}],
    products:[{id:'p1',name:'ocr',kind:'ocr',text:'hello',generatedAt:'2026-12-17T08:00:00Z'}],
    materials:[{id:'m1',state:'ready'}],
    memory:[{state:'superseded',count:1,error:'evidence_changed'}],
  };
  const api={request:async()=>view} as Api;
  await act(async()=>root.render(React.createElement(ImageProgress,{api,id:'img-u21'})));
  assert.equal(d.querySelector('.discovery-step-reason'),null);
  assert.equal(d.querySelector('[role="alert"]'),null);
  assert.doesNotMatch(d.body.textContent!,/处理失败/);
});

test('FileProcessingControls hides retry controls for shadowed_duplicate superseded files',async t=>{
  const {root,d}=await fixture(t);
  const api={request:async()=>({id:'f1',item:{mimeType:'audio/wav'},job:{state:'superseded',summaryState:'superseded',error:'shadowed_duplicate'}})} as Api;
  await act(async()=>root.render(React.createElement(FileProcessingControls,{api,id:'f1'})));
  assert.equal(d.querySelectorAll('button').length,0);
});

test('CodingUploads folds superseded out when active states exist and renders neutral label when alone',async t=>{
  const {root,d}=await fixture(t);
  const feature=await webFeatures.install({id:'generated.u21-coding',version:'1',components:[]},[{surface:'page',entry:{id:'archive',route:'library',render:()=>null}}]);
  t.after(()=>feature.dispose());
  const makeApi=(memory:{state:string;count:number}[])=>({request:async(path:string)=>{
    if(path==='/api/features')return {schemaVersion:1,revision:1,features:[],capabilities:[]};
    if(path.startsWith('/api/coding/uploads'))return {items:[{source:{id:'s1',name:'Coding S1',deviceId:'d1',enabled:true},received:{events:3,lastObservedAt:'2026-12-17T08:00:00Z'},archiveBytes:100,materials:1,indexedMaterials:1,work:[{state:'superseded',count:2},{state:'succeeded',count:1}],memory,pipeline:'p'}],nextOffset:20};
    return {items:[],nextCursor:null};
  }}) as Api;

  await act(async()=>root.render(React.createElement(CodingUploads,{api:makeApi([{state:'superseded',count:4},{state:'completed',count:1}])})));
  const stagesMixed=d.querySelector('.coding-stages')!.textContent!;
  assert.match(stagesMixed,/已完成: 1/);
  assert.doesNotMatch(stagesMixed,/已更新至新版本/);
  assert.doesNotMatch(stagesMixed,/失败/);

  await act(async()=>root.render(React.createElement(CodingUploads,{api:makeApi([{state:'superseded',count:2}])})));
  const stagesOnly=d.querySelector('.coding-stages')!.textContent!;
  assert.match(stagesOnly,/已更新至新版本/);
  assert.doesNotMatch(stagesOnly,/失败/);
});
