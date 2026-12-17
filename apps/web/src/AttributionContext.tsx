import {useEffect,useId,useRef,useState} from 'react';
import {moteText} from '@mote/shared/i18n';
import {type Api,errorMessage} from './api';
import type {ContextAnnotation,OwnerRelation,AttributionContext,ResolvedContextAnnotation} from '@mote/shared';
export type {OwnerRelation,AttributionContext} from '@mote/shared';

export const relationLabel=(value:OwnerRelation)=>({owner:moteText('我的表达或经历'),third_party:moteText('第三方内容'),mixed:moteText('混合内容'),unknown:moteText('归属未知')})[value];

export type ItemAnnotationSaveResult={
 annotation?:ContextAnnotation|null;
 deleted?:boolean;
 resolved:ResolvedContextAnnotation;
 materialRef?:string;
 reprocessedJobIds:string[];
};

export function AttributionSummary({context}:{context?:AttributionContext}){
 if(!context)return null;
 const basis={owner_material:moteText('你对这份资料的声明'),owner_source:moteText('你对来源的声明'),connector:moteText('来源提供的上下文'),default:moteText('尚无归属声明')};
 const itemNotes=(context.itemAnnotations??[]).filter(entry=>typeof entry.note==='string'&&entry.note.length>0);
 const sourceNotes=(context.sourceContexts??[]).filter(entry=>typeof entry.description==='string'&&entry.description.length>0);
 return <dl>
  <dt>{moteText('内容与我的关系')}</dt><dd>{relationLabel(context.ownerRelation)}</dd>
  <dt>{moteText('归属依据')}</dt><dd>{basis[context.basis]}</dd>
  {context.ownerAccount&&<><dt>{moteText('已连接账号')}</dt><dd>{context.ownerAccount.name}</dd></>}
  {context.sourceDeclaration&&<><dt>{moteText('来源声明')}</dt><dd>{context.sourceDeclaration.ownerRelation===null?moteText('不声明'):relationLabel(context.sourceDeclaration.ownerRelation)} · {moteText('版本 {0}',context.sourceDeclaration.version)}</dd></>}
  {context.correction&&<><dt>{moteText('资料声明版本')}</dt><dd>{context.correction.version}</dd></>}
  {itemNotes.length>0&&<><dt>{moteText('背景说明')}</dt><dd>{itemNotes.map(entry=><p key={`${entry.targetId}:${entry.revision}`}>{entry.note}</p>)}</dd></>}
  {sourceNotes.length>0&&<><dt>{moteText('来源默认说明')}</dt><dd>{sourceNotes.map(entry=><p key={`${entry.sourceId}:${entry.version}`}>{entry.description}</p>)}</dd></>}
 </dl>;
}

/** Source-level attribution relation editor. Declarations inform interpretation; they never gate archive reads or extraction. */
export function AttributionEditor({api,path,revision,value,onSaved,source=false}:{api:Api;path:string;revision?:string;value?:OwnerRelation|null;onSaved:(result:any)=>void;source?:boolean}){
 const [choice,setChoice]=useState<OwnerRelation|''>(value??''),[busy,setBusy]=useState(false),[error,setError]=useState(''),controller=useRef<AbortController|null>(null);
 useEffect(()=>{setChoice(value??'');setError('');setBusy(false);return()=>controller.current?.abort();},[api,path,revision,value]);
 async function save(){if(busy)return;const request=new AbortController();controller.current=request;setBusy(true);setError('');try{const result=await api.request(path,{method:'PATCH',signal:request.signal,body:JSON.stringify({ownerRelation:choice||null,...(revision?{expectedRevision:revision}:{})})});if(!request.signal.aborted)onSaved(result);}catch(error){if(!request.signal.aborted)setError(errorMessage(error));}finally{if(!request.signal.aborted)setBusy(false);}}
 return <section className="source-item"><h3>{moteText(source?'来源内容归属（可选）':'纠正内容归属（可选）')}</h3><p className="muted">{moteText('区分你的表达、第三方内容和混合引用。')}</p>{source&&<p className="muted">{moteText('来源声明默认仅对后续新资料生效；单份资料的声明优先。')}</p>}<label>{moteText('内容与我的关系')}<select aria-label={moteText('内容与我的关系')} value={choice} disabled={busy} onChange={event=>setChoice(event.target.value as OwnerRelation|'')}><option value="">{moteText(source?'不声明':'跟随来源')}</option>{(['owner','third_party','mixed','unknown'] as const).map(relation=><option key={relation} value={relation}>{relationLabel(relation)}</option>)}</select></label><button className="button primary" type="button" disabled={busy||choice===(value??'')} onClick={()=>void save()}>{busy?moteText('正在保存…'):moteText('保存归属声明')}</button>{error&&<p role="alert">{error}</p>}</section>;
}

/** Unified editable annotation editor for any ingested item (material or capture).
 * Initialized from the already-loaded `AttributionContext` to avoid extra read waterfalls. */
export function ItemAnnotationEditor({api,itemId,context,onSaved}:{api:Api;itemId:string;context?:AttributionContext;onSaved?:(result:ItemAnnotationSaveResult)=>void}){
 const ownEntry=context?.itemAnnotations?.find(entry=>entry.targetId===itemId);
 const initialRelation:OwnerRelation|''=ownEntry?.ownerRelation??context?.correction?.ownerRelation??'';
 const initialNote=ownEntry?.note??'';
 const initialHasAnnotation=Boolean(ownEntry||context?.correction?.ownerRelation);
 const [choice,setChoice]=useState<OwnerRelation|''>(initialRelation);
 const [note,setNote]=useState<string>(initialNote);
 const [baseline,setBaseline]=useState<{choice:OwnerRelation|'';note:string;has:boolean}>({choice:initialRelation,note:initialNote,has:initialHasAnnotation});
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [savedMessage,setSavedMessage]=useState('');
 const controller=useRef<AbortController|null>(null);
 const helpId=useId();
 useEffect(()=>{
  setChoice(initialRelation);
  setNote(initialNote);
  setBaseline({choice:initialRelation,note:initialNote,has:initialHasAnnotation});
  setBusy(false);
  setError('');
  setSavedMessage('');
  return()=>controller.current?.abort();
 },[api,itemId,initialRelation,initialNote,initialHasAnnotation]);
 const dirty=choice!==baseline.choice||note!==baseline.note;
 async function save(){
  if(busy||!dirty)return;
  if(note.length>12000){setError(moteText('资料说明最多 12000 字符'));return;}
  const request=new AbortController();controller.current=request;setBusy(true);setError('');setSavedMessage('');
  try{
   const result=await api.request<ItemAnnotationSaveResult>(`/api/annotations/item/${encodeURIComponent(itemId)}`,{
    method:'PUT',signal:request.signal,body:JSON.stringify({ownerRelation:choice||null,note}),
   });
   if(request.signal.aborted)return;
   const nextChoice:OwnerRelation|''=result.annotation?.ownerRelation??'';
   const nextNote=result.annotation?.note??'';
   const nextHas=Boolean(result.annotation);
   setChoice(nextChoice);setNote(nextNote);setBaseline({choice:nextChoice,note:nextNote,has:nextHas});
   setSavedMessage(result.reprocessedJobIds.length>0?moteText('已保存并已触发该资料重新提炼。'):moteText('已保存背景说明与归属。'));
   onSaved?.(result);
  }catch(err){if(!request.signal.aborted)setError(errorMessage(err));}
  finally{if(!request.signal.aborted)setBusy(false);}
 }
 async function clear(){
  if(busy||!baseline.has)return;
  const request=new AbortController();controller.current=request;setBusy(true);setError('');setSavedMessage('');
  try{
   const result=await api.request<ItemAnnotationSaveResult>(`/api/annotations/item/${encodeURIComponent(itemId)}`,{
    method:'DELETE',signal:request.signal,
   });
   if(request.signal.aborted)return;
   setChoice('');setNote('');setBaseline({choice:'',note:'',has:false});
   setSavedMessage(moteText('已清除该资料的背景说明与归属。'));
   onSaved?.(result);
  }catch(err){if(!request.signal.aborted)setError(errorMessage(err));}
  finally{if(!request.signal.aborted)setBusy(false);}
 }
 return <section className="source-item item-annotation-editor">
  <h3>{moteText('背景说明与归属')}</h3>
  <p id={helpId} className="muted">{moteText('可随时补充或修改这份资料的背景、人物和归属；保存后将自动重新提炼该资料。')}</p>
  <label>{moteText('内容与我的关系')}<select aria-label={moteText('内容与我的关系')} value={choice} disabled={busy} onChange={event=>{setChoice(event.target.value as OwnerRelation|'');setSavedMessage('');}}><option value="">{moteText('跟随来源')}</option>{(['owner','third_party','mixed','unknown'] as const).map(relation=><option key={relation} value={relation}>{relationLabel(relation)}</option>)}</select></label>
  <label className="field-label">{moteText('背景说明（选填）')}<textarea aria-label={moteText('背景说明（选填）')} aria-describedby={helpId} value={note} maxLength={12000} rows={3} disabled={busy} placeholder={moteText('可补充背景、发言人身份、适用范围或纠正信息。')} onChange={event=>{setNote(event.target.value);setSavedMessage('');}}/></label>
  <div className="source-toolbar">
   <button className="button primary" type="button" disabled={busy||!dirty} onClick={()=>void save()}>{busy?moteText('正在保存…'):moteText('保存说明与归属')}</button>
   {baseline.has&&<button className="button subtle" type="button" disabled={busy} onClick={()=>void clear()}>{moteText('清除说明')}</button>}
  </div>
  {savedMessage&&<p role="status">{savedMessage}</p>}
  {error&&<p role="alert">{error}</p>}
 </section>;
}
