import { moteText } from '@mote/shared/i18n';
import { ArrowRight, Info, Layers3, ShieldCheck, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { createApi, errorMessage, type Connection } from './api';
import { containDialogFocus } from './dialog-focus';
import { readSessionLifetime, type SessionLifetime } from './session';

/** Work inside a control: the control keeps its words and gains a ring. */
export function Spinner({ label = moteText("正在读取…") }: { label?: string }) {
  return (
    <span className="loading">
      <svg className="loading-ring" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><circle cx="10" cy="10" r="7.5"/></svg>
      {label}
    </span>
  );
}

export function Empty({
  icon: Icon = Layers3,
  title,
  children,
}: {
  icon?: typeof Layers3;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={25} strokeWidth={1.35} />
      </div>
      <h3>{title}</h3>
      <div>{children}</div>
    </div>
  );
}

export function ErrorNotice({ text, retry }: { text: string; retry?: () => void }) {
  return (
    <div className="notice error" role="alert">
      <Info size={17} />
      <span>{text}</span>
      {retry && (
        <button className="text-button" onClick={retry}>
          {moteText("重试")}</button>
      )}
    </div>
  );
}

export function LoginDialog({ onConnected, onClose }: {
  onConnected: (value: Connection, lifetime: SessionLifetime) => void;
  onClose: () => void;
}) {
  const [token, setToken] = useState("");
  const [lifetime, setLifetime] = useState<SessionLifetime>(readSessionLifetime);
  const [showLifetimeInitially] = useState(lifetime!=='session');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  const tokenInput = useRef<HTMLInputElement | null>(null);
  const opener = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => panel.current ? containDialogFocus(panel.current, opener.current, tokenInput.current) : undefined, []);
  async function connect(event: React.FormEvent) {
    event.preventDefault();
    if (active.current) return;
    const controller = new AbortController(); active.current = controller;
    setBusy(true); setError("");
    try {
      if (!token.trim()) throw new Error(moteText("输入管理访问令牌。"));
      const connection = {token: token.trim()};
      // Every human client uses the same node permissions.
      await createApi(connection).request("/api/configuration", {signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])});
      const durationMs=({session:0,'1d':86400000,'7d':604800000,'30d':2592000000})[lifetime];
      const session=await createApi(connection).request<Connection>('/api/login/session',{method:'POST',body:JSON.stringify({serverUrl:location.origin,deviceId:crypto.randomUUID(),deviceName:'Mote Browser',platform:'other',durationMs}),signal:controller.signal});
      if (!controller.signal.aborted) onConnected({...session,serverExpiresAt:session.expiresAt}, lifetime);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally { if (!controller.signal.aborted) setBusy(false); active.current = null; }
  }
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()} onKeyDown={e => e.key === "Escape" && onClose()}>
    <section ref={panel} className="modal connect-modal" role="dialog" aria-modal="true" aria-labelledby="connect-title">
      <button className="icon-button close" aria-label={moteText("关闭登录")} onClick={onClose}><X size={19}/></button>
      <h2 id="connect-title">{moteText("登录 Mote")}</h2>
      <form onSubmit={connect}>
        <p className="login-endpoint">{moteText("当前服务")}{' '}<strong>{window.location.origin}</strong></p>
        <label>{moteText("管理访问令牌")}<input ref={tokenInput} aria-label={moteText("管理访问令牌")} autoFocus type="password" autoComplete="off" placeholder={moteText("输入此节点的管理令牌")} value={token} onChange={e=>setToken(e.target.value)} required disabled={busy}/></label>
        <details className="connection-help" open={showLifetimeInitially||undefined}>
          <summary>{moteText("登录会话有效期")}</summary>
          <label className="session-lifetime-control"><select aria-label={moteText("登录会话有效期")} value={lifetime} onChange={e=>setLifetime(e.target.value as SessionLifetime)} disabled={busy}><option value="session">{moteText("当前窗口（Session）")}</option><option value="1d">{moteText("1 天")}</option><option value="7d">{moteText("7 天")}</option><option value="30d">{moteText("30 天")}</option></select></label>
          <div className="field-note"><ShieldCheck size={15} aria-hidden="true"/>{lifetime==='session'?moteText("令牌只保留在当前标签页会话，退出登录后清除。"):moteText("令牌存在此浏览器，到期或退出登录时清除。")}</div>
        </details>
        {error && <ErrorNotice text={error}/>}
        <button className="button primary full" disabled={busy}>{busy ? <Spinner label={moteText("正在验证令牌…")}/> : <>{moteText("登录并继续")}<ArrowRight size={16}/></>}</button>
      </form>
      <details className="connection-help"><summary>{moteText("在哪里获取管理令牌？")}</summary><p>{moteText("在部署机器上运行")}{' '}<code>node scripts/mote.mjs token --profile dev</code>{' '}{moteText("（日常环境使用对应名称），或读取部署配置中的")}{' '}<code>mote.yaml → server.token</code>{moteText("。设备扫码使用单独的一次性邀请。")}</p></details>
    </section>
  </div>;
}
