import type {Api,Capture} from './api';
import {moteText} from '@mote/shared/i18n';
import {formatEvidenceRef} from '@mote/shared';
import {eventsStream,whileDisconnected} from './lib/events-stream';
import {useResource} from './useResource';
import {useViewActive} from './view-activity';
import {useEffect,useRef,useState} from 'react';
import {readOriginTurn,conversationTurnRoute,type OriginTurn} from './plugins/ask/conversation-origin';
import {AnswerMarkdown} from './plugins/ask/AnswerMarkdown';
import { Loading } from './Loading';
export function NoteOrigin({api,capture,onOpen,onSettled}:{api:Api;capture:Capture;onOpen:(ref:string)=>void;onSettled?:(instance:object)=>void}){
 const origin=capture.metadata?.noteOrigin;
 if(!origin||origin.kind==='manual')return null;
 return <section className="note-origin"><h3>{moteText(origin.kind==='conversation'?'引用原文':'分享内容')}</h3>{origin.kind==='conversation'&&origin.conversationId&&origin.messageIds?.length===1?<ConversationOrigin key={capture.id+origin.conversationId+origin.messageIds[0]} api={api} conversationId={origin.conversationId} turnId={origin.messageIds[0]} text={origin.text??''} onOpen={onOpen} onSettled={onSettled}/>:origin.text&&<pre>{origin.text}</pre>}{origin.app&&<small>{origin.app}</small>}{origin.url&&<p><code>{origin.url}</code></p>}</section>;
}
const ORIGIN_POLL_BASE_MS=15_000;
const ORIGIN_POLL_BACKOFF_MS=30_000;
type OriginSnapshot={owner:Api;turn?:OriginTurn;failed?:boolean};
type SharedOriginEntry={
 api:Api;
 key:string;
 snapshot?:OriginSnapshot;
 listeners:Set<(value:OriginSnapshot)=>void>;
 read:(resetBackoff?:boolean)=>void;
 dispose:()=>void;
};
const sharedOrigins=new WeakMap<Api,Map<string,SharedOriginEntry>>();
function subscribeOriginTurn(api:Api,conversationId:string,turnId:string,onValue:(value:OriginSnapshot)=>void):{entry:SharedOriginEntry;unsubscribe:()=>void}{
 let map=sharedOrigins.get(api);
 if(!map){map=new Map();sharedOrigins.set(api,map);}
 const key=conversationId+'\u0000'+turnId;
 let entry=map.get(key);
 if(!entry){
  const listeners=new Set<(value:OriginSnapshot)=>void>();
  let controller:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined,reading=false,again=false,disposed=false,hidden=typeof document!=='undefined'&&document.hidden,unchanged=0,lastFingerprint:string|undefined;
  const isHidden=()=>typeof document!=='undefined'&&document.hidden;
  let fallback=false;
  const schedule=()=>{
   clearTimeout(timer);timer=undefined;
   if(disposed||!fallback||isHidden())return;
   const delay=unchanged>0?ORIGIN_POLL_BACKOFF_MS:ORIGIN_POLL_BASE_MS;
   timer=setTimeout(()=>{if(!disposed&&!isHidden())read(false);},delay);
  };
  const publish=(next:OriginSnapshot)=>{
   if(disposed)return;
   entry!.snapshot=next;
   for(const listener of listeners)listener(next);
  };
  const read=(resetBackoff=false)=>{
   if(disposed)return;
   if(resetBackoff){unchanged=0;clearTimeout(timer);timer=undefined;}
   if(reading){again=true;return;}
   reading=true;
   const currentController=new AbortController();controller=currentController;
   void readOriginTurn(api,conversationId,turnId,currentController.signal)
    .then(turn=>{
     if(disposed||currentController.signal.aborted)return;
     const fp=turn?JSON.stringify([turn.id,turn.question,turn.result?.answer,turn.result?.citations?.map(c=>c.id),turn.evidenceStale]):'missing';
     if(fp===lastFingerprint)unchanged++;
     else{unchanged=0;lastFingerprint=fp;}
     publish({owner:api,turn,failed:!turn});
    })
    .catch(()=>{
     if(disposed||currentController.signal.aborted)return;
     unchanged=0;lastFingerprint=undefined;
     publish({owner:api,failed:true});
    })
    .finally(()=>{
     if(controller===currentController)controller=undefined;
     reading=false;
     const fresh=again&&!isHidden()&&!disposed;again=false;
     if(!disposed){if(fresh)read(true);else schedule();}
    });
  };
  const visibility=()=>{
   const nowHidden=isHidden();
   if(hidden===nowHidden)return;
   hidden=nowHidden;
   clearTimeout(timer);timer=undefined;
   if(hidden)again=false;
   else read(true);
  };
  const stopHints=eventsStream(api).onRevision((domains,recovery)=>{
   if(!isHidden()&&(recovery||domains.includes('query')||domains.includes('library')))read(true);
  });
  const stopFallback=whileDisconnected(api,()=>{
   fallback=true;
   if(!reading)schedule();
   return ()=>{fallback=false;clearTimeout(timer);timer=undefined;};
  });
  const dispose=()=>{
   if(disposed)return;
   disposed=true;stopHints();stopFallback();
   clearTimeout(timer);timer=undefined;
   controller?.abort();controller=undefined;
   if(typeof document!=='undefined')document.removeEventListener('visibilitychange',visibility);
   sharedOrigins.get(api)?.delete(key);
  };
  entry={api,key,listeners,read,dispose};
  map.set(key,entry);
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',visibility);
  read(true);
 }
 entry.listeners.add(onValue);
 if(entry.snapshot)onValue(entry.snapshot);
 return {
  entry,
  unsubscribe:()=>{
   entry!.listeners.delete(onValue);
   if(!entry!.listeners.size)entry!.dispose();
  },
 };
}
export function ConversationOrigin({api,conversationId,turnId,text,onOpen,onSettled,fallbackText=text}:{api:Api;conversationId:string;turnId:string;text:string;onOpen:(ref:string)=>void;onSettled?:(instance:object)=>void;fallbackText?:string}){
 const viewActive=useViewActive();
 const [state,setState]=useState<OriginSnapshot>(),[revision,retry]=useState(0);
 const [citationError,setCitationError]=useState(''),pendingCitation=useRef<AbortController|null>(null),instance=useRef({});
 const latest=useRef({api,conversationId,turnId,text,turn:undefined as OriginTurn|undefined,onOpen});
 const entryRef=useRef<SharedOriginEntry|undefined>(undefined);
 useEffect(()=>{setCitationError('');return()=>{pendingCitation.current?.abort();pendingCitation.current=null;};},[api,conversationId,turnId,text]);
 useEffect(()=>{
  if(!viewActive)return;
  setState(undefined);
  const {entry,unsubscribe}=subscribeOriginTurn(api,conversationId,turnId,next=>setState(next));
  entryRef.current=entry;
  return()=>{entryRef.current=undefined;unsubscribe();};
 },[api,conversationId,turnId,viewActive]);
 useEffect(()=>{
  if(revision>0&&viewActive)entryRef.current?.read(true);
 },[revision,viewActive]);
 const current=state?.owner===api?state:undefined,turn=current?.turn;
 useEffect(()=>{if(current)onSettled?.(instance.current);},[current,onSettled]);
 // Only split the preserved snapshot when the exact stable-ID source still matches.
 // Never silently replace a saved quote with a newer answer or infer its roles.
 const matched=turn?.result&&text===turn.question+'\n\n'+turn.result.answer;
 latest.current={api,conversationId,turnId,text,turn,onOpen};
 async function openCitation(id:string){
  pendingCitation.current?.abort();const controller=new AbortController();pendingCitation.current=controller;setCitationError('');
  const matches=(value:OriginTurn|undefined)=>Boolean(value?.result&&text===value.question+'\n\n'+value.result.answer&&value.result.citations.some(citation=>citation.id===id));
  const current=()=>{const value=latest.current;return !controller.signal.aborted&&pendingCitation.current===controller&&value.api===api&&value.conversationId===conversationId&&value.turnId===turnId&&value.text===text&&matches(value.turn);};
  try{
   const availability=await api.request<{id:string;available:boolean}>(`/api/conversations/${encodeURIComponent(conversationId)}/references/${encodeURIComponent(id)}`,{signal:controller.signal});
   if(!current())return;
   if(availability.id!==id||availability.available!==true){setCitationError(moteText('引用不可用'));return;}
   // A reference can remain in another turn of the same conversation. Recheck
   // this exact turn and snapshot before opening the independently readable archive.
   const checked=await readOriginTurn(api,conversationId,turnId,controller.signal);
   if(!current())return;
   if(!matches(checked)){setCitationError(moteText('引用不可用'));return;}
   latest.current.onOpen(formatEvidenceRef('capture',id));
  }catch{if(current())setCitationError(moteText('引用不可用'));}
  finally{if(pendingCitation.current===controller)pendingCitation.current=null;}
 }
 return <>{matched?<><h4>{moteText('用户问题')}</h4><pre>{turn.question}</pre><h4>{moteText('AI 回答')}</h4><div className="quoted-answer-markdown"><AnswerMarkdown answer={turn.result!} onOpen={onOpen} numericCitations readOnly/></div></>:<pre>{fallbackText}</pre>}
 {!current?<Loading label={moteText('正在读取原始对话…')}/>:current.failed?<p role="status">{moteText('原对话暂不可读，已保存引用保留。')} <button className="text-button" onClick={()=>retry(value=>value+1)}>{moteText('重试')}</button></p>:<>
 {turn?.evidenceStale&&<p className="notice" role="status">{moteText("这是历史版本，当前资料已更新。")}</p>}
 <a className="text-button" href={conversationTurnRoute(conversationId,turnId)}>{moteText('查看原始对话与轮次')}</a>
 {!matched?<p role="status">{moteText('原轮次已变化，保存的引用保留。核对原对话。')}</p>:<nav aria-label={moteText('引用来源')}>{turn.result!.citations.map((cite,index)=><button className="text-button" data-origin-citation={cite.id.toLowerCase()} key={index+':'+cite.id} onClick={()=>void openCitation(cite.id)}>{moteText('查看原文依据')} [{index+1}]</button>)}</nav>}
 {citationError&&<p role="status">{citationError}</p>}
 </>}
 </>;
}
function NoteAttachment({api,id,index,onOpen}:{api:Api;id:string;index:number;onOpen:(ref:string)=>void}){
 const file=useResource<{item:{title:string}}>(api,'/api/files/'+encodeURIComponent(id));
 return <button className="button subtle" onClick={()=>onOpen(formatEvidenceRef('capture',id))}>{file.data?.item.title||`${moteText('查看附件')} ${index+1}`}</button>;
}
export function NoteAttachments({api,capture,onOpen}:{api:Api;capture:Capture;onOpen:(ref:string)=>void}){
 const ids=capture.metadata?.attachments??[];
 return ids.length?<section className="note-attachments" aria-label={moteText('附件')}>{ids.map((id,index)=><NoteAttachment key={id} api={api} id={id} index={index} onOpen={onOpen}/>)}</section>:null;
}
