import {createContext,useContext,useEffect,useState} from 'react';
import {createPortal} from 'react-dom';
import {moteText} from '@mote/shared/i18n';
import {collectedMaterialVersions,sourceItemKinds} from '@mote/shared';
import {ApiError,errorMessage,dateTime} from '../api';
import {recordingClock,recordingSpeaker} from '../recording-presentation';
import {useResource} from '../useResource';
import type {ViewEntry,ViewProps} from './types';
import { Loading } from '../Loading';
type Position={block:number;offset:number};
type Item={locator?:{roleBasis?:string;observedRole?:string};blockId:string;type:'text'|'source'|'asset'|'raw';text:string;offset:number;total:number;continued:boolean;speaker?:string;confirmedName?:string;speakerSource?:'confirmed'|'provider'|'diarized';speakerUncertain?:boolean;capturedAt?:string;recordedAt?:string;occurredAt?:string;appName?:string;sourceRef?:string;sourceType?:string;referenceOnly?:boolean;startMs?:number;endMs?:number;mimeType?:string};
type Page={material?:{coverage:{state:string}};items:Item[];next:Position|null};
const diarizedSpeaker=/^SPEAKER_(?:\d+|UNKNOWN)$/;
function formatSpeakerMeta(item:Item):string{
  if(item.locator?.roleBasis==='unverified_page_label'){
    if(item.locator.observedRole==='assistant')return moteText('页面标注为助手，身份未经核实');
    if(item.locator.observedRole==='user')return moteText('页面标注为用户，身份未经核实');
  }
  if(item.confirmedName)return moteText('已确认说话人：{0}',item.confirmedName);
  if(!item.speaker)return '';
  if(item.speakerSource==='diarized'||(!item.speakerSource&&diarizedSpeaker.test(item.speaker))){
    return item.speaker==='SPEAKER_UNKNOWN'?moteText('未标记说话人'):recordingSpeaker(item.speaker,true);
  }
  return moteText('{0}（来源标注）',item.speaker);
}
function formatTimeMeta(item:Item):string{
  if(item.startMs===undefined)return '';
  if(item.endMs!==undefined&&item.endMs>item.startMs)return `${recordingClock(item.startMs)}–${recordingClock(item.endMs)}`;
  if(item.startMs===0&&item.endMs===0)return '';
  return recordingClock(item.startMs);
}
export const SourceMaterialToolsContext=createContext<{target:HTMLElement|null;onRawChange?:(raw:boolean)=>void}|undefined>(undefined);
export function SourceMaterialView({api,value,fallback,onOpen}:ViewProps){
  const tools=useContext(SourceMaterialToolsContext);
  const [position,setPosition]=useState<Position>({block:0,offset:0}),[history,setHistory]=useState<Position[]>([]),[raw,setRaw]=useState(false);
  const [needsPoll,setNeedsPoll]=useState(false);
  const match=/^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})$/.exec(value.ref);
  const page=useResource<Page>(api,match&&!raw?`/api/materials/${match[1]}/source-view?`+new URLSearchParams({revision:match[2],block:String(position.block),offset:String(position.offset),length:'4000'}):null,needsPoll?5000:undefined);
  const pending=page.error instanceof ApiError&&page.error.status===409&&page.error.code==='conflict';
  useEffect(()=>{
    const state=page.data?.material?.coverage?.state;
    setNeedsPoll(Boolean(pending||state==='pending'||state==='partial'));
  },[pending,page.data]);
  useEffect(()=>{
    tools?.onRawChange?.(raw);
    return ()=>{tools?.onRawChange?.(false);};
  },[tools,raw]);
  const go=(next:Position)=>{setHistory(old=>[...old,position]);setPosition(next);};
  if(!match)return <>{fallback}</>;
  const structureControl=<button className="button subtle" aria-expanded={raw} onClick={()=>setRaw(!raw)}>{raw?moteText('返回阅读视图'):moteText('查看原始结构')}</button>;
  return <div className="source-material-view">{tools?tools.target&&createPortal(structureControl,tools.target):structureControl}
    {raw?fallback:<>
      {page.error!==undefined&&<p role={pending?'status':'alert'}>{pending?moteText('来源已更正，正在重新整理资料。完成后可继续查看。'):errorMessage(page.error)} <button className="button" onClick={page.refresh}>{moteText('重试')}</button></p>}
      {page.loading&&!page.data&&<Loading/>}
      {page.error===undefined&&page.data&&<>
        {page.data.material?.coverage.state==='pending'&&<p role="status">{moteText('资料仍在整理，先展示当前可读的内容。')}</p>}
        {page.data.material?.coverage.state==='partial'&&<p role="status">{moteText('资料尚不完整，可在“来源与处理”中查看缺失情况。')}</p>}
        <div className="source-material-blocks">{page.data.items.map(item=><section className="source-item" key={item.blockId+':'+item.offset}>
        {item.referenceOnly&&<p>{moteText('此来源仅保留引用与元数据，未导入正文。')}</p>}
        {item.type==='source'&&<div className="fine-print">{item.appName&&<p>{item.appName}</p>}{item.recordedAt&&<p>{moteText('记录时间：{0}',dateTime(item.recordedAt))}</p>}{item.occurredAt&&<p>{moteText('发生时间：{0}',dateTime(item.occurredAt))}</p>}{item.capturedAt&&<p>{moteText('采集于')} {dateTime(item.capturedAt)}</p>}</div>}
        {item.sourceRef&&<button className="text-button" onClick={()=>onOpen(item.sourceRef!)}>{item.sourceType==='file'?moteText('查看文件详情'):item.sourceType==='screen'?moteText('查看原图'):moteText('查看原始记录')}</button>}
        {item.type==='asset'?<p>{moteText('归档附件')} · {item.mimeType}</p>:<>
          {(()=>{const meta=[formatSpeakerMeta(item),formatTimeMeta(item)].filter(Boolean).join(' · ');return meta?<p className="source-material-speaker">{meta}</p>:null;})()}
          {item.offset>0&&<p className="fine-print">{moteText('接上一页')}</p>}
          {item.text&&<p className={item.type==='raw'?'file-text feature-json':'file-text'}>{item.text}</p>}
          {item.continued&&<p className="fine-print">{moteText('本片段未完，下一页继续。')}</p>}
        </>}
      </section>)}</div><div className="processing-actions">{!!history.length&&<button className="button" onClick={()=>{setPosition(history.at(-1)!);setHistory(old=>old.slice(0,-1));}}>{moteText('上一页')}</button>}{(position.block>0||position.offset>0)&&<button className="button" onClick={()=>{setPosition({block:0,offset:0});setHistory([]);}}>{moteText('返回第一页')}</button>}{page.data.next&&<button className="button" onClick={()=>go(page.data!.next!)}>{moteText('继续展开')}</button>}</div></>}
    </>}
  </div>;
}
export const sourceMaterialViews:ViewEntry[]=[
  ...sourceItemKinds.flatMap(kind=>[1,2].map(version=>['mote.'+kind,version] as const)),
  ...Object.entries(collectedMaterialVersions),
].map(([kind,schemaVersion])=>({id:'source-item.'+kind.slice(5)+(schemaVersion===1?'':'.v2'),kind,schemaVersion,representation:'owner-material',render:props=><SourceMaterialView key={props.value.ref} {...props}/>}));
