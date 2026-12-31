import {recordingSpeaker} from './recording-presentation';
import {isBrowserEvidenceUrl} from '@mote/shared';
import {useMediaEvidenceText} from './media-evidence-presentation';
import {originalReferenceRoute,rememberOriginalReturn} from './ask-original-reference';
import {confirmNavigation} from './unsaved';
import {ActionResults} from './plugins/work/ActionResults';
import {NoteOrigin,NoteAttachments} from './NoteOrigin';
import {conversationTurnRoute} from './plugins/ask/conversation-origin';
import {StructuredObservation} from './StructuredObservation';
import {ImageProgress} from './ImageProgress';
import {Loading,MoteMark} from './Loading';
import {fetchCachedThumbnail} from './media-cache';
import {useViewActive} from './view-activity';
import {recordDescriptions} from './note-material-render';
import {ItemAnnotationEditor} from './AttributionContext';
import {formatEvidenceRef,moteConversationSourceId,parseDeepLinkHash} from '@mote/shared';
import {memorySourceRoute} from './memory-source-route';
import {evidenceLocation,readEvidenceLocation} from './plugins/reader/evidence-route';
import { decodeSourceText,captureOcrState,parseEvidenceRef,systemEventText,type CapturePreview } from '@mote/shared';
import { moteText } from '@mote/shared/i18n';
import {
ArrowLeft,
ArrowRight,
ArrowUp,
ChevronDown,
Ellipsis,
FileText,
HardDrive,
Headphones,
Info,
Layers3,
Monitor,
ShieldCheck,
Smartphone,
Trash2,
WifiOff,
X
} from "lucide-react";
import React,{
useEffect,
useId,
useRef,
useState
} from "react";
import { AnswerMarkdown } from "./plugins/ask/AnswerMarkdown";
import { cleanCitationExcerpt, formatCitationTitle, groupCitationSources } from "./plugins/ask/citation-display";
import { EvidenceState,EvidenceProcessingHelp } from './EvidenceState';
import { ReferenceDetail } from './plugins/reader';
import { TurnUsage } from './plugins/maintenance/Usage';
import {
ApiError,
createApi,
dateTime,
deviceLabels,
deviceState,
duration,
errorMessage,
type Answer,
type Api,
type Capture,
type Connection,
type Device
} from "./api";
import { evidencePresentation,ocrPresentation } from './capture-presentation';
import { containDialogFocus } from './dialog-focus';
import { ReaderDetails } from './ReaderDetails';
import { type Page } from './navigation';
import { resources } from './resource-cache';
import { readSessionLifetime,type SessionLifetime } from "./session";
import { useOperationUpdates } from './useOperationUpdates';
import { useResource } from './useResource';

import { MediaSnapshot } from './plugins/library/Media';
import { activityExplanation,Metadata,sourceLabels } from './Metadata';
import { mediaCardText,mediaExplanation,mediaStatus } from './media-presentation';

import { FileDetail } from './plugins/intake';
import { SourceDocumentDetails } from './plugins/reader';


import { Empty, ErrorNotice, LoginDialog, Spinner } from './shell-primitives';
export { Empty, ErrorNotice, LoginDialog, Spinner } from './shell-primitives';

export function DeviceIcon({
  platform,
  size = 20,
}: {
  platform: string;
  size?: number;
}) {
  return platform === "android" ? (
    <Smartphone size={size} />
  ) : platform === "import" ? (
    <HardDrive size={size} />
  ) : (
    <Monitor size={size} />
  );
}

export function StateBadge({ device }: { device: Device }) {
  const state = deviceState(device);
  return (
    <span
      className={`badge ${state === "capturing" ? "green" : state === "error" || state === "permission_required" ? "amber" : "muted"}`}
    >
      <span className="dot" />
      {deviceLabels[state] || state}
    </span>
  );
}

export function CentralStatusPill({
  connection,
  verified,
  onClick,
}: {
  connection: Connection | null;
  verified: boolean;
  onClick: () => void;
}) {
  const state = !connection ? "signed-out" : verified ? "online" : "checking";
  const label = !connection
    ? moteText("连接中央")
    : verified
      ? moteText("中央 · 已连接")
      : moteText("中央 · 正在验证");
  return (
    <button
      className={`connection-pill ${state}`}
      type="button"
      onClick={onClick}
      aria-label={verified ? moteText("已连接中央，打开连接详情") : label}
    >
      <span className="connection-pill-dot" aria-hidden="true" />
      <span>{label}</span>
      {connection ? <ChevronDown size={14} aria-hidden="true" /> : <ArrowRight size={14} aria-hidden="true" />}
    </button>
  );
}

type AuthImagePreview = Pick<CapturePreview,'id'|'capturedAt'|'appName'|'hasImage'> & Partial<Pick<CapturePreview,'source'|'textPreview'|'media'>>;

export function AuthImage({
  api,
  capture,
  className = "",
  full = false,
}: {
  api: Api;
  capture: Capture | AuthImagePreview;
  className?: string;
  full?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const viewActive = useViewActive();
  const [inView, setInView] = useState(() => full || typeof IntersectionObserver === 'undefined');
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  const hasImage = 'hasImage' in capture ? capture.hasImage : Boolean(capture.blobHash);
  const text = 'hasImage' in capture ? capture.textPreview ?? '' : capture.ocrText;
  const media = 'hasImage' in capture ? capture.media : capture.metadata?.media;
  useEffect(() => {
    if (full) {
      setInView(true);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(entries.some((entry) => entry.isIntersecting));
      },
      { rootMargin: "120px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [full]);
  const shouldLoad = viewActive && (full || inView) && hasImage;
  useEffect(() => {
    if (!shouldLoad) {
      setSrc("");
      return;
    }
    const controller = new AbortController();
    let url = "";
    let mounted = true;
    setError("");
    setSrc("");
    const path = `/api/capture-browser/${encodeURIComponent(capture.id)}/image${full ? '' : '?thumbnail=1'}`;
    const loadBlob = full
      ? api.raw(path, { signal: controller.signal }).then((response) => response.blob())
      : fetchCachedThumbnail(api, path, controller.signal);
    void loadBlob
      .then((blob) => {
        if (!mounted || controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch((e) => {
        if (!controller.signal.aborted && mounted) setError(errorMessage(e));
      });
    return () => {
      mounted = false;
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, capture.id, shouldLoad, full]);
  return (
    <div
      ref={ref}
      className={`capture-image ${className} ${!hasImage ? "text-image" : ""} ${capture.source==='media'?'media-image':''}`}
    >
      {!hasImage ? (
        <>
          {capture.source==='media'?<Headphones size={28}/>:<FileText size={23} />}
          <p>{capture.source==='media'?mediaCardText(media,'privacy' in capture?capture.privacy.collection:undefined):capture.source === 'activity' ? moteText("应用活动 · 应用与时长记录") : text.slice(0, 170) || moteText("来源元数据")}</p>
        </>
      ) : src ? (
        <img
          src={src}
          decoding="async"
          alt={`${capture.appName} · ${dateTime(capture.capturedAt)}`}
        />
      ) : error ? (
        <div className="image-failure">
          <WifiOff size={19} />
          <span>{moteText("影像暂不可用")}</span>
        </div>
      ) : (
        <span className="image-skeleton" aria-hidden="true" />
      )}
    </div>
  );
}

export function CaptureCard({
  compact = false,
  capture,
  api,
  onOpen,
}: {
  compact?: boolean;
  capture: Capture | CapturePreview;
  api: Api;
  onOpen: (id: string) => void;
}) {
  const text = 'textPreview' in capture ? capture.textPreview : capture.ocrText;
  const metadata='metadata' in capture?capture.metadata:undefined;
  const origin=metadata?.noteOrigin;
  const sharedText=origin&&(origin.kind==='conversation'||origin.kind==='share')?(origin.text?.trim()||origin.url?.trim()):undefined;
  const shortShared=sharedText?Array.from(sharedText).slice(0,160).join('')+(Array.from(sharedText).length>160?'…':''):undefined;
  const notePreview=capture.source==='note'?(text?.trim()?text:shortShared?<><span className="capture-preview-origin">{moteText(origin!.kind==='conversation'?'对话摘录':'分享内容')}{' · '}</span>{shortShared}</>:metadata?.attachments?.length?<>{moteText('附件')}{' · '}{metadata.attachments.length}</>:undefined):undefined;

  const ocr = ocrPresentation('textPreview' in capture ? capture.ocr : captureOcrState(capture), text);
  const media = 'textPreview' in capture ? capture.media : capture.metadata?.media;
  return (
    <button className={compact ? "capture-card capture-card-compact" : "capture-card"} onClick={() => onOpen(formatEvidenceRef('capture',capture.id))} aria-label={moteText("查看 {0} · {1} 的记录", capture.appName || moteText("未识别应用"), dateTime(capture.capturedAt))}>
      {compact ? <FileText className="capture-record-icon" size={20} aria-hidden="true"/> : <AuthImage api={api} capture={capture} />}
      <div className="capture-card-body">
        <div className="capture-caption">
          <span className="app-avatar">
            {(capture.appName || "M").slice(0, 1)}
          </span>
          <strong>{capture.appName || moteText("未识别应用")}</strong>
          <time>
            {dateTime(capture.capturedAt, {
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            })}
          </time>
        </div>
        <p>
          {('stateSummary' in capture&&capture.stateSummary)?moteText("合并 {0} 次状态观察",capture.stateSummary.count):capture.source==='media'?moteText("媒体播放 · {0}", capture.durationMs>0?moteText("播放采样 {0}", duration(capture.durationMs)):moteText("状态观察 · 不累计时长")):capture.source === 'activity' ? moteText("应用活动 · 本次采样 {0}", duration(capture.durationMs)) : notePreview || ('summary' in capture && capture.summary) ||
            capture.windowTitle ||
            text ||
            (capture.source === 'screen' ? ocr.description : moteText("此记录没有正文"))}
        </p>
        {capture.source === 'screen' && <span className={`badge capture-ocr ${ocr.tone}`}>{ocr.label}</span>}
        {capture.source==='media'&&<span className={`badge capture-ocr ${mediaStatus(media).tone}`}>{mediaStatus(media).label}</span>}
        {capture.source!=='media'&&media&&<span className="badge capture-ocr muted"><Headphones size={12}/>{moteText("附带媒体状态")}</span>}
        <div className="capture-bottom">
          <span>
            <DeviceIcon platform={capture.platform} size={12} />
            {capture.deviceName}
          </span>
          {'sizeBytes' in capture && capture.sizeBytes !== undefined && <span>{(capture.sizeBytes/1024).toFixed(1)} KiB</span>}
          {'privacy' in capture && capture.privacy.redacted && (
            <span title={moteText("客户端报告已脱敏")}>
              <ShieldCheck size={12} /> {' '}{moteText("已脱敏")}</span>
          )}
        </div>
      </div>
    </button>
  );
}

/** The screenshot leads the reader whole. 查看原图 opens it for close reading, at fitted width or its own size. */
export function OriginalImage({api,capture}:{api:Api;capture:Capture}) {
  const [open,setOpen]=useState(false);
  const [nativeSize,setNativeSize]=useState(false);
  useEffect(()=>{setOpen(false);setNativeSize(false);},[capture.id]);
  return <div className={`original-image${open?' open':''}`}>
    {/* One image element in both states, so opening never loads it twice. A click on the image opens it too; the button is the keyboard path. */}
    <div className={`original-image-viewport${open&&nativeSize?' native-size':''}`} tabIndex={open?0:undefined} role={open?'region':undefined} aria-label={open?moteText('原图，可滚动查看'):undefined} onClick={open?undefined:()=>setOpen(true)}>
      <AuthImage api={api} capture={capture} full/>
    </div>
    <div className="original-image-controls">
      <button type="button" className="button" aria-expanded={open} onClick={()=>{setOpen(!open);setNativeSize(false);}}>{open?moteText('收起原图'):moteText('查看原图')}</button>
      {open&&<>
        <button type="button" className="button" aria-pressed={!nativeSize} onClick={()=>setNativeSize(false)}>{moteText('适应宽度')}</button>
        <button type="button" className="button" aria-pressed={nativeSize} onClick={()=>setNativeSize(true)}>{moteText('原始尺寸')}</button>
      </>}
    </div>
  </div>;
}

function EventReminder({api,capture}:{api:Api;capture:Capture}){
  const [state,setState]=useState<'ready'|'saving'|'saved'|'failed'>('ready');
  const pending=useRef(false),requestId=useRef<string|undefined>(undefined);
  const source=capture.provenance,event=source?.calendar;
  if(!source||!event||event.status==='cancelled'||event.allDay||Date.parse(event.start)<=Date.now()+15*60_000)return null;
  const save=async()=>{
    if(pending.current)return;
    pending.current=true;
    setState('saving');
    try{
      requestId.current??=crypto.randomUUID();
      const rule=await api.request<{delivery?:string;enabled:boolean;nextDue:string|null}>('/api/assistant/routines?delivery=reminder',{
        method:'POST',body:JSON.stringify({requestId:requestId.current,delivery:'reminder',expectedCaptureId:capture.id,
          goal:moteText('提前 15 分钟提醒我'),scope:{kind:'selection',sourceIds:[source.sourceId]},
          timeZone:event.timeZone||Intl.DateTimeFormat().resolvedOptions().timeZone,trigger:{kind:'before-event',leadMinutes:15},
          event:{sourceId:source.sourceId,externalId:source.externalId}}),
      });
      resources(api).invalidate(key=>key.startsWith('/api/assistant/routines'));
      if(rule.delivery!=='reminder'||!rule.enabled||!rule.nextDue)throw Error();
      setState('saved');
    }catch{pending.current=false;setState('failed');}
  };
  return <>
    <button type="button" role="menuitem" disabled={state==='saving'||state==='saved'} onClick={()=>void save()}>
      {state==='saved'?moteText('已设置提醒，可在目标中管理'):moteText('提前 15 分钟提醒我')}
    </button>
    {state==='failed'&&<p className="reader-menu-note" role="alert">{moteText('未能确认提醒，请在目标中核对日程。')}</p>}
  </>;
}

export function EvidenceDialog({
  id,
  api,
  onClose,
  onDeleted,
  onOpen,
  onOpenNested,
  embedded=false,
}: {
  embedded?:boolean;
  id: string;
  api: Api;
  onClose: () => void;
  onDeleted: () => void;
  onOpen: (id:string) => void;
  onOpenNested?: (id:string) => void;
}) {
  const location=readEvidenceLocation(id);
  const parsedRef=location&&parseEvidenceRef(location.ref),captureRef=parsedRef?.kind==='capture';
  const captureId=captureRef?parsedRef.id:undefined;
  const {data:capture,error:readError,loading:captureLoading}=useResource<Capture>(api,captureRef?`/api/capture-browser/${encodeURIComponent(captureId!)}`:null);
  useOperationUpdates(api);
  const readerAlive=useRef(true),readerPanel=useRef<HTMLElement>(null),citedPassage=useRef<HTMLElement>(null);
  useEffect(()=>{readerAlive.current=true;return()=>{readerAlive.current=false;};},[]);
  const readerVisit=useRef({api,id});
  if(readerVisit.current.api!==api||readerVisit.current.id!==id)readerVisit.current={api,id};
  // A saved note is a parent reader: keep its place while opening its exact
  // cited source. Ordinary reader-to-reader navigation continues to replace.
  type ReaderReturn={owner:Api;parent:string;child:string;scroll:number;pending:boolean;ready:boolean;fallbackApplied:boolean;previousOrigin?:object};
  const nestedReturns=useRef<ReaderReturn[]>([]),originInstances=useRef(new Map<string,object>()),originOwner=useRef(api);
  const restoreSavedParent=()=>{
    const panel=readerPanel.current,visit=[...nestedReturns.current].reverse().find(item=>item.pending&&item.owner===api&&item.parent===id);
    if(!panel||!visit||readerVisit.current.api!==visit.owner||readerVisit.current.id!==visit.parent)return;
    const target=[...panel.querySelectorAll<HTMLButtonElement>('.note-origin nav button')].find(item=>item.dataset.originCitation===parseEvidenceRef(visit.child)?.id)
      ??panel.querySelector<HTMLButtonElement>('.evidence-back');
    const scroll=panel.closest<HTMLElement>('.evidence-reader-backdrop');if(scroll)scroll.scrollTop=visit.scroll;
    target?.focus({preventScroll:true});visit.pending=false;
  };
  useEffect(()=>{
    nestedReturns.current=nestedReturns.current.filter(visit=>visit.owner===api);
    if(originOwner.current!==api){originOwner.current=api;originInstances.current.clear();}
    // Forward then Back is also a new visit to the child.
    for(const visit of nestedReturns.current)if(visit.child===id){visit.pending=true;visit.ready=false;visit.fallbackApplied=false;visit.previousOrigin=originInstances.current.get(visit.parent);}
  },[api,id]);
  useEffect(()=>{
    const origin=capture?.metadata?.noteOrigin;
    // The parent or its conversation may disappear while the child is open.
    // Once the parent read has settled without a ConversationOrigin, still
    // restore the scroll and put focus on its Back control.
    const visit=[...nestedReturns.current].reverse().find(item=>item.pending&&item.owner===api&&item.parent===id);
    const ready=!captureLoading&&(readError||capture&&(!origin||origin.kind!=='conversation'||!origin.conversationId||origin.messageIds?.length!==1||visit?.ready));
    if(ready)restoreSavedParent();
    else if(visit&&!visit.fallbackApplied){readerPanel.current?.querySelector<HTMLButtonElement>('.evidence-back')?.focus({preventScroll:true});visit.fallbackApplied=true;}
  },[api,id,capture,readError,captureLoading]);
  const originSettled=(instance:object)=>{
    originInstances.current.set(id,instance);
    const visit=[...nestedReturns.current].reverse().find(item=>item.pending&&item.owner===api&&item.parent===id);
    if(visit&&instance!==visit.previousOrigin){visit.ready=true;if(!captureLoading&&!readError)restoreSavedParent();}
  };
  const openSavedCitation=(ref:string)=>{
    if(!embedded&&onOpenNested&&ref!==id){
      const scroll=readerPanel.current?.closest<HTMLElement>('.evidence-reader-backdrop');
      nestedReturns.current=[...nestedReturns.current.filter(visit=>visit.owner!==api||visit.parent!==id||visit.child!==ref),{owner:api,parent:id,child:ref,scroll:scroll?.scrollTop??0,pending:true,ready:false,fallbackApplied:false,previousOrigin:originInstances.current.get(id)}].slice(-32);
      onOpenNested(ref);
    }else onOpen(ref);
  };
  const [mutationError,setError]=useState(''),[deletionDiagnostic,setDeletionDiagnostic]=useState('');
  const error=mutationError||(readError?errorMessage(readError):'');
  const [confirm, setConfirm] = useState(false),[readerTools,setReaderTools]=useState(false),[copied,setCopied]=useState(false),[detailsOpen,setDetailsOpen]=useState(false);
  const [hasWorkspaceChrome,setHasWorkspaceChrome]=useState(()=>!embedded&&typeof document!=='undefined'&&Boolean(document.querySelector('.app-shell > .sidebar, .app-shell > .main > .topbar')));
  const [fileDetailsTarget,setFileDetailsTarget]=useState<HTMLDivElement|null>(null);
  const [busy, setBusy] = useState(false);
  const menuId=useId(),more=useRef<HTMLDivElement>(null),moreButton=useRef<HTMLButtonElement>(null),cancelDelete=useRef<HTMLButtonElement>(null),detailsButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{setError('');setDeletionDiagnostic('');setBusy(false);setConfirm(false);setReaderTools(false);setCopied(false);setDetailsOpen(false);},[api,id]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || readerPanel.current?.closest("[inert]")) return;
      if (e.target instanceof HTMLInputElement && e.target.type === "search" && e.target.value && e.target.closest(".topbar")) return;
      if(detailsOpen)setDetailsOpen(false);else if(readerTools)setReaderTools(false);else if(confirm&&!busy)setConfirm(false);else onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose,readerTools,confirm,busy,detailsOpen]);
  // The ⋯ menu follows the shared more-menu pattern: first item focused, closed from outside.
  useEffect(()=>{
    if(!readerTools){setCopied(false);return;}
    more.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const closeOutside=(event:PointerEvent)=>{if(event.target instanceof Node&&!more.current?.contains(event.target))setReaderTools(false);};
    document.addEventListener('pointerdown',closeOutside);
    return()=>document.removeEventListener('pointerdown',closeOutside);
  },[readerTools]);
  useEffect(()=>{if(confirm)cancelDelete.current?.focus();},[confirm]);
  useEffect(() => {
    if(embedded){setHasWorkspaceChrome(false);return;}
    const panel=readerPanel.current;
    if(!panel)return;
    const chrome=Array.from(panel.ownerDocument.querySelectorAll<HTMLElement>('.app-shell > .sidebar, .app-shell > .main > .topbar'));
    setHasWorkspaceChrome(chrome.length>0);
    return containDialogFocus(panel,panel.ownerDocument.activeElement as HTMLElement|null,null,{allowOutside:chrome});
  }, [embedded]);
  async function remove() {
    if(busy||!capture?.deletion?.available)return;
    const visit=readerVisit.current;setBusy(true);setError('');setDeletionDiagnostic('');
    try {
      const result=await api.request<{deleted?:unknown}>(`/api/captures/${encodeURIComponent(captureId!)}`, {
        method: "DELETE",
      });
      if(!Number.isSafeInteger(result?.deleted)||Number(result.deleted)<=0)throw new Error('Deletion response did not confirm a positive deleted count');
      resources(api).invalidate(key=>/^\/api\/(capture-browser|captures|files|memories|source-items|sources|materials|library)([/?]|$)/.test(key));
      if(!readerAlive.current||readerVisit.current!==visit)return;
      onDeleted();
      onClose();
    } catch (e) {
      if(readerAlive.current&&readerVisit.current===visit){setError(moteText('删除待确认。刷新查看状态。'));setDeletionDiagnostic(errorMessage(e));}
    } finally {
      if(readerAlive.current&&readerVisit.current===visit)setBusy(false);
    }
  }
  async function copy(text:string) {
    try { await navigator.clipboard.writeText(text); setCopied(true); }
    catch {
      setReaderTools(false);
      const body=readerPanel.current?.querySelector('.evidence-text>pre'),selection=window.getSelection();
      if(body&&selection){const range=document.createRange();range.selectNodeContents(body);selection.removeAllRanges();selection.addRange(range);}
      setError(moteText("剪贴板不可用，已全选，按 ⌘/Ctrl+C 复制。"));
    }
  }
  const presentation = capture ? evidencePresentation(capture) : null;
  // Decode only the server-declared organizer format; user prose that resembles JSON stays literal.
  const sourceBody=capture?.evidencePresentation==='source-record-json-v1'?decodeSourceText(capture.evidencePresentation,capture.ocrText):undefined;
  const mediaBody=useMediaEvidenceText(api,capture);
  const readableText=mediaBody.body?.text??(sourceBody?.kind==='source'?sourceBody.text:capture?.ocrText);
  const originalTurn=capture?.source==='message'&&capture.provenance?.sourceId===moteConversationSourceId?
    parseDeepLinkHash(capture.provenance.uri):undefined;
  const bodyPassage=readableText&&readableText===capture?.ocrText?location?.passage:undefined;
  const passageStart=bodyPassage?.offset??0,passageEnd=passageStart+(bodyPassage?.length??0);
  const splitsPair=(at:number)=>at>0&&at<(readableText?.length??0)&&/[\uD800-\uDBFF]/.test(readableText![at-1])&&/[\uDC00-\uDFFF]/.test(readableText![at]);
  const highlighted=bodyPassage&&readableText&&passageEnd<=readableText.length&&!splitsPair(passageStart)&&!splitsPair(passageEnd)?
    <>{readableText.slice(0,passageStart)}<mark className="evidence-passage" ref={citedPassage}>{readableText.slice(passageStart,passageEnd)}</mark>{readableText.slice(passageEnd)}</>:undefined;
  useEffect(()=>{citedPassage.current?.scrollIntoView?.({block:'center'});},[id,readableText,capture?.id]);
  const projectedMedia=mediaBody.body!==undefined;
  const ocr = capture ? ocrPresentation(captureOcrState(capture), capture.ocrText, capture.metadata?.capture?.deduplication?.duplicate, capture.perceptionJobs) : null;
  const sourceLabel=capture?(sourceLabels[capture.source]||capture.source):'';
  const readerTitle=capture?(capture.windowTitle||(capture.source==='note'?capture.ocrText?.split('\n')[0]?.slice(0,100):capture.appName)||sourceLabel):moteText('上下文证据');
  const materialRef=capture?.revisionState==='current'&&capture.memoryMaterialRef;
  const currentMaterialRef=materialRef&&/^material:mat_[a-f0-9]{64}@[a-f0-9]{64}$/.test(materialRef)?materialRef:undefined;
  const sourceFact=capture?[capture.appName||sourceLabel,capture.deviceName].filter(Boolean).join(' · '):'';
  const descriptions=recordDescriptions(capture?.attributionContext);
  const browser=capture?.provenance?.providerMeta?.browser??capture?.browserOrigin?.evidence;
  const pageUrl=capture?.browserOrigin?.uri??capture?.provenance?.uri;
  return (
    <div
      className={embedded?"embedded-evidence":"modal-backdrop evidence-reader-backdrop"}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <section
        ref={readerPanel}
        className={embedded?"evidence-modal evidence-reader":"modal evidence-modal evidence-reader"}
        role={embedded?"region":"dialog"}
        aria-modal={embedded||hasWorkspaceChrome?undefined:true}
        aria-label={moteText("上下文证据详情")}
      >
        {embedded&&<button className="text-button evidence-back" onClick={onClose}><ArrowLeft size={16} aria-hidden="true"/>{moteText("返回")}</button>}
        <header className={captureRef?"evidence-heading":"evidence-heading bare"}>
          <div className="evidence-identity">{captureRef&&<>
            <h2>{readerTitle}</h2>
            {capture&&<p className="evidence-caption">
              {readerTitle!==sourceLabel&&<span>{sourceLabel} · </span>}
              <time dateTime={capture.capturedAt}>{dateTime(capture.capturedAt)}</time>
              {capture.deviceName&&<span> · {capture.deviceName}</span>}
            </p>}
          </>}</div>
          {capture&&<button ref={detailsButton} type="button" className="text-button reader-details-trigger"
            aria-haspopup="dialog" aria-expanded={detailsOpen} aria-label={moteText('来源与处理')} onClick={()=>setDetailsOpen(true)}>
            <Info size={16} aria-hidden="true"/><span>{moteText('来源与处理')}</span>
          </button>}
          {capture&&<div className="report-more reader-more" ref={more} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setReaderTools(false);}} onKeyDown={event=>{
            if(event.key==='Escape'&&readerTools){event.preventDefault();event.stopPropagation();setReaderTools(false);moreButton.current?.focus();return;}
            if(!readerTools||!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
            event.preventDefault();
            const items=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')),index=items.indexOf(document.activeElement as HTMLElement);
            items[event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();
          }}>
            <button ref={moreButton} type="button" className="icon-button reader-more-button" aria-haspopup="menu" aria-expanded={readerTools} aria-controls={menuId} onClick={()=>setReaderTools(open=>!open)}><Ellipsis size={18} aria-hidden="true"/><span className="visually-hidden">{moteText('更多')}</span></button>
            {readerTools&&<div id={menuId} className="report-more-menu reader-menu" role="menu" aria-label={moteText('资料操作')}>
              {capture.canSetEventReminder&&capture.revisionState==='current'&&<EventReminder key={capture.id} api={api} capture={capture}/>}
              <div className="evidence-source-actions" role="none">{currentMaterialRef?<button type="button" role="menuitem" onClick={()=>{setReaderTools(false);onOpen(currentMaterialRef);}}>{moteText('查看正式资料并提取记忆')}</button>:
                capture.requiresMaterialForMemory?<a role="menuitem" href="#/library?view=materials">{moteText('查看正式资料')}<small>{moteText('此来源的原始记录需通过正式资料提取记忆。')}</small></a>:
                capture.revisionState!=='historical'&&<a role="menuitem" href={memorySourceRoute(formatEvidenceRef('capture',capture.id))}>{moteText("仅从这条资料提取记忆")}</a>}</div>
              {readableText&&<button type="button" role="menuitem" onClick={()=>void copy(readableText)}>{copied?moteText('已复制'):moteText('复制')}</button>}
              <div className="reader-menu-separator" role="separator"/>
              {capture.deletion?.available?<button type="button" role="menuitem" className="danger-text" onClick={()=>{setReaderTools(false);setConfirm(true);}}><Trash2 size={15} aria-hidden="true"/>{moteText("删除这条记录")}</button>:<p className="reader-menu-note" role="none">{moteText('此引用不能直接删除原始记录。')}</p>}
            </div>}
          </div>}
          {!embedded&&<button className="icon-button evidence-back" onClick={onClose} aria-label={moteText("关闭证据详情")}><X size={20} /></button>}
        </header>

        {capture?.revisionState==='historical'&&<p role="status">{moteText('历史证据，仅用于核对当时的内容。')}</p>}
        {browser&&<p className="reader-status">
          Mote Browser · {browser.kind==='message'
            ? (browser.role==='user'?moteText('页面标注为用户，身份未经核实'):moteText('页面标注为助手，身份未经核实'))
            : moteText('前台阅读 {0} 秒',String(Math.round(browser.foregroundMs/1000)))}
          {pageUrl&&isBrowserEvidenceUrl(pageUrl)&&<> · <a href={pageUrl} target="_blank" rel="noopener noreferrer">{moteText('打开来源页面')}</a></>}
          {capture?.browserOrigin&&<> · <button type="button" className="text-button"
            onClick={()=>onOpen(formatEvidenceRef('capture',capture.browserOrigin!.originalId))}>{moteText('查看采集原件')}</button></>}
        </p>}
        {capture?.source==='screen'&&ocr?.tone==='amber'&&<p className="reader-status" role="status">{ocr.label}</p>}
        {capture?.indexingStatus==='failed'&&<p className="reader-status" role="status">{moteText('索引失败')}</p>}
        {error && <ErrorNotice text={error} />}
        {deletionDiagnostic&&<details className="deletion-diagnostic"><summary>{moteText('技术详情')}</summary><pre>{deletionDiagnostic}</pre></details>}
        {!captureRef&&<ReferenceDetail key={id} api={api} reference={id} onOpen={onOpen} onOpenSavedOrigin={openSavedCitation} onSavedOriginSettled={originSettled}/>}
        {captureRef && !capture && !error && <Loading/>}
        {capture && (
          <div className="evidence-body">
            <div className="evidence-main">
              {presentation?.nativeFile && <FileDetail api={api} id={presentation.nativeFile.captureId} startMs={presentation.nativeFile.startMs} historical={capture.revisionState==='historical'} onOpen={onOpen} detailsTarget={detailsOpen?fileDetailsTarget:null}/>}
              <div className={`evidence-grid ${!capture.blobHash ? 'note-evidence' : ''}`}>
                {capture.blobHash && <OriginalImage key={capture.id} api={api} capture={capture}/>}
                <div className="evidence-text">
                  <NoteOrigin api={api} capture={capture} onOpen={openSavedCitation} onSettled={originSettled}/>{!presentation?.nativeFile&&(!capture.metadata?.noteOrigin||capture.metadata.noteOrigin.kind==='manual'||Boolean(readableText))&&<><h3 className="evidence-body-heading">{capture.metadata?.noteOrigin?.kind!==undefined&&capture.metadata.noteOrigin.kind!=='manual'?moteText("我的补充"):presentation?.textLabel}</h3>
                  {!mediaBody.loading&&mediaBody.body&&(mediaBody.body.speaker!==undefined||mediaBody.body.speakerAttribution)&&<p className="field-note evidence-speaker">{mediaBody.body.speakerAttribution?moteText('已确认说话人：{0}',mediaBody.body.speakerAttribution.name):recordingSpeaker(mediaBody.body.speaker,false)}</p>}
                  {mediaBody.loading?<Loading/>:capture.metadata?.uiPage?.version === 3 ? <StructuredObservation page={capture.metadata.uiPage}/> : <pre>
                    {capture.source==='media'?mediaExplanation:capture.source === 'activity' ? activityExplanation : systemEventText(capture.metadata) || highlighted || readableText || (capture.provenance?.deleted ? moteText("来源已报告删除；本次只保留来源元数据。") : capture.provenance?.layer === 'reference' ? moteText("此来源仅保留引用与元数据，未导入正文。") : presentation?.nativeFile&&capture.provenance?.layer==='original'?moteText("原件单独保存；转写与摘要见上方。"):capture.blobHash ? moteText("暂无文字。") : moteText("此记录没有正文。"))}
                  </pre>}
                  {originalTurn?.kind==='conversation'&&<a className="text-button" href={conversationTurnRoute(originalTurn.id,capture.id)}>{moteText('查看原始对话与轮次')}</a>}
                  </>}
                  <ActionResults api={api} evidenceId={capture.id}/>
                  {(capture.source==='media'||capture.metadata?.media)&&<MediaSnapshot media={capture.metadata?.media} observedAt={capture.metadata?.observedAt??capture.capturedAt} screenLocked={capture.metadata?.state?.screenLocked} collection={capture.privacy.collection}/>}
                  <NoteAttachments api={api} capture={capture} onOpen={onOpen}/>
                </div>
              </div>
            </div>
            <ReaderDetails open={detailsOpen} opener={detailsButton} onClose={()=>setDetailsOpen(false)}>
            <div className="evidence-aside">
              <dl className="evidence-facts">
                <div><dt>{moteText("来源")}</dt><dd>{sourceFact}</dd></div>
                <div><dt>{moteText("状态")}</dt><dd><EvidenceState/>{capture.source === 'screen' && ocr && <div className="evidence-ocr-status" role="status"><span className={`badge ${ocr.tone}`}>{ocr.label}</span>{ocr.tone!=='green'&&<p>{ocr.description}</p>}</div>}</dd></div>
                {descriptions.length>0&&<div><dt>{moteText("资料说明")}</dt><dd>{descriptions.map(text=><p key={text} className="evidence-description">{text}</p>)}</dd></div>}
              </dl>
              {capture.revisionState!=='historical'&&detailsOpen&&<ItemAnnotationEditor key={capture.id} api={api} itemId={capture.id} context={capture.attributionContext} onSaved={()=>{resources(api).invalidate(key=>key.startsWith(`/api/capture-browser/${encodeURIComponent(capture.id)}`)||key.startsWith('/api/materials'));}}/>}
              {capture.blobHash&&capture.revisionState!=='historical'&&detailsOpen&&<ImageProgress api={api} id={capture.id}/>}
              {presentation?.nativeFile&&<div ref={setFileDetailsTarget}/>}
              <details className="reader-source-details"><summary>{moteText("技术详情")}</summary>{presentation?.nativeFile&&readableText&&<pre>{readableText}</pre>}<dl>
                <div>
                  <dt>{moteText("来源")}</dt>
                  <dd>
                    {sourceLabels[capture.source] || capture.source}
                  </dd>
                </div>
                {capture.source==='note'&&capture.windowTitle&&<div><dt>{moteText("窗口标题")}</dt><dd>{capture.windowTitle}</dd></div>}
                {capture.appId && <div><dt>{moteText("应用标识")}</dt><dd>{capture.appId}</dd></div>}
                {(capture.source === 'screen' || capture.source === 'activity') && <div><dt>{moteText("前台应用采样时长")}</dt><dd>{duration(capture.durationMs)}</dd></div>}
                {capture.source==='media'&&<div><dt>{moteText("媒体播放采样时长")}</dt><dd>{capture.durationMs>0?duration(capture.durationMs):moteText("状态观察，不累计时长")}</dd></div>}
                {capture.ocr?.updatedAt && <div><dt>{moteText("OCR 状态更新时间")}</dt><dd>{dateTime(capture.ocr.updatedAt)}</dd></div>}
                <div>
                  <dt>{moteText("索引状态")}</dt>
                  <dd>
                    {capture.source==='media'?moteText("媒体状态与上报内容可检索"):capture.source === 'activity' ? moteText("应用与时间可检索") : (
                      {
                        text_ready: moteText("文本可检索"),
                        pending: moteText("等待索引"),
                        indexed: moteText("已建立索引"),
                        failed: moteText("索引失败"),
                      } as Record<string, string>
                    )[capture.indexingStatus] || capture.indexingStatus}
                  </dd>
                </div>
                <div>
                  <dt>{moteText("隐私处理")}</dt>
                  <dd>
                    {capture.source==='media'?(capture.privacy.collection==='activity'?moteText("仅应用与播放状态，不采集标题等内容"):moteText("保留应用上报的媒体信息，不录制音频")):capture.source === 'activity' ? moteText("这条记录仅包含应用活动") : capture.privacy.redacted
                      ? moteText("客户端报告已脱敏")
                      : moteText("未标记脱敏")}
                  </dd>
                </div>
              </dl>
              <Metadata stateSeries={capture.stateSeries} metadata={capture.metadata} source={capture.provenance?.metadata} modifiedAt={capture.provenance?.modifiedAt}/>
              <SourceDocumentDetails api={api} document={capture.provenance?.document}/>
              {capture.privacy.reason && (
                <p className="field-note">{capture.privacy.reason}</p>
              )}
              {capture.blobHash ? <p className="field-note"><ShieldCheck size={14} aria-hidden="true"/>{moteText("影像通过鉴权后读取")}</p> : capture.source === "note" && <p className="field-note">{moteText("由你主动记录")}</p>}
              {projectedMedia&&<details className="evidence-canonical"><summary>{moteText('原始文本')}</summary><pre>{capture.ocrText}</pre></details>}
              <EvidenceProcessingHelp/>
              <code className="record-id">{capture.id}</code></details>
            </div>
            </ReaderDetails>
          </div>
        )}
        {capture&&(confirm&&capture.deletion?.available?<footer className="evidence-dock evidence-footer">
          <p>{capture.deletion?.kind==='file'?moteText('删除中央文件原件和解析正文；仍有效的记忆保留，原文将无法回看或引用。来源设备上的原文件保留。'):presentation?.deleteDescription}{moteText("此操作无法撤销。")}</p>
          <button ref={cancelDelete} className="button subtle" onClick={() => setConfirm(false)} disabled={busy}>{moteText("取消")}</button>
          <button className="button danger" onClick={() => void remove()} disabled={busy}>{busy ? <Spinner label={moteText("确认删除")} /> : moteText("确认删除")}</button>
        </footer>:capture.revisionState!=='historical'&&!presentation?.nativeFile&&<footer className="evidence-dock">
          <a className="evidence-ask capture-reader-ask" href={originalReferenceRoute('capture',capture.id)} onClick={event=>{if(!confirmNavigation()){event.preventDefault();return;}rememberOriginalReturn(api,'capture',capture.id);}}>{moteText('围绕这份资料提问')}</a>
        </footer>)}
      </section>
    </div>
  );
}

export function AnswerView({
  answer,
  onOpen,
  compact=false,
}: {
  answer: Answer;
  onOpen: (id: string) => void;
  compact?:boolean;
}) {
  const sourceGroups = answer.citations.length > 0
    ? groupCitationSources(answer.citations, moteText("上下文记录"))
    : [];
  return (
    <div className={"answer"+(compact?" answer-compact":"")}>
      {!compact&&<div className="answer-label">
        <MoteMark/>
        <strong>Mote</strong>
        <span>{moteText("根据你的上下文")}</span>
      </div>}
      <div className="markdown">
        <AnswerMarkdown answer={answer} onOpen={onOpen} numericCitations={compact}/>
      </div>
      {answer.citations.length > 0 && (
        <details className="citations" open={!compact || undefined}>
          <summary className="citations-summary">
            <span className="citations-summary-main">
              <span className="eyebrow">
                {compact
                  ? `${moteText("依据")} · ${answer.citations.length}`
                  : `${moteText("证据来源 ·")} ${answer.citations.length}`}
              </span>
              <span className="citations-source-groups">
                {sourceGroups.slice(0, 3).map((group) => (
                  <span key={group.label} className="citations-source-chip">
                    {group.label}
                    {group.count > 1 ? ` ×${group.count}` : ""}
                  </span>
                ))}
                {sourceGroups.length > 3 && (
                  <span className="citations-source-chip">+{sourceGroups.length - 3}</span>
                )}
              </span>
            </span>
            <ChevronDown size={14} className="citations-chevron" aria-hidden="true" />
          </summary>
          <div className="citation-grid">
            {answer.citations.map((cite, index) => (
              <button
                key={cite.id}
                onClick={() => onOpen(evidenceLocation(formatEvidenceRef('capture',cite.id),cite.passage))}
                className="citation"
              >
                <span className="citation-number">{index + 1}</span>
                <div>
                  <strong>{formatCitationTitle(cite.appName) || moteText("上下文记录")}</strong>
                  <p>{cleanCitationExcerpt(cite.excerpt, 96) || moteText("查看原始记录")}</p>
                  <time>{dateTime(cite.contentAt??cite.capturedAt)}</time>
                </div>
                <ArrowUp size={14} />
              </button>
            ))}
          </div>
        </details>
      )}
      {!compact&&<><TurnUsage usage={answer.usage}/>
      <details className="trace">
        <summary>
          <Layers3 size={14} />
          {moteText("查看检索过程")}{' '}<span>{answer.trace.length}{' '}{moteText("次工具调用")}</span>
        </summary>
        {answer.trace.map((step, index) => (
          <div key={index}>
            <span>{index + 1}</span>
            <code>{step.tool}</code>
            <p>{JSON.stringify(step.arguments)}</p>
            <small>{step.count}{' '}{moteText("项结果")}</small>
          </div>
        ))}
        <p className="run-id">{moteText("运行 ID ·")}{' '}{answer.runId}</p>
      </details></>}
    </div>
  );
}
