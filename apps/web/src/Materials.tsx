import {ArrowUpRight,Info} from 'lucide-react';
import {ReaderDetails} from './ReaderDetails';
import {SourceMaterialToolsContext} from './features/source-material';
import {originalReferenceRoute,rememberOriginalReturn} from './ask-original-reference';
import {chatHref} from './chat-link';
import {unsentDrafts,unsentImages} from './plugins/ask/chat-drafts';
import {confirmNavigation} from './unsaved';
import { useEffect,useMemo,useRef,useState,useSyncExternalStore } from 'react';
import {noteMaterialPage,noteAssetTarget,noteQuoteCaptureId,type NoteReadSpan} from './note-material-render';
import {ArchivedFileButton} from './ArchivedFileButton';
import {formatEvidenceRef,type ArchivedFile} from '@mote/shared';
import { moteText } from '@mote/shared/i18n';
import { type Api, type Capture, ApiError, errorMessage,dateTime } from './api';
import {ConversationOrigin} from './NoteOrigin';
import {readEvidenceRoute} from './plugins/reader/evidence-route';
import {verifyCompleteNoteQuote} from './note-material-quote';
import { useResource } from './useResource';
import { useViewActive } from './view-activity';
import { FEATURE_INVENTORY_POLL_MS } from './resource-cache';
import type { LibraryCatalogDescriptor } from '@mote/shared';
import { FeatureActions, FeaturePanels, FeatureView } from './features/runtime';
import { webFeatures } from './features/registry';
import { AnswerMarkdown } from './plugins/ask/AnswerMarkdown';
import { AttributionEditor, AttributionSummary, type AttributionContext } from './AttributionContext';
import { memoryMaterialRoute } from './memory-source-route';
import { artifactDisplay, materialKind, materialState, sourceDisplay } from './material-presentation';
import { Loading, LoadingRing, LoadingText } from './Loading';
export type Material = {
    id: string;
    ref: string;
    revision: string;
    kind: string;
    schemaVersion: number;
    title: string;
    sequence: number;
    textLength: number;
    blockCount: number;
    coverage: {
        state: string;
        reason?: string;
    };
    origin: {
        sourceId: string;
        externalId?: string;
        provider?: string;
        sessionId?: string;
        deviceId?: string;
        firstAt?: string;
        lastAt?: string;
    };
    createdAt?: string;
    updatedAt?: string;
    artifacts?: {
        key: string;
        state: string;
        reason?: string;
    }[];
    indexing?: {
        state: 'disabled' | 'pending' | 'running' | 'indexed' | 'failed';
        reason?: string;
    };
    retention: {
        original: string;
    };
    attributionContext?: AttributionContext;
    codingContext?: {ref:string;title:string;requests:{id:string;eventId:string;quote:string;recordedAt?:string}[]};
    memorySource?: {
        status: 'ready' | 'waiting' | 'unavailable' | 'too_large';
        evidenceIds: string[];
    };
};
type ReadPage = {
    material: Material;
    text: string;
    spans?:NoteReadSpan[];
    textRange: {
        offset: number;
        total: number;
        nextOffset: number | null;
    };
};
const noteReaderOwners=new WeakMap<Api,number>();let nextNoteReaderOwner=0;
function noteReaderKey(api:Api,ref:string){if(!noteReaderOwners.has(api))noteReaderOwners.set(api,++nextNoteReaderOwner);return noteReaderOwners.get(api)+':'+ref;}
function NoteAsset({api,span,onOpen}:{api:Api;span:NoteReadSpan;onOpen:(ref:string)=>void}){
 const target=noteAssetTarget(span),file=useResource<ArchivedFile>(api,target?.kind==='archive'?'/api/archived-files/'+encodeURIComponent(target.id):null);
 const matched=file.data?.id===target?.id&&file.data?.hash===span.asset?.hash&&file.data?.mimeType===span.asset?.mimeType;
 return <div className="note-material-asset"><span>{matched?file.data!.name:moteText('附件')}<small>{span.asset?.mimeType}</small></span>{target?.kind==='capture'?<button className="text-button" onClick={()=>onOpen('capture:'+target.id)}>{moteText('查看原始记录')}</button>:target?.kind==='archive'?file.error?<span role="alert">{errorMessage(file.error)} <button className="text-button" onClick={file.refresh}>{moteText('重试')}</button></span>:matched?<ArchivedFileButton api={api} id={target.id} name={file.data!.name}/>:file.loading?<LoadingText/>:<span role="status">{moteText('此版本已变化，返回资料列表重新选择。')}</span>:span.evidenceId&&/^[a-f0-9-]{36}$/i.test(span.evidenceId)?<button className="text-button" onClick={()=>onOpen('capture:'+span.evidenceId)}>{moteText('查看原始记录')}</button>:null}</div>;
}
const savedQuoteReturns=new WeakMap<Api,Map<string,{identity:string;token:string;parent:string;child:string}>>();
function NoteMaterialQuote({api,page,span,text,onOpen,onSettled}:{api:Api;page:ReadPage;span:NoteReadSpan;text:string;onOpen:(ref:string)=>void;onSettled?:(instance:object)=>void}){
 const viewActive=useViewActive();
 const id=noteQuoteCaptureId(page,span),ref=page.material.ref,instance=useRef({}),pending=useRef<AbortController|null>(null);
 const [state,setState]=useState<{owner:Api;ref:string;id:string;capture?:Capture;failed?:boolean}>(),[expandedKey,setExpandedKey]=useState(''),[busy,setBusy]=useState(false),[expandError,setExpandError]=useState(false);
 useEffect(()=>{
  if(!id||!viewActive)return;
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined,reading=false,again=false,hidden=document.hidden;
  setState(undefined);
  function schedule(){clearTimeout(timer);if(!controller.signal.aborted&&!document.hidden)timer=setTimeout(()=>{if(!document.hidden)void read();},5000);}
  async function read(){
   if(controller.signal.aborted)return;
   if(reading){again=true;return;}reading=true;
   try{const capture=await api.request<Capture>('/api/capture-browser/'+encodeURIComponent(id!),{signal:controller.signal});if(!controller.signal.aborted)setState({owner:api,ref,id:id!,capture});}
   catch{if(!controller.signal.aborted)setState({owner:api,ref,id:id!,failed:true});}
   finally{reading=false;const fresh=again&&!document.hidden;again=false;if(!controller.signal.aborted){if(fresh)void read();else schedule();}}
  }
  function visibility(){if(hidden===document.hidden)return;hidden=document.hidden;clearTimeout(timer);if(hidden)again=false;else void read();}
  document.addEventListener('visibilitychange',visibility);
  void read();return()=>{controller.abort();clearTimeout(timer);document.removeEventListener('visibilitychange',visibility);};
 },[api,ref,id,viewActive]);
 const current=state?.owner===api&&state.ref===ref&&state.id===id?state:undefined,capture=current?.capture,origin=capture?.metadata?.noteOrigin,blockStart=span.materialRange.start-(span.evidenceOffset??0);
 const ownerOrigin=capture&&id&&capture.id===id&&capture.source==='note'&&origin?.kind==='conversation'&&origin.conversationId&&origin.messageIds?.length===1&&typeof origin.text==='string'?origin:undefined;
 const validSlice=Boolean(ownerOrigin&&span.evidenceOffset!==undefined&&text===(ownerOrigin.text+'\n').slice(span.evidenceOffset,span.evidenceOffset+text.length));
 const full=Boolean(ownerOrigin&&span.evidenceOffset===0&&(text===ownerOrigin.text||text===ownerOrigin.text+'\n'));
 const returnKey=JSON.stringify([ref,id,blockStart]),snapshot=ownerOrigin?.text,conversationId=ownerOrigin?.conversationId,turnId=ownerOrigin?.messageIds?.[0],identity=JSON.stringify([snapshot,conversationId,turnId]),expanded=Boolean(snapshot&&expandedKey===identity);
 const latest=useRef({api,ref,id,snapshot,conversationId,turnId,text});latest.current={api,ref,id,snapshot,conversationId,turnId,text};
 useEffect(()=>()=>{pending.current?.abort();pending.current=null;},[api,ref,id,snapshot,conversationId,turnId,text]);
 useEffect(()=>{
  const value=savedQuoteReturns.get(api)?.get(returnKey),receipt=window.history.state?.moteSavedQuoteReturn;
  if(value&&value.identity===identity&&validSlice&&value.parent===window.location.hash&&receipt?.token===value.token&&receipt.parent===value.parent&&receipt.child===value.child){
   setExpandedKey(identity);
  }
 },[api,returnKey,identity,validSlice,onSettled]);
 const matched=Boolean(ownerOrigin&&validSlice&&(full||expanded));
 const returning=savedQuoteReturns.get(api)?.get(returnKey),receipt=window.history.state?.moteSavedQuoteReturn;
 const awaitingReturn=Boolean(returning&&returning.identity===identity&&validSlice&&receipt?.token===returning.token&&receipt.parent===returning.parent&&receipt.child===returning.child);
 useEffect(()=>{if(!id||current&&!matched&&!awaitingReturn)onSettled?.(instance.current);},[id,current,matched,awaitingReturn,onSettled]);
 async function expand(){
  if(!id||!ownerOrigin?.text||!ownerOrigin.conversationId||!ownerOrigin.messageIds?.[0]||!validSlice||pending.current)return;
  const controller=new AbortController(),owner=api,materialRef=ref,quote=ownerOrigin.text,conversation=ownerOrigin.conversationId,turn=ownerOrigin.messageIds[0],pageText=text;pending.current=controller;setBusy(true);setExpandError(false);
  const valid=()=>!controller.signal.aborted&&pending.current===controller&&latest.current.api===owner&&latest.current.ref===materialRef&&latest.current.id===id&&latest.current.snapshot===quote&&latest.current.conversationId===conversation&&latest.current.turnId===turn&&latest.current.text===pageText;
  try{await verifyCompleteNoteQuote(api,page,span,id,quote,conversation,turn,controller.signal);if(valid())setExpandedKey(identity);}
  catch{if(valid())setExpandError(true);}
  finally{if(pending.current===controller){pending.current=null;setBusy(false);}}
 }
 const cancel=()=>{pending.current?.abort();pending.current=null;setBusy(false);setExpandError(false);};
 const open=(target:string)=>{if(expanded&&snapshot&&readEvidenceRoute(window.location.hash)===ref){const parent=window.location.hash,token=crypto.randomUUID();let values=savedQuoteReturns.get(api);if(!values){values=new Map();savedQuoteReturns.set(api,values);}if(values.size>=32)values.delete(values.keys().next().value!);values.set(returnKey,{identity,token,parent,child:target});window.history.replaceState({...window.history.state,moteSavedQuoteReturn:{token,parent,child:target}},'',window.location.href);}onOpen(target);};
 if(!matched||!id||!ownerOrigin?.conversationId||!ownerOrigin.messageIds?.[0])return <><pre>{text}</pre>{current?.failed&&<p role="status">{moteText('原文暂不可用')}</p>}{validSlice&&!full&&<div className="processing-actions">{busy?<><button type="button" className="text-button" disabled aria-busy="true"><LoadingRing/>{moteText('查看全部内容')}</button><button className="text-button" onClick={cancel}>{moteText('取消')}</button></>:<button className="text-button" onClick={()=>void expand()}>{moteText('查看全部内容')}</button>}{expandError&&<p role="status">{moteText('原文暂不可用')}</p>}</div>}</>;
 return <section className="note-origin"><ConversationOrigin key={id+ownerOrigin.conversationId+ownerOrigin.messageIds[0]} api={api} conversationId={ownerOrigin.conversationId} turnId={ownerOrigin.messageIds[0]} text={ownerOrigin.text!} fallbackText={text} onOpen={open} onSettled={onSettled}/>{expanded&&!full&&<button className="text-button" onClick={()=>{const value=savedQuoteReturns.get(api)?.get(returnKey);savedQuoteReturns.get(api)?.delete(returnKey);if(value&&window.history.state?.moteSavedQuoteReturn?.token===value.token){const {moteSavedQuoteReturn:_,...state}=window.history.state;window.history.replaceState(state,'',window.location.href);}setExpandedKey('');}}>{moteText('收起')}</button>}</section>;
}
function NoteMaterialBody({api,page,onOpen,onOpenSavedOrigin,onSavedOriginSettled,offset,onOffset}:{api:Api;page:ReadPage;onOpen:(ref:string)=>void;onOpenSavedOrigin:(ref:string)=>void;onSavedOriginSettled?:(instance:object)=>void;offset:number;onOffset:(offset:number)=>void}){
 const [quoteOpen,setQuoteOpen]=useState(true),content=noteMaterialPage(page),hasBody=content.quotes.length+content.records.length+content.other.length>0,emptyInstance=useRef({});
 useEffect(()=>{if(!content.quoteSpans.length)onSavedOriginSettled?.(emptyInstance.current);},[content.quoteSpans.length,onSavedOriginSettled]);
 return <section className="note-material-body">{content.quotes.length>0&&<details className="note-material-quote" open={quoteOpen} onToggle={event=>setQuoteOpen(event.currentTarget.open)}><summary>{moteText('引用原文')}</summary>{content.quoteSpans.map(({span,text},index)=><NoteMaterialQuote key={span.materialRange.start+':'+index} api={api} page={page} span={span} text={text} onOpen={onOpenSavedOrigin} onSettled={onSavedOriginSettled}/>)}</details>}{content.records.length>0&&<section className="note-material-record"><h3>{content.quotes.length?moteText('我的补充'):moteText('用户原文')}</h3>{content.records.map((text,index)=><pre key={index}>{text}</pre>)}</section>}{content.other.map((text,index)=><pre key={index}>{text}</pre>)}{!hasBody&&<p role="status">{moteText('本页暂无文字正文。')}</p>}{content.assets.length>0&&<section className="note-material-assets"><h3>{moteText('附件')}</h3>{content.assets.map(span=><NoteAsset key={span.blockId+':'+span.pageRange.start} api={api} span={span} onOpen={onOpen}/>)}</section>}{content.descriptions.length>0&&<details className="note-material-description"><summary>{moteText('资料说明')}</summary>{content.descriptions.map((text,index)=><pre key={index}>{text}</pre>)}</details>}<details className="note-material-technical"><summary>{moteText('技术详情')}</summary><pre>{page.text}</pre><p>{moteText('从第 {0} 个字符开始',offset+1)} · {page.textRange.total}</p></details><div className="processing-actions">{offset>0&&<button className="button" onClick={()=>onOffset(0)}>{moteText('返回第一页')}</button>}{page.textRange.nextOffset!==null&&<button className="button" onClick={()=>onOffset(page.textRange.nextOffset!)}>{moteText('继续展开')}</button>}</div></section>;
}
type Scope = {
    deviceId?: string;
    after?: string;
    before?: string;
};
export function MaterialDetail({ api, material, onOpen, onOpenSavedOrigin, onSavedOriginSettled, agent = false, scope = {} }: {
    api: Api;
    material: Material;
    onOpen: (ref: string) => void;
    onOpenSavedOrigin?: (ref:string)=>void;
    onSavedOriginSettled?: (instance:object)=>void;
    agent?: boolean;
    scope?: Scope;
}) {
    const [sourceTools,setSourceTools]=useState<HTMLDivElement|null>(null);
    const [showRaw,setShowRaw]=useState(false);
    const [settled,setSettled]=useState(()=>material.coverage.state==='complete'&&!['pending','running'].includes(material.indexing?.state??''));
    const detailsButton=useRef<HTMLButtonElement>(null);
    const [offset, setOffset] = useState(()=>{const saved=window.history.state?.moteMaterialReturn;return saved?.ref===material.ref&&Number.isSafeInteger(saved.offset)&&saved.offset>=0?saved.offset:0;}), [tab, setTab] = useState('body'),[memberOffset,setMemberOffset]=useState(0), [indexBusy, setIndexBusy] = useState(false), [indexError, setIndexError] = useState('');
    useSyncExternalStore(webFeatures.registry.subscribe,webFeatures.registry.getRevision,webFeatures.registry.getRevision);
    const presentation = useResource<LibraryCatalogDescriptor>(api, agent ? null : '/api/library/descriptor', FEATURE_INVENTORY_POLL_MS);
    const catalogTypes = presentation.data?.schemaVersion === 1 && Array.isArray(presentation.data.types) ? presentation.data.types : [];
    const baseCatalog = catalogTypes.find(type => type.kind === material.kind && type.schemaVersion === material.schemaVersion);
    const sourceViewRenderers = !agent && /^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})$/.test(material.ref)
        ? webFeatures.views('renderer', { kind: material.kind, schemaVersion: material.schemaVersion, representation: 'owner-material' }).filter(entry => !baseCatalog?.detail || entry.id === baseCatalog.detail)
        : [];
    const usesSourceView = sourceViewRenderers.length === 1 && sourceViewRenderers[0].id.startsWith('source-item.');
    const pollMs = settled ? undefined : 5000;
    // Each range is pinned to the selected revision. Identity is also the React key.
    const scopeQuery = new URLSearchParams(scope).toString();
    const readPath = agent
        ? `/api/agent-view/material-read?ref=${encodeURIComponent(material.ref)}&offset=${offset}&${scopeQuery}`
        : usesSourceView && !showRaw
            ? null
            : `/api/materials/${encodeURIComponent(material.id)}/read?revision=${material.revision}&offset=${offset}&length=4000`;
    const read = useResource<ReadPage>(api, readPath, pollMs);
    const current = useResource<Material>(api, agent ? null : `/api/materials/${encodeURIComponent(material.id)}`, pollMs);
    const members = useResource<{
        items: {
            id: string;
            kind: string;
            ref: string;
        }[];
        nextOffset: number | null;
    }>(api, !agent && tab === 'origin' ? `/api/materials/${encodeURIComponent(material.id)}/members?revision=${material.revision}&offset=${memberOffset}&limit=20` : null);
    const sourceNames = useResource<{
        items: {
            id: string;
            name: string;
        }[];
    }>(api, !agent && tab === 'origin' ? '/api/sources' : null);
    const selected = current.error === undefined && current.data?.revision === material.revision ? current.data : read.error === undefined ? read.data?.material ?? material : material;
    const rebuilding = selected.coverage.reason === 'source_evidence_changed' || read.error instanceof ApiError && read.error.status === 409;
    useEffect(()=>{
        setSettled(!rebuilding&&selected.coverage.state==='complete'&&!['pending','running'].includes(selected.indexing?.state??''));
    },[rebuilding,selected.coverage.state,selected.indexing?.state]);
    const historical = current.error === undefined && current.data && current.data.revision !== material.revision;
    const memorySource = !agent && !historical && current.error === undefined && current.data?.ref === material.ref ? current.data.memorySource : undefined;
    const codingContext = !agent && !historical && current.error === undefined && current.data?.ref === material.ref ? current.data.codingContext : undefined;
    const catalog = catalogTypes.find(type => type.kind === selected.kind && type.schemaVersion === selected.schemaVersion);
    const ownerNote=!agent&&material.kind==='mote.note'&&material.schemaVersion===2;
    const sourceToolsContext=useMemo(()=>({target:sourceTools,onRawChange:setShowRaw}),[sourceTools]);
    const failureInstance=useRef({});
    useEffect(()=>{if(read.error!==undefined||current.error!==undefined)onSavedOriginSettled?.(failureInstance.current);},[read.error,current.error,onSavedOriginSettled]);
    const openSavedOrigin=(ref:string)=>{if(onOpenSavedOrigin){if(readEvidenceRoute(window.location.hash)===material.ref)window.history.replaceState({...window.history.state,moteMaterialReturn:{ref:material.ref,offset}},'',window.location.href);onOpenSavedOrigin(ref);}else onOpen(ref);};
    const retry = () => { read.refresh(); current.refresh(); };
    const retryIndex = async () => { setIndexBusy(true); setIndexError(''); try {
        await api.request(`/api/materials/${encodeURIComponent(material.id)}/index/retry`, { method: 'POST' });
        retry();
    }
    catch (error) {
        setIndexError(errorMessage(error));
    }
    finally {
        setIndexBusy(false);
    } };
    const readReady = Boolean(read.data && read.data.material.ref === material.ref);
    return <SourceMaterialToolsContext.Provider value={sourceToolsContext}><article className={'panel panel-pad material-detail'+(ownerNote?' note-material-reader':'')}>{!agent&&!historical&&!rebuilding&&current.error===undefined&&current.data?.ref===material.ref&&(usesSourceView||(read.error===undefined&&readReady))&&<><button type="button" className="button material-reader-acquaintance" onClick={()=>{if(!confirmNavigation())return;const draft=unsentDrafts.get(api);if((draft?.question||draft?.attachments.length||unsentImages.get(api)?.length)&&!window.confirm(moteText('有未保存的修改。离开并丢弃修改？')))return;unsentDrafts.delete(api);unsentImages.delete(api);window.location.hash=chatHref({kind:'material',ref:selected.ref.slice('material:'.length)});}}>{moteText('初次认识')}</button><a className="button material-reader-ask" href={originalReferenceRoute('material',selected.ref)} onClick={event=>{if(!confirmNavigation()){event.preventDefault();return;}rememberOriginalReturn(api,'material',selected.ref);}}>{moteText('围绕这份资料提问')}<ArrowUpRight size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></a></>}<header className="material-reader-heading">
        <div><h2>{selected.kind==='mote.state-series'&&selected.title==='device_event'?moteText('设备事件'):selected.title}</h2><p>{materialKind(selected.kind, catalog?.label)}{!ownerNote&&<> · {sourceDisplay(selected.origin.sourceId)}</>}{(selected.origin.lastAt??selected.origin.firstAt)&&<> · {dateTime((selected.origin.lastAt??selected.origin.firstAt)!)}</>}</p></div>
        <button ref={detailsButton} type="button" className="text-button reader-details-trigger"
            aria-haspopup="dialog" aria-expanded={tab==='origin'} aria-label={moteText('来源与处理')}
            onClick={()=>{setTab('origin');setMemberOffset(0);}}>
            <Info size={16} aria-hidden="true"/><span>{moteText('来源与处理')}</span>
        </button>
    </header>
    {['pending', 'running'].includes(selected.indexing?.state ?? '') && <p role="status">{moteText('资料已发布，检索索引正在处理中。')}</p>}
    {selected.indexing?.state === 'failed' && <p role="status">{moteText('检索索引未完成，正文可正常查看。')}{!agent && !historical && current.error === undefined && current.data?.ref === material.ref && <button className="button" disabled={indexBusy} onClick={() => void retryIndex()}>{moteText('仅重试检索索引')}</button>}</p>}
    {indexError && <p role="alert">{indexError}</p>}
    {historical && <p role="status">{moteText('这是历史版本，当前资料已更新。')} <button className="button" onClick={() => onOpen(current.data!.ref)}>{moteText('查看当前版本')}</button></p>}
    {rebuilding ? <p role="status">{moteText('来源已更正，正在重新整理资料。完成后可继续查看。')} <button onClick={retry}>{moteText('刷新')}</button></p> : read.error !== undefined && <p role="alert">{errorMessage(read.error)} <button onClick={retry}>{moteText('重试')}</button></p>}
    {current.error !== undefined && <p role="alert">{errorMessage(current.error)} <button onClick={retry}>{moteText('重试')}</button></p>}
    {!rebuilding&&codingContext&&<section className="reader-source-details" aria-label={moteText('主会话')}>
        <button className="text-button" type="button" onClick={()=>onOpen(codingContext.ref)}>{moteText('主会话')} · {codingContext.title}</button>
        {codingContext.requests.length>0&&<details><summary>{moteText('主会话的用户原话')}</summary>
            {codingContext.requests.map(request=><div key={request.eventId}><button className="text-button" type="button" onClick={()=>onOpen(formatEvidenceRef('capture',request.id))}>{moteText('用户原文')}{request.recordedAt?' · '+dateTime(request.recordedAt):''}</button><blockquote>{request.quote}</blockquote></div>)}
        </details>}
    </section>}
    {!rebuilding && read.error === undefined && current.error === undefined && (usesSourceView || readReady) && <FeatureView catalog={catalog} api={api} onOpen={onOpen} value={{ ...selected, representation: agent ? 'markdown' : 'owner-material', text: read.data?.text ?? '' }} fallback={!readReady ? <Loading/> : ownerNote?<NoteMaterialBody key={noteReaderKey(api,material.ref)} api={api} page={read.data!} onOpen={onOpen} onOpenSavedOrigin={openSavedOrigin} onSavedOriginSettled={onSavedOriginSettled} offset={offset} onOffset={setOffset}/>:<><AnswerMarkdown onOpen={onOpen} answer={{ answer: read.data!.text, runId: selected.ref, trace: [], citations: [] }}/><p className="fine-print">{moteText('从第 {0} 个字符开始', offset + 1)} · {read.data!.textRange.total}</p><div className="processing-actions">{offset > 0 && <button className="button" onClick={() => setOffset(0)}>{moteText('返回第一页')}</button>}{read.data!.textRange.nextOffset !== null && <button className="button" onClick={() => setOffset(read.data!.textRange.nextOffset!)}>{moteText('继续展开')}</button>}</div></>}/>}
    {!agent && <FeatureActions position="detail" catalog={catalog} api={api} onOpen={onOpen} value={{ ...selected, representation: 'owner-material', text: read.data?.text ?? '' }}/>}
    <ReaderDetails open={tab === 'origin'} opener={detailsButton} onClose={()=>setTab('body')}>
    <div className="reader-source-details"><div className="source-material-tools-target" ref={setSourceTools}/>    {memorySource?.status === 'ready' && <a className="button" href={memoryMaterialRoute(selected.ref)}>{moteText('仅从这份正式资料提取记忆')}</a>}
    {memorySource && memorySource.status !== 'ready' && <p role="status">{moteText('此资料无法单独提取记忆。查看处理状态。')}</p>}
<AttributionSummary context={selected.attributionContext}/>{!agent && !historical && current.error === undefined && current.data?.ref === material.ref && <><FeaturePanels api={api} onOpen={onOpen} value={{ kind: 'mote.material.context', schemaVersion: 1, representation: 'source-context', ref: selected.ref, revision: selected.revision, title: selected.title, text: '' }}/><AttributionEditor key={selected.ref} api={api} path={`/api/materials/${encodeURIComponent(selected.id)}/context`} revision={selected.revision} value={selected.attributionContext?.correction?.ownerRelation} onSaved={result => onOpen(result.ref)}/></>}{!agent&&<div className="source-toolbar"><a className="button subtle" href={'#/connections?sourceId='+encodeURIComponent(selected.origin.sourceId)}>{moteText('管理来源')}</a><a className="button subtle" href={'#/activity?materialId='+encodeURIComponent(selected.id)}>{moteText('相关活动')}</a></div>}<dl className="discovery-material-facts"><dt>{moteText('来源')}</dt><dd>{sourceDisplay(selected.origin.sourceId, sourceNames.data?.items?.find(source => source.id === selected.origin.sourceId)?.name)}</dd><dt>{moteText('原始记录')}</dt><dd>{materialState(selected.retention.original)}</dd><dt>{moteText('覆盖状态')}</dt><dd>{materialState(selected.coverage.state)}</dd></dl>{selected.coverage.state !== 'complete' && <p role="status">{moteText("资料不完整。仅以可读取的正文为依据。")}</p>}<details><summary>{moteText("技术标识与状态原因")}</summary><div className="discovery-technical-id"><p>{moteText("来源 ID：")}{selected.origin.sourceId}</p><p>{moteText("类型：")}{selected.kind} · {selected.coverage.state} · {selected.retention.original}</p><p>{moteText("覆盖原因：")}{selected.coverage.reason ?? '—'}</p></div></details><h3>{moteText('已记录的处理产物')}</h3>{selected.artifacts?.map(a => <div key={a.key}><p>{artifactDisplay(a.key)} · {materialState(a.state)}</p><details><summary>{moteText("查看产物标识与状态原因")}</summary><code className="discovery-technical-id">{a.key} · {a.state} · {a.reason ?? '—'}</code></details></div>)}{!agent && <><h3>{moteText('来源与定位')}</h3>{members.error !== undefined && <p role="alert">{errorMessage(members.error)}</p>}{members.data?.items.map(m => <p key={m.id}>{m.kind==='capture'&&<button className="text-button" onClick={()=>onOpen(m.ref)}>{moteText('查看原始记录')}</button>}<code>{m.kind} · {m.ref}</code></p>)}{members.data?.nextOffset != null && <button className="button" onClick={() => setMemberOffset(members.data!.nextOffset!)}>{moteText('下一页')}</button>}</>}</div></ReaderDetails>
  </article></SourceMaterialToolsContext.Provider>;
}
export function Materials({ api, onOpen, kind, sourceId, agent = false, scope = {} }: {
    api: Api;
    onOpen: (ref: string) => void;
    kind?: string;
    sourceId?: string;
    agent?: boolean;
    scope?: Scope;
}) {
    const [cursor, setCursor] = useState<string>(), [selected, setSelected] = useState<Material>();
    const query = new URLSearchParams({ limit: '12', ...(cursor ? { cursor } : {}), ...(kind ? { kind } : {}), ...(sourceId ? { sourceId } : {}), ...scope });
    const page = useResource<{
        items: Material[];
        nextCursor: string | null;
    }>(api, (agent ? '/api/agent-view/materials' : '/api/materials') + '?' + query);
    return <section className="materials-browser"><div className="page-heading"><h1>{moteText('正式资料')}</h1><p>{moteText('查看资料库中的正文、版本、来源和处理产物。')}</p></div><button className="button" onClick={() => { setSelected(undefined); page.refresh(); }}>{moteText('刷新')}</button>{page.error !== undefined && <p role="alert">{errorMessage(page.error)}</p>}{page.loading && !page.data && <Loading/>}
    {page.data && <><div className="feature-cards">{page.data.items.map(m => <button className="panel source-item" key={m.ref} onClick={() => setSelected(m)}><strong>{m.title}</strong><p>{materialKind(m.kind)} · {materialState(m.coverage.state)} · {m.textLength}{' '}{moteText("字符")}</p></button>)}</div>{!page.data.items.length && <p>{moteText('当前范围内暂无已发布资料。')}</p>}<div className="processing-actions">{cursor && <button className="button" onClick={() => { setCursor(undefined); setSelected(undefined); }}>{moteText('返回第一页')}</button>}{page.data.nextCursor && <button className="button" onClick={() => { setCursor(page.data!.nextCursor!); setSelected(undefined); }}>{moteText('下一页')}</button>}</div></>}
    {selected && page.error === undefined && <MaterialDetail key={selected.ref} api={api} material={selected} onOpen={onOpen} agent={agent} scope={scope}/>}
  </section>;
}
