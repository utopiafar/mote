import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {randomUUID} from 'node:crypto';
import {CHAT_ABOUT_PARAM,formatAboutRef,pageHash,type IdeaItem,type IdeasView,type NavState,type StartedIdea} from '@mote/shared';
import {configureLocale} from '@mote/shared/i18n';
import type {Api} from '../src/api.js';
import {IdeasPage} from '../src/plugins/assistant/IdeasPage.js';
import {NavStateContext} from '../src/use-nav-state.js';

configureLocale(()=> 'zh-CN');
const navState=(cards:string):NavState=>({revisions:{library:'generated-library',cards,commitments:'generated-commitments',matters:'generated-matters',memory:'generated-memory',sources:'generated-sources',plugins:'generated-plugins'},badges:{ideas:3}});

function idea(overrides:Partial<IdeaItem>&{title:string}):IdeaItem{
  return {id:overrides.id??randomUUID(),source:'card',kind:'suggestion',detail:'生成的说明。',revision:3,seq:5,
    actions:['start','later','ignore'],...overrides};
}
function started(overrides:Partial<StartedIdea>&{title:string}):StartedIdea{
  return {taskId:overrides.taskId??randomUUID(),state:'running',progress:'读取资料 2/5',updatedAt:'2026-11-20T09:00:00+08:00',...overrides};
}
function view(changes:Partial<IdeasView>={}):IdeasView{
  return {revision:'generated-ideas-1',watermark:11,questionWatermark:0,mine:[],yours:[],started:[],...changes};
}

async function fixture(t:import('node:test').TestContext){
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

type Request={path:string;method:string;body?:string};
function fakeApi(state:{view:IdeasView;card?:{taskScope:unknown};tasks?:Record<string,unknown>},requests:Request[]){
  const remove=(id:string)=>{
    state.view={...state.view,mine:state.view.mine.filter(item=>item.id!==id),yours:state.view.yours.filter(item=>item.id!==id)};
  };
  return {
    setAgentTimeout:()=>{},
    request:async(path:string,init?:{method?:string;body?:string})=>{
      const method=init?.method??'GET';
      requests.push({path,method,...(init?.body?{body:init.body}:{})});
      if(method==='GET'&&path.startsWith('/api/assistant/ideas?'))return structuredClone(state.view);
      if(method==='GET'&&path.startsWith('/api/assistant/tasks/')){
        const id=decodeURIComponent(path.split('/')[4]!.split('?')[0]!);
        if(state.tasks&&id in state.tasks)return structuredClone(state.tasks[id]);
        throw new Error('Unexpected task read: '+id);
      }
      if(method==='GET'&&path.startsWith('/api/assistant-cards/')){
        const id=decodeURIComponent(path.split('/')[3]!.split('?')[0]!);
        const item=[...state.view.mine,...state.view.yours].find(value=>value.id===id);
        assert.ok(item,'the card detail targets a returned idea');
        return {id,title:item.title,revision:item.revision,...state.card};
      }
      if(method==='POST'&&path==='/api/assistant/tasks'){
        const body=JSON.parse(init!.body!);
        remove(body.cardId);
        state.view={...state.view,started:[...state.view.started,started({taskId:randomUUID(),title:body.goal})]};
        return {taskId:randomUUID(),requestId:body.requestId};
      }
      const feedback=/^\/api\/assistant-cards\/([^/]+)\/feedback\?/.exec(path);
      if(method==='POST'&&feedback){
        remove(decodeURIComponent(feedback[1]!));
        return {};
      }
      if(method==='POST'&&path==='/api/assistant/ideas/ignore-all'){
        const body=JSON.parse(init!.body!);
        assert.equal(body.upToSeq,state.view.watermark);
        assert.equal(body.upToQuestionAt,state.view.questionWatermark);
        assert.equal(body.viewRevision,state.view.revision,'the command names the exact view that issued it');
        state.view={...state.view,mine:[],yours:[],questionWatermark:0};
        return {ignored:2,revision:'generated-ideas-2'};
      }
      if(method==='GET'&&path==='/api/owner-identity/reprocess-candidates'){
        return {count:0,bySource:[],estimatedBatches:0,identityFingerprint:'0'.repeat(64),identityConfirmed:true};
      }
      throw new Error('Unexpected fixture request: '+method+' '+path);
    },
  } as unknown as Api;
}

const settle=async(w:JSDOM['window'])=>{await act(async()=>{await new Promise(resolve=>w.setTimeout(resolve,0));await Promise.resolve();});};
const tree=(api:Api,refresh:()=>void,revision='cards-1',onOpen?:(ref:string)=>void)=>React.createElement(NavStateContext.Provider,{value:navState(revision)},React.createElement(IdeasPage,{api,refresh,...(onOpen?{onOpen}:{})}));
const row=(d:Document,id:string)=>d.querySelector<HTMLElement>(`.idea-row[data-card-id="${id}"], .idea-row[data-task-id="${id}"]`)!;
const button=(scope:ParentNode,label:string)=>Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(value=>value.textContent?.trim()===label||value.getAttribute('aria-label')===label);
const chatHref=(kind:'card'|'question',id:string)=>pageHash('chat',{[CHAT_ABOUT_PARAM]:formatAboutRef({kind,id})});

test('ID2-01 hover and keyboard focus reveal the server-provided row actions',async t=>{
  const suggestion=idea({title:'我可以今晚读完同步协议草案'}),question=idea({title:'上线公告由你写，还是林舟写？',kind:'question',actions:['answer','later','ignore']});
  const state={view:view({mine:[suggestion],yours:[question],watermark:7})},api=fakeApi(state,[]);
  const {root,d,w}=await fixture(t);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  const target=row(d,suggestion.id);
  assert.equal(target.dataset.actions,undefined);
  assert.ok(button(target,'开始')&&button(target,'稍后')&&button(target,'忽略'),'server actions render even before hover');
  assert.equal(button(target,'开始')!.getAttribute('tabindex'),null,'action buttons stay in the tab order');
  assert.equal(button(target,'开始')!.disabled,false);
  await act(async()=>{target.dispatchEvent(new w.MouseEvent('mouseover',{bubbles:true}));});
  assert.equal(target.dataset.actions,'visible');
  await act(async()=>{target.dispatchEvent(new w.MouseEvent('mouseout',{bubbles:true,relatedTarget:d.body}));});
  assert.equal(target.dataset.actions,undefined);
  await act(async()=>button(target,'开始')!.focus());
  assert.equal(target.dataset.actions,'visible','keyboard focus reveals the same actions');
  await act(async()=>d.querySelector<HTMLInputElement>('.ideas-search input')!.focus());
  assert.equal(target.dataset.actions,undefined,'focus leaving the row hides them again');
});

test('ID2-02 answering opens chat with this exact question as the reference',async t=>{
  const cardQuestion=idea({title:'上线公告由你写，还是林舟写？',kind:'question',actions:['answer','later','ignore']});
  const ownerQuestion=idea({title:'周六回家吃饭，要把读书会挪走吗？',source:'owner-question',kind:'needs-info',actions:['answer']});
  const state={view:view({yours:[cardQuestion,ownerQuestion]})},api=fakeApi(state,[]);
  const {root,d,w}=await fixture(t);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  const cardLink=row(d,cardQuestion.id).querySelector<HTMLAnchorElement>('.idea-answer')!;
  const ownerLink=row(d,ownerQuestion.id).querySelector<HTMLAnchorElement>('.idea-answer')!;
  assert.ok(cardLink,'a question card can be answered');
  assert.ok(ownerLink,'a clarification can be answered');
  assert.equal(cardLink.getAttribute('href'),chatHref('card',cardQuestion.id));
  assert.equal(ownerLink.getAttribute('href'),chatHref('question',ownerQuestion.id));
  assert.ok(cardLink.getAttribute('href')!.startsWith('#/chat?about='),'the action is a chat link, not a local edit');
});

test('ID2-03 started rows show honest state marks, follow cards revisions, and expand to show task results',async t=>{
  const running=started({title:'整理本周发布进展',state:'running',progress:'读取资料 2/5'});
  const blocked=started({title:'每月房租提醒',state:'blocked',progress:'需要你补充'});
  const failed=started({title:'同步失败样例',state:'failed',progress:'失败'});
  const done=started({title:'汇总定价讨论',state:'succeeded',progress:'已完成 1/1'});
  const citationId=randomUUID();
  const state={
    view:view({started:[running,blocked,failed,done]}),
    tasks:{
      [done.taskId]:{
        task:{id:done.taskId,state:'completed',goal:done.title,scope:{kind:'all'}},
        result:{answer:'生成的完整汇总结果 [1]',citations:[{id:citationId,snippet:'生成原文'}],trace:[],runId:randomUUID()},
        actionDrafts:[],
      },
    },
  };
  const requests:Request[]=[],opened:string[]=[],api=fakeApi(state,requests);
  const {root,d,w}=await fixture(t);
  const render=(revision:string)=>root.render(tree(api,()=>{},revision,ref=>opened.push(ref)));
  await act(async()=>render('cards-1'));
  await settle(w);

  const runningRow=row(d,running.taskId);
  assert.equal(runningRow.dataset.idea,'started');
  assert.equal(runningRow.dataset.taskState,'running');
  assert.ok(runningRow.querySelector('.idea-running'),'a running task shows an in-progress indicator');
  assert.equal(runningRow.querySelector('.idea-check'),null,'a running task must not show a green completion mark');
  assert.match(runningRow.textContent!,/读取资料 2\/5/);

  const blockedRow=row(d,blocked.taskId);
  assert.ok(blockedRow.querySelector('.idea-blocked'),'a blocked task shows a question indicator');
  assert.equal(blockedRow.querySelector('.idea-check'),null,'a blocked task must not show a green completion mark');

  const failedRow=row(d,failed.taskId);
  assert.ok(failedRow.querySelector('.idea-failed'),'a failed task shows an alert indicator');
  assert.equal(failedRow.querySelector('.idea-check'),null);

  const doneRow=row(d,done.taskId);
  assert.ok(doneRow.querySelector('.idea-check'),'only a succeeded task shows the green completion mark');

  // Expanding a started row loads and renders its persisted result and chat link.
  assert.equal(doneRow.querySelector('.idea-started-detail'),null);
  await act(async()=>doneRow.querySelector<HTMLButtonElement>('.idea-started-toggle')!.click());
  await settle(w);
  assert.ok(doneRow.querySelector('.idea-started-detail'),'expanding reveals the task detail');
  assert.match(doneRow.querySelector('.idea-started-detail')!.textContent!,/生成的完整汇总结果/);
  assert.equal(doneRow.querySelector<HTMLAnchorElement>('.idea-started-links a')?.getAttribute('href'),'#/chat');
  assert.ok(requests.some(request=>request.path.startsWith('/api/assistant/tasks/'+done.taskId)));
  await act(async()=>doneRow.querySelector<HTMLButtonElement>('.idea-started-toggle')!.click());
  await settle(w);
  assert.equal(doneRow.querySelector('.idea-started-detail'),null,'clicking again collapses the detail');

  state.view=view({started:[{...running,progress:'读取资料 4/9',updatedAt:'2026-11-20T10:00:00+08:00'}]});
  await act(async()=>render('cards-2'));
  await settle(w);
  assert.match(row(d,running.taskId).textContent!,/读取资料 4\/9/);
});

test('expanding a running started row refreshes its detail when the parent row completes and revalidates citations',async t=>{
  const citationId=randomUUID();
  const item=started({title:'整理周报要点',state:'running',progress:'已完成 0/1',updatedAt:'2026-11-20T09:00:00+08:00'});
  const state:{view:IdeasView;tasks:Record<string,unknown>}={
    view:view({started:[item]}),
    tasks:{
      [item.taskId]:{
        task:{id:item.taskId,state:'running',goal:item.title,scope:{kind:'all'}},
      },
    },
  };
  const requests:Request[]=[],opened:string[]=[],api=fakeApi(state,requests);
  const {root,d,w}=await fixture(t);
  const render=(revision:string)=>root.render(tree(api,()=>{},revision,ref=>opened.push(ref)));
  await act(async()=>render('cards-1'));
  await settle(w);

  // Expand while still running.
  const target=row(d,item.taskId);
  await act(async()=>target.querySelector<HTMLButtonElement>('.idea-started-toggle')!.click());
  await settle(w);
  assert.equal(target.querySelector('.idea-started-detail')?.getAttribute('data-task-detail-state'),'running');

  // Parent row advances to succeeded; the open detail re-reads automatically and renders the result.
  state.view=view({started:[{...item,state:'succeeded',progress:'已完成 1/1',updatedAt:'2026-11-20T09:05:00+08:00'}]});
  state.tasks[item.taskId]={
    task:{id:item.taskId,state:'completed',goal:item.title,scope:{kind:'all'}},
    result:{answer:'周报整理已完成 [1]',citations:[{id:citationId,snippet:'周报原文'}],trace:[],runId:randomUUID()},
    actionDrafts:[],
  };
  await act(async()=>render('cards-2'));
  await settle(w);
  const updated=row(d,item.taskId);
  assert.ok(updated.querySelector('.idea-check'));
  assert.equal(updated.querySelector('.idea-started-detail')?.getAttribute('data-task-detail-state'),'completed');
  assert.match(updated.querySelector('.idea-started-detail')!.textContent!,/周报整理已完成/);

  // Clicking a citation re-verifies the task before invoking onOpen.
  const citationButton=updated.querySelector<HTMLButtonElement>('.idea-started-detail button.citation')!;
  assert.ok(citationButton,'citation button renders in expanded detail');
  await act(async()=>citationButton.click());
  await settle(w);
  assert.deepEqual(opened,['capture:'+citationId]);
});

test('ID2-04 ignoring everything uses the visible watermarks, clears cards and clarifications and refreshes the badge read',async t=>{
  const ownerQuestion=idea({title:'周六回家吃饭，要把读书会挪走吗？',source:'owner-question',kind:'needs-info',revision:4,actions:['answer']});
  const questionWatermark=Date.parse('2026-11-20T09:00:00+08:00');
  const state={view:view({mine:[idea({title:'我可以整理发布清单'}),idea({title:'我可以对比两版设计稿'})],yours:[ownerQuestion],watermark:9,questionWatermark})},requests:Request[]=[],refreshed:string[]=[];
  const {root,d,w}=await fixture(t),api=fakeApi(state,requests);
  await act(async()=>root.render(tree(api,()=>refreshed.push('nav'))));
  await settle(w);
  assert.equal(d.querySelectorAll('.idea-row').length,3);
  await act(async()=>button(d,'全部忽略')!.click());
  await settle(w);
  const ignoreAll=requests.find(request=>request.path==='/api/assistant/ideas/ignore-all')!;
  assert.ok(ignoreAll,'the bulk command is sent');
  assert.deepEqual(JSON.parse(ignoreAll.body!),{upToSeq:9,upToQuestionAt:questionWatermark,viewRevision:state.view.revision});
  assert.equal(d.querySelectorAll('.idea-row').length,0);
  assert.equal(d.querySelector('.ideas-empty')!.textContent,'没有新点子');
  assert.deepEqual(refreshed,['nav'],'the shared nav-state read refreshes so the ideas badge can drop');
});

test('ID2-05 an empty page shows only the single empty sentence',async t=>{
  const state={view:view()},api=fakeApi(state,[]);
  const {root,d,w}=await fixture(t);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  assert.equal(d.querySelectorAll('.idea-row').length,0);
  assert.equal(d.querySelectorAll('.ideas-empty').length,1);
  assert.equal(d.querySelector('.ideas-empty')!.textContent,'没有新点子');
});

test('filters and search stay local and use the three server-provided groups',async t=>{
  const mine=idea({title:'我可以准备评审讲稿'}),yours=idea({title:'发布公告谁来写？',kind:'question',actions:['answer','later','ignore']}),done=started({title:'整理发布进展'});
  const state={view:view({mine:[mine],yours:[yours],started:[done]})},api=fakeApi(state,[]);
  const {root,d,w}=await fixture(t);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  assert.deepEqual(Array.from(d.querySelectorAll('.ideas-filters button')).map(value=>value.textContent),[ '全部 3','需要你 1','我来做 1','已开始 1']);
  await act(async()=>d.querySelector<HTMLButtonElement>('[data-filter="yours"]')!.click());
  await settle(w);
  assert.equal(d.querySelectorAll('.idea-row').length,1);
  assert.equal(d.querySelector('.idea-row')!.getAttribute('data-card-id'),yours.id);
  await act(async()=>d.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click());
  await settle(w);
  const input=d.querySelector<HTMLInputElement>('.ideas-search input')!;
  await act(async()=>{input.focus();Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value')!.set!.call(input,'讲稿');input.dispatchEvent(new w.Event('input',{bubbles:true}));input.dispatchEvent(new w.KeyboardEvent('keyup',{bubbles:true,key:'a'}));});
  await settle(w);
  assert.equal(input.value,'讲稿');
  assert.equal(d.querySelectorAll('.idea-row').length,1);
  assert.equal(d.querySelector('.idea-row')!.getAttribute('data-card-id'),mine.id);
});

test('starting a suggestion reads the card scope and posts exactly one task',async t=>{
  const suggestion=idea({title:'我可以整理发布清单',revision:4}),state={view:view({mine:[suggestion],watermark:4}),card:{taskScope:{kind:'selection',evidenceIds:['generated-evidence']}}},requests:Request[]=[];
  const api=fakeApi(state,requests),{root,d,w}=await fixture(t);
  await act(async()=>root.render(tree(api,()=>{})));
  await settle(w);
  await act(async()=>button(row(d,suggestion.id),'开始')!.click());
  await settle(w);
  const detail=requests.find(request=>request.method==='GET'&&request.path.startsWith('/api/assistant-cards/'))!;
  assert.ok(detail,'the card detail supplies the acceptance scope');
  assert.deepEqual(JSON.parse(new URLSearchParams(detail.path.split('?')[1]).get('scope')!),{kind:'all'});
  const task=requests.filter(request=>request.method==='POST'&&request.path==='/api/assistant/tasks');
  assert.equal(task.length,1);
  const body=JSON.parse(task[0]!.body!);
  assert.equal(body.cardId,suggestion.id);
  assert.equal(body.expectedRevision,4);
  assert.equal(body.goal,suggestion.title);
  assert.deepEqual(body.scope,state.card.taskScope);
  assert.match(body.requestId,/^[0-9a-f-]{36}$/);
});

test('the ideas page owns the nav item and the standalone question list entry is gone',async()=>{
  const {featuresReady}=await import('../src/features/bootstrap.js');
  const {readPage,workspaceNavigation}=await import('../src/navigation.js');
  const {webFeatures}=await import('../src/features/registry.js');
  await featuresReady;
  assert.equal(readPage('#/ideas'),'assistantIdeas');
  const page=webFeatures.page('assistantIdeas')!;
  assert.equal(page.route,'ideas');
  assert.equal(page.navItem,'ideas');
  assert.ok(workspaceNavigation().daily.some(value=>'id' in value&&value.id==='ideas'&&value.page==='assistantIdeas'));
  assert.deepEqual(webFeatures.views('panel',{kind:'mote.ask.history',schemaVersion:1,representation:'standalone'}),[]);
  assert.deepEqual(webFeatures.views('panel',{kind:'mote.ask.history',schemaVersion:1,representation:'workspace'}),[]);
});
