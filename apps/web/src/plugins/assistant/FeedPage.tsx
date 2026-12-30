import {formatEvidenceRef,parseEvidenceId,parseEvidenceRef,type FeedItem,type FeedPage as FeedPageData,type FeedWindow} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import {ArrowLeft,BookOpen,Briefcase,ChevronDown,CircleDot,House,Layers3,Link2,List as ListIcon,Newspaper,Search,Smartphone,Sparkles} from 'lucide-react';
import React,{useContext,useEffect,useMemo,useRef,useState} from 'react';
import {ago,dateTime,errorMessage,type Api} from '../../api';
import {Loading} from '../../Loading';
import {resources} from '../../resource-cache';
import {useForegroundResources} from '../../useForegroundResources';
import {useResource} from '../../useResource';
import {NavStateContext} from '../../use-nav-state';
import {useHashChoice} from '../../useHashChoice';
import {all,assistantHref,ReadState,scoped,useAssistantCapabilities,useAssistantCommand,useAssistantRead} from './common';
import {MatterTask} from './MatterTask';
import {evidenceLocation} from '../reader/evidence-route';

const windows:readonly {value:FeedWindow;label:string}[]=[
  {value:'today',label:'今天'},
  {value:'3d',label:'3 天'},
  {value:'week',label:'本周'},
  {value:'earlier',label:'更早'},
];
const feedKinds='activity,briefing,artifact,discovery';
const itemTime=(item:Pick<FeedItem,'activity'|'createdAt'>)=>item.activity?.at??item.createdAt;
const readActivity=(hash:string)=>parseEvidenceId(new URLSearchParams(hash.split('?')[1]).get('activity')??'')??null;

/** Model-supplied categories are display labels, not routing rules. Known
 * prototype labels get their matching icon; anything else keeps the generic
 * activity mark. */
function FeedIcon({item}:{item:FeedItem}){
  const Icon=item.kind==='discovery'?Sparkles
    :item.category==='工作'?Briefcase
    :item.category==='生活'?House
    :item.category==='资讯'?Newspaper
    :item.category==='回顾'?BookOpen
    :CircleDot;
  return <Icon size={17} strokeWidth={1.6} aria-hidden="true"/>;
}

/** The first evidence anchor that can actually open the reader. */
function evidenceTarget(item:FeedItem){
  for(const proof of item.evidence){
    const id=parseEvidenceId(proof.id);
    const ref=proof.ref??(id?formatEvidenceRef('capture',id):undefined);
    if(ref)return evidenceLocation(ref,proof.offset!==undefined&&parseEvidenceRef(ref)?.id===id?{offset:proof.offset,length:proof.quote.length}:undefined);
  }
  return undefined;
}

export function FeedPage({api,onOpen}:{api:Api;onOpen:(ref:string)=>void}){
  return <FeedContent key={feedOwner(api)} api={api} onOpen={onOpen}/>;
}
const owners=new WeakMap<Api,number>();let nextOwner=0;
function feedOwner(api:Api){if(!owners.has(api))owners.set(api,++nextOwner);return owners.get(api);}

function FeedContent({api,onOpen}:{api:Api;onOpen:(ref:string)=>void}){
  const [activityId,chooseActivity]=useHashChoice('activity',readActivity);
  const [window,setWindow]=useState<FeedWindow>('3d');
  const [unread,setUnread]=useState(false);
  const [category,setCategory]=useState<string|undefined>(undefined);
  const [search,setSearch]=useState('');
  const [query,setQuery]=useState('');
  const [grouped,setGrouped]=useState(false);
  const [page,setPage]=useState<{filter:string;cursor:string;previous:FeedItem[];revision:string}>();
  const [expansion,setExpansion]=useState<Record<string,boolean>>({});
  const [pending,setPending]=useState<string|null>(null);
  const [retrying,setRetrying]=useState(false);
  const [commandError,setCommandError]=useState('');
  const pendingGuard=useRef(false);
  const initialWindow=useRef(true);
  const revision=useContext(NavStateContext)?.revisions.cards;
  const can=useAssistantCapabilities(api);
  const canMarkRead=can('http:POST:/api/assistant-cards/:id/feedback');
  const canRetryFollowup=can('http:POST:/api/assistant/followup/retry-blocked');

  useEffect(()=>{
    const timer=setTimeout(()=>setQuery(search.trim()),250);
    return ()=>clearTimeout(timer);
  },[search]);

  const filter=useMemo(()=>scoped('/api/assistant-cards',all,{
    kinds:feedKinds,window,limit:'50',tz:Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(unread?{unread:'1'}:{}),...(category?{category}:{}),...(query?{q:query}:{}),
  }),[window,unread,category,query]);
  const cursor=page?.filter===filter?page.cursor:undefined;
  const path=cursor?filter+'&'+new URLSearchParams({cursor}):filter;
  // The shell already invalidates shared collections when NV2 changes.
  const read=useResource<FeedPageData>(api,path,30_000,resources(api).isNavManaged?undefined:revision);
  useEffect(()=>{
    // Feed windows change at local midnight, even on a day without writes.
    let timer:ReturnType<typeof setTimeout>;
    const schedule=()=>{
      clearTimeout(timer);
      if(document.hidden)return;
      const midnight=new Date();midnight.setHours(24,0,0,0);
      timer=setTimeout(()=>{
        if(!document.hidden)resources(api).get(path).invalidate();
        schedule();
      },midnight.getTime()-Date.now());
    };
    schedule();
    document.addEventListener('visibilitychange',schedule);
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',schedule);};
  },[api,path]);
  useForegroundResources(api,[path]);
  // Keep a day split by a cursor together. Never mix previously disclosed
  // rows with a new revision or retain them after a failed read.
  const changed=Boolean(cursor&&read.data&&read.data.revision!==page?.revision);
  useEffect(()=>{if(changed)setPage(undefined);},[changed]);
  useEffect(()=>{setExpansion({});setPage(undefined);},[filter]);
  const items=useMemo(()=>{
    if(read.error!==undefined||changed)return;
    if(!cursor||!page)return read.data?.items;
    if(!read.data)return page.previous;
    return [...new Map([...page.previous,...read.data.items].map(item=>[item.id,item])).values()];
  },[read.data,read.error,cursor,page,changed]);
  const followupStatus=read.error===undefined?read.data?.followupStatus:undefined;
  const loading=changed||read.loading&&items===undefined;
  const categories=read.error===undefined?read.data?.categories??[]:[];

  useEffect(()=>{
    if(!initialWindow.current||window!=='3d'||loading||!items||unread||category||query)return;
    initialWindow.current=false;
    if(!items.length)setWindow('week');
  },[window,loading,items,unread,category,query]);

  useEffect(()=>{
    if(category&&read.data&&!read.data.categories.some(entry=>entry.name===category))setCategory(undefined);
  },[category,read.data]);

  const open=async(item:FeedItem)=>{
    setCommandError('');
    if(item.kind==='discovery'){
      location.hash='#/library/insights?'+new URLSearchParams({insight:item.id});
      return;
    }
    if(item.activity||item.kind==='artifact'&&item.acceptedTaskId||item.kind==='briefing'&&item.reminderReason){
      chooseActivity(item.id);
      requestAnimationFrame(()=>globalThis.window.scrollTo(0,0));
    }else{
      const target=evidenceTarget(item);
      if(target)onOpen(target);
    }
    if(item.track==='browsing'||item.readAt||!canMarkRead||pendingGuard.current)return;
    pendingGuard.current=true;
    setPending(item.id);
    try{
      await api.request('/api/assistant-cards/'+encodeURIComponent(item.id)+'/feedback?'+new URLSearchParams({scope:JSON.stringify(all)}),{
        method:'POST',body:JSON.stringify({expectedRevision:item.revision,action:'read'}),
      });
      resources(api).invalidate(key=>key.startsWith('/api/assistant-cards?'));
    }catch(reason){
      setCommandError(errorMessage(reason));
      if(reason&&typeof reason==='object'&&'status'in reason&&[403,404,409,410].includes(Number((reason as {status:unknown}).status)))
        resources(api).invalidate(key=>key.startsWith('/api/assistant-cards?'));
    }finally{
      pendingGuard.current=false;
      setPending(null);
    }
  };

  const groups=useMemo(()=>{
    if(!items?.length)return [];
    const bySubject=new Map<string,FeedItem[]>();
    for(const item of items){
      const subject=item.subject?.trim()??'';
      const group=bySubject.get(subject);
      if(group)group.push(item);else bySubject.set(subject,[item]);
    }
    return [...bySubject].map(([subject,group])=>({subject,items:group}))
      .sort((a,b)=>Date.parse(itemTime(b.items[0]))-Date.parse(itemTime(a.items[0])));
  },[items]);

  const retryBlocked=async()=>{
    if(retrying)return;
    setRetrying(true);setCommandError('');
    try{
      await api.request('/api/assistant/followup/retry-blocked',{method:'POST'});
      resources(api).invalidate(key=>key.startsWith('/api/assistant-cards?'));
      read.refresh();
    }catch(reason){
      setCommandError(errorMessage(reason));
    }finally{
      setRetrying(false);
    }
  };
  const resetList=()=>{setCommandError('');setPage(undefined);};
  const row=(item:FeedItem)=><FeedRow key={item.id} item={item} pending={pending===item.id} onOpen={open} canMarkRead={canMarkRead}/>;

  if(activityId)return <section className="feed-page">
    <style>{feedStyles}</style>
    <button type="button" className="text-button feed-back" onClick={()=>chooseActivity(null)}><ArrowLeft size={16} aria-hidden="true"/>{moteText('返回动态')}</button>
    <FeedActivity key={activityId} id={activityId} api={api} onOpen={onOpen} revision={revision}
      onStop={()=>chooseActivity(null)} canFollow={can('http:POST:/api/assistant/matter-commands')}/>
  </section>;

  return <section className="feed-page" aria-busy={loading}>
    <style>{feedStyles}</style>
    <div className="feed-heading">
      <h1>{moteText('动态')}</h1>
      <div className="feed-window" role="group" aria-label={moteText('动态')}>
        {windows.map(option=><button key={option.value} type="button" data-window={option.value}
          className={window===option.value?'active':undefined} aria-pressed={window===option.value}
          onClick={()=>{initialWindow.current=false;setWindow(option.value);resetList();}}>{moteText(option.label)}</button>)}
        <button type="button" className={unread?'feed-unread-toggle active':'feed-unread-toggle'} aria-pressed={unread}
          onClick={()=>{setUnread(value=>!value);resetList();}}>{moteText('未读')}</button>
      </div>
    </div>
    <label className="feed-search">
      <Search size={16} aria-hidden="true"/>
      <input type="search" value={search} maxLength={200} placeholder={moteText('搜索动态')} aria-label={moteText('搜索动态')}
        onChange={event=>setSearch(event.target.value)}/>
    </label>
    <div className="feed-toolbar">
      <div className="segmented-nav feed-categories" role="group" aria-label={moteText('动态')}>
        <button type="button" className={category===undefined?'active':undefined} aria-pressed={category===undefined}
          onClick={()=>{setCategory(undefined);resetList();}}>{moteText('全部')}</button>
        {categories.map(entry=><button key={entry.name} type="button" className={category===entry.name?'active':undefined}
          aria-pressed={category===entry.name} onClick={()=>{setCategory(entry.name);resetList();}}>{entry.name} {entry.count}</button>)}
      </div>
      <div className="feed-views" role="group" aria-label={moteText('动态')}>
        <button type="button" aria-label={moteText('列表')} title={moteText('列表')} aria-pressed={!grouped}
          className={!grouped?'active':undefined} onClick={()=>setGrouped(false)}><ListIcon size={17} aria-hidden="true"/></button>
        <button type="button" aria-label={moteText('按主题')} title={moteText('按主题')} aria-pressed={grouped}
          className={grouped?'active':undefined} onClick={()=>setGrouped(true)}><Layers3 size={17} aria-hidden="true"/></button>
      </div>
    </div>
    {read.error!==undefined&&read.data!==undefined&&<p className="feed-error" role="alert">{errorMessage(read.error)}
      <button type="button" className="text-button" onClick={read.refresh}>{moteText('重新读取')}</button></p>}
    {commandError&&<p className="feed-error" role="alert">{commandError}</p>}
    {followupStatus&&(followupStatus.blockedCount>0||followupStatus.pendingCount>0)&&<div className={followupStatus.blockedCount>0?'feed-followup-status is-blocked':'feed-followup-status'} role="status">
      <span>{followupStatus.blockedCount>0
        ?<>
          {moteText('有 {0} 条近期资料暂未生成动态',followupStatus.blockedCount)}
          {followupStatus.pendingCount>0&&<> · {moteText('另有 {0} 条正在整理',followupStatus.pendingCount)}</>}
        </>
        :moteText('正在整理 {0} 条近期资料…',followupStatus.pendingCount)}</span>
      {followupStatus.blockedCount>0&&followupStatus.canRetry&&canRetryFollowup&&<button type="button" className="text-button" disabled={retrying} onClick={()=>void retryBlocked()}>{retrying?moteText('正在重新整理…'):moteText('重试未生成项')}</button>}
    </div>}
    {loading&&<Loading/>}
    {!loading&&read.error!==undefined&&read.data===undefined&&<p className="feed-error" role="alert">{errorMessage(read.error)}
      <button type="button" className="text-button" onClick={read.refresh}>{moteText('重新读取')}</button></p>}
    {!loading&&items&&items.length===0&&<p className="feed-empty">{moteText('没有新动态')}</p>}
    {!loading&&items&&items.length>0&&(grouped
      ?<div className="feed-groups">{groups.map(group=><section key={group.subject||'other'} className="feed-group" data-feed-group={group.subject||moteText('其他')}>
        <h2>{group.subject||moteText('其他')}</h2>
        <ul>{group.items.map(row)}</ul>
      </section>)}</div>
      :<div className="feed-timeline">{timelineDays(items).map(({day,label,entries,browsing})=>{
        const expanded=expansion[day]??Boolean(query);
        return <section key={day} className="feed-day">
          <h2>{label}</h2>
          <ul className="feed-list">{entries.map(item=>item.track==='browsing'
            ?<BrowsingDigest key={day} query={query} items={browsing} expanded={expanded} onOpen={open}
              toggle={()=>setExpansion(previous=>({...previous,[day]:!expanded}))}/>
            :row(item))}</ul>
        </section>;
      })}</div>)}
    <div className="processing-actions">
      {cursor&&<button type="button" className="text-button" onClick={()=>setPage(undefined)}>{moteText('返回第一页')}</button>}
      {items&&read.data?.nextCursor&&<button type="button" className="text-button"
        onClick={()=>setPage({filter,cursor:read.data!.nextCursor!,previous:items,revision:read.data!.revision})}>{moteText('继续展开')}</button>}
    </div>
  </section>;
}

/** Keep server order (including ties) and use the newest browsing entry as
 * the inline position of its day’s digest. Calendar days can span 23 or 25 h. */
function timelineDays(items:FeedItem[]){
  const today=new Date(),yesterday=new Date(today);
  yesterday.setDate(today.getDate()-1);
  const days=new Map<string,{day:string;label:string;entries:FeedItem[];browsing:FeedItem[]}>();
  for(const item of items){
    const at=itemTime(item),day=new Date(at).toDateString();
    let group=days.get(day);
    if(!group){
      const label=day===today.toDateString()?moteText('今天'):day===yesterday.toDateString()?moteText('昨天')
        :dateTime(at,{month:'short',day:'numeric'});
      group={day,label,entries:[],browsing:[]};
      days.set(day,group);
    }
    if(item.track==='browsing'){
      group.browsing.push(item);
      if(group.browsing.length>1)continue;
    }
    group.entries.push(item);
  }
  return [...days.values()];
}

function BrowsingDigest({items,query,expanded,toggle,onOpen}:{
  items:FeedItem[];query:string;expanded:boolean;toggle:()=>void;onOpen:(item:FeedItem)=>void;
}){
  const topics=[...new Set(items.map(item=>item.subject||item.gist||item.title))].slice(0,3);
  const preview=topics.map(topic=>Array.from(topic).length>18?Array.from(topic).slice(0,18).join('')+'…':topic).join(' · ');
  return <li className="feed-digest">
    <button type="button" className="feed-digest-toggle" aria-expanded={expanded} onClick={toggle}>
      <Smartphone size={17} aria-hidden="true"/>
      <strong>{moteText('手机见闻')}</strong>
      <span>{moteText('{0} 条',items.length)}</span>
      {items.some(item=>item.matterId)&&<span className="feed-linked"><Link2 size={14} aria-hidden="true"/>{moteText('有关联事项')}</span>}
      <ChevronDown className="feed-chevron" size={16} aria-hidden="true"/>
      <span className="feed-preview">{preview}</span>
    </button>
    {expanded&&<ol className="feed-browsing">{items.map(item=>{
      const at=itemTime(item);
      const app=item.sourceApp??item.evidenceOrigins[0]?.appName;
      const needle=query.toLocaleLowerCase();
      const gist=item.gist||item.title;
      const text=!needle||gist.toLocaleLowerCase().includes(needle)?gist:
        item.title.toLocaleLowerCase().includes(needle)?item.title:
        item.subject?.toLocaleLowerCase().includes(needle)?item.subject+' · '+gist:gist;
      return <li key={item.id} data-card-id={item.id}>
        <button type="button" disabled={!item.activity&&!evidenceTarget(item)} onClick={()=>void onOpen(item)}>
          <time dateTime={at}>{dateTime(at,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})}</time>
          <span className="feed-browsing-text">
            {app&&<span className="feed-app">{app}</span>}
            {text}
          </span>
        </button>
        {item.matterId&&<a href={assistantHref('matter',item.matterId,location.hash)}>{moteText('查看事项')}</a>}
      </li>;
    })}</ol>}
  </li>;
}

function FeedRow({item,pending,onOpen,canMarkRead}:{item:FeedItem;pending:boolean;onOpen:(item:FeedItem)=>void;canMarkRead:boolean}){
  const unread=item.track!=='browsing'&&item.kind!=='discovery'&&!item.readAt;
  const target=item.kind==='discovery'?'discovery':evidenceTarget(item);
  const subject=item.subject?.trim();
  const action=item.action?.trim();
  const gist=item.gist?.trim()||item.title;
  const readable=item.kind==='discovery'||Boolean(item.activity||target||item.reminderReason||item.acceptedTaskId)||canMarkRead;
  return <li className="feed-row" data-kind={item.kind} data-unread={unread} data-card-id={item.id}>
    <button type="button" className="feed-row-button" disabled={pending||!readable} aria-busy={pending}
      onClick={()=>void onOpen(item)}>
      <span className="feed-unread" data-hidden={unread?undefined:'true'} aria-hidden="true"/>
      <FeedIcon item={item}/>
      <span className="feed-row-text">
        <span className="feed-row-line">
          {subject&&<span className="feed-subject">{subject}</span>}
          {action&&<span className="feed-action">{action}</span>}
          <span className={item.kind==='discovery'||target?'feed-gist feed-link':'feed-gist'}>{gist}</span>
        </span>
      </span>
      <time className="feed-time" dateTime={itemTime(item)}>{ago(itemTime(item))}</time>
    </button>
    {unread&&<span className="visually-hidden">{moteText('未读')}</span>}
  </li>;
}

type ActivityVersion=Pick<FeedItem,'version'|'body'|'activity'|'createdAt'|'evidence'|'evidenceOrigins'|'evidenceStale'>;
function FeedActivity({id,api,onOpen,revision,canFollow,onStop}:{id:string;api:Api;onOpen:(ref:string)=>void;revision?:unknown;canFollow:boolean;onStop:()=>void}){
  const base='/api/assistant-cards/'+encodeURIComponent(id);
  const detail=useAssistantRead<FeedItem>(api,scoped(base,all),revision);
  const can=useAssistantCapabilities(api);
  const [cursor,setCursor]=useState<string>();
  const timeline=useAssistantRead<{items:ActivityVersion[];nextCursor:string|null}>(api,detail.data?.activity?scoped(base+'/history',all,cursor?{cursor}:{}):null,revision);
  const command=useAssistantCommand(api,()=>{
    detail.refresh();
    resources(api).invalidate(path=>path.startsWith('/api/assistant-cards?')||path.startsWith('/api/assistant/goals'));
  });
  const card=detail.data;
  if(!card)return <ReadState read={detail}/>;
  if(card.kind==='artifact'&&card.acceptedTaskId&&can('http:GET:/api/assistant/tasks/:id'))
    return <MatterTask api={api} id={card.acceptedTaskId} scope={all} onOpen={onOpen}/>;
  const declined=card.feedback.some(value=>value.action==='never_remind'||value.action==='ignore');
  const feedback=async(action:'later'|'never_remind')=>{
    const saved=await command.run(scoped(base+'/feedback',all),{
      expectedRevision:card.revision,action,...(action==='later'?{until:new Date(Date.now()+3600000).toISOString(),remind:true}:{}),
    });
    if(saved&&action==='never_remind'){
      resources(api).invalidate(key=>key.startsWith('/api/assistant/routines'));
      onStop();
    }
  };
  const versions=[...timeline.data?.items??[]].sort((a,b)=>Date.parse(itemTime(b))-Date.parse(itemTime(a)));
  return <article className="feed-activity">
    <header className="feed-activity-header">
      <h1>{card.title}</h1>
      {card.matterId?<a className="text-button" href={assistantHref('matter',card.matterId,location.hash)}>{moteText('查看事项')}</a>:
        canFollow&&card.activity&&card.state==='open'&&<button type="button" className="button" disabled={command.busy||detail.loading} onClick={()=>{
          void command.run('/api/assistant/matter-commands',{type:'follow-activity',cardId:id,expectedRevision:card.revision});
        }}>{moteText('跟进')}</button>}
    </header>
    {command.error&&<p className="feed-error" role="alert">{command.error}</p>}
    {card.state==='open'&&card.track!=='browsing'&&!declined&&can('http:POST:/api/assistant-cards/:id/feedback')&&<div className="processing-actions">
      {card.reminderReason?<button type="button" className="text-button" disabled={detail.loading||command.busy} onClick={()=>void feedback('never_remind')}>{moteText('不再提醒')}</button>:
        <button type="button" className="text-button" disabled={detail.loading||command.busy} onClick={()=>void feedback('later')}>{moteText('1 小时后提醒我')}</button>}
    </div>}
    {!card.activity?<><p>{card.body}</p>{card.evidence.map((proof,index)=><button key={index} className="text-button" type="button"
      onClick={()=>onOpen(formatEvidenceRef('capture',proof.id))}>{moteText('查看原文')}</button>)}</>:
      !timeline.data?<ReadState read={timeline}/>:<ol className="feed-activity-timeline">
      {versions.map(entry=><li key={entry.version} data-activity-kind={entry.activity?.kind??'milestone'}>
        <div className="feed-activity-meta">
          <strong>{moteText(entry.activity?.kind==='detail'?'补充材料':'关键进展')}</strong>
          <time dateTime={itemTime(entry)}>{dateTime(itemTime(entry))}</time>
        </div>
        <p>{entry.body}</p>
        {entry.evidence.map((proof,index)=>{
          const source=entry.evidenceOrigins.find(origin=>origin.id===proof.id&&origin.offset===proof.offset);
          const target=formatEvidenceRef('capture',proof.id);
          const provider=source?.provider&&{codex:'Codex',claude:'Claude',kimi:'Kimi',opencode:'OpenCode'}[source.provider];
          return <blockquote key={proof.id+':'+index}>
            <p>{proof.quote}</p>
            {!entry.evidenceStale&&<button className="text-button" type="button" onClick={()=>onOpen(evidenceLocation(target,proof.offset===undefined?undefined:{offset:proof.offset,length:proof.quote.length}))}>
              {moteText('查看原文')}{(provider??source?.appName)&&<> · {provider??source?.appName}</>}
            </button>}
          </blockquote>;
        })}
      </li>)}
    </ol>}
    <div className="processing-actions">
      {cursor&&<button type="button" className="text-button" onClick={()=>setCursor(undefined)}>{moteText('返回第一页')}</button>}
      {timeline.data?.nextCursor&&<button type="button" className="text-button" onClick={()=>setCursor(timeline.data!.nextCursor!)}>{moteText('更多进展')}</button>}
    </div>
  </article>;
}

const feedStyles=`
.feed-page { max-width: 980px; margin: 0 auto; }
.feed-heading { display:flex; align-items:center; justify-content:space-between; gap:16px; margin-bottom:18px; }
.feed-heading h1 { margin:0; font-size:var(--mote-font-title); letter-spacing:var(--mote-letter-title); }
.feed-window { display:flex; align-items:center; gap:2px; padding:3px; border-radius:var(--mote-radius-pill); background:var(--mote-surface-sunken); }
.feed-window button { min-height:32px; padding:4px 12px; border:0; border-radius:var(--mote-radius-pill); color:var(--mote-muted); background:transparent; font:inherit; font-size:var(--mote-font-action); white-space:nowrap; cursor:pointer; }
.feed-window button:hover { color:var(--mote-ink); }
.feed-window button.active { color:var(--mote-ink); background:var(--mote-surface); font-weight:600; }
.feed-window .feed-unread-toggle { margin-left:4px; }
.feed-window .feed-unread-toggle.active { color:var(--mote-accent); }
.feed-search { display:flex; align-items:center; gap:9px; min-height:46px; margin-bottom:14px; padding:0 14px; border:1px solid var(--mote-border); border-radius:var(--mote-radius-control); background:var(--mote-surface); color:var(--mote-muted); }
.feed-search:focus-within { border-color:var(--mote-accent); }
.feed-search input { flex:1; min-width:0; border:0; outline:0; background:transparent; color:var(--mote-ink); font:inherit; font-size:var(--mote-font-row); }
.feed-search input::placeholder { color:var(--mote-muted); }
.feed-toolbar { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:6px; }
.feed-categories { border:0; background:transparent; padding:0; gap:4px; }
.feed-categories button { min-height:34px; padding:5px 12px; border-radius:var(--mote-radius-pill); white-space:nowrap; }
.feed-categories button.active { background:var(--mote-ink); color:var(--mote-surface); }
.feed-views { display:flex; gap:2px; flex:none; }
.feed-views button { display:grid; place-items:center; width:34px; height:34px; border:0; border-radius:var(--mote-radius-control); background:transparent; color:var(--mote-muted); cursor:pointer; }
.feed-views button:hover { color:var(--mote-ink); }
.feed-views button.active { color:var(--mote-ink); background:var(--mote-surface-sunken); }
.feed-list,.feed-group ul { margin:0; padding:0; list-style:none; }
.feed-day { margin-top:24px; }
.feed-day h2 { display:flex; align-items:center; gap:12px; margin:0 0 6px; color:var(--mote-muted); font-size:var(--mote-font-section); font-weight:600; }
.feed-day h2::after { content:""; height:1px; flex:1; background:var(--mote-hair); }
.feed-row { border-bottom:1px solid var(--mote-hair); }
.feed-digest { margin:6px 0; border:1px solid var(--mote-hair); border-radius:var(--mote-radius-control); background:var(--mote-surface-sunken); overflow:hidden; }
.feed-digest button { display:flex; align-items:center; gap:8px; flex:1; min-width:0; min-height:44px; padding:10px 12px; color:var(--mote-muted); font:inherit; font-size:var(--mote-font-meta); background:transparent; border:0; text-align:left; cursor:pointer; }
.feed-digest button:focus-visible { outline-offset:-3px; }
.feed-digest button:hover { background:var(--mote-surface-hover); }
.feed-digest-toggle { width:100%; flex-wrap:wrap; }
.feed-digest-toggle strong,.feed-browsing-text { color:var(--mote-ink); font-size:var(--mote-font-row); }
.feed-linked { display:inline-flex; align-items:center; gap:3px; }
.feed-preview { flex-basis:100%; padding-left:25px; white-space:nowrap; text-overflow:ellipsis; overflow:hidden; }
.feed-chevron { margin-left:auto; }
.feed-digest-toggle[aria-expanded=true] .feed-chevron { transform:rotate(180deg); }
.feed-browsing { margin:0; padding:0; list-style:none; background:var(--mote-surface); }
.feed-browsing li { display:flex; align-items:center; border-top:1px solid var(--mote-hair); }
.feed-browsing time { font-variant-numeric:tabular-nums; }
.feed-browsing-text { min-width:0; overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; line-height:1.6; }
.feed-app,.feed-browsing a { color:var(--mote-muted); background:var(--mote-surface-sunken); border-radius:var(--mote-radius-control); padding:2px 6px; font-size:var(--mote-font-meta); margin-right:8px; }
.feed-app { display:inline-block; max-width:10em; overflow:hidden; text-overflow:ellipsis; vertical-align:middle; white-space:nowrap; }
.feed-browsing a { color:var(--mote-accent); white-space:nowrap; padding:6px; }
.feed-row-button { display:grid; grid-template-columns:8px 20px minmax(0,1fr) auto; align-items:center; gap:10px; width:100%; min-height:50px; padding:11px 4px; border:0; background:transparent; color:var(--mote-ink); text-align:left; font:inherit; cursor:pointer; }
.feed-row-button:hover { background:var(--mote-surface-hover); }
.feed-row-button:disabled { cursor:default; }
.feed-unread { width:7px; height:7px; border-radius:50%; background:var(--mote-accent); }
.feed-unread[data-hidden=true] { visibility:hidden; }
.feed-row-text { min-width:0; }
.feed-row-line { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; font-size:var(--mote-font-row); line-height:1.5; }
.feed-subject { font-weight:600; }
.feed-subject::after { content:' · '; color:var(--mote-muted); font-weight:400; }
.feed-action { color:var(--mote-muted); }
.feed-action::after { content:' '; }
.feed-gist.feed-link { text-decoration:underline; text-decoration-color:var(--mote-border); text-underline-offset:3px; }
.feed-row-button:hover .feed-gist.feed-link { text-decoration-color:var(--mote-accent); }
.feed-time { color:var(--mote-muted); font-size:var(--mote-font-meta); white-space:nowrap; }
.feed-group { margin-top:22px; }
.feed-group:first-child { margin-top:8px; }
.feed-group h2 { margin:0; padding:0 4px 8px; color:var(--mote-muted); font-size:var(--mote-font-section); font-weight:600; }
.feed-empty { margin:48px 0; color:var(--mote-muted); font-size:var(--mote-font-row); }
.feed-followup-status { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin:8px 0 4px; padding:9px 12px; border-radius:var(--mote-radius-control); background:var(--mote-surface-sunken); color:var(--mote-muted); font-size:var(--mote-font-meta); }
.feed-followup-status.is-blocked { color:var(--mote-ink); border:1px solid var(--mote-border); }
.feed-error { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin:10px 0; color:var(--mote-danger); font-size:var(--mote-font-row); }
.feed-back { display:inline-flex; align-items:center; gap:6px; margin-bottom:22px; }
.feed-activity-header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; }
.feed-activity-header h1 { margin:0; font-size:var(--mote-font-title); overflow-wrap:anywhere; }
.feed-activity-header button { flex:none; }
.feed-activity-timeline { list-style:none; margin:24px 0; padding:0 0 0 18px; border-left:1px solid var(--mote-border); }
.feed-activity-timeline li { position:relative; padding-bottom:18px; }
.feed-activity-timeline li::before { content:''; position:absolute; left:-23px; top:7px; width:8px; height:8px; border-radius:50%; background:var(--mote-accent); }
.feed-activity-timeline li[data-activity-kind=detail]::before { background:var(--mote-muted); }
.feed-activity-timeline li p { margin:8px 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.feed-activity-meta { display:flex; gap:12px; align-items:baseline; flex-wrap:wrap; }
.feed-activity-meta time { color:var(--mote-muted); font-size:var(--mote-font-meta); }
.feed-activity-timeline blockquote { margin:10px 0; padding:8px 12px; background:var(--mote-surface-sunken); border-radius:var(--mote-radius-control); }
.feed-activity-timeline blockquote p { display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; overflow:hidden; font-size:var(--mote-font-row); }
@media (max-width:640px) {
  .feed-heading { align-items:flex-start; flex-direction:column; gap:10px; }
  .feed-window { flex-wrap:wrap; }
  .feed-toolbar { align-items:flex-start; }
  .feed-categories { flex-wrap:wrap; }
  .feed-row-button { grid-template-columns:7px 18px minmax(0,1fr); row-gap:3px; }
  .feed-time { grid-column:3; justify-self:start; }
}
`;
