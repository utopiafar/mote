import {eventsStream,whileDisconnected} from '../../lib/events-stream';
import React,{useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import type {AssistantTaskRecord,AssistantActionDraft,QueryScope} from '@mote/shared';
import {FileText} from 'lucide-react';
import {moteText} from '@mote/shared/i18n';
import type {Answer,Api} from '../../api';
import {FeaturePanels} from '../../features/runtime';
import {AssistantActionResults} from '../work/AssistantActionResults';
import {ChatProgress} from './ChatProgress';
import {useViewActive} from '../../view-activity';

export type AssistantTaskResultItem={task:Pick<AssistantTaskRecord,'id'|'state'> & Partial<AssistantTaskRecord>;workId?:string;expectedRevision?:number;result?:Answer;error?:string;actionDrafts?:AssistantActionDraft[]};
type Item=AssistantTaskResultItem;
type Page={items:Item[]};

function TaskStatus({task}:{task:Item['task']}){
 const {state,goal}=task;
 if(state==='completed')return <span role="status">{moteText('已完成')}</span>;
 if(state==='running'||state==='waiting'||state==='cancelled'){
  const status=state==='running'?moteText('正在进行'):state==='waiting'?moteText('排队中'):moteText('已取消');
  return <ChatProgress state={state} label={goal?goal+' · '+status:status}/>;
 }
 return <>
  {goal&&<p>{goal}</p>}
  <strong>{moteText('任务状态')}</strong>{' · '}
  <span role="status">{state==='stale'?moteText('已失效'):moteText('未完成')}</span>
 </>;
}

/** Re-read the durable task, including after a lost response or a reload. */
export function AssistantTaskResults({api,conversationId,turnId,scope,refresh,renderAnswer,onOpen,onFound,footerTaskIds}:{
 api:Api;conversationId:string;turnId:string;scope:QueryScope;refresh:number;
 renderAnswer:(answer:Answer,open:(ref:string)=>void)=>ReactNode;onOpen:(ref:string)=>void;onFound:(items:Item[])=>void;
 footerTaskIds?:ReadonlySet<string>;
}){
 const viewActive=useViewActive();
 const scopeJson=JSON.stringify(scope);
 const path=`/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(turnId)}/assistant-tasks?${new URLSearchParams({scope:scopeJson})}`;
 const [snapshot,setSnapshot]=useState<{api:Api;path:string;items:Item[];error:boolean}>({api,path,items:[],error:false});
 const items=snapshot.api===api&&snapshot.path===path?snapshot.items:[],error=snapshot.api===api&&snapshot.path===path&&snapshot.error;
 const identity=useRef({api,path});identity.current={api,path};
 const sequence=useRef(0),openRequest=useRef<AbortController|null>(null);
 const read=useCallback(async(signal?:AbortSignal)=>{
  const page=await api.request<Page>(path,{signal});
  if(!Array.isArray(page?.items))throw new Error('Invalid task projection');
  return page.items;
 },[api,path]);
 useEffect(()=>{
  if(!viewActive)return;
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined,hidden=typeof document!=='undefined'&&document.hidden;
  let fallback=false,reading=false,again=false;
  const schedule=(delayMs:number)=>{clearTimeout(timer);timer=undefined;if(fallback&&!controller.signal.aborted&&(typeof document==='undefined'||!document.hidden))timer=setTimeout(()=>{timer=undefined;void poll();},delayMs);};
  const poll=async()=>{
   if(controller.signal.aborted)return;
   if(reading){again=true;return;}
   reading=true;
   const version=++sequence.current;
   try{
    const next=await read(controller.signal);if(controller.signal.aborted)return;
    if(sequence.current===version){setSnapshot({api,path,items:next,error:false});if(next.length)onFound(next);}
    schedule(next.some(item=>item.task.state==='waiting'||item.task.state==='running')?2000:15_000);
   }catch{
    if(!controller.signal.aborted){if(sequence.current===version)setSnapshot({api,path,items:[],error:true});schedule(15_000);}
   }finally{
    reading=false;
    if(again&&!hidden){again=false;void poll();}
   }
  };
  const stopHints=eventsStream(api).onRevision((domains,recovery)=>{
   if(!hidden&&(recovery||domains.some(domain=>['assistant','ideas-started','query','actions'].includes(domain))))void poll();
  });
  const stopFallback=whileDisconnected(api,()=>{
   fallback=true;schedule(15_000);
   return ()=>{fallback=false;clearTimeout(timer);};
  });
  const onVisibility=()=>{
   if(typeof document==='undefined'||hidden===document.hidden)return;
   hidden=document.hidden;
   clearTimeout(timer);timer=undefined;
   if(!hidden)void poll();
  };
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',onVisibility);
  void poll();
  return()=>{stopHints();stopFallback();controller.abort();openRequest.current?.abort();openRequest.current=null;clearTimeout(timer);if(typeof document!=='undefined')document.removeEventListener('visibilitychange',onVisibility);};
 },[api,path,read,refresh,onFound,viewActive]);
 const open=(taskId:string,ref:string)=>{void (async()=>{
  openRequest.current?.abort();const controller=new AbortController(),version=++sequence.current;openRequest.current=controller;
  const active=()=>!controller.signal.aborted&&openRequest.current===controller&&sequence.current===version&&identity.current.api===api&&identity.current.path===path;
  try{const next=await read(controller.signal);if(!active())return;setSnapshot({api,path,items:next,error:false});const current=next.find(item=>item.task.id===taskId);
   if(current?.task.state==='completed'&&current.result?.citations.some(citation=>ref==='capture:'+citation.id))onOpen(ref);
   else setSnapshot({api,path,items:next,error:true});
  }catch{if(active())setSnapshot({api,path,items:[],error:true});}
  finally{if(openRequest.current===controller)openRequest.current=null;}
 })();};
 return <>
  {items.filter(item=>!footerTaskIds?.has(item.task.id)).map(({task,workId,result,error:reason,actionDrafts})=><section className="assistant-task-result" key={task.id} data-state={task.state}>
   {(task.state!=='completed'||!result)&&<TaskStatus task={task}/>}
   {task.state==='stale'&&<p>{moteText('资料已变化，这项任务的结果已失效。')}</p>}
   {reason==='no_usable_evidence'&&<p>{moteText('当前范围没有可用正文，任务尚未执行。')}</p>}
   {reason==='model_context_budget_unavailable'&&<p>{moteText('模型上下文预算尚未就绪，任务未执行。')}</p>}
   {task.state==='needs_input'&&reason&&reason!=='no_usable_evidence'&&reason!=='model_context_budget_unavailable'&&<p>{moteText('任务未能完成，查看处理状态。')}</p>}
   {task.state==='failed'&&<p>{moteText('任务未能完成，查看处理状态。')}</p>}
   {task.state==='needs_input'&&workId&&<FeaturePanels api={api} onOpen={onOpen} value={{kind:'mote.work.activity',schemaVersion:1,representation:'overview',ref:workId,revision:String(task.revision),title:'',text:''}}/>}
   {task.state==='completed'&&result&&<details className="chat-task-result" data-message-kind="result">
    <summary><FileText size={18} aria-hidden="true"/><span><strong>{task.goal||moteText('结果')}</strong>
      <small>
       <TaskStatus task={task}/>
       {result.citations.length>0&&<> · {moteText('引用 {0} 份资料', result.citations.length)}</>}
      </small></span><span>{moteText('打开')}</span></summary>
    {renderAnswer(result,ref=>open(task.id,ref))}
    {Boolean(actionDrafts?.length)&&<AssistantActionResults api={api} taskId={task.id} scope={scope}/>}
   </details>}
  </section>)}
  {error&&<p role="alert">{moteText('读取任务状态失败，刷新重试。')}</p>}
 </>;
}
