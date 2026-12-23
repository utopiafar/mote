import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {randomUUID} from 'node:crypto';
import {configureLocale} from '@mote/shared/i18n';
import type {FeatureInventory,FeedItem,NavState} from '@mote/shared';
import type {Api} from '../src/api.js';
import {FeedPage} from '../src/plugins/assistant/FeedPage.js';
import {NavStateContext} from '../src/use-nav-state.js';

configureLocale(()=> 'zh-CN');
const inventory:FeatureInventory={schemaVersion:1,revision:1,features:[],capabilities:[
  {id:'http:GET:/api/assistant-cards',featureId:'mote.assistant',version:'1',surface:'data',state:'active'},
  {id:'http:POST:/api/assistant-cards/:id/feedback',featureId:'mote.assistant',version:'1',surface:'data',state:'active'},
]};
const navState=(cards:string):NavState=>({revisions:{library:'generated-library',cards,commitments:'generated-commitments',matters:'generated-matters',memory:'generated-memory',sources:'generated-sources',plugins:'generated-plugins'},badges:{}});
const evidence=()=>randomUUID();

function item(overrides:Partial<FeedItem>&{title:string}):FeedItem{
  const id=overrides.id??randomUUID(),at=overrides.createdAt??'2026-11-20T09:00:00+08:00';
  return {
    id,kind:'activity',matterId:null,version:id,state:'open',revision:1,title:overrides.title,
    body:'生成的动态正文。',evidence:[{id:evidence(),quote:'生成的原文依据'}],
    evidenceDependencies:{version:1,complete:true,ids:[]},feedback:[],readAt:null,acceptedTaskId:null,
    taskScope:null,taskEvidence:[],evidenceOrigins:[],createdAt:at,updatedAt:at,...overrides,
  };
}

async function fixture(t:import('node:test').TestContext){
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/#/feed',pretendToBeVisual:true});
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

type FeedFixture={items:FeedItem[];categories?:{name:string;count:number}[];followupStatus?:{pendingCount:number;blockedCount:number;canRetry:boolean};capabilities?:FeatureInventory['capabilities'];onRetry?:()=>unknown};
function fakeApi(state:FeedFixture,requests:string[]){
  return {
    request:async(path:string,init?:{method?:string;body?:string})=>{
      requests.push(path);
      if(path==='/api/features')return state.capabilities?{...inventory,capabilities:state.capabilities}:inventory;
      if(path.startsWith('/api/assistant-cards?')||path==='/api/assistant-cards')return {items:state.items,nextCursor:null,categories:state.categories??[],revision:'generated-feed-1',...(state.followupStatus?{followupStatus:state.followupStatus}:{})};
      if(path==='/api/assistant/followup/retry-blocked'&&init?.method==='POST'){
        return state.onRetry?state.onRetry():{retried:1,pendingCount:1,blockedCount:0,canRetry:false};
      }
      const feedback=/^\/api\/assistant-cards\/([^/]+)\/feedback\?/.exec(path);
      if(feedback&&init?.method==='POST'){
        const id=decodeURIComponent(feedback[1]),current=state.items.find(value=>value.id===id);
        assert.ok(current,'feedback targets a returned card');
        const body=JSON.parse(init.body!);
        assert.equal(body.action,'read');
        assert.equal(body.expectedRevision,current.revision,'read feedback carries the card revision');
        current.readAt='2026-11-20T09:05:00+08:00';
        return current;
      }
      throw new Error('Unexpected fixture request: '+path);
    },
    setAgentTimeout:()=>{},
  } as unknown as Api;
}
const settle=async(w:JSDOM['window'])=>{await act(async()=>{await new Promise(resolve=>w.setTimeout(resolve,0));await Promise.resolve();});};
const button=(d:Document,label:string)=>Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(value=>value.textContent?.trim()===label||value.getAttribute('aria-label')===label);
const feedReads=(requests:string[])=>requests.filter(path=>path.startsWith('/api/assistant-cards?'));
const queryOf=(path:string)=>new URLSearchParams(path.split('?')[1]??'');
const tree=(api:Api,onOpen:(ref:string)=>void,revision='generated-cards-1')=>React.createElement(NavStateContext.Provider,{value:navState(revision)},React.createElement(FeedPage,{api,onOpen}));

test('FE2-01 the feed opens with the default three-day window and server-side discovery kinds',async t=>{
  const {root,d,w}=await fixture(t),requests:string[]=[],api=fakeApi({items:[item({title:'生成的工作动态',category:'工作',subject:'发布小组',action:'周知',gist:'冻结时间改到周五'})],categories:[{name:'工作',count:1}]},requests);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  const reads=feedReads(requests);
  assert.equal(reads.length,1);
  const query=queryOf(reads[0]!);
  assert.equal(query.get('window'),'3d');
  assert.equal(query.get('kinds'),'activity,briefing,artifact,discovery');
  assert.equal(query.get('unread'),null);
  assert.deepEqual(JSON.parse(query.get('scope')!),{kind:'all'});
  assert.equal(d.querySelector('.feed-window button.active')!.textContent,'3 天');
  assert.match(d.body.textContent!,/发布小组/);
  assert.match(d.body.textContent!,/冻结时间改到周五/);
  assert.match(d.body.textContent!,/工作 1/);
  assert.equal(d.querySelector('.feed-row')!.getAttribute('data-unread'),'true');
  await act(async()=>button(d,'工作 1')!.click());
  await settle(w);
  assert.equal(queryOf(feedReads(requests).at(-1)!).get('category'),'工作','the category count label is also its server filter');
});

test('FE2-02 opening a row opens its source, records read and removes the unread mark',async t=>{
  const card=item({title:'生成的未读动态',subject:'陈默',action:'回复你',gist:'同步超时问题已修复'}),requests:string[]=[],api=fakeApi({items:[card]},requests);
  const {root,d,w}=await fixture(t),opened:string[]=[];
  await act(async()=>root.render(tree(api,ref=>opened.push(ref))));
  await settle(w);
  const proof=card.evidence[0]!;
  await act(async()=>d.querySelector<HTMLButtonElement>('.feed-row-button')!.click());
  await settle(w);
  assert.deepEqual(opened,[`capture:${proof.id}`]);
  assert.ok(requests.some(path=>path.includes(`/api/assistant-cards/${card.id}/feedback?`)));
  assert.equal(d.querySelector('.feed-row')!.getAttribute('data-unread'),'false');
});

test('FE2-03 group view orders groups and rows by time',async t=>{
  const {root,d,w}=await fixture(t),requests:string[]=[];
  const api=fakeApi({items:[
    item({title:'甲的上午动态',subject:'甲组',createdAt:'2026-11-20T11:00:00+08:00'}),
    item({title:'乙的上午动态',subject:'乙组',createdAt:'2026-11-20T10:00:00+08:00'}),
    item({title:'甲的早晨动态',subject:'甲组',createdAt:'2026-11-20T09:00:00+08:00'}),
  ]},requests);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  await act(async()=>button(d,'按主题')!.click());
  const groups=Array.from(d.querySelectorAll<HTMLElement>('.feed-group'));
  assert.deepEqual(groups.map(group=>group.getAttribute('data-feed-group')),['甲组','乙组']);
  assert.deepEqual(Array.from(groups[0]!.querySelectorAll('time')).map(time=>time.getAttribute('datetime')),['2026-11-20T11:00:00+08:00','2026-11-20T09:00:00+08:00']);
  assert.equal(groups[1]!.querySelectorAll('.feed-row').length,1);
  assert.equal(d.querySelector('.feed-list'),null);
});

test('FE2-04 an empty feed shows only the single empty sentence',async t=>{
  const {root,d,w}=await fixture(t),requests:string[]=[],api=fakeApi({items:[]},requests);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  assert.equal(d.querySelectorAll('.feed-row').length,0);
  assert.equal(d.querySelector('.feed-empty')!.textContent,'没有新动态');
});

test('FE2-06 a discovery row opens the existing discovery detail route',async t=>{
  const discovery=item({kind:'discovery',title:'本周回顾：发布占了一半的时间',evidence:[],readAt:null,createdAt:'2026-11-19T18:00:00+08:00'});
  const {root,d,w}=await fixture(t),requests:string[]=[],api=fakeApi({items:[discovery]},requests);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  assert.equal(d.querySelector('.feed-row')!.getAttribute('data-unread'),'false');
  await act(async()=>d.querySelector<HTMLButtonElement>('.feed-row-button')!.click());
  assert.equal(w.location.hash,'#/library/insights?'+new URLSearchParams({insight:discovery.id}));
  assert.ok(!requests.some(path=>path.includes('/feedback?')),'a discovery is not a readonly card');
});

test('search and unread stay server filters and the cards revision revalidates the current filter',async t=>{
  const {root,d,w}=await fixture(t),requests:string[]=[],api=fakeApi({items:[item({title:'生成的搜索目标'})]},requests);
  const render=(revision:string)=>root.render(tree(api,()=>{},revision));
  await act(async()=>render('generated-cards-1'));
  await settle(w);
  const input=d.querySelector<HTMLInputElement>('.feed-search input')!;
  const setter=Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value')!.set!;
  setter.call(input,'冻结');
  await act(async()=>{input.focus();input.dispatchEvent(new w.Event('input',{bubbles:true}));input.dispatchEvent(new w.KeyboardEvent('keyup',{bubbles:true,key:'a'}));});
  await act(async()=>{await new Promise(resolve=>w.setTimeout(resolve,320));});
  assert.ok(feedReads(requests).some(path=>queryOf(path).get('q')==='冻结'),'typing sends a server search after the short delay');
  await act(async()=>button(d,'未读')!.click());
  await settle(w);
  assert.equal(queryOf(feedReads(requests).at(-1)!).get('unread'),'1');
  const before=feedReads(requests).length;
  await act(async()=>render('generated-cards-2'));
  await settle(w);
  assert.ok(feedReads(requests).length>before,'a changed cards revision re-reads the current filter');
  assert.equal(queryOf(feedReads(requests).at(-1)!).get('q'),'冻结');
});

test('the feed page owns the feed nav item while discovery keeps only its detail route',async()=>{
  const {featuresReady}=await import('../src/features/bootstrap.js');
  const {readPage,workspaceNavigation}=await import('../src/navigation.js');
  const {webFeatures}=await import('../src/features/registry.js');
  await featuresReady;
  assert.equal(readPage('#/feed'),'assistantFeed');
  const feed=webFeatures.page('assistantFeed')!;
  assert.equal(feed.route,'feed');
  assert.equal(feed.navItem,'feed');
  assert.ok(workspaceNavigation().daily.some(value=>'id' in value&&value.id==='feed'&&value.page==='assistantFeed'));
  const discovery=webFeatures.page('insights')!;
  assert.equal(discovery.route,'library/insights');
  assert.equal(discovery.navItem,undefined);
  assert.equal(discovery.section,undefined);
});

test('feed displays honest followup status and triggers owner retry for blocked recent items',async t=>{
  const requests:string[]=[];
  const state:FeedFixture={
    items:[],
    followupStatus:{pendingCount:0,blockedCount:2,canRetry:true},
    capabilities:[...inventory.capabilities,{id:'http:POST:/api/assistant/followup/retry-blocked',featureId:'mote.insights',version:'1',surface:'data',state:'active'}],
    onRetry:()=>{state.followupStatus={pendingCount:2,blockedCount:0,canRetry:false};return {retried:2,pendingCount:2,blockedCount:0,canRetry:false};},
  };
  const {root,d,w}=await fixture(t),api=fakeApi(state,requests);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  assert.match(d.querySelector('.feed-followup-status')!.textContent!,/有 2 条近期资料暂未生成动态/);
  const retryBtn=button(d,'重试未生成项');assert.ok(retryBtn);
  await act(async()=>retryBtn.click());
  await settle(w);
  assert.ok(requests.includes('/api/assistant/followup/retry-blocked'));
  assert.match(d.querySelector('.feed-followup-status')!.textContent!,/正在整理 2 条近期资料/);
  assert.equal(button(d,'重试未生成项'),undefined);
});

test('timeline weaves one digest at the newest browsing time and omits it on a main-only day',async t=>{
  const {root,d,w}=await fixture(t),requests:string[]=[],opened:string[]=[];
  const now=new Date();
  const local=(daysAgo:number,hour:number)=>new Date(now.getFullYear(),now.getMonth(),now.getDate()-daysAgo,hour,15).toISOString();
  const matterId=randomUUID();
  const morning=item({title:'Generated habitat study',subject:'湿地',sourceApp:'Generated reader',track:'browsing',matterId,createdAt:local(0,9)});
  const latest=item({title:'Generated calendar',createdAt:local(0,17)});
  const noon=item({title:'Generated article',subject:'河流',track:'browsing',createdAt:local(0,12)});
  const middle=item({title:'Generated meeting',createdAt:local(0,11)});
  const previous=item({title:'Generated note',createdAt:local(0,20),activity:{at:local(1,14),kind:'milestone'}});
  const api=fakeApi({items:[latest,noon,middle,morning,previous]},requests);
  await act(async()=>root.render(tree(api,ref=>opened.push(ref))));
  await settle(w);
  const days=d.querySelectorAll('.feed-day');
  assert.deepEqual([...days].map(day=>day.querySelector('h2')?.textContent),['今天','昨天']);
  assert.deepEqual([...days[0].querySelectorAll('.feed-list > li')].map(li=>li.getAttribute('data-card-id')),[latest.id,null,middle.id]);
  assert.equal(days[1].querySelector('.feed-digest'),null);
  const digest=d.querySelector<HTMLButtonElement>('.feed-digest-toggle')!;
  assert.equal(d.querySelectorAll('.feed-digest').length,1);
  assert.match(digest.textContent!,/手机见闻2 条有关联事项.*河流 · 湿地/);
  assert.equal(digest.getAttribute('aria-expanded'),'false');
  assert.equal(d.querySelector('.feed-browsing'),null);
  await act(async()=>digest.click());
  assert.equal(digest.getAttribute('aria-expanded'),'true');
  assert.deepEqual([...d.querySelectorAll('.feed-browsing li')].map(li=>li.getAttribute('data-card-id')),[noon.id,morning.id]);
  assert.equal(d.querySelector('.feed-app')?.textContent,'Generated reader');
  assert.equal(d.querySelector('.feed-browsing a')?.getAttribute('href')?.includes(matterId),true);
  await act(async()=>d.querySelectorAll<HTMLButtonElement>('.feed-browsing button')[1].click());
  assert.deepEqual(opened,['capture:'+morning.evidence[0].id]);
  assert.equal(requests.some(path=>path.includes('/feedback?')),false);
  await act(async()=>digest.click());
  assert.equal(d.querySelector('.feed-browsing'),null);
  await act(async()=>button(d,'按主题')!.click());
  assert.equal(d.querySelectorAll('.feed-row').length,5);
  assert.equal(d.querySelectorAll('.feed-row[data-unread=true]').length,3);
});

test('search expands matching browsing rows, including another page of the same local day',async t=>{
  const {root,d,w}=await fixture(t),requests:string[]=[];
  const first=item({title:'Generated river article',track:'browsing'}),second=item({title:'Generated river map',gist:'Generated short summary',track:'browsing'});
  const api={request:async(path:string)=>{
    requests.push(path);
    if(path==='/api/features')return inventory;
    const query=queryOf(path);
    return {items:query.has('cursor')?[second]:[first],categories:[],revision:'generated',nextCursor:query.has('cursor')?null:'more'};
  }} as unknown as Api;
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  const input=d.querySelector<HTMLInputElement>('.feed-search input')!;
  Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value')!.set!.call(input,'river');
  await act(async()=>{input.focus();input.dispatchEvent(new w.Event('input',{bubbles:true}));input.dispatchEvent(new w.KeyboardEvent('keyup',{bubbles:true,key:'r'}));});
  await act(async()=>{await new Promise(resolve=>w.setTimeout(resolve,320));});
  assert.equal(queryOf(feedReads(requests).at(-1)!).get('q'),'river');
  assert.equal(d.querySelector('.feed-digest-toggle')?.getAttribute('aria-expanded'),'true');
  assert.match(d.querySelector('.feed-browsing')!.textContent!,/Generated river article/);
  await act(async()=>button(d,'继续展开')!.click());
  await settle(w);
  assert.equal(d.querySelectorAll('.feed-digest').length,1);
  assert.equal(d.querySelectorAll('.feed-browsing li').length,2);
  assert.match(d.querySelector('.feed-browsing')!.textContent!,/Generated river map/);
});

test('a changed snapshot on page two drops prior browsing rows and refreshes the first page',async t=>{
  const {root,d,w}=await fixture(t);
  const old=item({title:'Generated old snapshot',track:'browsing'}),fresh=item({title:'Generated current snapshot'});
  let revision=1;
  const api={request:async(path:string)=>{
    if(path==='/api/features')return inventory;
    if(queryOf(path).has('cursor'))revision=2;
    return {items:[revision===1?old:fresh],categories:[],revision:String(revision),nextCursor:revision===1?'more':null};
  }} as unknown as Api;
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  assert.ok(d.querySelector('.feed-digest'));
  await act(async()=>button(d,'继续展开')!.click());
  await settle(w);
  assert.equal(d.querySelector('.feed-digest'),null);
  assert.match(d.querySelector('.feed-list')!.textContent!,/Generated current snapshot/);
});
