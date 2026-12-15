import {invalidateConfiguration} from './configuration-cache';
import {useResource} from './useResource';
import {ApiError} from './api';
import {useEffect,useRef,useState} from 'react';
import {moteText} from '@mote/shared/i18n';
import {type Api,errorMessage} from './api';
import {useUnsavedChanges} from './unsaved';
import { LoadingText } from './Loading';
type Values={interactiveConcurrency:number;llmConcurrency:number;memoryConcurrency:number}|{enabled:boolean;debug:boolean;traceEnabled:boolean;level:string};
type SettingsView=Values&{revision:number};
export function runtimeSettingsDraft(value:Values):Values{
  if('llmConcurrency' in value){const {interactiveConcurrency,llmConcurrency,memoryConcurrency}=value;return {interactiveConcurrency,llmConcurrency,memoryConcurrency};}
  const {enabled,debug,traceEnabled,level}=value;return {enabled,debug,traceEnabled,level};
}
export function RuntimeSettings({api,kind,onApplied}:{api:Api;kind:'execution'|'diagnostics';onApplied?:()=>void}){
  const activeApi=useRef(api);activeApi.current=api;
  const [draft,setDraft]=useState<Values>(),[saved,setSaved]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[dirty,setDirty]=useState(false),[baseline,setBaseline]=useState<Values>(),[revision,setRevision]=useState<number>();
  useUnsavedChanges(dirty);
  const path='/api/'+kind+'-settings';
  const read=useResource<SettingsView>(api,path);
  useEffect(()=>{setDraft(undefined);setBaseline(undefined);setRevision(undefined);setDirty(false);setSaved('');setError('');},[api,path]);
  useEffect(()=>{if(read.data&&!dirty){const value=runtimeSettingsDraft(read.data);setDraft(value);setBaseline(value);setRevision(read.data.revision);}if(read.error instanceof ApiError&&[401,403,404,410].includes(read.error.status)){setDraft(undefined);setBaseline(undefined);setRevision(undefined);setDirty(false);}},[api,path,read.data,read.error]);
  const change=(key:string,value:unknown)=>{if(!draft)return;const next={...draft,[key]:value} as Values;setDraft(next);setDirty(JSON.stringify(runtimeSettingsDraft(next))!==JSON.stringify(baseline));setSaved('');};
  const changeLogLevel=(level:string)=>{if(!draft||'llmConcurrency' in draft)return;const next={...draft,level,debug:false};setDraft(next);setDirty(JSON.stringify(next)!==JSON.stringify(baseline));setSaved('');};
  async function save(){setBusy(true);setError('');try{const value=await api.request<SettingsView>(path,{method:'PUT',body:JSON.stringify({...draft,revision})});if(activeApi.current!==api)return;setDraft(runtimeSettingsDraft(value));setBaseline(runtimeSettingsDraft(value));setRevision(value.revision);setDirty(false);setSaved(moteText('已保存，立即生效。'));invalidateConfiguration(api);onApplied?.();}catch(e){if(activeApi.current!==api)return;setError(errorMessage(e));}finally{if(activeApi.current===api)setBusy(false);}}
  return <section className="panel runtime-settings"><div className="section-heading"><div><h2>{kind==='execution'?moteText('任务执行与并发'):moteText('诊断偏好')}</h2><p>{moteText('保存后立即生效，重启后保留。')}</p></div></div>{draft&&<form onSubmit={e=>{e.preventDefault();void save();}}><fieldset disabled={busy}>
    {'llmConcurrency' in draft?<><div className="preference-grid">{([['interactiveConcurrency','交互问答并发',8],['llmConcurrency','后台模型与工具执行并发（Harness）',64],['memoryConcurrency','记忆批次并发',64]] as const).map(([key,label,max])=><label key={key}>{moteText(label)}<input type="number" min={1} max={max} step={1} required value={draft[key]} onChange={e=>change(key,e.target.valueAsNumber)}/></label>)}</div><p className="fine-print">{moteText('超出名额时排队。降低上限不打断在途任务。LLM 名额含一次运行和工具循环，Codex 内部请求不单独计量。')}</p></>:<><label className="preference-toggle"><span>{moteText('记录运行诊断')}</span><input type="checkbox" checked={draft.enabled} onChange={e=>change('enabled',e.target.checked)}/></label><label>{moteText('日志详细程度')}<select value={draft.level==='silent'?'silent':draft.debug?'debug':draft.level} onChange={e=>changeLogLevel(e.target.value)}>{['silent','error','warn','info','debug'].map(level=><option key={level}>{level}</option>)}</select></label>{baseline&&'level' in baseline&&<p className="fine-print">{moteText('实际诊断日志级别')}: {!baseline.enabled?moteText('已关闭'):baseline.level==='silent'?'silent':baseline.debug?'debug':baseline.level}</p>}<label className="preference-toggle"><span>{moteText('记录详细 Agent 过程')}</span><input type="checkbox" checked={draft.traceEnabled} onChange={e=>change('traceEnabled',e.target.checked)}/></label><p className="fine-print">{moteText('详细过程单独保存，可能含个人内容。开启后最多记录 24 小时。关闭即停止新增，已有内容按保留规则清理。')}</p></>}
    {'llmConcurrency' in draft&&<p className="fine-print">{moteText('工作名额：后台 {0}（配置 {1}），交互 {2}，合计 {3}。队列独立。',Math.min(draft.llmConcurrency,32),draft.llmConcurrency,draft.interactiveConcurrency,Math.min(draft.llmConcurrency,32)+draft.interactiveConcurrency)}</p>}
    <button className="button primary" disabled={!dirty||busy}>{busy?moteText('保存中…'):moteText('保存并应用')}</button>{error&&<button className="button subtle" type="button" onClick={()=>{setDirty(false);setError('');read.refresh();}}>{moteText('重新读取并还原草稿')}</button>}</fieldset></form>}{saved&&<p role="status">{saved}</p>}{Boolean(error||read.error)&&<p className="notice error" role="alert">{error||errorMessage(read.error)}</p>}</section>;
}

export function ExecutionQueueOverview({api}:{api:Api}){
 const {data,error}=useResource<{queues:{llm:{active:number;waiting:number;limit:number;activeBackground?:number;waitingBackground?:number;activeInteractive?:number;waitingInteractive?:number;interactiveLimit?:number};delegated?:Record<string,{running:number;waiting:number;limit:number}>}}>(api,'/api/execution-settings',5000),queues=data?.queues;
 return <section className="execution-queue-overview" aria-label={moteText('执行队列')}><details className="execution-queue-details"><summary><strong>{moteText('执行队列')}</strong><span>{error!==undefined?moteText('暂不可用'):queues?moteText('后台 Harness：执行中 {0} / {1}，排队 {2}',queues.llm.activeBackground??queues.llm.active,queues.llm.limit,queues.llm.waitingBackground??queues.llm.waiting):<LoadingText/>}</span></summary>{queues&&error===undefined&&<p>{moteText('后台 Harness：执行中 {0} / {1}，排队 {2}',queues.llm.activeBackground??queues.llm.active,queues.llm.limit,queues.llm.waitingBackground??queues.llm.waiting)}{queues.llm.interactiveLimit!==undefined&&<><br/>{moteText('交互 Harness：执行中 {0} / {1}，排队 {2}',queues.llm.activeInteractive??0,queues.llm.interactiveLimit,queues.llm.waitingInteractive??0)}</>}{Object.entries(queues.delegated??{}).map(([lane,value])=><span key={lane}><br/>{moteText(lane==='interactive'?'交互工作步骤：执行中 {0} / {1}，等待 {2}':'后台工作步骤：执行中 {0} / {1}，等待 {2}',value.running,value.limit,value.waiting)}</span>)}</p>}</details>{error!==undefined&&<p role="alert">{errorMessage(error)}</p>}</section>;
}
