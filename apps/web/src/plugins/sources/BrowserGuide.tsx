import {useEffect,useRef,useState} from 'react';
import {ArrowLeft, Globe, ShieldCheck} from 'lucide-react';
import {connectionServerUrl,parseConnectionInvitation} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import type {Api} from '../../api';
import {containDialogFocus} from '../../dialog-focus';
import {useResource} from '../../useResource';

type Scope={sourceId:string;origin:string|null;version:string;count:number;lastReceivedAt:string};
type Credential={id:string;browser?:boolean;allowedSourceIds?:string[];revokedAt?:string;createdAt:string};
type Action={kind:'delete';scope:Scope}|{kind:'disconnect';sourceId:string;credentialId:string};

function Confirm({action,cancel,confirm,busy,error}:{action:Action;cancel:()=>void;confirm:()=>void;busy:boolean;error:string}){
  const panel=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(panel.current)return containDialogFocus(panel.current,document.activeElement as HTMLElement|null);},[]);
  return <div className="source-dialog-overlay" onKeyDown={event=>{if(!busy&&event.key==='Escape')cancel();}}>
    <div className="source-dialog" role="alertdialog" aria-modal="true" ref={panel} aria-labelledby="browser-confirm-title" aria-describedby="browser-effect">
      <header><h2 id="browser-confirm-title">{action.kind==='delete'?moteText('删除 Mote Browser 历史'):moteText('断开 Mote Browser')}</h2></header>
      <p id="browser-effect">{action.kind==='delete'
        ?moteText('将永久删除 {0} 在 {1} 的 {2} 条归档版本，并按中央遗忘规则移除关联资料。不会删除 Mac 独立采集、浏览器自身历史或其他来源。',action.scope.sourceId,action.scope.origin??moteText('该来源全部站点'),action.scope.count)
        :moteText('将撤销 {0} 的采集凭据。已保存的资料会保留。',action.sourceId)}</p>
      {action.kind==='delete'&&<p>{moteText('删除不改变站点授权。要停止后续上传，请先在扩展关闭站点或断开连接。')}</p>}
      {error&&<p role="alert">{error}</p>}
      <footer><button className="button" onClick={cancel} disabled={busy}>{moteText('取消')}</button>
        <button className="button" onClick={confirm} disabled={busy}>{action.kind==='delete'?moteText('确认删除'):moteText('确认断开')}</button></footer>
    </div>
  </div>;
}

export function BrowserGuide({api,back}:{api:Api;back:()=>void}){
  const [server,setServer]=useState(window.location.origin);
  const [pair,setPair]=useState<{text:string;expiresAt:string;sourceId:string;code:string}>();
  const [pending,setPending]=useState<Action>();
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [selection,select]=useState<Record<string,string>>({});
  const history=useResource<{items:Scope[]}>(api,'/api/browser/history',15000);
  const credentials=useResource<{items:Credential[]}>(api,'/api/connections',10000);
  const grants=(credentials.data?.items??[]).filter(c=>c.browser&&!c.revokedAt&&c.allowedSourceIds?.length===1);
  const scopes=history.data?.items??[];
  const ids=new Set([...grants.map(c=>c.allowedSourceIds![0]!),...scopes.map(s=>s.sourceId)]);
  const paired=pair&&grants.some(c=>c.allowedSourceIds?.[0]===pair.sourceId);
  useEffect(()=>{
    if(!pair)return;
    if(paired){setPair(undefined);setNotice(moteText('浏览器已连接。请在扩展中逐个网站开启采集。'));return;}
    const timeout=setTimeout(()=>{setPair(undefined);setNotice(moteText('配对邀请已过期，请重新生成。'));},Math.max(0,Date.parse(pair.expiresAt)-Date.now()));
    return ()=>clearTimeout(timeout);
  },[pair,paired]);
  const refresh=()=>Promise.all([history.refresh(),credentials.refresh()]);
  async function perform(work:()=>Promise<void>){
    if(busy)return;
    setBusy(true);setError('');setNotice('');
    try{await work();}catch{setError(moteText('操作未确认。请检查中央地址和连接，刷新后重新核对范围。'));}
    finally{setBusy(false);}
  }
  async function generate(){
    const serverUrl=connectionServerUrl(server.trim());
    const deviceId='browser-'+crypto.randomUUID(),sourceId='browser-'+crypto.randomUUID();
    const result=await api.request<{scope:string;uri:string}>('/api/connections/collector-invitations',{method:'POST',
      body:JSON.stringify({serverUrl,deviceId,allowedSourceIds:[sourceId],label:'Mote Browser',browser:true})});
    const invitation=parseConnectionInvitation(result.uri);
    if(result.scope!=='collector'||invitation.serverUrl!==serverUrl)throw Error('Invalid invitation');
    setPair({text:JSON.stringify({format:'mote.browser',version:1,deviceId,sourceId,uri:result.uri}),
      expiresAt:invitation.expiresAt,sourceId,code:invitation.code});
  }
  async function confirm(){
    if(!pending)return;
    if(pending.kind==='delete'){
      const {sourceId,origin,version}=pending.scope;
      const {removed}=await api.request<{removed:number}>('/api/browser/history/forget',{method:'POST',body:JSON.stringify({sourceId,origin,version})});
      select(previous=>({...previous,[sourceId]:''}));
      setNotice(moteText('已删除 {0} 条浏览器归档版本。',removed));
    }else{
      await api.request('/api/connections/'+encodeURIComponent(pending.credentialId),{method:'DELETE'});
      setNotice(moteText('已断开浏览器，归档资料仍保留。'));
    }
    setPending(undefined);await refresh();
  }
  const ask=(action:Action)=>{setError('');setNotice('');setPending(action);};
  return <section className="browser-guide">
    <button type="button" className="text-button" onClick={back}><ArrowLeft size={16}/>{moteText('返回数据源目录')}</button>
    <header><Globe size={30} aria-hidden="true"/><div><h1>Mote Browser</h1>
      <p>{moteText('独立 Chrome 扩展，与 Mac 屏幕采集分别控制。默认不采集任何网站。')}</p></div></header>
    <section className="panel"><h2>{moteText('安装并配对')}</h2>
      <ol>
        <li>{moteText('解压 mote-browser.zip，在 Chrome 扩展程序页开启开发者模式，选择“加载已解压的扩展程序”，选中包含 manifest.json 的目录。')}</li>
        <li>{moteText('核对中央地址，生成一次性仅采集邀请。将邀请粘贴到扩展弹窗并确认中央权限。请勿粘贴所有者令牌。')}</li>
        <li>{moteText('按站点授权。仅保存前台文章摘录、知乎回答和豆包或 Gemini 已完成的新消息，含双方原文。不会补录已有对话。')}</li>
      </ol>
      <p><ShieldCheck size={17} aria-hidden="true"/> {moteText('扩展可暂停、关闭站点或排除对话。配对不授予模型访问权。')}</p>
      <label>{moteText('扩展可访问的中央地址')}<input type="url" dir="ltr" value={server} disabled={busy||!!pair} onChange={e=>setServer(e.currentTarget.value)}/></label>
      {!pair?<button className="button primary" disabled={busy} onClick={()=>void perform(generate)}>{moteText('生成浏览器配对邀请')}</button>:<>
        <label>{moteText('一次性仅采集邀请，{0} 到期',new Date(pair.expiresAt).toLocaleTimeString())}
          <textarea readOnly rows={3} value={pair.text} onFocus={e=>e.currentTarget.select()} spellCheck={false}/></label>
        <div className="browser-actions">
          <button className="button primary" disabled={busy} onClick={()=>void perform(async()=>{await navigator.clipboard.writeText(pair.text);setNotice(moteText('已复制浏览器配对邀请。'));})}>{moteText('复制邀请')}</button>
          <button className="button" disabled={busy} onClick={()=>void perform(async()=>{
            await api.request('/api/connections/invitations/revoke',{method:'POST',body:JSON.stringify({code:pair.code})});
            setPair(undefined);await refresh();
          })}>{moteText('撤销邀请')}</button>
        </div>
      </>}
    </section>
    {!pending&&error&&<p role="alert">{error}</p>}
    <div role="status">{notice}</div>
    <section className="panel">
      <header><h2>{moteText('浏览器连接与历史')}</h2><button className="button" disabled={busy} onClick={()=>void perform(async()=>{await refresh();})}>{moteText('刷新')}</button></header>
      <p>{moteText('断开仅停止这份凭据。删除历史需所有者另行确认。扩展离线时，请以最后核实的回执为准。')}</p>
      {history.error||credentials.error?<p role="alert">{moteText('暂时无法核实浏览器状态。')}</p>:!ids.size&&history.data&&credentials.data&&<p>{moteText('尚无浏览器连接或归档。')}</p>}
      {[...ids].map(sourceId=>{
        const client=grants.find(c=>c.allowedSourceIds?.[0]===sourceId);
        const choices=scopes.filter(row=>row.sourceId===sourceId);
        const scope=choices.find(row=>(row.origin??'')===(selection[sourceId]??''));
        return <article key={sourceId} data-source-id={sourceId}>
          <strong>{client?moteText('采集凭据有效'):moteText('未连接')}</strong> <code>{sourceId}</code>
          {choices.length>0&&<label>{moteText('历史范围')}
            <select value={scope?.origin??''} onChange={e=>select({...selection,[sourceId]:e.currentTarget.value})}>
              {choices.map(row=><option key={row.origin??''} value={row.origin??''}>{row.origin??moteText('该来源全部站点')} · {row.count}</option>)}
            </select></label>}
          {scope&&<p>{moteText('最近接收时间为 {0}',new Date(scope.lastReceivedAt).toLocaleString())}</p>}
          <div className="browser-actions">
            {client&&<button className="button" disabled={busy} onClick={()=>ask({kind:'disconnect',credentialId:client.id,sourceId})}>{moteText('断开连接')}</button>}
            {scope&&<button className="button" disabled={busy||!!history.error} onClick={()=>ask({kind:'delete',scope})}>{moteText('删除浏览器历史')}</button>}
          </div>
        </article>;
      })}
    </section>
    {pending&&<Confirm action={pending} confirm={()=>void perform(confirm)} cancel={()=>{setPending(undefined);setError('');}} busy={busy} error={error}/>}
  </section>;
}
