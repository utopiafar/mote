import {useMaintenanceTransfer,provideMaintenanceDownload,maintenanceFailure,maintenanceTechnicalFailure} from '../plugins/maintenance/maintenance-transfer';
import {useResource} from '../useResource';
import { moteText } from '@mote/shared/i18n';
import {useEffect, useRef, useState, type ReactNode} from 'react';
import {RefreshCw,ArrowRight,ChevronRight} from 'lucide-react';
import {type Api, bytes, duration, dateTime, errorMessage} from '../api';
import {BrowserLogSettings} from './BrowserLogSettings';
import type {ServerConfiguration, WorkActivityPage} from '@mote/shared';
import { LoadingText } from '../Loading';

interface Snapshot {
  enabled:boolean;level:string;instanceId:string;lastSeq:number;retainedEvents:number;
  droppedEvents:number;writeFailures:number;readFailures:number;
  limits:{maxFileBytes:number;maxEvents:number};
  retention:{totalBytes:number;maxTotalBytes:number;files:{name:string;index:number;channel:string;firstAt:string}[];channels:{channel:string;days:number;maxBytes:number;bytes:number;oldestAt:string|null;newestAt:string|null}[];lastCleanup:{at:string;reason:string;channel:string}|null};
  agentTrace?:{enabled:boolean;expiresAt:number};
  runtime:{uptimeMs:number;rssBytes:number;cpuUserMicros:number;cpuSystemMicros:number};
  services:{agentConfigured:boolean;embeddingConfigured:boolean;activeQueries:number};
  queue:{index:{pending:number;failed:number;indexed:number;textReady:number};devices:number;reportedPending:number};
}
interface LogPage {
  items:string[];page:number;pageSize:number;totalLines:number;totalPages:number;
  hasPrevious:boolean;hasNext:boolean;
}
type LogStage='all'|'system'|'request'|'ingest'|'index'|'agent'|'source'|'maintenance'|'file'|'unknown';
const logStages:readonly [LogStage,string][]= [['all',moteText("全部阶段")],['system',moteText("系统")],['request',moteText("请求")],['ingest',moteText("入库")],['index',moteText("索引")],['agent','Agent'],['source',moteText("资料")],['maintenance',moteText("维护")],['file',moteText("文件")],['unknown',moteText("未知")]];
export function Diagnostics({api,profile,advanced,deployment}:{api:Api;profile?:string;advanced?:ReactNode;deployment?:ReactNode}) {
  const activeApi=useRef(api);activeApi.current=api;
  useEffect(()=>{setCleanup(null);setCleanupError('');setCleaning(false);setLogFile(0);},[api]);
  const [cleanup,setCleanup]=useState<{kind:'trace'|'all';files:unknown[];bytes:number;oldestAt:string|null;newestAt:string|null}|null>(null),[cleanupError,setCleanupError]=useState(''),[cleaning,setCleaning]=useState(false);
  const [wrap,setWrap]=useState(true);
  const [logFile,setLogFile]=useState<number|string>(0);
  const [logPage,setLogPage]=useState(1);
  const [pageSize,setPageSize]=useState(100);
  const [logStage,setLogStage]=useState<LogStage>('all');
  const [autoRefresh,setAutoRefresh]=useState(false);
  const [copyStatus,setCopyStatus]=useState('');
  const logRef=useRef<HTMLTextAreaElement>(null);
  const transfer=useMaintenanceTransfer(api),exporting=Boolean(transfer.busy);
  const [hours,setHours]=useState(24);
  const [checkedAt,setCheckedAt]=useState('');
  const statusResource=useResource<Snapshot>(api,'/api/diagnostics',autoRefresh?5000:undefined);
  const configuration=useResource<ServerConfiguration>(api,'/api/configuration');
  const taskSummary=useResource<WorkActivityPage>(api,'/api/work-activity?state=active&limit=1',autoRefresh?5000:undefined);
  const logDirectory=configuration.data?.storage.logDir;
  const logs=useResource<LogPage>(api,`/api/diagnostics/log-pages?file=${encodeURIComponent(String(logFile))}&page=${logPage}&pageSize=${pageSize}&stage=${logStage}`,autoRefresh?5000:undefined);
  const snapshot=statusResource.data,logPageData=logs.data,rawLog=logs.data?.items.length?logs.data.items.join('\n')+'\n':'',busy=statusResource.loading||logs.loading;
  const logSelectionLoading=logs.loading&&logPageData===undefined;
  const refresh=()=>{statusResource.refresh();logs.refresh();taskSummary.refresh();};
  const taskCounts=taskSummary.data?.counts;
  useEffect(()=>{if(logs.data)setLogPage(logs.data.page);setCopyStatus('');},[logs.data]);
  useEffect(()=>{setCheckedAt(snapshot?new Date().toISOString():'');},[api,snapshot]);
  async function previewCleanup(kind:'trace'|'all'){setCleaning(true);setCleanupError('');try{const plan=await api.request<typeof cleanup>('/api/diagnostics/cleanup-preview',{method:'POST',body:JSON.stringify({kind})});if(activeApi.current===api)setCleanup(plan);}catch(e){if(activeApi.current===api)setCleanupError(errorMessage(e));}finally{if(activeApi.current===api)setCleaning(false);}}
  async function confirmCleanup(){if(!cleanup)return;setCleaning(true);setCleanupError('');try{await api.request('/api/diagnostics/cleanup',{method:'POST',body:JSON.stringify(cleanup)});if(activeApi.current!==api)return;setCleanup(null);setLogPage(1);setLogFile(0);refresh();}catch(e){if(activeApi.current===api)setCleanupError(errorMessage(e));}finally{if(activeApi.current===api)setCleaning(false);}}
  async function download() {
    const before=new Date(),after=new Date(before.getTime()-hours*3600000);
    await transfer.run('support',async current=>{
      const response=await api.raw('/api/support-bundle?after='+encodeURIComponent(after.toISOString())+'&before='+encodeURIComponent(before.toISOString()));
      return provideMaintenanceDownload(response,`mote-support-${before.toISOString().slice(0,10)}.json`,current);
    });
  }
  async function copyLogs() {
    try {await navigator.clipboard.writeText(rawLog);setCopyStatus(moteText("已复制当前页日志。"));}
    catch {logRef.current?.focus();logRef.current?.select();setCopyStatus(moteText("剪贴板不可用，已全选，按 ⌘/Ctrl+C 复制。"));}
  }
  return <section className="diagnostics-panel" aria-labelledby="diagnostics-title">
    {Boolean(transfer.error||statusResource.error||logs.error)&&<><div className="notice error" role="alert">{maintenanceFailure(transfer.error||statusResource.error||logs.error)}</div><details className="owner-disclosure"><summary><ChevronRight className="disclosure-icon" size={14} aria-hidden="true"/>{moteText('技术详情')}</summary><pre>{maintenanceTechnicalFailure(transfer.error||statusResource.error||logs.error)}</pre></details></>}
    {transfer.message&&<p className="notice" role="status">{transfer.message}</p>}
    <div className="owner-row"><div><h2 id="diagnostics-title">{moteText('中央')}</h2><p>{statusResource.error?moteText('暂不可读取'):snapshot?moteText('运行中'):statusResource.loading?<LoadingText/>:moteText('暂不可读取')}{checkedAt&&<> · {moteText('最近检查 {0}',dateTime(checkedAt))}</>}</p></div><button className="text-button" onClick={refresh} disabled={busy}>{moteText('刷新')}</button></div>
    {typeof logDirectory==='string'&&logDirectory&&<p className="fine-print" style={{overflowWrap:'anywhere'}}>{moteText('中央')} · {moteText('日志目录')}: <code>{logDirectory}</code><br/>{moteText('结构化中央日志的实际路径；Docker 通常位于 /data/logs。')}</p>}
    <div className="owner-row"><div><h3>{moteText('后台任务')}</h3><p>{taskCounts?moteText('运行中 {0} · 排队中 {1} · 需处理 {2} · 已完成 {3}',taskCounts.running,taskCounts.waiting,taskCounts.attention,taskCounts.completed):taskSummary.error!==undefined?moteText('暂不可读取'):<LoadingText/>}</p></div><a className="text-button" href="#/activity">{moteText('查看后台任务')}<ArrowRight size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></a></div>
    <div className="owner-row"><div><h3>{moteText('接收与索引')}</h3><p>{snapshot?moteText('索引待处理 {0} 项，失败 {1} 项',snapshot.queue.index.pending,snapshot.queue.index.failed):<LoadingText/>}</p></div><a className="text-button" href="#/system/processing">{moteText('技术执行记录')}<ArrowRight size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></a></div>
    <section className="owner-section"><h2>{moteText('问题诊断')}</h2><div className="owner-row"><div><h3>{moteText('导出诊断包')}</h3><p>{moteText('运行状态、数量与脱敏事件')}</p></div><div className="owner-row-actions"><select aria-label={moteText('导出时间范围')} value={hours} onChange={event=>setHours(Number(event.target.value))}><option value={1}>{moteText('最近 1 小时')}</option><option value={24}>{moteText('最近 24 小时')}</option><option value={168}>{moteText('最近 7 天')}</option></select><button className="button" onClick={()=>void download()} disabled={exporting}>{exporting?moteText('正在导出…'):moteText('导出')}</button></div></div>
    <details className="owner-disclosure"><summary><ChevronRight className="disclosure-icon" size={14} aria-hidden="true"/>{moteText('查看运行日志')}</summary>
    <p className="fine-print">{moteText("导出所选时段内全部仍保留的日志。轮转清理的日志无法恢复，导出包会标明覆盖范围。")}</p><p className="fine-print">{moteText("诊断包包含运行状态、数量、耗时和最近事件，不含笔记、截图、模型对话或令牌。采集、电量和本地队列诊断从各客户端导出。")}</p>
    {snapshot&&<section className="diagnostics-events" aria-labelledby="raw-log-title">
        <div className="section-heading"><div><h3 id="raw-log-title">{moteText("日志中心")}</h3><p>{moteText("原始顺序 · 刷新时更新")}</p></div>
          <div className="diagnostics-actions">
            <select aria-label={moteText("日志文件")} value={logFile===0&&snapshot.retention.files.length?snapshot.retention.files[0].name:logFile} disabled={logSelectionLoading} onChange={e=>{setLogFile(e.target.value);}}>
              {snapshot.retention.files.map(file=><option key={file.name} value={file.name}>{file.channel.toUpperCase()} · {dateTime(file.firstAt)}</option>)}{!snapshot.retention.files.length&&<option value={0}>{moteText('暂无日志。')}</option>}
            </select>
            <button className="button subtle" disabled={!rawLog} onClick={()=>void copyLogs()}>{moteText("复制当前页")}</button>
            <button className="button subtle" disabled={!rawLog} onClick={()=>{logRef.current?.focus();logRef.current?.select();}}>{moteText("全选")}</button>
            <button className="button subtle" aria-pressed={wrap} onClick={()=>setWrap(v=>!v)}>{moteText("自动换行")}</button>
          </div>
        </div>
        <p className="fine-print">{moteText("从最新日志开始。刷新保留当前页，筛选保持原顺序。")}</p>
        <div className="log-pagination" aria-label={moteText("日志分页")}>
          <div className="log-pagination-controls">
            <button className="button subtle" disabled={busy||logPage===1} onClick={()=>setLogPage(1)}>{moteText("最新")}</button>
            <button className="button subtle" disabled={busy||!logPageData?.hasNext} onClick={()=>setLogPage(page=>Math.max(1,page-1))}>{moteText("较新")}</button>
            <span className="log-page-summary" role="status">{moteText("第 {0} / {1} 页",logPage,logPageData?.totalPages??1)} · {moteText("共 {0} 条",logPageData?.totalLines??0)}</span>
            <button className="button subtle" disabled={busy||!logPageData?.hasPrevious} onClick={()=>setLogPage(page=>page+1)}>{moteText("较旧")}</button>
          </div>
          <div className="log-pagination-options">
            <label>{moteText("阶段")}{' '}<select aria-label={moteText("日志阶段")} value={logStage} disabled={logSelectionLoading} onChange={e=>{setLogPage(1);setLogStage(e.target.value as LogStage);}}>{logStages.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
            <button className="button subtle" onClick={refresh} disabled={busy}><RefreshCw size={14} className={busy?'spin':''}/>{moteText("手动刷新")}</button>
            <label>{moteText("每页")}{' '}<select aria-label={moteText("每页条数")} value={pageSize} disabled={logSelectionLoading} onChange={e=>{setLogPage(1);setPageSize(Number(e.target.value));}}><option value={50}>50</option><option value={100}>100</option><option value={200}>200</option><option value={500}>500</option></select></label>
            <label className="log-auto-refresh"><input type="checkbox" checked={autoRefresh} onChange={e=>setAutoRefresh(e.target.checked)}/>{moteText("自动刷新（5 秒）")}</label>
          </div>
        </div>
        <textarea ref={logRef} className="raw-log-output" aria-label={moteText("原始日志")} readOnly spellCheck={false} wrap={wrap?'soft':'off'} value={rawLog} placeholder={snapshot.enabled?moteText("暂无日志。"):moteText("运行日志已关闭，历史仍可查看。")}/>
        <p className="fine-print" role="status">{copyStatus}</p>
      </section>}
    </details>
    <details className="owner-disclosure"><summary><ChevronRight className="disclosure-icon" size={14} aria-hidden="true"/>{moteText('当前浏览器日志')}</summary><BrowserLogSettings profile={profile} embedded/></details>
    <details className="owner-disclosure"><summary><ChevronRight className="disclosure-icon" size={14} aria-hidden="true"/>{moteText('高级：诊断记录与执行资源')}</summary>
    <p className="fine-print">{moteText('环境 ·')} {profile||'default'}</p>
    {advanced}
    {snapshot&&<>
      <div className="diagnostics-metrics">
        <div><strong>{duration(snapshot.runtime.uptimeMs)}</strong><span>{moteText("本次运行")}</span></div>
        <div><strong>{bytes(snapshot.runtime.rssBytes)}</strong><span>{moteText("进程内存")}</span></div>
        <div><strong>{snapshot.queue.reportedPending}</strong><span>{moteText("端点上次上报待同步")}</span></div>
        <div><strong>{snapshot.queue.index.pending} / {snapshot.queue.index.failed}</strong><span>{moteText("索引待处理 / 失败")}</span></div>
        <div><strong>{snapshot.services.activeQueries}</strong><span>{moteText("进行中的 AI 查询")}</span></div>
      </div>
      <p className="fine-print">{moteText('日志占用 {0} / {1}',bytes(snapshot.retention.totalBytes),bytes(snapshot.retention.maxTotalBytes))} · {moteText('空间不足时优先清理详细记录。')}</p>
      <div style={{overflowX:'auto'}}><table><thead><tr><th>{moteText('级别')}</th><th>{moteText('占用空间')}</th><th>{moteText('保留目标')}</th><th>{moteText('实际覆盖范围')}</th></tr></thead><tbody>{snapshot.retention.channels.map(channel=><tr key={channel.channel}><td>{channel.channel.toUpperCase()}</td><td>{bytes(channel.bytes)} / {bytes(channel.maxBytes)}</td><td>{moteText('{0} 天',channel.days)}</td><td>{channel.oldestAt?dateTime(channel.oldestAt)+' — '+dateTime(channel.newestAt!):moteText('暂无日志。')}</td></tr>)}</tbody></table></div>
      {snapshot.retention.lastCleanup&&<p className="fine-print">{moteText('最近清理：{0} · {1} · {2}',dateTime(snapshot.retention.lastCleanup.at),snapshot.retention.lastCleanup.channel.toUpperCase(),({expired:moteText('超过保留期限'),channel_capacity:moteText('达到该级别容量上限'),total_capacity:moteText('达到日志总容量上限'),disk_pressure:moteText('磁盘空间不足'),manual:moteText('手动清理')} as Record<string,string>)[snapshot.retention.lastCleanup.reason]??snapshot.retention.lastCleanup.reason)}</p>}
      {snapshot.agentTrace?.enabled&&<p className="fine-print">{moteText('详细记录将在 {0} 自动关闭。',dateTime(new Date(snapshot.agentTrace.expiresAt).toISOString()))}</p>}
      <div className="diagnostics-actions"><button className="button subtle" disabled={cleaning} onClick={()=>void previewCleanup('trace')}>{moteText('清理详细记录')}</button><button className="button subtle" disabled={cleaning} onClick={()=>void previewCleanup('all')}>{moteText('清理全部日志')}</button></div>
      {cleanupError&&<p role="alert">{cleanupError}</p>}
      {cleanup&&<div className="notice" role="alertdialog" aria-label={moteText('确认清理日志')}><p>{moteText('将删除 {0} 个日志文件，共 {1}。',cleanup.files.length,bytes(cleanup.bytes))}</p>{cleanup.oldestAt&&<p>{dateTime(cleanup.oldestAt)} — {dateTime(cleanup.newestAt!)}</p>}<button className="button" disabled={cleaning} onClick={()=>void confirmCleanup()}>{moteText('确认清理')}</button><button className="button subtle" disabled={cleaning} onClick={()=>setCleanup(null)}>{moteText('取消')}</button></div>}

      {(snapshot.writeFailures>0||snapshot.readFailures>0||snapshot.droppedEvents>0)&&<div className="notice" role="status">{moteText("日志读取失败")}{' '}{snapshot.readFailures}{' '}{moteText("次，写入失败")}{' '}{snapshot.writeFailures}{' '}{moteText("次，未写入")}{' '}{snapshot.droppedEvents}{' '}{moteText("条。核对日志目录权限和空间。")}</div>}
    </>}
    </details>
    <details className="owner-disclosure"><summary><ChevronRight className="disclosure-icon" size={14} aria-hidden="true"/>{moteText('高级：部署与生效配置')}</summary>{deployment}</details>
    <p className="fine-print"><a className="text-button" href="#/help">{moteText('版本与帮助')}<ArrowRight size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineStart:"0.3em"}}/></a></p>
    </section>
  </section>;
}
