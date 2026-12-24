import {useEffect,useState} from 'react';
import {moteText} from '@mote/shared/i18n';
import {type Api,errorMessage,dateTime} from '../../api';
import {useResource} from '../../useResource';
import {toolLabel} from '../maintenance/usage-statistics-labels';
import {recordedContext,recordedReads,recordedResponse,recordedCitationIds,traceLabel,type TraceEvent,type InitialContext} from './agent-view-trace';
import { Loading } from '../../Loading';

type Scope={deviceId?:string;after?:string;before?:string};
type Preview={kind:string;context:InitialContext;system:string;tools:string[];toolDefinitions:unknown;modelCalls:number};
function ContextContents({context,preview=false}:{context:InitialContext;preview?:boolean}){
 const index=context.untrustedStandingMemoryIndex?.entries;
 const {after,before}=context.selectedTimeRange??{};
 const timeRange=after||before?[after??'…',before??'…'].join(' → '):context.selectedTimeRange?moteText('全部时间'):moteText('未记录');
 return <div className="agent-initial-content">
  <div className="agent-question-card"><span>{moteText('用户问题')}</span><p className="agent-body">{context.request||moteText('尚未输入问题')}</p></div>
  {!preview&&<h3>{moteText('这次实际交付的上下文')}</h3>}
  <dl className="agent-context-fields">
   <dt>{moteText('时间与设备范围')}</dt>
   <dd>{[timeRange,context.selectedDeviceId??moteText('全部设备'),context.timeZone].filter(Boolean).join(' · ')}</dd>
  </dl>
  {context.conversation&&<p>{moteText('已提供 {0} 轮对话，省略 {1} 轮。',context.conversation.turns?.length??0,context.conversation.omittedTurns??0)}</p>}
  {context.untrustedMemoryLeads?.map(memory=><article className="agent-proof" key={memory.id}>
   <span className="badge green">{memory.contextPriority==='standing'?moteText('常驻记忆'):moteText('记忆线索')}</span>
   <h4>{memory.title}</h4><div className="agent-body">{memory.statement}</div>
   {memory.uncertainty&&<p>{moteText('不确定性')} · {memory.uncertainty}</p>}
  </article>)}
  {!!index?.length&&<details><summary>{moteText('仅提供索引的常驻记忆')} · {index.length}</summary>
   <ul>{index.map(entry=><li key={entry.id}>{entry.title}</li>)}</ul>
  </details>}
  {!context.untrustedMemoryLeads?.length&&!index?.length&&<p>{moteText('此次没有提供记忆线索。目录与原文仍可按需读取。')}</p>}
  {!!context.untrustedEvidence?.length&&<><p>{moteText('启动时已提供 {0} 条指定证据。',context.untrustedEvidence.length)}</p>
   {context.untrustedEvidence.map((item,i)=>{
    const record=item as {ocrText?:unknown;anchoredText?:unknown};
    const text=record?.anchoredText??record?.ocrText;
    return typeof text==='string'?<blockquote className="agent-body" key={i}>{text}</blockquote>:null;
   })}
  </>}
 </div>;
}
export function StartupPreview({api,scope}:{api:Api;scope:Scope}){
 const [question,setQuestion]=useState('');
 const scopeKey=JSON.stringify(scope);
 return <ScopedPreview key={scopeKey} api={api} scopeKey={scopeKey} question={question} setQuestion={setQuestion}/>;
}

function ScopedPreview({api,scopeKey,question,setQuestion}:{api:Api;scopeKey:string;question:string;setQuestion:(value:string)=>void}){
 const [submitted,setSubmitted]=useState<string>(),[refresh,setRefresh]=useState(0),[state,setState]=useState<{data?:Preview;error?:unknown;loading:boolean}>({loading:false});
 useEffect(()=>{
  if(submitted===undefined)return;
  const controller=new AbortController();setState({loading:true});
  void api.request<Preview>('/api/agent-view/startup',{method:'POST',body:JSON.stringify({question:submitted,...JSON.parse(scopeKey),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}),signal:controller.signal}).then(data=>{if(!controller.signal.aborted)setState({data,loading:false});}).catch(error=>{if(!controller.signal.aborted)setState({error,loading:false});});
  return ()=>controller.abort();
 },[api,scopeKey,submitted,refresh]);
 return <section className="agent-startup"><div className="agent-startup-box">
  <h2>{moteText('首次上下文预览')}</h2>
  <p>{moteText('预演新对话时，系统会加入适用的常驻记忆，并按问题召回相关线索。预览不会调用模型。')}</p>
  <form className="agent-preview-form" onSubmit={e=>{e.preventDefault();setSubmitted(question);setRefresh(v=>v+1);}}><label>{moteText('想问的问题')}<input maxLength={4000} value={question} onChange={e=>setQuestion(e.target.value)} placeholder={moteText('输入问题，看看启动时会带上哪些记忆线索')}/></label><button className="button" type="submit">{moteText('预览首次上下文')}</button></form>
  <div className="agent-startup-rules"><p>{moteText('新对话预览。已有对话按预算加入历史或摘要。')}</p><p>{moteText('目录、原文和原图按需读取。原图须单独授权。')}</p></div>
  {state.loading&&<Loading/>}{state.error!==undefined&&<p role="alert">{errorMessage(state.error)} <button className="text-button" onClick={()=>setRefresh(v=>v+1)}>{moteText('重试')}</button></p>}
  {state.data&&<><ContextContents preview context={state.data.context}/><details><summary>{moteText('可用的只读工具')} · {state.data.tools.length}</summary><div className="agent-tool-list">{state.data.tools.map(tool=><code key={tool}>{tool}</code>)}</div><pre className="feature-json">{JSON.stringify(state.data.toolDefinitions,null,2)}</pre></details><details><summary>{moteText('系统规则与工具')}</summary><pre className="feature-json">{state.data.system}</pre></details><details><summary>{moteText('查看上下文结构')}</summary><pre className="feature-json">{JSON.stringify(state.data.context,null,2)}</pre></details></>}
 </div></section>;
}

type RecordedPage={items:TraceEvent[];nextSeq:number;oldestSeq:number|null;hasMore?:boolean;recording:{enabled:boolean}};
type RunList={items:{runId:string;at:string;type:string;firstSeq:number}[];recording:{enabled:boolean}};
type ReaderProps={api:Api;runId:string;setRunId:(id:string)=>void;onOpen?:(ref:string)=>void};

function RunTimeline({items,onOpen}:{items:TraceEvent[];onOpen?:(ref:string)=>void}){
 const inputs=items.filter(item=>item.trace?.type==='context.assembled');
 const tools=items.filter(item=>item.trace?.type==='tool.completed');
 const outputs=items.filter(item=>item.trace?.type==='model.completed');
 const citations=recordedCitationIds(items);
 const truncated=moteText('记录已截断，不能还原完整输入。');
 return <div className="agent-recorded-content">
  <section className="agent-recorded-event">
   <h2>{moteText('模型输入')}</h2>
   {inputs.map(item=>{
    const context=recordedContext(item);
    return context?<ContextContents key={item.seq} context={context}/>:<p key={item.seq}>{item.truncated||item.trace?.truncated?truncated:moteText('未能解析保留的输入，请查看技术详情。')}</p>;
   })}
   {!inputs.length&&<p className="fine-print">{moteText('本页没有保留模型输入。')}</p>}
  </section>
  <section className="agent-recorded-event">
   <h2>{moteText('工具读取')}</h2>
   {!tools.length&&<p className="fine-print">{moteText('本页没有保留工具返回的内容。')}</p>}
   {tools.map(item=>{
    const reads=recordedReads(item),name=item.trace?.tool;
    const label=name?toolLabel(name):moteText('调用工具');
    return <article key={item.seq}>
     <h3>{typeof label==='string'?label:name} · {item.trace?.status==='failed'?moteText('读取失败'):moteText('工具调用已完成')}</h3>
     {(item.truncated||item.trace?.truncated)&&<p>{truncated}</p>}
     {reads.map((value,index)=><div key={index}>
      {value.title&&<strong>{value.title}</strong>}
      {value.offset!==undefined&&<p className="fine-print">{moteText('已展开 {0}–{1} / {2} 个字符',value.offset,value.offset+value.text.length,value.total??value.offset+value.text.length)}</p>}
      <div className="agent-body">{value.text}</div>
     </div>)}
     <details><summary>{moteText('查看原始载荷')}</summary><pre className="feature-json">{JSON.stringify(item.trace?.payload,null,2)}</pre></details>
    </article>;
   })}
  </section>
  <section className="agent-recorded-event">
   <h2>{moteText('输出')}</h2>
   {outputs.map(item=><article key={item.seq}>
    <h3>{moteText('模型候选输出')}</h3>
    <div className="agent-body">{recordedResponse(item)??(item.truncated||item.trace?.truncated?truncated:moteText('未记录'))}</div>
   </article>)}
   <h3>{moteText('最终回答的引用')}</h3>
   {citations.length?<nav className="agent-output-evidence">
    {citations.map((id,index)=><button className="text-button" key={id} onClick={()=>onOpen?.('capture:'+id)}>{moteText('打开这次回答的原始依据')} {index+1}</button>)}
   </nav>:<p className="fine-print">{moteText('本页没有保留最终回答的引用。')}</p>}
  </section>
  <details className="agent-event-details">
   <summary>{moteText('技术详情')}</summary>
   <ol className="agent-trace-list">{items.map(item=><li key={item.seq}>
    <div className="agent-trace-heading"><strong>{traceLabel(item.trace?.type??'')}</strong>{item.trace?.tool&&<code>{item.trace.tool}</code>}<time>{item.at}</time></div>
    {(item.truncated||item.trace?.truncated)&&<p>{truncated}</p>}
    <pre className="feature-json">{JSON.stringify(item.trace,null,2)}</pre>
   </li>)}</ol>
  </details>
 </div>;
}

// A route supplies an explicit selection. Typing or browsing the picker only
// changes a draft until the owner requests that run.
export function RecordedInput(props:ReaderProps){
 return <RunReader key={props.runId} {...props}/>;
}
function RunReader({api,runId,setRunId,onOpen}:ReaderProps){
 const [draft,setDraft]=useState(runId),[afterSeq,setAfterSeq]=useState(0);
 const runs=useResource<RunList>(api,'/api/agent-view/runs');
 const current=runId&&draft.trim()===runId;
 const page=useResource<RecordedPage>(api,current?`/api/agent-view/events?afterSeq=${afterSeq}&runId=${encodeURIComponent(runId)}`:null);
 const read=()=>{
  if(!draft.trim())return;
  if(!current)setRunId(draft.trim());
  else if(afterSeq)setAfterSeq(0);
  else page.refresh();
 };
 const data=page.data,recording=runs.data?.recording??data?.recording;
 return <section className="agent-recorded">
  {recording&&<div role="status" className="agent-recording-status">
   <strong>{recording.enabled?moteText('输入追踪已开启'):moteText('输入追踪未开启')}</strong>
   {recording.enabled?<p>{moteText('仅显示已保留的事件，不能据此认定完整读取范围。')}</p>:<p>
    {moteText('开启后，新的运行才会留下详细记录。过去没有记录的内容无法补录。')}{' '}
    <a href="#/developer">{moteText('诊断偏好 → 记录详细 Agent 过程')}</a>
   </p>}
  </div>}
  {runs.error!==undefined&&<p role="alert">{errorMessage(runs.error)} <button onClick={runs.refresh}>{moteText('重试')}</button></p>}
  <div className="agent-run-selection">
   <label>{moteText('已记录的运行')}
    <select value={draft} onChange={e=>setDraft(e.target.value)}>
     <option value="">{moteText('选择一次运行')}</option>
     {draft&&!runs.data?.items.some(run=>run.runId===draft)&&<option value={draft}>{draft}</option>}
     {runs.data?.items.map(run=><option key={run.runId} value={run.runId}>{dateTime(run.at)} · {run.runId}</option>)}
    </select>
   </label>
   <button className="button" disabled={!draft.trim()||page.loading} onClick={read}>{moteText('读取运行记录')}</button>
   <button className="text-button" onClick={()=>{runs.refresh();if(current)page.refresh();}}>{moteText('刷新')}</button>
   <details className="agent-run-manual"><summary>{moteText('手动输入运行编号')}</summary>
    <label>{moteText('运行编号')}<input maxLength={200} value={draft} onChange={e=>setDraft(e.target.value)}/></label>
   </details>
  </div>
  {draft&&!current&&<p role="status">{moteText('尚未读取这次运行')}</p>}
  {current&&page.loading&&<Loading label={moteText('正在读取记录')}/>}
  {current&&page.error!==undefined&&<p role="alert">{errorMessage(page.error)} <button onClick={page.refresh}>{moteText('重试')}</button></p>}
  {current&&data&&!page.loading&&!page.error&&<>
   {data.oldestSeq!==null&&afterSeq<data.oldestSeq-1&&<p>{moteText('更早的事件已不在保留范围内。')}</p>}
   {data.items.length?<RunTimeline items={data.items} onOpen={onOpen}/>:<p>{moteText('没有找到这次运行的详细记录。')}</p>}
   <div className="processing-actions">
    {afterSeq>0&&<button className="text-button" onClick={()=>setAfterSeq(0)}>{moteText('返回第一页')}</button>}
    {data.hasMore!==false&&data.nextSeq>afterSeq&&<button className="text-button" onClick={()=>setAfterSeq(data.nextSeq)}>{moteText('下一页')}</button>}
   </div>
  </>}
 </section>;
}
