import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ExternalLink, KeyRound} from 'lucide-react';
import {moteText} from '@mote/shared/i18n';
import type {DeviceLoginChallenge, DeviceLoginStatus} from '@mote/shared/models';
import type {Api} from '../../api';
import {LoadingRing} from '../../Loading';

type Action = 'account' | 'login' | 'login/cancel' | 'logout';

/** Keep the one-time code out of the draft, resource cache and browser storage. */
export function ChatgptLogin({api, onConnected}: {api: Api; onConnected: (ready: boolean) => void}) {
  const [state, setState] = useState<DeviceLoginStatus>();
  const [challenge, setChallenge] = useState<DeviceLoginChallenge>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const current = useRef<AbortController | undefined>(undefined);
  const request = useCallback(async (action: Action) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setError(false);
    setConfirmLogout(false);
    if (action !== 'account') {
      setBusy(true);
      setChallenge(undefined);
      onConnected(false);
    }
    try {
      const result = await api.request<DeviceLoginStatus | DeviceLoginChallenge>('/api/model-settings/chatgpt/' + action, {
        method: action === 'account' ? 'GET' : 'POST', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
      });
      if (controller.signal.aborted) return;
      if ('userCode' in result) setChallenge(result);
      else if (result.status !== 'pending') setChallenge(undefined);
      setState(result);
      onConnected(result.status === 'connected');
    } catch {
      if (controller.signal.aborted) return;
      setChallenge(undefined);
      setState(undefined);
      setError(true);
      onConnected(false);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [api, onConnected]);

  useEffect(() => {
    void request('account');
    return () => { current.current?.abort(); onConnected(false); };
  }, [request, onConnected]);
  useEffect(() => {
    if (state?.status !== 'pending' || busy) return;
    const timer = setTimeout(() => void request('account'), 1000);
    return () => clearTimeout(timer);
  }, [state, busy, request]);

  const check = <button type="button" className="text-button" onClick={() => void request('account')}>{moteText("重新检查")}</button>;
  return <div className="model-credential-section" aria-live="polite">
    <div className="model-subheading">
      <h3><KeyRound size={16}/>ChatGPT</h3>
      {state?.status === 'connected' && !busy && <span className="badge green">
        {moteText("已登录")}{state.planType && ' · ' + state.planType[0].toUpperCase() + state.planType.slice(1)}
      </span>}
    </div>
    {busy || (!state && !error) ? <LoadingRing label={moteText("正在与 Codex 通信…")}/> :
      error ? <p role="alert">{moteText("无法获取登录状态。请检查 Central 上的 Codex 和网络连接。")} {check}</p> :
      state?.status === 'pending' ? <>
        {challenge ? <>
          <p>{moteText("在 OpenAI 页面输入一次性验证码，仅用于你刚发起的登录。请勿分享。")}</p>
          <div className="model-subheading">
            <strong><code>{challenge.userCode}</code></strong>
            <a className="button subtle" href={challenge.verificationUrl} target="_blank" rel="noopener noreferrer">
              {moteText("打开 OpenAI 验证页面")}<ExternalLink size={14}/>
            </a>
          </div>
        </> : <p>{moteText("请在发起登录的页面查看验证码。也可以取消后重新登录。")}</p>}
        <button type="button" className="text-button" onClick={() => void request('login/cancel')}>{moteText("取消登录")}</button>
      </> : state?.status === 'connected' || state?.status === 'unavailable' ? <>
        {state.status === 'unavailable' && <p role="alert">{moteText("无法确认 ChatGPT 账号。检查 Codex，或退出后重新登录。")} {check}</p>}
        {confirmLogout ? <>
          <p>{moteText("退出后，所有 ChatGPT 订阅连接都将暂停使用。")}</p>
          <button type="button" className="button subtle" onClick={() => void request('logout')}>{moteText("确认退出登录")}</button>
          <button type="button" className="text-button" onClick={() => setConfirmLogout(false)}>{moteText("取消")}</button>
        </> : <button type="button" className="text-button" onClick={() => setConfirmLogout(true)}>{moteText("退出登录")}</button>}
      </> : <>
        {state?.status === 'failed' && <p role="alert">{moteText("登录未完成。请确认 ChatGPT 已启用设备代码登录后重试。")}</p>}
        {state?.status === 'expired' && <p>{moteText("登录已过期或失效。重新发起登录。")}</p>}
        <p className="preference-note">{moteText("仅供个人在自己的 Central 上使用，禁止用于商业或托管服务。")}</p>
        <button type="button" className="button subtle" onClick={() => void request('login')}>{moteText("登录 ChatGPT")}</button>
      </>}
  </div>;
}
