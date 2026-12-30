import {
  pageHash,
  type AboutRef,type AutoArchivedItem,type IdeaItem,type IdeasView,type OwnerIdentityReprocessCandidates,type OwnerIdentityReprocessResult,type QueryScope,type StartedIdea,
} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import {ChevronDown,ChevronRight,CircleAlert,CircleCheck,CircleHelp,ClipboardList,Lightbulb,LoaderCircle,RotateCcw,Search,ShieldCheck,X} from 'lucide-react';
import React,{useContext,useEffect,useRef,useState} from 'react';
import {ago,ApiError,errorMessage,type Api} from '../../api';
import {chatHref} from '../../chat-link';
import {Loading} from '../../Loading';
import {resources} from '../../resource-cache';
import {AnswerView} from '../../shell-components';
import {NavStateContext} from '../../use-nav-state';
import {useForegroundResources} from '../../useForegroundResources';
import {useResource} from '../../useResource';
import type {AssistantTaskResultItem} from '../ask/AssistantTaskResults';
import {OwnerQuestionLinks} from '../memory/OwnerQuestions';
import {AssistantActionResults} from '../work/AssistantActionResults';
import {all,scoped,taskLabel} from './common';

type Filter='all'|'yours'|'mine'|'started';
const ideaPath=scoped('/api/assistant/ideas',all);
const doNothing=()=>{};
const aboutFor=(item:IdeaItem):AboutRef=>item.source==='owner-question'?{kind:'question',id:item.id}:{kind:'card',id:item.id};

function ideaIcon(item:IdeaItem){
  return item.source==='owner-question'||item.kind==='question'?CircleHelp
    :item.kind==='needs-info'?CircleHelp:Lightbulb;
}

export function IdeasPage({api,refresh,onOpen=doNothing}:{api:Api;refresh:()=>void;onOpen?:(ref:string)=>void}){
  const [filter,setFilter]=useState<Filter>('all');
  const [search,setSearch]=useState('');
  const [busy,setBusy]=useState<string|null>(null);
  const [commandError,setCommandError]=useState('');
  const [reprocessNotice,setReprocessNotice]=useState('');
  const [pollMs,setPollMs]=useState(30_000);
  const nav=useContext(NavStateContext);
  const revision=nav?`${nav.revisions.cards}:${nav.badges.ideas??''}`:undefined;
  const read=useResource<IdeasView>(api,ideaPath,pollMs,resources(api).isNavManaged?undefined:revision);
  useForegroundResources(api,[ideaPath]);
  const view=read.error===undefined?read.data:undefined;
  const loading=read.loading&&read.data===undefined;
  const mine=view?.mine??[],yours=view?.yours??[],started=view?.started??[],questionWatermark=view?.questionWatermark??0;
  const autoArchived:AutoArchivedItem[]=view?.autoArchived??[];
  const identityNotice=view?.ownerIdentityNotice&&!view.ownerIdentityNotice.confirmed?view.ownerIdentityNotice:undefined;
  const reprocessRead=useResource<OwnerIdentityReprocessCandidates>(api,view&&!identityNotice?'/api/owner-identity/reprocess-candidates':null);
  const reprocessCandidates=reprocessRead.error===undefined?reprocessRead.data:undefined;
  const hasLiveStarted=started.some(item=>item.state==='waiting'||item.state==='running');
  useEffect(()=>{setPollMs(hasLiveStarted?3000:30_000);},[hasLiveStarted]);
  const counts={all:mine.length+yours.length+started.length,yours:yours.length,mine:mine.length,started:started.length};

  const afterCommand=()=>{
    resources(api).invalidate(key=>key.startsWith('/api/assistant/ideas'));
    refresh();
  };
  const run=async(key:string,command:()=>Promise<unknown>)=>{
    if(busy)return;
    setCommandError('');setBusy(key);
    try{await command();afterCommand();}
    catch(reason){
      setCommandError(errorMessage(reason));
      if(reason instanceof ApiError&&[403,404,409,410].includes(reason.status)){
        resources(api).invalidate(key=>key.startsWith('/api/assistant/ideas'));
        refresh();
      }
    }finally{setBusy(null);}
  };
  const start=(item:IdeaItem)=>run(item.id,async()=>{
    const card=await api.request<{taskScope:QueryScope|null}>('/api/assistant-cards/'+encodeURIComponent(item.id)+'?'+new URLSearchParams({scope:JSON.stringify(all)}));
    if(!card.taskScope)throw new ApiError(moteText('这张卡片暂时不能开始。'),409);
    await api.request('/api/assistant/tasks',{method:'POST',body:JSON.stringify({
      cardId:item.id,expectedRevision:item.revision,requestId:crypto.randomUUID(),goal:item.title,scope:card.taskScope,
    })});
  });
  const feedback=(item:IdeaItem,action:'later'|'ignore',remind=false)=>run(item.id,async()=>{
    const until=new Date();
    if(remind)until.setTime(until.getTime()+3_600_000);
    else{until.setDate(until.getDate()+1);until.setHours(9,0,0,0);}
    await api.request('/api/assistant-cards/'+encodeURIComponent(item.id)+'/feedback?'+new URLSearchParams({scope:JSON.stringify(all)}),{
      method:'POST',body:JSON.stringify({expectedRevision:item.revision,action,...(remind?{remind:true}:{}),...(action==='later'?{until:until.toISOString()}:{})}),
    });
  });
  const ignoreAll=()=>view&&run('all',()=>api.request('/api/assistant/ideas/ignore-all',{
    method:'POST',body:JSON.stringify({upToSeq:view.watermark,upToQuestionAt:questionWatermark,viewRevision:view.revision}),
  }));
  const confirmOwnerIdentity=()=>run('owner-identity',async()=>{
    await api.request('/api/owner-identity/confirm',{method:'POST',body:'{}'});
    resources(api).invalidate(key=>key==='/api/owner-identity'||key==='/api/owner-identity/reprocess-candidates');
    reprocessRead.refresh();
  });
  const triggerIdentityReprocess=()=>run('owner-identity-reprocess',async()=>{
    const res=await api.request<OwnerIdentityReprocessResult>('/api/owner-identity/reprocess-candidates',{method:'POST',body:'{}'});
    resources(api).invalidate(key=>key==='/api/owner-identity/reprocess-candidates');
    reprocessRead.refresh();
    setReprocessNotice(res.queued>0
      ?moteText('已为 {0} 条早期存疑资料排队重新梳理，可在处理动态查看进度。',res.queued)
      :moteText('当前没有需要重新梳理的存疑资料。'));
  });
  const restoreAutoArchived=(item:AutoArchivedItem)=>run('restore:'+item.id,()=>api.request('/api/assistant/ideas/auto-archived/'+encodeURIComponent(item.id)+'/restore',{
    method:'POST',body:'{}',
  }));

  const needle=search.trim().toLocaleLowerCase();
  const visible=(items:IdeaItem[])=>!needle?items:items.filter(item=>(item.title+' '+(item.detail??'')).toLocaleLowerCase().includes(needle));
  const visibleStarted=(items:StartedIdea[])=>!needle?items:items.filter(item=>item.title.toLocaleLowerCase().includes(needle));
  const shown:Array<{group:'yours'|'mine'|'started';item:IdeaItem|StartedIdea}>=[
    ...(filter==='all'||filter==='yours'?visible(yours).map(item=>({group:'yours' as const,item})):[]),
    ...(filter==='all'||filter==='mine'?visible(mine).map(item=>({group:'mine' as const,item})):[]),
    ...(filter==='all'||filter==='started'?visibleStarted(started).map(item=>({group:'started' as const,item})):[]),
  ];

  return <section className="ideas-page" aria-busy={loading}>
    <style>{ideaStyles}</style>
    <div className="ideas-heading">
      <h1>{moteText('点子')}</h1>
      <button type="button" className="text-button ideas-ignore-all" disabled={!view||(view.watermark===0&&questionWatermark===0)||busy!==null} onClick={()=>void ignoreAll()}>
        {moteText('全部忽略')}
      </button>
    </div>
    <label className="ideas-search">
      <Search size={16} aria-hidden="true"/>
      <input type="search" value={search} maxLength={200} placeholder={moteText('搜索点子')} aria-label={moteText('搜索点子')}
        onChange={event=>setSearch(event.target.value)}/>
    </label>
    <div className="ideas-filters" role="group" aria-label={moteText('点子')}>
      {(['all','yours','mine','started'] as const).map(value=><button key={value} type="button" data-filter={value}
        className={filter===value?'active':undefined} aria-pressed={filter===value}
        onClick={()=>setFilter(value)}>
        {moteText(value==='all'?'全部':value==='yours'?'需要你':value==='mine'?'我来做':'已开始')} {counts[value]}
      </button>)}
    </div>
    {identityNotice&&<div className="ideas-identity-banner" role="status">
      <ShieldCheck size={17} strokeWidth={1.7} aria-hidden="true"/>
      <span className="ideas-identity-text">
        {identityNotice.canonicalName
          ?moteText('确认本人身份「{0}」后，可减少 {1} 条身份确认问题并自动匹配通话声纹。',identityNotice.canonicalName,identityNotice.pendingQuestionsCount)
          :moteText('确认本人身份后，可减少 {0} 条身份确认问题并自动匹配通话声纹。',identityNotice.pendingQuestionsCount)}
      </span>
      <span className="ideas-identity-actions">
        <button type="button" className="idea-identity-confirm" disabled={busy!==null} onClick={()=>void confirmOwnerIdentity()}>
          {moteText('一键确认')}
        </button>
        <a className="text-button" href="#/system/models?category=processing">{moteText('去设置调整')}</a>
      </span>
    </div>}
    {!identityNotice&&reprocessCandidates&&reprocessCandidates.count>0&&<div className="ideas-identity-banner ideas-reprocess-banner" role="status">
      <ShieldCheck size={17} strokeWidth={1.7} aria-hidden="true"/>
      <span className="ideas-identity-text">
        {moteText('发现 {0} 条早期归属存疑的录音/资料，可按最新身份重新梳理',reprocessCandidates.count)}
      </span>
      <span className="ideas-identity-actions">
        <button type="button" className="idea-identity-confirm" disabled={busy!==null} onClick={()=>void triggerIdentityReprocess()}>
          {moteText('按新身份重新梳理')}
        </button>
      </span>
    </div>}
    {reprocessNotice&&<div className="ideas-identity-banner" role="status">
      <span className="ideas-identity-text">{reprocessNotice}</span>
    </div>}
    {read.error!==undefined&&read.data!==undefined&&<p className="ideas-error" role="alert">{errorMessage(read.error)}
      <button type="button" className="text-button" onClick={read.refresh}>{moteText('重新读取')}</button></p>}
    {commandError&&<p className="ideas-error" role="alert">{commandError}</p>}
    {loading&&<Loading/>}
    {!loading&&read.error!==undefined&&read.data===undefined&&<p className="ideas-error" role="alert">{errorMessage(read.error)}
      <button type="button" className="text-button" onClick={read.refresh}>{moteText('重新读取')}</button></p>}
    {!loading&&view&&shown.length===0&&<p className="ideas-empty">{moteText('没有新点子')}</p>}
    {!loading&&shown.length>0&&<ul className="ideas-list">
      {shown.map(({group,item})=>group==='started'
        ?<StartedRow key={(item as StartedIdea).taskId} api={api} item={item as StartedIdea} onOpen={onOpen}/>
        :<IdeaRow key={(item as IdeaItem).id} item={item as IdeaItem} busy={busy!==null} pending={busy===(item as IdeaItem).id}
          onStart={()=>void start(item as IdeaItem)} onLater={()=>void feedback(item as IdeaItem,'later')} onRemind={()=>void feedback(item as IdeaItem,'later',true)}
          onIgnore={()=>void feedback(item as IdeaItem,'ignore')}/>)}
    </ul>}
    {!loading&&autoArchived.length>0&&<details className="ideas-auto-archived">
      <summary>{moteText('Mote 自动处理了 {0} 条',autoArchived.length)}</summary>
      <ul className="ideas-archived-list">
        {autoArchived.map(item=><li className="ideas-archived-row" key={item.id} data-archived-id={item.id}>
          <span className="idea-text">
            <span className="idea-title">{item.title}</span>
            <span className="idea-detail">{item.reason}{' · '}<time dateTime={item.archivedAt}>{ago(item.archivedAt)}</time></span>
          </span>
          <button type="button" className="text-button ideas-restore" disabled={busy!==null} onClick={()=>void restoreAutoArchived(item)}>
            <RotateCcw size={14} aria-hidden="true"/>{moteText('恢复')}
          </button>
        </li>)}
      </ul>
    </details>}
  </section>;
}

function IdeaRow({item,busy,pending,onStart,onLater,onRemind,onIgnore}:{item:IdeaItem;busy:boolean;pending:boolean;onStart:()=>void;onLater:()=>void;onRemind:()=>void;onIgnore:()=>void}){
  const [active,setActive]=useState(false);
  const Icon=ideaIcon(item);
  const actions=item.actions;
  return <li className="idea-row" data-idea-source={item.source} data-idea-kind={item.kind} data-card-id={item.id}
    data-actions={active?'visible':undefined}
    onMouseEnter={()=>setActive(true)} onMouseLeave={()=>setActive(false)}
    onFocusCapture={()=>setActive(true)}
    onBlurCapture={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))setActive(false);}}>
    <Icon className="idea-icon" size={17} strokeWidth={1.6} aria-hidden="true"/>
    <span className="idea-text">
      <span className="idea-title">{item.title}</span>
      {item.detail&&<span className="idea-detail">{item.detail}</span>}
    </span>
    <span className="idea-meta">
      {actions.includes('answer')&&<a className="idea-answer" href={chatHref(aboutFor(item))}>{moteText('回答')}</a>}
      <span className="idea-actions">
        {actions.includes('start')&&<button type="button" className="idea-start" disabled={busy} onClick={onStart}>{moteText('开始')}</button>}
        {actions.includes('later')&&<button type="button" className="idea-later" disabled={busy} onClick={onLater}>{moteText('稍后')}</button>}
        {actions.includes('later')&&<button type="button" className="idea-later" disabled={busy} onClick={onRemind}>{moteText('1 小时后提醒我')}</button>}
        {actions.includes('ignore')&&<button type="button" className="idea-ignore" aria-label={moteText('忽略')} title={moteText('忽略')} disabled={busy} onClick={onIgnore}><X size={15} aria-hidden="true"/></button>}
        {pending&&<LoaderCircle className="spin" size={14} aria-hidden="true"/>}
      </span>
    </span>
  </li>;
}

function StartedTaskDetail({api,taskId,version,onOpen}:{api:Api;taskId:string;version:string;onOpen:(ref:string)=>void}){
  const path=scoped('/api/assistant/tasks/'+encodeURIComponent(taskId),all);
  const read=useResource<AssistantTaskResultItem>(api,path,undefined,version);
  const [unavailable,setUnavailable]=useState(false);
  const pending=useRef<AbortController|null>(null);
  const identity=useRef({api,path});
  identity.current={api,path};
  useEffect(()=>()=>{pending.current?.abort();pending.current=null;},[api,path]);

  const openCitation=async(ref:string)=>{
    pending.current?.abort();
    const controller=new AbortController();
    pending.current=controller;
    const active=()=>!controller.signal.aborted&&pending.current===controller&&identity.current.api===api&&identity.current.path===path;
    try{
      const current=await api.request<AssistantTaskResultItem>(path,{signal:controller.signal});
      if(!active())return;
      if(current.task.id===taskId&&current.task.state==='completed'&&current.result?.citations.some(citation=>ref==='capture:'+citation.id)){
        setUnavailable(false);
        onOpen(ref);
        return;
      }
      setUnavailable(true);
    }catch{
      if(active())setUnavailable(true);
    }finally{
      if(active()){
        pending.current=null;
        read.refresh();
      }
    }
  };

  if(read.loading&&read.data===undefined)return <div className="idea-started-detail"><p role="status">{moteText('正在读取…')}</p></div>;
  const item=read.error===undefined&&read.data?.task.id===taskId?read.data:undefined;
  if(!item)return <div className="idea-started-detail"><p role="alert">{read.error?errorMessage(read.error):moteText('已失效')}</p>
    <button type="button" className="text-button" onClick={read.refresh}>{moteText('重新读取')}</button></div>;
  return <div className="idea-started-detail" data-task-detail-state={item.task.state}>
    {item.error==='no_usable_evidence'&&<p role="status">{moteText('范围无可用正文，未执行')}</p>}
    {item.error==='model_context_budget_unavailable'&&<p role="status">{moteText('模型预算未就绪，未执行')}</p>}
    {item.task.state==='stale'&&<p role="status">{moteText('已失效')}</p>}
    {item.workId&&<OwnerQuestionLinks api={api} workId={item.workId}/>}
    {item.task.state==='completed'&&item.result&&<AnswerView answer={item.result} onOpen={ref=>void openCitation(ref)} compact/>}
    {item.task.state==='completed'&&Boolean(item.actionDrafts?.length)&&<AssistantActionResults api={api} taskId={taskId} scope={item.task.scope??all}/>}
    {unavailable&&<p role="alert">{moteText('引用不可用')}</p>}
    <div className="idea-started-links"><a className="text-button" href={pageHash('chat')}>{moteText('去聊')}</a></div>
  </div>;
}

function startedStatusIcon(state:StartedIdea['state']){
  if(state==='succeeded')return <CircleCheck className="idea-check" size={18} strokeWidth={1.8} aria-hidden="true"/>;
  if(state==='waiting'||state==='running')return <LoaderCircle className="idea-running spin" size={17} strokeWidth={1.8} aria-hidden="true"/>;
  if(state==='blocked')return <CircleHelp className="idea-blocked" size={18} strokeWidth={1.8} aria-hidden="true"/>;
  return <CircleAlert className="idea-failed" size={18} strokeWidth={1.8} aria-hidden="true"/>;
}

function StartedRow({api,item,onOpen}:{api:Api;item:StartedIdea;onOpen:(ref:string)=>void}){
  const [open,setOpen]=useState(false);
  const label=item.progress??taskLabel(item.state);
  return <li className="idea-row idea-row-started" data-idea="started" data-task-id={item.taskId} data-task-state={item.state}>
    <button type="button" className="idea-started-toggle" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>
      <ClipboardList className="idea-icon" size={17} strokeWidth={1.6} aria-hidden="true"/>
      <span className="idea-text">
        <span className="idea-title">{item.title}</span>
        <span className="idea-detail">{moteText('已开始')} · {label}</span>
      </span>
      <span className="idea-meta">
        {startedStatusIcon(item.state)}
        {open?<ChevronDown className="idea-chevron" size={15} aria-hidden="true"/>:<ChevronRight className="idea-chevron" size={15} aria-hidden="true"/>}
        <span className="visually-hidden">{label}</span>
      </span>
    </button>
    {open&&<StartedTaskDetail api={api} taskId={item.taskId} version={`${item.state}:${item.progress??''}:${item.updatedAt}`} onOpen={onOpen}/>}
  </li>;
}

const ideaStyles=`
.ideas-page { max-width: 980px; margin: 0 auto; }
.ideas-heading { display:flex; align-items:center; justify-content:space-between; gap:16px; margin-bottom:18px; }
.ideas-heading h1 { margin:0; font-size:var(--mote-font-title); letter-spacing:var(--mote-letter-title); }
.ideas-search { display:flex; align-items:center; gap:9px; min-height:46px; margin-bottom:14px; padding:0 14px; border:1px solid var(--mote-border); border-radius:var(--mote-radius-control); background:var(--mote-surface); color:var(--mote-muted); }
.ideas-search:focus-within { border-color:var(--mote-accent); }
.ideas-search input { flex:1; min-width:0; border:0; outline:0; background:transparent; color:var(--mote-ink); font:inherit; font-size:var(--mote-font-row); }
.ideas-search input::placeholder { color:var(--mote-muted); }
.ideas-filters { display:flex; flex-wrap:wrap; align-items:center; gap:4px; margin-bottom:6px; }
.ideas-filters button { min-height:34px; padding:5px 12px; border:0; border-radius:var(--mote-radius-pill); background:transparent; color:var(--mote-muted); font:inherit; font-size:var(--mote-font-action); white-space:nowrap; cursor:pointer; }
.ideas-filters button:hover { color:var(--mote-ink); }
.ideas-filters button.active { background:var(--mote-ink); color:var(--mote-surface); }
.ideas-list { margin:0; padding:0; list-style:none; }
.idea-row { display:grid; grid-template-columns:20px minmax(0,1fr) auto; align-items:center; gap:10px; min-height:52px; padding:10px; border-bottom:1px solid var(--mote-hair); border-radius:var(--mote-radius-control); }
.idea-row.idea-row-started { display:block; padding:0; }
.idea-started-toggle { width:100%; display:grid; grid-template-columns:20px minmax(0,1fr) auto; align-items:center; gap:10px; min-height:52px; padding:10px; border:0; border-radius:var(--mote-radius-control); background:transparent; color:inherit; font:inherit; text-align:left; cursor:pointer; }
.idea-started-detail { margin:0 10px 12px 40px; padding:12px 14px; border:1px solid var(--mote-hair); border-radius:var(--mote-radius-control); background:var(--mote-surface-raised); font-size:var(--mote-font-row); line-height:1.55; }
.idea-started-detail p { margin:0 0 8px; }
.idea-started-links { display:flex; align-items:center; gap:12px; margin-top:8px; }
.idea-row:hover,.idea-row:focus-within { background:var(--mote-surface-hover); }
.idea-icon { color:var(--mote-muted); }
.idea-text { min-width:0; display:flex; flex-direction:column; gap:3px; }
.idea-title { font-size:var(--mote-font-row); line-height:1.5; }
.idea-detail { color:var(--mote-muted); font-size:var(--mote-font-meta); line-height:1.5; }
.idea-meta { display:flex; align-items:center; gap:6px; min-height:32px; }
.idea-answer { color:var(--mote-accent); font-size:var(--mote-font-action); text-decoration:none; white-space:nowrap; }
.idea-answer:hover { text-decoration:underline; text-underline-offset:3px; }
.idea-check { color:var(--mote-success); }
.idea-running { color:var(--mote-muted); }
.idea-blocked { color:var(--mote-accent); }
.idea-failed { color:var(--mote-danger); }
.idea-chevron { color:var(--mote-muted); }
.idea-actions { display:flex; align-items:center; gap:4px; opacity:0; pointer-events:none; }
.idea-row[data-actions="visible"] .idea-actions { opacity:1; pointer-events:auto; }
.idea-actions button { display:inline-flex; align-items:center; justify-content:center; min-height:30px; padding:3px 8px; border:0; border-radius:var(--mote-radius-control); background:transparent; color:var(--mote-ink); font:inherit; font-size:var(--mote-font-action); cursor:pointer; }
.idea-actions button:hover { background:var(--mote-surface-sunken); }
.idea-actions .idea-start { min-width:56px; background:var(--mote-primary-background); color:var(--mote-primary-ink); }
.idea-actions .idea-start:hover { background:var(--mote-primary-hover); }
.idea-actions .idea-ignore { width:30px; padding:0; color:var(--mote-muted); }
.idea-actions button:disabled { opacity:.5; cursor:default; }
.ideas-empty { margin:48px 0; color:var(--mote-muted); font-size:var(--mote-font-row); }
.ideas-error { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin:10px 0; color:var(--mote-danger); font-size:var(--mote-font-row); }
.ideas-identity-banner { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin:10px 0 12px; padding:10px 14px; border:1px solid var(--mote-border); border-radius:var(--mote-radius-control); background:var(--mote-surface-raised); font-size:var(--mote-font-meta); }
.ideas-identity-text { flex:1; min-width:200px; color:var(--mote-ink); line-height:1.5; }
.ideas-identity-actions { display:flex; align-items:center; gap:8px; }
.idea-identity-confirm { min-height:30px; padding:4px 12px; border:0; border-radius:var(--mote-radius-control); background:var(--mote-primary-background); color:var(--mote-primary-ink); font:inherit; cursor:pointer; }
.idea-identity-confirm:hover:not(:disabled) { background:var(--mote-primary-hover); }
.idea-identity-confirm:disabled { opacity:.5; cursor:default; }
.ideas-auto-archived { margin-top:20px; padding:10px 14px; border:1px solid var(--mote-hair); border-radius:var(--mote-radius-control); background:var(--mote-surface); }
.ideas-auto-archived summary { cursor:pointer; color:var(--mote-muted); font-size:var(--mote-font-meta); }
.ideas-archived-list { margin:10px 0 0; padding:0; list-style:none; }
.ideas-archived-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 0; border-top:1px solid var(--mote-hair); }
.ideas-restore { display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }
@media (max-width:640px) {
  .ideas-heading { align-items:flex-start; flex-direction:column; gap:10px; }
  .idea-row,.idea-started-toggle { grid-template-columns:18px minmax(0,1fr); row-gap:4px; }
  .idea-started-detail { margin:0 10px 12px 10px; }
  .idea-meta { grid-column:2; justify-self:start; }
}
`;
