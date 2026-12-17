import {ArrowRight,AudioLines,Ellipsis} from 'lucide-react';
import {recordingClock,recordingSpeaker} from '../../recording-presentation';
import {RecordingTools,RawRecording} from '../sources/RecordingTools';
import {dialogueGroups,transcriptChunkText} from '../../dialogue-groups';
import {failureMessage} from '../../failure-message';
import {ImageProgress} from '../../ImageProgress';
import {formatEvidenceRef} from '@mote/shared';
import {useResource} from '../../useResource';
import {resources} from '../../resource-cache';
import {useOperationUpdates} from '../../useOperationUpdates';
import { getLocale, moteText, cjkLocale } from '@mote/shared/i18n';
import {fileIndexCoverageLabel} from '../../file-index-presentation';
import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {recordingToolFromHash} from '../../advanced-web-target';
import {useHashChoice} from '../../useHashChoice';
import {ApiError,type Api,type Capture,bytes,dateTime,errorMessage} from '../../api';
import {archivePageWithdrawn,currentArchivePages,mergeArchivePage,reconcileArchivePages,type ArchivePage,type ArchivePages} from '../../archive-pages';
import {downloadFileExport,FileReview} from './FileReview';
import {AnswerMarkdown} from '../ask/AnswerMarkdown';
import {FileProcessingControls} from '../../FileProcessingControls';
import { Loading, LoadingRing } from '../../Loading';
import {FileStatus,useFileStatus} from '../reader/FileStatus';

type FileRow={cancellation?:{canCancel:boolean;wait:'running'|'unknown'|null};processingPolicy?:{capabilities?:{dialogue:boolean;summary:boolean};applied:any;current:any};captureId:string;sourceId:string;sizeBytes:number;hasOriginal:boolean;originMissing:boolean;item:{document?:{fileIndex?:import('@mote/shared').FileIndex};text?:string;title:string;layer:string;observedAt:string;mimeType?:string};job:null|import('@mote/shared').FileProcessingJobView;steps?:{step:string;state:string;attempts:number;execution?:import('@mote/shared').ExecutionEnvelope}[];artifacts:{id:string;kind:string;durationMs?:number;complete?:boolean;segments?:number;output?:{type:{id:string;version:string}};sections?:{answer:string;citationIds:string[]}[];calendarId?:string;title?:string;confirmed?:boolean;providerSupplied?:boolean;audioQuality?:{classification:string;peakDb:number};edits?:{segmentIndex:number;from:string;to:string;reason:string}[];auxiliaryEngine?:string}[]};
const errors:Record<string,string>={snapshot_input_expired:moteText("快照临时原件已清理。重新同步来源文件。"),archive_only:moteText("仅归档原件"),model_missing:moteText("等待安装本地模型"),processor_not_configured:moteText("处理插件或本地模型尚未配置"),not_configured:moteText("配置中央处理服务"),unsupported_format:moteText("此格式仅归档原件"),provider_failed:moteText("转写服务未完成，检查服务后重试"),processing_limit:moteText("超过处理大小或单文件时长限制"),summary_failed:moteText("摘要生成失败，可单独重试")};
const states:Record<string,string>={skipped:moteText("已跳过"),superseded:moteText("已更新至新版本"),queued:moteText("等待处理"),waiting:moteText("等待处理"),running:moteText("处理中"),succeeded:moteText("已完成"),blocked:moteText("等待配置或格式支持"),failed:moteText("处理失败"),cancelled:moteText("已取消")};
const filePosition=(startMs:number)=>{const seconds=Math.floor(startMs/1000);return getLocale()==='en'?`${seconds} s`:moteText("{0} 秒",seconds);};

export function Files({api,onOpen}:{api:Api;onOpen:(id:string)=>void}){
 const readSource=()=>new URLSearchParams(window.location.hash.split('?')[1]??'').get('sourceId')??'';
 const [query,setQuery]=useState(''),[sourceId,setSourceId]=useState(readSource),[mimePrefix,setMimePrefix]=useState('');
 const [applied,setApplied]=useState(()=>({query:'',sourceId:readSource(),mimePrefix:''})),[pages,setPages]=useState<ArchivePages<FileRow>>();
 useEffect(()=>{let previous=readSource();const changed=()=>{const source=readSource();if(source===previous)return;previous=source;setSourceId(source);setApplied({query:'',sourceId:source,mimePrefix:''});setQuery('');setMimePrefix('');setPages(undefined);};window.addEventListener('hashchange',changed);return()=>window.removeEventListener('hashchange',changed);},[api]);
 const listScope=JSON.stringify(applied),currentPages=currentArchivePages(pages,api,listScope),cursor=currentPages?.cursor;
 const path='/api/files?'+new URLSearchParams({query:applied.query,...(applied.sourceId?{sourceId:applied.sourceId}:{}),...(applied.mimePrefix?{mimePrefix:applied.mimePrefix}:{}),...(cursor?{cursor}:{})});
 const page=useResource<ArchivePage<FileRow>>(api,path),sourceList=useResource<{items:{id:string;name:string;deviceId:string}[]}>(api,'/api/sources');
 useOperationUpdates(api);
 const withdrawn=archivePageWithdrawn(page.error);
 useEffect(()=>{setPages(value=>reconcileArchivePages(value,api,listScope,withdrawn));},[api,listScope,withdrawn]);
 const items=mergeArchivePage(currentPages,page.data?.items??[],withdrawn),nextCursor=page.data?.nextCursor,sources=sourceList.data?.items??[],busy=page.loading;
 const error=page.error?errorMessage(page.error):sourceList.error?errorMessage(sourceList.error):'';
 function load(more=false){if(more){if(busy||!nextCursor)return;setPages({api,scope:listScope,previous:items,cursor:nextCursor});}else{setApplied({query,sourceId,mimePrefix});setPages(undefined);resources(api).invalidate(key=>key.startsWith('/api/files?'));if(sourceList.error!==undefined)sourceList.refresh();}}

 return <section><h2>{moteText("文件归档")}</h2><p>{moteText("中央保留已归档原件，即使手机删除。")}</p><form className="source-toolbar" onSubmit={e=>{e.preventDefault();void load();}}><input aria-label={moteText("文件名")} placeholder={moteText("按文件名或目录查找")} value={query} onChange={e=>setQuery(e.target.value)}/><select aria-label={moteText("文件来源")} value={sourceId} onChange={e=>setSourceId(e.target.value)}><option value="">{moteText("全部来源")}</option>{sources.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select><select aria-label={moteText("文件格式")} value={mimePrefix} onChange={e=>setMimePrefix(e.target.value)}><option value="">{moteText("全部格式")}</option><option value="audio/">{moteText("录音")}</option><option value="text/">{moteText("文本")}</option><option value="image/">{moteText("图片")}</option></select><button className="button" disabled={busy}>{moteText("查找 / 刷新")}</button></form>{error&&<p className="error-banner" role="alert">{error}</p>}{!items.length&&page.data!==undefined&&!error&&<p className="muted">{moteText("暂无匹配文件。")}</p>}<div className="source-list">{items.map(f=><button className="source-item file-card" key={f.captureId} onClick={()=>onOpen(formatEvidenceRef('capture',f.captureId))}><strong>{f.item.title}</strong><span>{bytes(f.sizeBytes)} · {fileAvailability(f)}{f.originMissing?moteText(" · 原位置已不可见"):''}</span><span>{dateTime(f.item.observedAt)} · {f.job?states[f.job.state]??f.job.state:moteText("无需内容处理")}</span></button>)}</div>{nextCursor&&<button disabled={busy} className="button" onClick={()=>void load(true)}>{moteText("继续加载")}</button>}</section>;
}

function SegmentCorrection({api,id,chunk,onSaved,compact=false}:{api:Api;id:string;chunk:Capture;onSaved:()=>void;compact?:boolean}){
 const [editing,setEditing]=useState(false),[text,setText]=useState(''),[hotwordTerm,setHotwordTerm]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const evidence=chunk.fileEvidence;
 const originalText=transcriptChunkText(chunk);
 const request=useRef<AbortController|null>(null),alive=useRef(true),visit=useRef({api,id,artifact:chunk.fileEvidence?.artifactId,chunk:chunk.id});
 if(visit.current.api!==api||visit.current.id!==id||visit.current.artifact!==chunk.fileEvidence?.artifactId||visit.current.chunk!==chunk.id)visit.current={api,id,artifact:chunk.fileEvidence?.artifactId,chunk:chunk.id};
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useLayoutEffect(()=>()=>{request.current?.abort();request.current=null;},[api,id,evidence?.artifactId,chunk.id]);
 if(!evidence)return null;
 async function save(){
  if(request.current)return;const current=visit.current,controller=new AbortController();request.current=controller;setBusy(true);setError('');
  const trimmedHotword=hotwordTerm.trim();
  try{await api.request('/api/files/'+id+'/corrections',{method:'POST',body:JSON.stringify({artifactId:evidence!.artifactId,chunkId:chunk.id,originalText,correctedText:text,...(trimmedHotword.length>=2?{captureHotword:{term:trimmedHotword}}:{})}),signal:controller.signal});if(alive.current&&visit.current===current&&!controller.signal.aborted){setEditing(false);setHotwordTerm('');onSaved();}}
  catch(error){if(alive.current&&visit.current===current&&!controller.signal.aborted)setError(errorMessage(error));}finally{if(request.current===controller){request.current=null;if(alive.current&&visit.current===current)setBusy(false);}}
 }
 return editing?<form className={compact?'recording-correction':undefined} onSubmit={event=>{event.preventDefault();void save();}}><label>{moteText("校正此段文字")}<textarea autoFocus value={text} maxLength={8000} onChange={event=>setText(event.target.value)} disabled={busy}/></label><label>{moteText("加入热词（选填）")}<input maxLength={48} placeholder={moteText("输入新专有名词")} value={hotwordTerm} onChange={event=>setHotwordTerm(event.target.value)} disabled={busy}/></label><p className="recording-correction-caption">{compact?moteText("原始转写保留。"):moteText("仅保存人工校正，不调用模型；原件和原始转写保留。")} </p><div className="source-toolbar"><button className="button primary" type="submit" disabled={busy||!text.length}>{moteText("保存校正")}</button><button className={compact?"text-button":"button"} type="button" disabled={busy} onClick={()=>setEditing(false)}>{moteText("取消")}</button></div>{error&&<p role="alert">{error}</p>}</form>:<div className={compact?"recording-turn-tools":undefined}><span/><button className={compact?"text-button":"button"} onClick={()=>{setText(originalText);setHotwordTerm('');setError('');setEditing(true);}}>{compact?moteText("纠正文字"):moteText("纠正此段")}</button></div>;
}

type FileDetailProps={api:Api;id:string;startMs?:number;historical?:boolean;onOpen:(id:string)=>void;detailsTarget:HTMLElement|null};
export function FileDetail(props:FileDetailProps){return <FileDetailContents key={props.id} {...props}/>;}
function FileDetailContents({api,id,startMs=0,historical=false,onOpen,detailsTarget}:FileDetailProps){
 const {data:file,error:readError,loading,refresh}=useResource<FileRow>(api,'/api/files/'+encodeURIComponent(id));
 const status=useFileStatus(api,id),canOpenOriginal=status.canOpenOriginal&&!readError;
 useOperationUpdates(api);
 const [mutationError,setError]=useState(''),[chunks,setChunks]=useState<Capture[]>([]),[offset,setOffset]=useState<number|null>(0),[url,setUrl]=useState('');
 const player=useRef<HTMLAudioElement>(null),pendingSeek=useRef(startMs);
 const hasAudio=Boolean(file?.hasOriginal&&file.item.mimeType?.startsWith('audio/'));
 const isRecording=Boolean(file?.item.mimeType?.startsWith('audio/')||file?.artifacts.some(artifact=>artifact.kind==='transcript'&&artifact.providerSupplied===true));
 const [tool,setTool]=useState<'processing'|'review'|'speakers'|'raw'|'compare'>(),[speakerFocus,setSpeakerFocus]=useState<string>(),[speakerDraft,setSpeakerDraft]=useState<{api:Api;id:string;diarizationId?:string;dialogueId?:string;namesId?:string;names:Record<string,string>}>();
 const [requestedTool]=useHashChoice('recordingTool',useCallback((hash:string)=>recordingToolFromHash(hash,id),[id]));
 useEffect(()=>file?.job&&['running','waiting','blocked'].includes(file.job.state)?resources(api).get('/api/files/'+encodeURIComponent(id)).poll(2000):undefined,[api,id,file?.job?.state]);
 useLayoutEffect(()=>{setSpeakerDraft(undefined);setSpeakerFocus(undefined);},[api,id]);
 const unreadable=readError instanceof ApiError&&[401,403,404,410].includes(readError.status);
 useEffect(()=>setTool(file?.captureId===id&&isRecording&&!unreadable&&!status.revoked?requestedTool??undefined:undefined),[api,id,requestedTool,isRecording,unreadable,status.revoked,file?.captureId]);
 useEffect(()=>{if(tool)player.current?.pause();},[tool]);
 const originalRequest=useRef<AbortController|null>(null);
 const [originalLoading,setOriginalLoading]=useState(false),[nativeSize,setNativeSize]=useState(false);
 useLayoutEffect(()=>{setUrl('');setNativeSize(false);setOriginalLoading(false);return()=>{originalRequest.current?.abort();originalRequest.current=null;};},[api]);
 useLayoutEffect(()=>{if(!canOpenOriginal){originalRequest.current?.abort();originalRequest.current=null;setUrl('');setOriginalLoading(false);}},[canOpenOriginal]);
 async function loadOriginal(download=false){
  if(originalRequest.current||!canOpenOriginal)return;const controller=new AbortController();originalRequest.current=controller;setOriginalLoading(true);setError('');
  try{const result=await api.request<{url:string}>('/api/files/'+id+'/playback',{method:'POST',body:'{}',signal:controller.signal});if(originalRequest.current===controller&&!controller.signal.aborted){if(result.url!=='/api/files/'+id+'/content')throw Error(moteText('中央响应格式无效，刷新后重试。'));if(!download&&(file?.item.mimeType?.startsWith('image/')||file?.item.mimeType?.startsWith('audio/')))setUrl(result.url);else{const link=document.createElement('a');link.href=result.url+(download?'?download=1':'');link.download=file?.item.title??'';link.click();}}}
  catch(error){if(originalRequest.current===controller&&!controller.signal.aborted)setError(errorMessage(error));}
  finally{if(originalRequest.current===controller){originalRequest.current=null;setOriginalLoading(false);}}
 }
 const chunkRequest=useRef<AbortController|null>(null),chunkGeneration=useRef(0);
 const [chunksLoading,setChunksLoading]=useState(false);
 const textArtifact=file?.artifacts.find(a=>a.kind==='corrected-dialogue')??file?.artifacts.find(a=>a.kind==='refined-dialogue')??file?.artifacts.find(a=>a.kind==='dialogue')??file?.artifacts.find(a=>['transcript','text','image-text'].includes(a.kind));
 const refinedArtifact=file?.artifacts.find(a=>a.kind==='refined-dialogue');
 const audioQuality=file?.artifacts.find(a=>a.audioQuality)?.audioQuality;
 const rawTranscript=textArtifact?.kind==='transcript',diarizationId=file?.artifacts.find(artifact=>artifact.kind==='diarization')?.id,speakerNamesId=file?.artifacts.find(artifact=>artifact.kind==='speaker-names')?.id;
 const summaryDisabled=file?.processingPolicy?.capabilities?.summary===false||(file?.processingPolicy?.applied??file?.processingPolicy?.current)?.profile?.summarize===false;
 const processingError=file?.job?.error&&['failed','blocked'].includes(file.job.state);
 const summaryExecution=file?.job?.summaryExecution,summaryFailure=summaryExecution?.failure,summaryError=summaryExecution?(summaryExecution.status==='failed'?summaryFailure:undefined):(file?.job?.error&&!processingError&&!summaryDisabled&&['failed','blocked'].includes(file.job.summary_state)?file.job.error:undefined);
 function resetChunks(){chunkGeneration.current++;chunkRequest.current?.abort();chunkRequest.current=null;setChunks([]);setOffset(0);setChunksLoading(false);}
 useLayoutEffect(()=>{resetChunks();setError('');return()=>{chunkGeneration.current++;chunkRequest.current?.abort();chunkRequest.current=null;};},[api,textArtifact?.id,speakerNamesId]);
 async function loadChunks(){
  if(chunkRequest.current||offset===null||!textArtifact)return;
  const controller=new AbortController(),generation=chunkGeneration.current;
  chunkRequest.current=controller;setChunksLoading(true);setError('');
  const current=()=>chunkGeneration.current===generation&&chunkRequest.current===controller&&!controller.signal.aborted;
  try{
   const result=await api.request<{items:Capture[];nextOffset:number|null}>('/api/files/'+id+'/chunks?offset='+offset,{signal:controller.signal});
   if(!current())return;
   if(result.items.some(item=>item.fileEvidence?.artifactId&&item.fileEvidence.artifactId!==textArtifact.id)){resetChunks();refresh();return;}
   setChunks(items=>[...items,...result.items]);setOffset(result.nextOffset);
  }catch(error){if(current())setError(errorMessage(error));}
  finally{if(current()){chunkRequest.current=null;setChunksLoading(false);}}
 }
 useEffect(()=>{pendingSeek.current=startMs;if(player.current)player.current.currentTime=startMs/1000;},[startMs]);
 const error=mutationError||(readError?errorMessage(readError):'');
 async function load(){setError('');refresh();status.refresh();}
 useEffect(()=>{const audio=player.current;return()=>{if(audio){audio.pause();audio.removeAttribute('src');audio.load();}};},[url]);
 const actionRequest=useRef<AbortController|null>(null);
 useLayoutEffect(()=>()=>{actionRequest.current?.abort();actionRequest.current=null;},[api,id]);
 async function action(fn:(signal:AbortSignal)=>Promise<void>){if(actionRequest.current)return;const controller=new AbortController();actionRequest.current=controller;try{setError('');await fn(controller.signal);}catch(e){if(!controller.signal.aborted)setError(errorMessage(e));}finally{if(actionRequest.current===controller)actionRequest.current=null;}}
 useEffect(()=>{if(textArtifact&&offset===0&&!chunks.length)void loadChunks();},[api,id,textArtifact?.id,speakerNamesId,offset,chunks.length]);
 const seek=(ms:number|undefined)=>{if(ms===undefined||!Number.isFinite(ms)||ms<0||!hasAudio||!canOpenOriginal)return;pendingSeek.current=ms;if(player.current)player.current.currentTime=ms/1000;else void loadOriginal();};
 const clock=recordingClock,diarized=Boolean(file?.artifacts.some(a=>a.kind==='diarization'));
 const speaker=(c:Capture)=>recordingSpeaker(c.fileEvidence?.speaker,diarized,c.fileEvidence?.speakerAttribution?.name);
 const showSpeaker=(value?:string)=>{setSpeakerFocus(value);setTool('speakers');};
 const correction=(c:Capture)=><SegmentCorrection key={c.fileEvidence?.artifactId+':'+c.id} api={api} id={id} chunk={c} compact={isRecording} onSaved={()=>{resetChunks();refresh();resources(api).invalidate(key=>/^\/api\/(memories|materials|conversations|capture-browser)([/?]|$)/.test(key));}}/>;
 const renderChunk=(c:Capture)=><div key={c.id} className={isRecording?'recording-segment':'source-item'}>
  {c.fileEvidence?.startMs!==undefined&&(isRecording?
    <button className="text-button recording-time" disabled={!hasAudio||!canOpenOriginal} onClick={()=>seek(c.fileEvidence?.startMs)}>{clock(c.fileEvidence.startMs)}</button>:
    <small>{filePosition(c.fileEvidence.startMs)}</small>)}
  {c.fileEvidence?.speakerAttribution&&<span> · {moteText('已确认说话人：{0}',c.fileEvidence.speakerAttribution.name)}</span>}
  {(c.fileEvidence?.uncertain||c.fileEvidence?.overlap)&&<span> · {c.fileEvidence.overlap?moteText('重叠说话'):moteText('说话人不确定')}</span>}
  <p className="file-text">{transcriptChunkText(c)}</p>{correction(c)}
 </div>;
 if(!file||status.revoked)return <section className="file-detail">{loading&&<Loading/>}{(error||status.error)&&<p role="alert" className="error-banner">{error||errorMessage(status.error)}<button className="button" onClick={()=>void load()}>{moteText('重新读取')}</button></p>}</section>;
 const calendarLink=file.artifacts.find(artifact=>artifact.kind==='calendar-link'&&artifact.confirmed===true&&typeof artifact.calendarId==='string'&&/^[a-f0-9-]{36}$/i.test(artifact.calendarId));
 const management=<> {['skipped','superseded'].includes(file.job?.state??'')&&file.job?.error&&<p className="muted">{failureMessage(file.job.error)}</p>}
 <p>{moteText("整体处理：")}{cjkLocale()?'':' '}{file.job?states[file.job.state]??file.job.state:moteText("不读取内容")}{processingError&&file.job?.error&&`（${rawTranscript&&file.steps?.some(s=>s.step==='diarize'&&s.state==='failed')?moteText("说话人分离未完成，已保留原始转写。"):errors[file.job.error]??moteText("处理未完成")}）`}{moteText("；摘要：")}{cjkLocale()?'':' '}{summaryDisabled?moteText("未安排摘要"):file.job?states[file.job.summary_state]??file.job.summary_state:moteText("无")}{summaryError&&`（${typeof summaryError==='string'?(errors[summaryError]??failureMessage(summaryError)):failureMessage(summaryError)}）`}</p>
 {summaryExecution&&!summaryDisabled&&['waiting','retry_wait'].includes(summaryExecution.status)&&<p role="status">{summaryFailure?failureMessage(summaryFailure):moteText('等待处理')}{file.job?.summaryAvailableAt&&file.job.summaryAvailableAt>Date.now()?` · ${moteText('预计重试时间：{0}',dateTime(new Date(file.job.summaryAvailableAt).toISOString()))}`:''}</p>}
 {file.item.mimeType?.startsWith('image/')?<ImageProgress api={api} id={id}/>:<FileProcessingControls api={api} id={id}/>}
 {file.processingPolicy&&<details className="source-item"><summary>{moteText("处理策略与匹配原因")}</summary>{file.processingPolicy.applied?<><p>{moteText("实际使用：")}{cjkLocale()?'':' '}{file.processingPolicy.applied.profile.name} · {file.processingPolicy.applied.profile.processorId}</p><p>{moteText("命中")}{cjkLocale()?'':' '}{file.processingPolicy.applied.rule.sourceId?moteText("来源覆盖"):moteText("全局类型规则")}：{file.processingPolicy.applied.rule.type}</p><p>{moteText("配置版本：")}{cjkLocale()?'':' '}{file.processingPolicy.applied.revision}</p><pre>{JSON.stringify(file.processingPolicy.applied.profile.parameters,null,2)}</pre></>:<p>{moteText("尚未执行内容处理。")}</p>}<p>{moteText("按当前设置重新处理将使用：")}{cjkLocale()?'':' '}{file.processingPolicy.current.profile.name}（{file.processingPolicy.current.rule.type}）</p></details>}
 {file.steps?.map(s=><p key={s.step}>{{extract:moteText("转写 / 提取"),diarize:moteText("说话人分离"),align:moteText("时间对齐"),turns:moteText("语义分组")}[s.step]??s.step}：{states[s.state]??s.state}{' '}{moteText("· 尝试")}{' '}{s.attempts}{' '}{moteText("次")}</p>)}
 {!isRecording&&file.artifacts.some(a=>['transcript','text','image-text'].includes(a.kind))&&<FileReview key={id} api={api} id={id} artifacts={file.artifacts} onChanged={async()=>{resetChunks();await load();}}/>}
 {file.artifacts.filter(a=>a.kind==='summary').map(a=><div key={a.id}><h4>{moteText("模型摘要")}</h4>{a.sections?.map((s,i)=><AnswerMarkdown key={i} onOpen={onOpen} answer={{answer:s.answer,runId:a.id,trace:[],citations:s.citationIds.map(id=>({id,capturedAt:file.item.observedAt,appName:file.item.title,excerpt:''}))}}/>)}</div>)}
</>;
 return <section className={'file-detail'+(isRecording?' recording-view':'')}>
 {!isRecording&&<p>{bytes(file.sizeBytes)} · {fileAvailability(file)}{file.originMissing?moteText(' · 来源已不可见，中央归档仍可使用'):''}</p>}
 {detailsTarget&&createPortal(<><FileStatus api={api} status={status} historical={historical}/>{!isRecording&&<details className="reader-source-details"><summary>{moteText('处理详情')}</summary>{management}</details>}</>,detailsTarget)}
 {file.item.layer==='reference'&&<p role="status">{moteText('此来源仅保留引用与元数据，未导入正文。')}</p>}
 {!isRecording&&file.item.text&&<p className="file-text">{file.item.text}</p>}
 <div className={isRecording?'recording-file':'file-original'}><div className={isRecording?'recording-file-head':'source-toolbar'}>{isRecording&&<><span className="recording-file-icon" aria-hidden="true"><AudioLines size={22} aria-hidden="true"/></span><div className="recording-file-name"><strong>{hasAudio?file.item.title:moteText('原始录音')}</strong><small>{hasAudio?<>{file.artifacts.find(artifact=>artifact.durationMs!==undefined)?.durationMs!==undefined?clock(file.artifacts.find(artifact=>artifact.durationMs!==undefined)!.durationMs!):bytes(file.sizeBytes)} · {fileAvailability(file)}</>:textArtifact?moteText('音频尚未归档 · 转写可读'):moteText('原始录音未归档')}</small></div></>}
 {file.hasOriginal&&<>
  {(hasAudio||file.item.mimeType?.startsWith('image/'))&&<button className="button" disabled={originalLoading||!canOpenOriginal} aria-busy={originalLoading} onClick={()=>void loadOriginal()}>{originalLoading&&<LoadingRing/>}{hasAudio?(url?moteText('回到播放器'):moteText('回听录音')):moteText('查看原图')}</button>}
  {!isRecording&&<button className="button" disabled={!canOpenOriginal||originalLoading} onClick={()=>void loadOriginal(true)}>{moteText('下载原件')}</button>}
 </>}
 {isRecording&&!hasAudio&&<a className="text-button" href={'#/connections?sourceId='+encodeURIComponent(file.sourceId)}>{moteText('查看来源')}<ArrowRight size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></a>}
 </div> {url&&canOpenOriginal&&file.item.mimeType?.startsWith('image/')&&<div className="original-image"><div className="original-image-controls"><button className="button" aria-pressed={!nativeSize} onClick={()=>setNativeSize(false)}>{moteText('适应宽度')}</button><button className="button" aria-pressed={nativeSize} onClick={()=>setNativeSize(true)}>{moteText('原始尺寸')}</button><button className="button" onClick={()=>setUrl('')}>{moteText('收起原图')}</button></div><div className={`original-image-viewport${nativeSize?' native-size':''}`} tabIndex={0} role="region" aria-label={moteText('原图，可滚动查看')}><div className="capture-image"><img src={url} alt={file.item.title} decoding="async" onError={()=>setError(moteText('影像暂不可用'))}/></div></div></div>}
 {url&&canOpenOriginal&&file.item.mimeType?.startsWith('audio/')&&<audio onError={()=>setError(moteText("浏览器无法播放此编码，可下载原件使用本机播放器打开。"))} ref={player} controls src={url} preload="metadata" onLoadedMetadata={()=>{if(player.current)player.current.currentTime=pendingSeek.current/1000;}}/>}
</div>
 {isRecording?<><div className="recording-toolbar"><h2>{moteText('转写')}</h2><span className="recording-version">{rawTranscript?moteText('原始转写 · 未校正'):moteText('转写 / 提取片段')}</span>{file.artifacts.some(a=>a.kind==='diarization')&&<button className="text-button" onClick={()=>showSpeaker()}>{moteText('说话人')}</button>}<details className="recording-more"><summary>{moteText('更多')}<Ellipsis size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></summary><div className="recording-more-menu"><button onClick={event=>{event.currentTarget.closest('details')!.open=false;setTool('raw');}}>{moteText('查看原始转写')}</button><button onClick={event=>{event.currentTarget.closest('details')!.open=false;setTool('compare');}}>{moteText('原文对照')}</button><button onClick={event=>{event.currentTarget.closest('details')!.open=false;setTool('review');}}>{moteText('校正与关联')}</button><button onClick={()=>void action(signal=>downloadFileExport(api,id,signal))}>{moteText('导出转写与说话人记录')}</button>{file.hasOriginal&&<button disabled={!canOpenOriginal||originalLoading} onClick={()=>void loadOriginal(true)}>{moteText('下载原件')}</button>}<button onClick={event=>{event.currentTarget.closest('details')!.open=false;setTool('processing');}}>{moteText('处理详情')}</button></div></details></div>{processingError&&<p className="recording-state-note" role="status">{rawTranscript&&file.steps?.some(step=>step.step==='diarize'&&step.state==='failed')?moteText('说话人分离未完成，已保留原始转写。'):failureMessage(file.job!.error!)}</p>}{(file.job?.state==='running'||file.job?.state==='waiting')&&<p className="recording-state-note" role="status">{moteText('仍在处理，可先阅读已有内容。')}</p>}</>:null}
 {isRecording&&tool&&(tool==='speakers'?<FileReview api={api} id={id} artifacts={file.artifacts} initialSection="speakers" speakers={chunks.flatMap(chunk=>chunk.fileEvidence?.speaker?[chunk.fileEvidence.speaker]:[])} onClose={()=>setTool(undefined)} initialSpeaker={speakerFocus} speakerDraft={speakerDraft?.api===api&&speakerDraft.id===id&&speakerDraft.diarizationId===diarizationId&&speakerDraft.dialogueId===textArtifact?.id&&speakerDraft.namesId===speakerNamesId?speakerDraft.names:undefined} onSpeakerDraft={names=>setSpeakerDraft({api,id,diarizationId,dialogueId:textArtifact?.id,namesId:speakerNamesId,names})} onChanged={async()=>{resetChunks();await load();}}/>:<RecordingTools title={tool==='processing'?moteText('处理详情'):tool==='raw'?moteText('原始转写 · 未校正'):tool==='compare'?moteText('原文对照'):moteText('校正与关联')} onClose={()=>setTool(undefined)}>{tool==='processing'?management:tool==='raw'||tool==='compare'?<RawRecording api={api} id={id} artifacts={file.artifacts} compare={tool==='compare'}/>:<FileReview api={api} id={id} artifacts={file.artifacts} initialSection={tool==='review'?'review':undefined} onChanged={async()=>{resetChunks();await load();}}/>}</RecordingTools>)}
 {isRecording&&textArtifact&&offset===null&&!chunks.length&&!chunksLoading&&!error&&<p role="status">{audioQuality?.classification==='digital_silence'?moteText('纯静音录音'):audioQuality?.classification==='no_valid_speech'?moteText('未检测到有效语音'):moteText('转写结果为空。')}</p>}
 {isRecording&&refinedArtifact?.edits?.length?<details className="recording-refinement-diff"><summary>{moteText('自动精修改动：{0} 处',refinedArtifact.edits.length)}{refinedArtifact.auxiliaryEngine?` · ${refinedArtifact.auxiliaryEngine}`:''}</summary><ul>{refinedArtifact.edits.map((edit,idx)=><li key={idx}><span>{edit.from}</span> → <strong>{edit.to}</strong>{edit.reason&&<small> · {edit.reason}</small>}</li>)}</ul></details>:null}
 {rawTranscript&&<p>{moteText("原始转写未校正。分人与整理结果单独生成。")}</p>}
 {!isRecording&&chunks.length>0&&<h4>{rawTranscript?moteText('原始转写 · 未校正'):moteText('转写 / 提取片段')}</h4>}<div className={isRecording?'recording-transcript':undefined}>{dialogueGroups(chunks).map(group=>isRecording?<div key={group[0].id} className="recording-turn"><button className="text-button recording-time" aria-label={group[0].fileEvidence?.startMs===undefined?moteText('未标时间'):moteText('从 {0} 回听',clock(group[0].fileEvidence.startMs))} disabled={!hasAudio||!canOpenOriginal} onClick={()=>seek(group[0].fileEvidence?.startMs)}>{clock(group[0].fileEvidence?.startMs)}</button><div className="recording-turn-content">{diarized?<button className="recording-speaker" onClick={()=>showSpeaker(group[0].fileEvidence?.speaker)}>{speaker(group[0])}{group[0].fileEvidence?.speakerAttribution?.name&&<small>{moteText('已命名')}</small>}</button>:<div className="recording-speaker">{speaker(group[0])}{group[0].fileEvidence?.speaker&&<small>{moteText('来源标签')}</small>}</div>}<p className="file-text">{group.map(transcriptChunkText).join('')}</p>{group.some(c=>c.fileEvidence?.uncertain)&&<small>{moteText('含不确定片段')}</small>}{group.some(c=>c.fileEvidence?.overlap)&&<small>{moteText('重叠说话')}</small>}{group.length===1?correction(group[0]):<details className="recording-segments"><summary>{moteText('展开 {0} 个原始片段',group.length)}</summary>{group.map(renderChunk)}</details>}</div></div>:group.length===1?renderChunk(group[0]):<div key={group[0].id} className="source-item"><p>{speaker(group[0])} · {filePosition(group[0].fileEvidence!.startMs!)}{group.some(c=>c.fileEvidence?.uncertain)&&` · ${moteText('含不确定片段')}`}{group[0].fileEvidence?.overlap&&` · ${moteText('重叠说话')}`}</p><p className="file-text">{group.map(transcriptChunkText).join('')}</p><details><summary>{moteText('展开 {0} 个原始片段',group.length)}</summary>{group.map(renderChunk)}</details></div>)}</div>{chunksLoading&&<Loading/>}
 {isRecording&&calendarLink&&<div className="recording-associated"><div>{moteText('关联日程')}{calendarLink.title&&<small>{calendarLink.title}</small>}</div><button className="text-button" onClick={()=>onOpen(formatEvidenceRef('capture',calendarLink.calendarId!))}>{moteText('查看日程')}<ArrowRight size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></button></div>}
 {offset!==null&&textArtifact&&<button className="button" disabled={chunksLoading} onClick={()=>void loadChunks()}>{chunks.length?moteText("继续展开"):rawTranscript?moteText("展开原始转写（未校正）"):moteText("展开转写 / 原文片段")}</button>}
 {error&&<p role="alert" className="error-banner">{error}</p>}
 </section>;
}

function fileAvailability(file:FileRow):string {const index=file.item.document?.fileIndex;return file.hasOriginal?moteText("原件已归档"):index?.status==='blocked'?moteText("隐私规则无法应用，输入未上传"):index?.status==='pending'?moteText("中央索引待处理，原件不归档"):fileIndexCoverageLabel(index?.coverage);}
