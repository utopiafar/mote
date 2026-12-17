import {useCallback,useEffect,useId,useMemo,useRef,useState} from 'react';
import {contextAnnotationSchema,type ContextAnnotation,type SourceContextSnapshot} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import {type Api,errorMessage} from '../../api';
import {useUnsavedChanges} from '../../unsaved';
import { Loading } from '../../Loading';

type DraftState={description:string;reprocessExisting:boolean;baseline?:SourceContextSnapshot;dirty:boolean;loading:boolean;saving:boolean;error:string;conflict:boolean;saved:boolean;reprocessedCount:number};
type Session={api:Api;sourceId?:string;scope:AbortController;read?:AbortController;write?:AbortController;pendingSave?:Promise<SourceContextSnapshot|undefined>;state:DraftState};
const initialState=():DraftState=>({description:'',reprocessExisting:false,dirty:false,loading:false,saving:false,error:'',conflict:false,saved:false,reprocessedCount:0});
const aborted=()=>new DOMException('Aborted','AbortError');

function toSnapshot(annotation:ContextAnnotation|null,sourceId:string):SourceContextSnapshot {
 return {
  sourceId,
  version:annotation?.revision??0,
  description:annotation?.note??'',
  ...(annotation?.updatedAt?{updatedAt:annotation.updatedAt}:{}),
 };
}

/** Source-level default annotation backed by `/api/annotations/source/:sourceId`.
 * Updates apply forward-only by default unless `reprocessExisting` is selected. */
export function useSourceContextDraft(api:Api,sourceId?:string){
 const session=useMemo<Session>(()=>({api,sourceId,scope:new AbortController(),state:initialState()}),[api,sourceId]);
 const current=useRef(session);current.current=session;
 const [,render]=useState(0);
 const publish=useCallback((patch:Partial<DraftState>)=>{if(current.current!==session)return;session.state={...session.state,...patch};render(value=>value+1);},[session]);
 const load=useCallback(async(discard:boolean)=>{
  if(!session.sourceId)return;
  if(current.current!==session||session.scope.signal.aborted)throw aborted();
  if(session.pendingSave)return;
  session.read?.abort();const request=new AbortController();session.read=request;
  const signal=AbortSignal.any([session.scope.signal,request.signal]);
  publish({loading:true,...(!session.state.conflict?{error:''}:{})});
  try{
   const annotation=contextAnnotationSchema.parse(await session.api.request<ContextAnnotation>('/api/annotations/source/'+encodeURIComponent(session.sourceId),{signal}));
   signal.throwIfAborted();if(current.current!==session)throw aborted();
   if(annotation.targetType!=='source'||annotation.targetId!==session.sourceId)throw new Error('Source context response does not match the requested source');
   const snapshot=toSnapshot(annotation,session.sourceId);
   if(discard||!session.state.dirty){publish({baseline:snapshot,description:snapshot.description,reprocessExisting:false,dirty:false,error:'',conflict:false,saved:false,reprocessedCount:0});}
   else if(!session.state.baseline){publish({baseline:snapshot,dirty:session.state.description!==snapshot.description||session.state.reprocessExisting});}
   return snapshot;
  }catch(error){if(!signal.aborted&&current.current===session)publish({error:errorMessage(error)});throw error;}
  finally{if(session.read===request){session.read=undefined;if(current.current===session&&!session.scope.signal.aborted)publish({loading:false});}}
 },[session,publish]);
 useEffect(()=>{
  const scope=new AbortController();session.scope=scope;
  void load(false).catch(()=>{});
  return()=>scope.abort();
 },[session,load]);
 const setDescription=useCallback((description:string)=>{
  if(current.current!==session)return;
  publish({description,dirty:description!==(session.state.baseline?.description??'')||session.state.reprocessExisting,saved:false,reprocessedCount:0,...(!session.state.conflict?{error:''}:{})});
 },[session,publish]);
 const setReprocessExisting=useCallback((reprocessExisting:boolean)=>{
  if(current.current!==session)return;
  publish({reprocessExisting,dirty:session.state.description!==(session.state.baseline?.description??'')||reprocessExisting,saved:false});
 },[session,publish]);
 const save=useCallback(async(ownerSignal?:AbortSignal):Promise<SourceContextSnapshot|undefined>=>{
  ownerSignal?.throwIfAborted();
  if(current.current!==session||session.scope.signal.aborted)throw aborted();
  if(!session.sourceId)return;
  if(session.pendingSave)return session.pendingSave;
  const {baseline,description,reprocessExisting,dirty}=session.state;
  if(!baseline)throw new Error(session.state.error||moteText('正在读取资料说明…'));
  if(!dirty)return baseline;
  if(description.length>12000){const error=new Error(moteText('资料说明最多 12000 字符'));publish({error:error.message});throw error;}
  session.read?.abort();session.read=undefined;
  const request=new AbortController();session.write=request;
  const signal=AbortSignal.any([session.scope.signal,request.signal,...(ownerSignal?[ownerSignal]:[])]);
  publish({saving:true,loading:false,error:'',saved:false,reprocessedCount:0});
  const pending=Promise.resolve().then(async()=>{
   try{
    signal.throwIfAborted();
    const response=await session.api.request<{annotation:ContextAnnotation|null;reprocessedJobIds?:string[]}>('/api/annotations/source/'+encodeURIComponent(session.sourceId!),{
     method:'PUT',signal,body:JSON.stringify({note:description,reprocessExisting}),
    });
    signal.throwIfAborted();if(current.current!==session)throw aborted();
    const parsed=response.annotation===null?null:contextAnnotationSchema.parse(response.annotation);
    if(parsed&&(parsed.targetType!=='source'||parsed.targetId!==session.sourceId))throw new Error('Source context response does not match the requested source');
    const snapshot=toSnapshot(parsed,session.sourceId!);
    const edited=session.state.description;
    publish({
     baseline:snapshot,
     reprocessExisting:false,
     dirty:edited!==snapshot.description,
     error:'',
     conflict:false,
     saved:edited===snapshot.description,
     reprocessedCount:response.reprocessedJobIds?.length??0,
    });
    return snapshot;
   }catch(error){
    if(!signal.aborted&&current.current===session)publish({error:errorMessage(error),conflict:typeof error==='object'&&error!==null&&'status' in error&&error.status===409});
    throw error;
   }finally{
    if(session.write===request){session.write=undefined;session.pendingSave=undefined;if(current.current===session&&!session.scope.signal.aborted)publish({saving:false});}
   }
  });
  session.pendingSave=pending;return pending;
 },[session,publish]);
 const refresh=useCallback(()=>load(false),[load]),reload=useCallback(()=>load(true),[load]);
 const state=session.state;
 return {description:state.description,setDescription,reprocessExisting:state.reprocessExisting,setReprocessExisting,dirty:state.dirty,ready:Boolean(state.baseline),busy:state.loading||state.saving,loading:state.loading,error:state.error,conflict:state.conflict,saved:state.saved,reprocessedCount:state.reprocessedCount,version:state.baseline?.version,save,refresh,reload};
}
export type SourceContextDraft=ReturnType<typeof useSourceContextDraft>;

/** Shared fields let recording settings acknowledge prose before enabling intake. */
export function SourceContextFields({draft,disabled=false}:{draft:SourceContextDraft;disabled?:boolean}){
 const help=useId();
 const scopeName=useId();
 return <div className="source-context-fields">
  <label className="field-label">{moteText('资料说明（选填）')}<textarea value={draft.description} maxLength={12000} rows={4} disabled={disabled||draft.busy||!draft.ready} aria-describedby={help} placeholder={moteText('可说明格式、时间、作者，以及哪些内容属于你。')} onChange={event=>draft.setDescription(event.target.value)}/></label>
  <fieldset className="source-context-scope" disabled={disabled||draft.busy||!draft.ready}>
   <legend>{moteText('生效范围')}</legend>
   <label><input type="radio" name={scopeName} value="forward" checked={!draft.reprocessExisting} onChange={()=>draft.setReprocessExisting(false)}/>{' '}{moteText('仅对后续新资料生效（默认）')}</label>
   <label><input type="radio" name={scopeName} value="reprocess" checked={draft.reprocessExisting} onChange={()=>draft.setReprocessExisting(true)}/>{' '}{moteText('同时重算已有资料')}</label>
  </fieldset>
  <div id={help} className="field-note"><p>{moteText('用于理解这个来源的背景、作者和内容归属。')}</p><p>{moteText('单份资料的背景说明与归属优先于来源默认设置。')}</p></div>
  {draft.loading&&<Loading label={moteText('正在读取资料说明…')}/>}
  {draft.error&&<p className="notice error" role="alert">{draft.error}{draft.conflict&&<> {moteText('说明版本已变，草稿保留。重新加载后保存。')}</>}</p>}
  {(draft.error||draft.dirty)&&<button className="button subtle" type="button" disabled={disabled||draft.busy} onClick={()=>void draft.reload().catch(()=>{})}>{moteText(draft.dirty?'放弃修改并重新加载':'重新加载')}</button>}
  {draft.saved&&<p role="status">{draft.reprocessedCount>0?moteText('资料说明已保存（版本 {0}），已入队 {1} 项已有资料重算。',draft.version??0,draft.reprocessedCount):moteText('资料说明已获中央确认，版本 {0}。',draft.version??0)}</p>}
 </div>;
}
export function SourceContextEditor({api,sourceId}:{api:Api;sourceId:string}){
 const draft=useSourceContextDraft(api,sourceId);
 useUnsavedChanges(draft.dirty);
 return <section className="source-item source-context-editor"><SourceContextFields draft={draft}/><button className="button primary" type="button" disabled={!draft.ready||!draft.dirty||draft.busy} onClick={()=>void draft.save().catch(()=>{})}>{moteText(draft.busy?'正在保存…':'保存说明')}</button></section>;
}
