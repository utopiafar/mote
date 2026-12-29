import {invalidateConfiguration} from '../../configuration-cache';
import { readResource, resources } from '../../resource-cache';
import { useUnsavedChanges } from '../../unsaved';
import { moteText, getLocale } from '@mote/shared/i18n';
import { pageHash } from '@mote/shared';
import React, { useEffect, useRef, useState } from 'react';
import { Check, ExternalLink, KeyRound, LoaderCircle, RotateCcw, Save, SlidersHorizontal, TestTube2 } from 'lucide-react';
import { ChatgptLogin } from './ChatgptLogin';
import { CHATGPT_PROVIDER, DEFAULT_MODEL_MAX_TOKENS, MODEL_CONTEXT_WINDOW_LIMITS, isLocalCliProtocol, MODEL_OUTPUT_BUDGETS, MODEL_PROVIDER_PRESETS, MODEL_REASONING_EFFORTS, normalizeCodexServiceTier, OPENCODE_GO_PROVIDER, type ModelSettingsView, type ModelTestResult } from '@mote/shared/models';
import { ApiError, errorMessage, type Api } from '../../api';
import { createModelDraft, modelDraftChanged, modelSettingsRequest, retainedCredentialsNeedConfirmation, type CredentialAction, type ModelSettingsDraft } from './model-settings-form';
import { codexReasoningChoices, type CatalogModel } from './model-reasoning';
import { Loading, LoadingRing } from '../../Loading';
/** A provider catalog probe must not keep the editor loading forever. */
const MODEL_CATALOG_PROBE_TIMEOUT_MS = 20_000;
const protocolNames: Record<ModelSettingsDraft['protocol'], string> = {
    'codex-app-server': "本机 Codex App Server",
    'cli-plugin': "本机 CLI 插件",
    deepseek: "DeepSeek 原生",
    'openai-completions': "OpenAI Chat Completions 兼容",
    'openai-responses': 'OpenAI Responses',
    'anthropic-messages': 'Anthropic Messages',
    'google-generative-ai': "Google Gemini 原生",
};
const groupNames = { china: "国内服务", international: "国际服务", local: "本机服务", custom: "自定义服务" };
const reasoningNames = { auto: "由模型决定（推荐）", off: "关闭", minimal: 'minimal', low: "轻量", medium: 'medium', high: "深入", xhigh: 'xhigh', max: "最高", ultra: 'ultra' };
const genericReasoningEfforts = ['auto', 'off', 'low', 'high', 'max'] as const;
interface EditorState {
    name: string;
    api: Api;
    snapshot: ModelSettingsView;
    latest: ModelSettingsView;
    draft: ModelSettingsDraft;
}
export function ModelSettingsEditor({ api, revision, onApplied, profileId, initialProfile,onSaved,visible = true }: {
    api: Api;
    revision: number;
    onApplied: () => void;
    profileId?: string;
    initialProfile?:ModelSettingsView['profiles'][number];
    onSaved?:(view:ModelSettingsView)=>void;
    visible?: boolean;
}) {
    const endpoint = profileId === undefined ? '/api/model-settings' : `/api/model-settings/profiles/${encodeURIComponent(profileId)}`;
    const profileView = (view: ModelSettingsView): ModelSettingsView => { const profile = view.profiles.find(p => p.id === profileId)??(initialProfile?.id===profileId?initialProfile:undefined); if (profileId !== undefined && !profile)
        throw new Error(moteText("模型配置已删除。重新选择。")); return { ...view, profiles:profile&&!view.profiles.some(value=>value.id===profile.id)?[...view.profiles,profile]:view.profiles, settings: profile?.settings ?? view.settings }; };
    const profileName = (view: ModelSettingsView) => (view.profiles.find(p => p.id === profileId)??initialProfile)?.name ?? moteText("默认配置");
    const [state, setState] = useState<EditorState>();
    const [loading, setLoading] = useState(true), [operation, setOperation] = useState<'save' | 'test' | 'restore'>();
    const [error, setError] = useState(''), [notice, setNotice] = useState(''), [conflict, setConflict] = useState(false);
    const [probe, setProbe] = useState<ModelTestResult>(), [restoreReview, setRestoreReview] = useState(false), [reload, setReload] = useState(0);
    const [customBudget, setCustomBudget] = useState(false);
    const [catalog, setCatalog] = useState<CatalogModel[]>([]), [catalogError, setCatalogError] = useState(''), [catalogLoading, setCatalogLoading] = useState(false), [catalogReload, setCatalogReload] = useState(0);
    const requestRef = useRef<AbortController | undefined>(undefined), loadRef = useRef<AbortController | undefined>(undefined), epoch = useRef(0);
    const active = state?.api === api ? state : undefined;
    const subscription = active?.draft.provider === CHATGPT_PROVIDER.id;
    const [chatgptConnected, setChatgptConnected] = useState(false);
    const ready = !subscription || chatgptConnected;
    const busy = loading || !!operation;
    const catalogKey = active ? JSON.stringify([active.snapshot.revision, active.draft.provider, active.draft.protocol, active.draft.pluginInstanceId, active.draft.baseUrl, active.draft.apiKeyAction, active.draft.apiKey, active.draft.headersAction, active.draft.headers, active.draft.extraBodyAction, active.draft.extraBody, active.draft.allowCredentialReuse]) : '';
    useEffect(() => {
        const controller = new AbortController();
        setCatalog([]);
        setCatalogError('');
        setCatalogLoading(false);
        if (!active || !visible || !ready)
            return;
        const timer = setTimeout(() => {
            let body: unknown;
            try {
                body = modelSettingsRequest(active.snapshot, active.draft);
            }
            catch (e) {
                setCatalogError(errorMessage(e));
                return;
            }
            setCatalogLoading(true);
            const probeSignal=AbortSignal.any([controller.signal,AbortSignal.timeout(MODEL_CATALOG_PROBE_TIMEOUT_MS)]);
            void api.request<{
                items: CatalogModel[];
            }>((initialProfile?'/api/model-settings':endpoint) + '/models', { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}), signal: probeSignal })
                .then(result => { if (!controller.signal.aborted)
                setCatalog(result.items); })
                .catch(e => { if (!controller.signal.aborted)
                setCatalogError(!isLocalCliProtocol(active.draft.protocol) && !active.draft.baseUrl ? moteText("填写服务商和地址后加载模型目录。") : errorMessage(e)); })
                .finally(() => { if (!controller.signal.aborted)
                setCatalogLoading(false); });
        }, 500);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [api, catalogKey, catalogReload, endpoint, visible, ready]);
    useEffect(() => {
        setState(undefined);
        setError('');
        setNotice('');
        setProbe(undefined);
        setOperation(undefined);
        setConflict(false);
        setRestoreReview(false);
        return () => { requestRef.current?.abort(); loadRef.current?.abort(); epoch.current++; };
    }, [api]);
    useEffect(() => {
        const controller = new AbortController(), requestEpoch = epoch.current;
        loadRef.current?.abort();
        loadRef.current = controller;
        setLoading(true);
        void readResource<ModelSettingsView>(api, '/api/model-settings', controller.signal).then(result => {
            const snapshot = profileView(result);
            if (controller.signal.aborted || requestEpoch !== epoch.current)
                return;
            setState(previous => {
                const preserveDraft = previous?.api === api && (modelDraftChanged(previous.draft, previous.snapshot.settings) || previous.name !== profileName(previous.snapshot));
                return { api, name: preserveDraft ? previous.name : profileName(snapshot), snapshot: preserveDraft ? previous.snapshot : snapshot, latest: snapshot, draft: preserveDraft ? previous.draft : createModelDraft(snapshot.settings) };
            });
            setError('');
        }).catch(e => {
            if (!controller.signal.aborted && requestEpoch === epoch.current) {
                if (e instanceof ApiError && [401, 403, 404, 410].includes(e.status))
                    setState(undefined);
                setError(errorMessage(e));
            }
        }).finally(() => { if (!controller.signal.aborted && requestEpoch === epoch.current)
            setLoading(false); });
        return () => controller.abort();
    }, [api, revision, reload]);
    function change(patch: Partial<ModelSettingsDraft>) {
        setState(previous => {
            if (!previous || previous.api !== api)
                return previous;
            const destinationChanged = 'provider' in patch || 'protocol' in patch || 'baseUrl' in patch || 'pluginInstanceId' in patch;
            const protocol = patch.protocol ?? previous.draft.protocol;
            const effort = patch.reasoningEffort ?? previous.draft.reasoningEffort;
            return { ...previous, draft: { ...previous.draft, ...(destinationChanged ? { allowCredentialReuse: false } : {}),
                    ...(destinationChanged || ('model' in patch && patch.model !== previous.draft.model) ? { contextWindow: '' } : {}), ...patch,
                    ...(protocol !== 'codex-app-server' ? { serviceTier: 'default' } : {}),
                    ...(protocol !== 'cli-plugin' ? { pluginInstanceId: '' } : {}),
                    ...(!isLocalCliProtocol(protocol) && ['minimal', 'medium', 'xhigh', 'ultra'].includes(effort) ? { reasoningEffort: 'auto' } : {}) } };
        });
        setError('');
        setNotice('');
        setProbe(undefined);
        setRestoreReview(false);
    }
    function reset() {
        if (!active)
            return;
        setState({ ...active, snapshot: active.latest, name: profileName(active.latest), draft: createModelDraft(active.latest.settings) });
        setError('');
        setNotice('');
        setProbe(undefined);
        setConflict(false);
        setRestoreReview(false);
    }
    function reread() { resources(api).invalidate(key => key === '/api/model-settings'); reset(); setState(undefined); setReload(n => n + 1); }
    async function run(kind: 'save' | 'test' | 'restore') {
        if (!active || busy || (kind !== 'restore' && (!ready || (subscription && !active.draft.model.trim()))))
            return;
        const selectedModel = catalog.find(model => model.id === active.draft.model);
        if (kind !== 'restore' && active.draft.protocol === 'codex-app-server' && active.draft.serviceTier === 'fast' && selectedModel?.serviceTiers && !selectedModel.serviceTiers.some(tier => normalizeCodexServiceTier(tier) === 'fast')) {
            setError(moteText("模型不支持 Fast。选 Standard 或更换模型。"));
            return;
        }
        const choices = codexReasoningChoices(selectedModel);
        if (kind !== 'restore' && active.draft.protocol === 'codex-app-server' && choices.known && active.draft.reasoningEffort !== 'auto' && !choices.options.some(option => option.value === active.draft.reasoningEffort)) {
            setError(moteText("当前推理强度不受所选 Codex 模型支持，重新选择。"));
            return;
        }
        let body: unknown;
        try {
            if (kind === 'save' && profileId !== undefined && !active.name.trim())
                throw new Error(moteText("请填写连接名称。"));
            body = kind === 'restore' ? { revision: active.snapshot.revision } : { ...modelSettingsRequest(active.snapshot, active.draft), ...(kind === 'save' && profileId !== undefined ? { name: active.name.trim() } : {}) };
            if (kind === 'test' && !active.draft.model.trim())
                throw new Error(moteText("填写模型名称后才能测试连接。"));
        }
        catch (e) {
            setError(errorMessage(e));
            return;
        }
        const controller = new AbortController(), requestEpoch = ++epoch.current;
        loadRef.current?.abort();
        requestRef.current?.abort();
        requestRef.current = controller;
        setOperation(kind);
        setLoading(false);
        setError('');
        setNotice('');
        setProbe(undefined);
        setConflict(false);
        try {
            const result = await api.request<ModelSettingsView | ModelTestResult>(kind === 'test' ? endpoint + '/test' : endpoint, {
                method: kind === 'test' ? 'POST' : kind === 'restore' ? 'DELETE' : 'PUT',
                body: JSON.stringify(body), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(kind === 'test' ? Math.min(Number(active.draft.modelRequestTimeoutSeconds || '30') * 1000, 30000) + 15000 : 60000)]),
            });
            if (controller.signal.aborted || requestEpoch !== epoch.current)
                return;
            if (kind === 'test')
                setProbe(result as ModelTestResult);
            else {
                const snapshot = profileView(result as ModelSettingsView);
                setState({ api, name: profileName(snapshot), snapshot, latest: snapshot, draft: createModelDraft(snapshot.settings) });
                setRestoreReview(false);
                setNotice(kind === 'restore' ? moteText("默认项已恢复部署配置，功能分配保持不变。") : moteText("已保存。选择此配置的新请求将立即使用这些设置。"));
                invalidateConfiguration(api);
                onSaved?.(result as ModelSettingsView);onApplied();
            }
        }
        catch (e) {
            if (controller.signal.aborted || requestEpoch !== epoch.current)
                return;
            if (e instanceof ApiError && ['config_conflict','model_settings_conflict'].includes(e.code??'')) {
                setConflict(true);
                setError(errorMessage(e));
            }
            else
                setError(errorMessage(e));
        }
        finally {
            if (!controller.signal.aborted && requestEpoch === epoch.current)
                setOperation(undefined);
        }
    }
    const draft = active?.draft, saved = active?.latest.settings;
    const cliRuntimes = active?.latest.cliRuntimes ?? active?.snapshot.cliRuntimes ?? [];
    const localCli = draft ? isLocalCliProtocol(draft.protocol) : false;
    const selectedCliRuntime = draft?.protocol === 'cli-plugin' ? cliRuntimes.find(item => item.instanceId === draft.pluginInstanceId) : undefined;
    const selectedCatalogModel = localCli ? catalog.find(model => model.id === draft?.model) : undefined;
    const fastSupported = !selectedCatalogModel?.serviceTiers || selectedCatalogModel.serviceTiers.some(tier => normalizeCodexServiceTier(tier) === 'fast');
    const codexChoices = codexReasoningChoices(selectedCatalogModel);
    const codexEffortSupported = draft?.reasoningEffort === 'auto' || codexChoices.options.some(option => option.value === draft?.reasoningEffort);
    const preset = MODEL_PROVIDER_PRESETS.find(p => p.id === draft?.provider);
    const providerSelectValue = draft?.protocol === 'cli-plugin' && draft.pluginInstanceId && cliRuntimes.some(item => item.instanceId === draft.pluginInstanceId)
        ? `cli-plugin:${draft.pluginInstanceId}`
        : (draft?.provider ?? '');
    const openCodeGo = preset?.id === OPENCODE_GO_PROVIDER.id;
    const dirty = active ? modelDraftChanged(active.draft, active.snapshot.settings) || active.name !== profileName(active.snapshot) : false;
    useUnsavedChanges(dirty);
    const localAddress=(()=>{try{return ['127.0.0.1','localhost','[::1]'].includes(new URL(draft?.baseUrl??'').hostname);}catch{return false;}})();
    const addressField=draft&&<label className="preference-field">{moteText('服务地址')}<input aria-label={moteText('模型服务地址')} type="url" autoComplete="off" spellCheck={false} readOnly={openCodeGo} value={draft.baseUrl} onChange={event=>change({baseUrl:event.target.value})}/></label>;
    const credentialChoice = (field: 'apiKeyAction' | 'headersAction' | 'extraBodyAction', label: string, configured: boolean) => <label className="preference-field">{label}<select aria-label={label} value={draft![field]} onChange={e => change({ [field]: e.target.value as CredentialAction, ...(field === 'apiKeyAction' ? { apiKey: '' } : field === 'headersAction' ? { headers: '' } : { extraBody: '' }) })}><option value="keep">{moteText("不改动（")}{configured ? moteText("已配置") : moteText("未配置")}）</option><option value="replace">{moteText("填写新值，替换已有配置")}</option><option value="clear">{moteText("清除已有配置")}</option></select></label>;
    return <>
    <section className="panel config-builder model-settings-editor" aria-label={moteText("模型服务设置")} aria-busy={busy}>
      {profileId===undefined&&<div className="section-heading"><div><h2><SlidersHorizontal size={18}/>{moteText("模型服务")}</h2><p>{moteText("设置连接与默认模型，各模块可选其他模型。")}</p></div><span className="badge muted">{moteText("保存后生效")}</span></div>}
      {!active && loading && <Loading label={moteText('正在读取模型设置…')}/>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {conflict && <button className="button subtle" disabled={busy} onClick={reread}><RotateCcw size={15}/>{moteText("重新读取并还原草稿")}</button>}
      {!active && !loading && <button className="button subtle" onClick={() => setReload(n => n + 1)}>{moteText("重新读取模型设置")}</button>}
      {active && draft && <form noValidate onSubmit={e => { e.preventDefault(); void run('save'); }}>
        <fieldset className="model-settings-fields" disabled={busy}>
          <div className="preference-grid">
            {profileId !== undefined && <label className="preference-field">{moteText("连接名称")}<input aria-label={moteText("连接名称")} maxLength={100} required value={active.name} onChange={e => setState({ ...active, name: e.target.value })}/></label>}
            <label className="preference-field">{moteText("服务商类型")}<select aria-label={moteText("服务商类型")} value={providerSelectValue} onChange={e => {
                const value = e.target.value;
                if (value.startsWith('cli-plugin:')) {
                    const instanceId = value.slice('cli-plugin:'.length);
                    const runtime = cliRuntimes.find(item => item.instanceId === instanceId);
                    change({ provider: 'cli-plugin', protocol: 'cli-plugin', pluginInstanceId: instanceId, baseUrl: '', reasoningEffort: 'auto', allowUnauthenticatedLocal: false, apiKeyAction: 'clear', apiKey: '', headersAction: 'clear', headers: '', extraBodyAction: 'clear', extraBody: '', ...(runtime?.defaultModel ? { model: runtime.defaultModel } : {}) });
                    return;
                }
                const next = MODEL_PROVIDER_PRESETS.find(p => p.id === value);
                if (next)
                    change({ provider: next.id,
                      ...(subscription || next.id === CHATGPT_PROVIDER.id ? { model: '', serviceTier: 'default' as const } : {}),
                      ...(next.id !== 'custom' || subscription ? { baseUrl: next.baseUrl, protocol: next.protocol, pluginInstanceId: next.protocol === 'cli-plugin' ? (cliRuntimes[0]?.instanceId ?? '') : '', reasoningEffort: next.reasoningEffort ?? 'auto', allowUnauthenticatedLocal: next.allowUnauthenticatedLocal ?? false, ...(isLocalCliProtocol(next.protocol) ? { apiKeyAction: 'clear' as const, apiKey: '', headersAction: 'clear' as const, headers: '', extraBodyAction: 'clear' as const, extraBody: '' } : {}), ...(next.protocol === 'cli-plugin' && cliRuntimes[0]?.defaultModel ? { model: cliRuntimes[0].defaultModel } : {}) } : {}) });
            }}>{!preset && <option value={draft.provider}>{moteText("当前自定义服务 ·")}{' '}{draft.provider}</option>}{Object.entries(groupNames).map(([group, name]) => <optgroup key={group} label={moteText(name)}>{MODEL_PROVIDER_PRESETS.filter(p => p.group === group && !(group === 'local' && p.id === 'cli-plugin' && cliRuntimes.length > 0)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}{group === 'local' && cliRuntimes.map(runtime => <option key={`cli-plugin:${runtime.instanceId}`} value={`cli-plugin:${runtime.instanceId}`}>{runtime.name}</option>)}</optgroup>)}</select><small>{selectedCliRuntime?.description || preset?.description || moteText("选择预设后仍可自定义地址、协议与模型名称。")}</small></label>
            {draft.protocol === 'cli-plugin' && <label className="preference-field">{moteText("CLI 插件实例")}<select aria-label={moteText("CLI 插件实例")} value={draft.pluginInstanceId} onChange={e => {
                const instanceId = e.target.value;
                const runtime = cliRuntimes.find(item => item.instanceId === instanceId);
                change({ pluginInstanceId: instanceId, ...(runtime?.defaultModel && !draft.model ? { model: runtime.defaultModel } : {}) });
            }}>{!cliRuntimes.length && <option value="">{moteText("暂无已启用的 CLI 插件")}</option>}{draft.pluginInstanceId && !cliRuntimes.some(item => item.instanceId === draft.pluginInstanceId) && <option value={draft.pluginInstanceId}>{draft.pluginInstanceId} · {moteText("未启用")}</option>}{cliRuntimes.map(runtime => <option key={runtime.instanceId} value={runtime.instanceId}>{runtime.name}</option>)}</select><small>{cliRuntimes.length ? moteText("使用插件中心已启用的本机 CLI 实例；停用后该连接会暂停可用。") : moteText("先在插件中心安装、核验并启用本机 CLI 插件，再回来选择连接与模型。")}{selectedCliRuntime && <> · <a className="text-button" href={pageHash('skills', {tab: 'installed', package: selectedCliRuntime.packageId})}>{moteText('配置插件并发与参数')}</a></>}</small></label>}



          </div>

          {!localCli&&(localAddress?<details className="model-local-address"><summary>{moteText('高级：本机服务地址')}</summary>{addressField}</details>:addressField)}
          {subscription ? (visible && <ChatgptLogin api={api} onConnected={setChatgptConnected}/>) :
            draft.protocol === 'codex-app-server' ? <p className="preference-note">{moteText("使用 Central 所在机器已登录的 Codex，推理由 Codex 服务完成。")}</p> : draft.protocol === 'cli-plugin' ? <p className="preference-note">{moteText("使用 Central 所在机器已登录的 CLI 插件执行任务，登录凭据保留在本机 CLI 中不转发。")}</p> : <div className="model-credential-section"><div className="model-subheading"><h3><KeyRound size={16}/>API key</h3><span className={`badge ${active.snapshot.settings.apiKeyConfigured ? 'green' : 'muted'}`}>{active.snapshot.settings.apiKeyConfigured ? moteText("已配置，不回显") : moteText("未配置")}</span></div>
            <div className="preference-grid">{credentialChoice('apiKeyAction', moteText("API key 操作"), active.snapshot.settings.apiKeyConfigured)}{draft.apiKeyAction === 'replace' && <label className="preference-field">{moteText("新的 API key")}<input aria-label={moteText("新的 API key")} type="password" autoComplete="new-password" spellCheck={false} value={draft.apiKey} onChange={e => change({ apiKey: e.target.value })} placeholder={moteText("输入此服务的 API key")}/><small>{moteText("只保留在当前页面内存，保存后清空输入。")}</small></label>}</div>
          </div>}
          {localCli && catalog.length > 0 && <label className="preference-field">{moteText('快捷选择模型')}<select aria-label={moteText('快捷选择模型')} value={catalog.some(model => model.id === draft.model) ? draft.model : '__custom__'} onChange={event => { if (event.target.value !== '__custom__') change({ model: event.target.value }); }}>{catalog.map(model => <option key={model.id} value={model.id}>{model.name !== model.id ? `${model.name} (${model.id})` : model.id}</option>)}<option value="__custom__">{moteText('自定义 · 在下方填写模型 ID')}</option></select></label>}
          <label className="preference-field model-default-model">{moteText('默认模型')}<input aria-label={moteText('模型名称')} list={'model-catalog-'+(profileId??'default')} autoComplete="off" spellCheck={false} maxLength={512} value={draft.model} onChange={event=>change({model:event.target.value})} placeholder={moteText('选择或填写模型 ID')}/><datalist id={'model-catalog-'+(profileId??'default')}>{catalog.map(model=><option key={model.id} value={model.id}>{model.name}</option>)}</datalist></label>
          <div className="model-catalog-line"><button type="button" className="text-button" disabled={catalogLoading || !ready} aria-busy={catalogLoading} onClick={()=>setCatalogReload(value=>value+1)}>{catalogLoading&&<LoadingRing label={moteText('正在读取模型列表…')}/>}{moteText('读取模型列表')}</button>{catalogError&&<span role="status">{catalogError}</span>}{ready&&!catalogLoading&&!catalogError&&!catalog.length&&<span>{moteText('目录暂无可用模型，可手动填写。')}</span>}</div>
          <details className="model-advanced"><summary>{moteText('高级设置')}</summary>
            <label className="preference-field">{moteText("接口协议")}<select aria-label={moteText("接口协议")} disabled={openCodeGo || subscription} value={draft.protocol} onChange={e => change({ protocol: e.target.value as ModelSettingsDraft['protocol'] })}>{Object.entries(protocolNames).map(([id, name]) => <option key={id} value={id}>{moteText(name)}</option>)}</select>{!openCodeGo && !subscription && <small>{moteText("选择服务支持的协议。高级参数沿用该协议。")}</small>}</label>
          {(selectedCliRuntime?.docsUrl || preset?.docsUrl) && <a className="model-provider-docs" href={selectedCliRuntime?.docsUrl || preset?.docsUrl} target="_blank" rel="noreferrer">{moteText("查看")}{' '}{selectedCliRuntime?.name || preset?.name}{' '}{moteText("接入文档")}<ExternalLink size={13}/></a>}
          <div className="preference-grid">
            {draft.protocol === 'codex-app-server' && <label className="preference-field">{moteText("速度模式")}<select aria-label={moteText("速度模式")} value={draft.serviceTier} onChange={e => change({ serviceTier: e.target.value as ModelSettingsDraft['serviceTier'] })}>
              <option value="default">Standard</option><option value="fast" disabled={!fastSupported}>Fast{!fastSupported ? moteText(" · {0}", moteText("当前模型不支持")) : ''}</option>
            </select><small>{moteText("Fast 加快支持的模型响应，保持所选推理强度，会增加额度或费用消耗。可用性取决于账号、模型和工作区设置。")}{!selectedCatalogModel?.serviceTiers && ' ' + moteText("尚未取得速度档位，可使用测试连接验证。")}</small></label>}
            <label className="preference-field">{moteText("推理强度")}<select aria-label={moteText("推理强度")} value={draft.reasoningEffort} onChange={e => change({ reasoningEffort: e.target.value as ModelSettingsDraft['reasoningEffort'] })}>
              {localCli && codexChoices.known ? <>
                <option value="auto">{moteText(reasoningNames.auto)}{selectedCatalogModel?.defaultReasoningEffort ? moteText(" · {0}: {1}", moteText("目录建议默认"), selectedCatalogModel.defaultReasoningEffort) : ''}</option>
                {codexChoices.options.map(({ value, wire }) => <option key={value} value={value}>{wire}</option>)}
                {!codexEffortSupported && <option value={draft.reasoningEffort} disabled>{draft.reasoningEffort} · {moteText("当前模型不支持")}</option>}
                {codexChoices.unknown.map(wire => <option key={wire} disabled>{wire} · {moteText("当前版本暂不支持")}</option>)}
              </> : localCli ? <>{MODEL_REASONING_EFFORTS.map(id => <option key={id} value={id}>{id === 'auto' ? moteText(reasoningNames.auto) : id === 'off' ? 'none' : id}</option>)}</> : <>{genericReasoningEfforts.map(id => <option key={id} value={id}>{moteText(reasoningNames[id])}</option>)}
                {!genericReasoningEfforts.some(id => id === draft.reasoningEffort) && <option value={draft.reasoningEffort}>{moteText(reasoningNames[draft.reasoningEffort])}</option>}
              </>}
            </select><small>{draft.protocol === 'codex-app-server' ? (codexChoices.known ? moteText("挡位来自所选模型的 Codex 目录。") : moteText("未取得 Codex 模型挡位，以下选项尚未核实。")) : draft.protocol === 'cli-plugin' ? moteText("选择“由模型决定”沿用本机 CLI 默认设置；具体能力取决于所选模型。") : moteText("选择“由模型决定”兼容更多模型；具体能力取决于所选模型。")}</small></label>
            <label className="preference-field">{moteText("单次模型请求超时（秒）")}<input aria-label={moteText("单次模型请求超时（秒）")} type="number" min={5} max={600} step={1} disabled={localCli} value={localCli ? '' : draft.modelRequestTimeoutSeconds} onChange={e => change({ modelRequestTimeoutSeconds: e.target.value })}/><small>{draft.protocol === 'codex-app-server' ? moteText("Codex Server 不暴露内部单次模型生成请求，此项不适用。") : draft.protocol === 'cli-plugin' ? moteText("本机 CLI 内部管理单次生成请求，此项不适用。") : moteText("5–600 秒；只限制一次 Provider API 请求，不包含后续工具循环。")}</small></label>
            <label className="preference-field">{moteText("Agent 总运行超时（秒）")}<input aria-label={moteText("Agent 总运行超时（秒）")} type="number" min={5} max={3600} step={1} placeholder={moteText("可留空")} value={draft.agentTimeoutSeconds} onChange={e => change({ agentTimeoutSeconds: e.target.value })}/><small>{moteText("实际执行时间，不含排队。可留空。")}</small></label>
          </div>
          {!localCli && <div className="preference-advanced">
            <div className="preference-grid"><label className="preference-field">{moteText("输出预算档位")}<select aria-label={moteText("输出预算档位")} value={!customBudget && MODEL_OUTPUT_BUDGETS.some(n => String(n) === draft.maxTokens) ? draft.maxTokens : 'custom'} onChange={e => { setCustomBudget(e.target.value === 'custom'); if (e.target.value !== 'custom')
                change({ maxTokens: e.target.value }); }}>{MODEL_OUTPUT_BUDGETS.map(n => <option key={n} value={n}>{n.toLocaleString(getLocale())} tokens{n === DEFAULT_MODEL_MAX_TOKENS ? moteText(" · 默认") : ''}</option>)}<option value="custom">{moteText("自定义 · 在右侧填写")}</option></select><small>{moteText("常用默认 65,536；选择支持当前预算的模型。")}</small></label><label className="preference-field">{moteText("最大输出 token 数")}<input aria-label={moteText("输出 token 上限")} type="number" min={1} max={128000} value={draft.maxTokens} onChange={e => change({ maxTokens: e.target.value })}/><small>{moteText("1–128000。单次响应 token 上限，包含服务商计入的推理内容。")}</small></label></div>
            <label className="preference-field">{moteText("上下文窗口（tokens）")}
              <input aria-label={moteText("上下文窗口（tokens）")} type="number" {...MODEL_CONTEXT_WINDOW_LIMITS}
                placeholder={moteText("留空自动检测")} value={draft.contextWindow} onChange={e => change({ contextWindow: e.target.value })}/>
            </label>
            <label className="preference-toggle"><span><strong>{moteText("允许本机模型免密访问")}</strong><small>{moteText("只适用于回环地址；容器中的“本机”指容器本身。")}</small></span><input type="checkbox" role="switch" checked={draft.allowUnauthenticatedLocal} onChange={e => change({ allowUnauthenticatedLocal: e.target.checked })}/></label>
            <div className="model-advanced-block">{credentialChoice('headersAction', moteText("自定义请求头操作"), active.snapshot.settings.headersConfigured)}{draft.headersAction === 'replace' && <label className="preference-field">{moteText("自定义请求头 JSON")}<textarea aria-label={moteText("自定义请求头 JSON")} rows={5} autoComplete="off" spellCheck={false} value={draft.headers} onChange={e => change({ headers: e.target.value })} placeholder={'{"X-Custom-Header": "value"}'}/><small>{moteText("名称与值均为字符串；整体替换。已有值不会读取或回显。")}</small></label>}</div>
            <div className="model-advanced-block">{credentialChoice('extraBodyAction', moteText("高级请求参数操作"), active.snapshot.settings.extraBodyConfigured)}{draft.extraBodyAction === 'replace' && <label className="preference-field">{moteText("高级请求参数 JSON")}<textarea aria-label={moteText("高级请求参数 JSON")} rows={6} autoComplete="off" spellCheck={false} value={draft.extraBody} onChange={e => change({ extraBody: e.target.value })} placeholder={'{"temperature": 0.7}'}/><small>{moteText("JSON 整体替换。系统管理必需字段，已有值不回显。")}</small></label>}</div>
          </div>}
          </details>
          {retainedCredentialsNeedConfirmation(draft, active.snapshot.settings) && <label className="model-credential-reuse"><input type="checkbox" checked={draft.allowCredentialReuse} onChange={e => change({ allowCredentialReuse: e.target.checked })}/><span><strong>{moteText("允许在更改后的服务地址复用已保存的凭据")}</strong><small>{moteText("保留的 API key、请求头或高级参数会发往当前地址。也可填写新值或清除旧值。")}</small></span></label>}
        </fieldset>
        <p className="fine-print model-test-explanation">{subscription ? moteText("测试连接会向 Codex 发送少量合成内容并使用 ChatGPT 额度。") : moteText("中央发送少量合成内容，最长等待 30 秒，可能产生费用。测试不读资料库、不保存草稿。")}</p>
        {probe && <div className={`notice ${probe.ok ? 'model-success' : 'error'}`} role="status">{probe.ok && <Check size={16}/>}<span>{probe.message}{Number.isFinite(probe.durationMs) ? moteText("（{0} 秒）", (probe.durationMs / 1000).toFixed(1)) : ''}{probe.ok && dirty && moteText("；保存后才会应用草稿。")}</span></div>}
        {notice && <p className="notice model-success" role="status"><Check size={16}/>{notice}</p>}
        <div className="config-draft-footer"><span>{dirty ? moteText("有未保存的修改，仅保留在当前页面") : moteText("当前没有未保存的修改")}</span><div>
          <button className="button subtle" type="button" disabled={!dirty || busy} onClick={reset}><RotateCcw size={15}/>{moteText("还原草稿")}</button>
          <button className="button subtle" type="button" disabled={busy || !ready || !draft.model.trim()} onClick={() => void run('test')}>{operation === 'test' ? <LoaderCircle size={16} className="spin"/> : <TestTube2 size={16}/>}{moteText("测试连接")}</button>
          <button className="button primary" disabled={!dirty || busy || !ready || (subscription && !draft.model.trim())}>{operation === 'save' ? <LoaderCircle size={16} className="spin"/> : <Save size={16}/>}{moteText("保存并应用")}</button>
        </div></div>
      </form>}
    </section>
    {active && saved && <details className="model-effective-disclosure" open={profileId===undefined?true:undefined}><summary>{moteText("当前生效值")}</summary><section className="panel effective-settings model-effective-settings" aria-label={moteText("当前生效模型配置")}>
      <div className="section-heading"><div><h2>{moteText("当前生效值")}</h2><p>{moteText("来自中央的配置文件；页面和手改文件使用同一份设置。")}</p></div><span className="badge muted">{moteText("只读")}</span></div>
      {([
                [moteText("服务"), saved.protocol === 'cli-plugin' ? (cliRuntimes.find(item => item.instanceId === saved.pluginInstanceId)?.name || saved.pluginInstanceId || moteText("本机 CLI 插件")) : (MODEL_PROVIDER_PRESETS.find(p => p.id === saved.provider)?.name || saved.provider)], [moteText("模型"), saved.model || moteText("未设置（问答与模型回顾关闭）")],
                [moteText("协议"), moteText(protocolNames[saved.protocol])], [moteText("服务地址"), saved.baseUrl], [moteText("推理强度"), moteText(reasoningNames[saved.reasoningEffort])],
                ...(saved.protocol === 'codex-app-server' ? [[moteText("速度模式"), saved.serviceTier === 'fast' ? 'Fast' : 'Standard']] : []),
                ...(saved.contextWindow ? [[moteText("上下文窗口（tokens）"), saved.contextWindow.toLocaleString(getLocale())]] : []),
                [moteText("输出上限 / 超时"), saved.protocol === 'codex-app-server' ? moteText("Codex 管理输出；Agent 总运行超时 {0}", saved.agentTimeoutMs === null ? moteText("未设置") : saved.agentTimeoutMs / 1000 + ' 秒') : saved.protocol === 'cli-plugin' ? moteText("本机 CLI 管理输出；Agent 总运行超时 {0}", saved.agentTimeoutMs === null ? moteText("未设置") : saved.agentTimeoutMs / 1000 + ' 秒') : moteText("{0}；单次模型请求 {1} 秒；Agent 总运行 {2} 秒", saved.maxTokens + ' tokens', saved.modelRequestTimeoutMs === null ? moteText("未设置") : saved.modelRequestTimeoutMs / 1000, saved.agentTimeoutMs === null ? moteText("未设置") : saved.agentTimeoutMs / 1000)],
                ['API key', saved.apiKeyConfigured ? moteText("已配置") : moteText("未配置")], [moteText("自定义请求头"), saved.headersConfigured ? moteText("已配置") : moteText("未配置")], [moteText("高级请求参数"), saved.extraBodyConfigured ? moteText("已配置") : moteText("未配置")],
            ] as const).map(([label, value]) => <div className="effective-field" key={label}><div><strong>{label}</strong></div><div>{value}</div></div>)}
      {profileId === undefined && <div className="model-restore"><button className="button subtle" disabled={busy} onClick={() => setRestoreReview(v => !v)}><RotateCcw size={15}/>{moteText("恢复部署配置")}</button>{restoreReview && <div className="preference-note"><p>{moteText("默认配置恢复为配置文件中的模型部署项，写回同一文件。清空未保存草稿，保留其他预设和功能分配。")}</p><button className="button subtle" disabled={busy} onClick={() => void run('restore')}>{operation === 'restore' ? moteText("正在恢复…") : moteText("确认恢复部署配置")}</button></div>}</div>}
    </section></details>}
  </>;
}
