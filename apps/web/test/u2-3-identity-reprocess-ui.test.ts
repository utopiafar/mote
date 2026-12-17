import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale,getLocale} from '@mote/shared/i18n';
import type {OwnerIdentityReprocessCandidates,OwnerIdentityView} from '@mote/shared';
import type {Api} from '../src/api.js';
import {OwnerIdentitySettings} from '../src/OwnerIdentitySettings.js';
import {IdeasPage} from '../src/plugins/assistant/IdeasPage.js';
import {NavStateContext} from '../src/use-nav-state.js';

async function fixture(t:TestContext){
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'}),prior=new Map<string,PropertyDescriptor|undefined>(),locale=getLocale();
  configureLocale(()=> 'zh-CN');
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,HTMLInputElement:dom.window.HTMLInputElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){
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

const fp='a'.repeat(64);
const identityView:OwnerIdentityView={
  profile:{version:1,attributionVersion:1,canonicalName:'林舟',aliases:[],phoneNumbers:[],knownPeople:[],rules:{callRecordingOwnerAlwaysPresent:true,personalRecordingMonologueIsOwner:true,autoEnrollVoiceprint:true},confirmed:true,updatedAt:'2026-12-17T08:00:00Z',fingerprint:fp},
  inference:{canonicalName:'林舟',aliases:[],knownPeople:[],evidenceSummary:[],pendingOwnerQuestionsCount:0},
};

test('OwnerIdentitySettings shows gentle reprocess banner only when count > 0 and triggers POST on explicit click',async t=>{
  const {root,d}=await fixture(t);
  let candidates:OwnerIdentityReprocessCandidates={count:3,bySource:[{sourceId:'s1',sourceName:'录音',count:2},{sourceId:'s2',sourceName:'笔记',count:1}],estimatedBatches:1,identityFingerprint:fp,identityConfirmed:true};
  let posts=0;
  const api={request:async(path:string,init?:{method?:string})=>{
    if(path==='/api/owner-identity')return identityView;
    if(path==='/api/configuration')return {revision:1,domains:[]};
    if(path==='/api/owner-identity/reprocess-candidates'&&(!init?.method||init.method==='GET'))return candidates;
    if(path==='/api/owner-identity/reprocess-candidates'&&init?.method==='POST'){
      posts++;
      candidates={...candidates,count:0,bySource:[],estimatedBatches:0};
      return {queued:3,jobIds:['00000000-0000-4000-8000-000000000001'],supersededMemoryIds:[],identityFingerprint:fp};
    }
    throw new Error('Unexpected path: '+path);
  }} as Api;

  await act(async()=>root.render(React.createElement(OwnerIdentitySettings,{api})));
  assert.equal(posts,0);
  const banner=d.querySelector('.owner-identity-reprocess-banner');
  assert.ok(banner,'banner rendered when count > 0');
  assert.match(banner!.textContent!,/发现 3 条早期归属存疑的录音\/资料，可按最新身份重新梳理/);
  const btn=[...banner!.querySelectorAll('button')].find(b=>b.textContent?.trim()==='按新身份重新梳理')!;
  assert.ok(btn);

  await act(async()=>btn.click());
  assert.equal(posts,1);
  assert.match(d.body.textContent!,/已为 3 条早期存疑资料排队重新梳理/);
  assert.equal(d.querySelector('.owner-identity-reprocess-banner'),null,'banner hides after count drops to 0');
});

test('IdeasPage renders subtle reprocess banner when confirmed and count > 0, and triggers POST on click',async t=>{
  const {root,d}=await fixture(t);
  let candidates:OwnerIdentityReprocessCandidates={count:2,bySource:[{sourceId:'s1',sourceName:'录音',count:2}],estimatedBatches:1,identityFingerprint:fp,identityConfirmed:true};
  let posts=0;
  const api={request:async(path:string,init?:{method?:string})=>{
    if(path.startsWith('/api/assistant/ideas?'))return {revision:'r1',watermark:1,questionWatermark:0,mine:[],yours:[],started:[]};
    if(path==='/api/owner-identity/reprocess-candidates'&&(!init?.method||init.method==='GET'))return candidates;
    if(path==='/api/owner-identity/reprocess-candidates'&&init?.method==='POST'){
      posts++;
      candidates={...candidates,count:0,bySource:[],estimatedBatches:0};
      return {queued:2,jobIds:['00000000-0000-4000-8000-000000000002'],supersededMemoryIds:[],identityFingerprint:fp};
    }
    throw new Error('Unexpected path: '+path);
  }} as Api;
  const nav={revisions:{library:'1',cards:'1',commitments:'1',matters:'1',memory:'1',sources:'1',plugins:'1'},badges:{ideas:0}};

  await act(async()=>root.render(React.createElement(NavStateContext.Provider,{value:nav},React.createElement(IdeasPage,{api,refresh:()=>{}}))));
  await act(async()=>{await Promise.resolve();});
  const banner=d.querySelector('.ideas-reprocess-banner');
  assert.ok(banner,'IdeasPage reprocess banner rendered');
  assert.match(banner!.textContent!,/发现 2 条早期归属存疑的录音\/资料，可按最新身份重新梳理/);
  const btn=[...banner!.querySelectorAll('button')].find(b=>b.textContent?.trim()==='按新身份重新梳理')!;
  await act(async()=>btn.click());
  assert.equal(posts,1);
  assert.match(d.body.textContent!,/已为 2 条早期存疑资料排队重新梳理/);
});
