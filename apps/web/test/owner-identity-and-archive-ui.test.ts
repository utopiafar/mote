import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {randomUUID} from 'node:crypto';
import type {GoalsView,IdeasView,NavState,OwnerIdentityView,ServerConfiguration} from '@mote/shared';
import {configureLocale} from '@mote/shared/i18n';
import type {Api} from '../src/api.js';
import {IdeasPage} from '../src/plugins/assistant/IdeasPage.js';
import {GoalsPage} from '../src/plugins/assistant/GoalsPage.js';
import {OwnerIdentitySettings} from '../src/OwnerIdentitySettings.js';
import {NavStateContext} from '../src/use-nav-state.js';

configureLocale(()=> 'zh-CN');
const navState:NavState={revisions:{library:'l',cards:'c1',commitments:'cm1',matters:'m1',memory:'me1',sources:'s1',plugins:'p1'},badges:{ideas:1}};

async function domFixture(t:import('node:test').TestContext){
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/#/ideas',pretendToBeVisual:true});
  const before=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({window:dom.window,location:dom.window.location,document:dom.window.document,HTMLElement:dom.window.HTMLElement,HTMLInputElement:dom.window.HTMLInputElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){
    before.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  Object.assign(dom.window.HTMLElement.prototype,{attachEvent:()=>{},detachEvent:()=>{}});
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{
    await act(async()=>root.unmount());
    for(const [key,value] of before){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}
    dom.window.close();
  });
  return {root,d:dom.window.document,w:dom.window};
}
const settle=async(w:JSDOM['window'])=>{await act(async()=>{await new Promise(resolve=>w.setTimeout(resolve,0));await Promise.resolve();});};

test('IdeasPage renders owner identity confirmation banner and collapsible auto-archived drawer with one-click restore',async t=>{
  const archivedId=randomUUID();
  const requests:Array<{method:string;path:string}>=[];
  let view:IdeasView={
    revision:'rev-1',watermark:1,questionWatermark:0,mine:[],yours:[],started:[],
    ownerIdentityNotice:{confirmed:false,canonicalName:'林舟',pendingQuestionsCount:4,hasVoiceprintCandidate:true},
    autoArchived:[{id:archivedId,entityKind:'card',cardKind:'suggestion',title:'十月份旧方案',reasonCode:'age_expired',reason:'超过 30 天无新进展且无未来截止日期',archivedAt:'2026-12-16T08:00:00Z'}],
  };
  const api={request:async(path:string,init?:RequestInit)=>{
    const method=init?.method??'GET';
    requests.push({method,path});
    if(method==='GET'&&path.startsWith('/api/assistant/ideas?'))return structuredClone(view);
    if(method==='POST'&&path==='/api/owner-identity/confirm'){
      view={...view,ownerIdentityNotice:undefined};
      return {profile:{confirmed:true}};
    }
    if(method==='POST'&&path===`/api/assistant/ideas/auto-archived/${archivedId}/restore`){
      view={...view,autoArchived:undefined};
      return {id:archivedId,restored:true};
    }
    throw new Error(`Unexpected: ${method} ${path}`);
  }} as unknown as Api;

  const {root,d,w}=await domFixture(t);
  await act(async()=>root.render(React.createElement(NavStateContext.Provider,{value:navState},React.createElement(IdeasPage,{api,refresh:()=>{}}))));
  await settle(w);

  assert.match(d.querySelector('.ideas-identity-banner')?.textContent??'',/确认本人身份「林舟」/);
  assert.match(d.querySelector('.ideas-auto-archived summary')?.textContent??'',/Mote 自动处理了 1 条/);

  // Click one-click confirm on banner
  await act(async()=>{d.querySelector<HTMLButtonElement>('.idea-identity-confirm')!.click();});
  await settle(w);
  assert.ok(requests.some(r=>r.method==='POST'&&r.path==='/api/owner-identity/confirm'));
  assert.equal(d.querySelector('.ideas-identity-banner'),null);

  // Click restore inside auto-archived drawer
  await act(async()=>{d.querySelector<HTMLButtonElement>('.ideas-restore')!.click();});
  await settle(w);
  assert.ok(requests.some(r=>r.method==='POST'&&r.path===`/api/assistant/ideas/auto-archived/${archivedId}/restore`));
  assert.equal(d.querySelector('.ideas-auto-archived'),null);
});

test('GoalsPage supports kind filtering and restoring auto-archived goals',async t=>{
  const archivedId=randomUUID(),planId=randomUUID(),topicId=randomUUID(),evId=randomUUID();
  const requests:Array<{method:string;path:string}>=[];
  let view:GoalsView={
    revision:'g-rev-1',
    groups:[{
      key:{kind:'none'},theirs:[],mine:[],unconfirmed:[],
      recordingItems:[
        {id:planId,kind:'plan',title:'安排周六体检',body:'预约医院体检',recordedAt:'2026-12-15T08:00:00Z',evidenceId:evId,revision:1},
        {id:topicId,kind:'topic',title:'是否自研同步插件',body:'记录一个产品想法',recordedAt:'2026-12-15T09:00:00Z',evidenceId:evId,revision:1},
      ],
    }],
    autoArchived:[{id:archivedId,entityKind:'commitment',title:'过期未确认承诺',reasonCode:'age_expired',reason:'超过 30 天未确认且无未来截止日期',archivedAt:'2026-12-16T08:00:00Z'}],
  };
  const api={request:async(path:string,init?:RequestInit)=>{
    const method=init?.method??'GET';
    requests.push({method,path});
    if(path==='/api/features')return {schemaVersion:1,revision:1,features:[],capabilities:[{id:'http:GET:/api/assistant/goals',version:'1',surface:'data',state:'active',featureId:'mote.assistant'}]};
    if(method==='GET'&&path.startsWith('/api/assistant/goals?'))return structuredClone(view);
    if(method==='POST'&&path===`/api/assistant/goals/auto-archived/${archivedId}/restore`){
      view={...view,autoArchived:undefined};
      return {id:archivedId,entityKind:'commitment',restored:true};
    }
    throw new Error(`Unexpected: ${method} ${path}`);
  }} as unknown as Api;

  const {root,d,w}=await domFixture(t);
  await act(async()=>root.render(React.createElement(NavStateContext.Provider,{value:navState},React.createElement(GoalsPage,{api,onOpen:()=>{}}))));
  await settle(w);

  assert.ok(d.querySelector(`[data-item-id="${planId}"]`));
  assert.ok(d.querySelector(`[data-item-id="${topicId}"]`));

  // Filter to topic only
  await act(async()=>{d.querySelector<HTMLButtonElement>('button[data-kind-filter="topic"]')!.click();});
  assert.equal(d.querySelector(`[data-item-id="${planId}"]`),null);
  assert.ok(d.querySelector(`[data-item-id="${topicId}"]`));

  // Restore auto-archived goal
  await act(async()=>{d.querySelector<HTMLButtonElement>('.goals-restore')!.click();});
  await settle(w);
  assert.ok(requests.some(r=>r.method==='POST'&&r.path===`/api/assistant/goals/auto-archived/${archivedId}/restore`));
  assert.equal(d.querySelector('.goals-auto-archived'),null);
});

test('OwnerIdentitySettings confirms owner identity and saves assistant backfill/archive policy',async t=>{
  const calls:Array<{method:string;path:string;body?:unknown}>=[];
  const identityView:OwnerIdentityView={
    profile:{
      version:0,canonicalName:'',aliases:[],phoneNumbers:[],knownPeople:[],
      rules:{callRecordingOwnerAlwaysPresent:true,personalRecordingMonologueIsOwner:true,autoEnrollVoiceprint:true},
      confirmed:false,updatedAt:'2026-12-16T00:00:00Z',fingerprint:'a'.repeat(64),
    },
    inference:{
      canonicalName:'林舟',aliases:['林周'],
      knownPeople:[{id:'k1',name:'陈明',aliases:[],phoneNumbers:['13800001111']}],
      evidenceSummary:['已连接账号（feishu）：林舟'],
      pendingOwnerQuestionsCount:3,
    },
  };
  const cfgView:ServerConfiguration={
    version:1,revision:7,configFile:'/tmp/mote.yaml',lastError:null,
    domains:[{id:'assistant',saved:{backfillDays:30,autoArchiveDays:30,codingReviewIdeas:'unresolved_only',codingMaxOpenPerRepo:2,dedupCrossSourceContent:true},effective:{backfillDays:30,autoArchiveDays:30,codingReviewIdeas:'unresolved_only',codingMaxOpenPerRepo:2,dedupCrossSourceContent:true},fields:[],status:'applied'}],
    profile:'fixture',runtime:'native',hostConfigFile:null,ownerCredential:{configured:true,source:'programmatic'},baseDir:'/tmp',readOnly:false,restartRequired:false,description:'shared-configuration',
    storage:{dataDir:'/tmp/data',sqlitePath:'/tmp/data/mote.sqlite',assetDir:'/tmp/assets',logDir:'/tmp/logs',kind:'local-directory',source:null,mountPath:null,description:'host-storage'},
  };
  const api={request:async(path:string,init?:RequestInit)=>{
    const method=init?.method??'GET',body=init?.body?JSON.parse(String(init.body)):undefined;
    calls.push({method,path,body});
    if(method==='GET'&&path==='/api/owner-identity')return structuredClone(identityView);
    if(method==='GET'&&path==='/api/configuration')return structuredClone(cfgView);
    if(method==='POST'&&path==='/api/owner-identity/confirm'){
      identityView.profile.confirmed=true;
      identityView.profile.canonicalName=body.canonicalName;
      return {profile:structuredClone(identityView.profile)};
    }
    if(method==='PUT'&&path==='/api/configuration/assistant')return structuredClone(cfgView);
    throw new Error(`Unexpected: ${method} ${path}`);
  }} as unknown as Api;

  const {root,d,w}=await domFixture(t);
  await act(async()=>root.render(React.createElement(OwnerIdentitySettings,{api})));
  await settle(w);

  const confirmBtn=Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(b=>b.textContent?.includes('确认本人身份'))!;
  await act(async()=>{confirmBtn.click();});
  await settle(w);

  const confirmCall=calls.find(c=>c.method==='POST'&&c.path==='/api/owner-identity/confirm')!;
  assert.ok(confirmCall);
  assert.equal((confirmCall.body as {canonicalName:string}).canonicalName,'林舟');
  assert.equal((confirmCall.body as {confirmed:boolean}).confirmed,true);
  assert.match(d.body.textContent??'',/已完成的历史记忆保持不变/);
});
