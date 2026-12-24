import {useContext, useEffect, useRef, useState} from 'react';
import {Monitor, Plus, Smartphone} from 'lucide-react';
import {
  pageHash, pageRoutes, servicesViewSchema,
  type ConnectedDeviceItem, type ConnectionJob, type PluginCenterView, type ServiceItem, type SourceConnection,
} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import {ago, type Api} from '../../api';
import {Loading} from '../../Loading';
import {NavStateContext} from '../../use-nav-state';
import {useForegroundResources} from '../../useForegroundResources';
import {useResource} from '../../useResource';
import {AgentViewLink, AiAccessOverview} from '../agent-access/AiAccessOverview';
import {DeviceSheet, RecordingSourcesSheet} from '../library/DeviceSheet';
import {
  connectionReadState, connectionTarget, refreshConnections, servicesPath, setConnectionEnabled, sourcesPath, type ConnectionTarget,
} from './connection-services';
import type {PageProps} from '../../features/types';
import {useHashChoice} from '../../useHashChoice';
import {OnboardingScan} from './OnboardingScan';
import {readSetup, readSource, Sources} from './Sources';

export const connectionCatalogRoute = pageRoutes.connections + '/add';
const readRecording = (hash: string) => {
  const value = new URLSearchParams(hash.split('?')[1] ?? '').get('recordings');
  return value && /^[a-z0-9][a-z0-9-]{0,63}$/i.test(value) ? value : null;
};

const stateLabels = {
  connected: () => moteText('已连接'), reauth: () => moteText('需要重新授权'),
  error: () => moteText('需要处理'), paused: () => moteText('已暂停'),
};
const deviceStateLabel = (device: ConnectedDeviceItem) => {
  if (device.state === 'paused') return moteText('已暂停');
  if (device.state === 'offline') return moteText('已离线');
  if (device.state === 'error') return moteText('需要处理');
  return device.lastSeenAt ? moteText('在线') : moteText('已连接');
};
const deviceSourceKindLabels = new Map([
  ['coding-agent', () => moteText('编码 Agent 对话')],
  ['local-files', () => moteText('客户端文件')],
  ['local-calendar', () => moteText('本地日历')],
  ['local-meeting-recording', () => moteText('本机会议录音')],
]);
const jobLabels = new Map([
  ['lark-docs', () => moteText('文档')], ['mote.official.notion', () => moteText('页面')],
  ['lark-calendar', () => moteText('日程')], ['google-calendar', () => moteText('日程')],
  ['gmail', () => moteText('邮件')], ['mote.official.slack', () => moteText('消息')], ['mote.official.feishu-session', () => moteText('消息')],
  ['dingtalk.recordings', () => moteText('录音')], ['feishu.recordings', () => moteText('录音')],
]);

function DeviceCard({device, onSettings}: {device: ConnectedDeviceItem; onSettings: (device: ConnectedDeviceItem, opener: HTMLButtonElement) => void}) {
  const localBridge = typeof window === 'undefined' ? undefined : window.moteDesktop;
  const isThisMac = Boolean(localBridge && localBridge.deviceId === device.id);
  const Icon = device.platform === 'android' || device.platform === 'ios' ? Smartphone : Monitor;
  const thisMacLabel = moteText('这台 Mac');
  const hasFacts = Boolean(device.lastSeenAt || device.queueDepth || device.sources.length);

  return <article className="connection-card" data-device-id={device.id} data-state={device.state} data-local-device={isThisMac ? device.id : undefined}>
    <header className="connection-line">
      <div className="connection-service-name">
        <Icon size={18} aria-hidden="true"/>
        <h2>{isThisMac ? thisMacLabel : device.name}</h2>
        {isThisMac && device.name !== thisMacLabel && <code>{device.name}</code>}
      </div>
      <div className="connection-service-state">
        <span className="connection-status" data-state={device.state}>{deviceStateLabel(device)}</span>
      </div>
    </header>
    {hasFacts && <div className="connection-facts">
      <ul aria-label={moteText('设备状态')}>
        {device.lastSeenAt && <li className="connection-job" data-device-fact="seen">{moteText('最近活跃')} · <time dateTime={device.lastSeenAt}>{ago(device.lastSeenAt)}</time></li>}
        {Boolean(device.queueDepth) && <li className="connection-job" data-device-fact="queue">{moteText('待同步 {0} 条', device.queueDepth!)}</li>}
        {device.sources.map(source => <li key={source.id} className="connection-job" data-device-source={source.id}>
          {deviceSourceKindLabels.get(source.kind)?.() ?? source.name}{!source.enabled && <> · {moteText('已暂停')}</>}
        </li>)}
      </ul>
    </div>}
    <div className="connection-actions-inline connection-service-actions">
      {isThisMac && localBridge && <button type="button" data-action="local-window" className="text-button" onClick={() => localBridge.openLocalWindow()}>{moteText('采集与同步')}</button>}
      <a className="text-button" data-action="browse" href={pageHash('library', {deviceId: device.id})}>{moteText('查看资料')}</a>
      <button type="button" data-action="settings" className="text-button" aria-haspopup="dialog" onClick={event => onSettings(device, event.currentTarget)}>{moteText('设置')}</button>
    </div>
  </article>;
}

function Job({job}: {job: ConnectionJob}) {
  const interval = /^(\d+)(m|s)$/.exec(job.every ?? '');
  const every = interval ? (interval[2] === 'm' ? moteText('每 {0} 分钟', interval[1]) : moteText('每 {0} 秒', interval[1])) : job.every;
  const kind = jobLabels.get(job.kind)?.() ?? job.kind;
  return <li className="connection-job" data-job-kind={job.kind}>
    {kind}{every && <> · {every}</>}{job.lastAt && <> · <time dateTime={job.lastAt}>{ago(job.lastAt)}</time></>}
    {job.lastCount !== undefined && <> {moteText('{0} 条', job.lastCount)}</>}
  </li>;
}

function ServiceCard({api, item, target}: {api: Api; item: ServiceItem; target: ConnectionTarget}) {
  type Status = {api: Api; busy?: true; failed?: true; count?: number; synced?: true};
  const [status, setStatus] = useState<Status>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {request.current?.abort(); request.current = null;}, [api]);
  const current = status?.api === api ? status : undefined;
  const {settings, sync, control} = target;
  const canSync = Boolean(sync && item.actions.includes('sync'));
  const canDryRun = item.actions.includes('dry-run');
  const canReauthorize = Boolean(settings && item.actions.includes('reauth'));
  const pause = item.actions.includes('pause');
  const toggle = Boolean(control && (pause || item.actions.includes('resume')));

  async function run(action: 'sync' | 'dry-run' | 'toggle') {
    if (request.current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    request.current = controller;
    setStatus({api, busy: true});
    try {
      let next: Status = {api};
      if (action === 'dry-run') {
        const result = await api.request<{count: number}>(`${servicesPath}/${encodeURIComponent(item.id)}/dry-run`, {method: 'POST', body: '{}', signal});
        if (!Number.isSafeInteger(result.count) || result.count < 0) throw new Error('Invalid dry-run count');
        next = {api, count: result.count};
      } else if (action === 'sync' && sync) {
        await api.request(sync, {method: 'POST', body: '{}', signal});
        next = {api, synced: true};
      } else if (action === 'toggle' && control) {
        await setConnectionEnabled(api, control, !pause, signal);
      }
      if (!controller.signal.aborted) setStatus(next);
    } catch {
      if (!controller.signal.aborted) setStatus({api, failed: true});
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (action !== 'dry-run') refreshConnections(api, action === 'toggle' && control?.packageId ? '/api/plugins' : sourcesPath);
      }
    }
  }

  return <article className="connection-card" data-service-id={item.id} data-state={item.state}>
    <header className="connection-line">
      <div className="connection-service-name"><h2>{item.name}</h2> <code>{item.id}</code></div>
      <div className="connection-service-state">
        <span className="connection-status" data-state={item.state}>{stateLabels[item.state]()}</span>
        {toggle && <button className="connection-switch" type="button" role="switch" aria-checked={pause} aria-label={item.name}
          disabled={current?.busy} onClick={() => void run('toggle')}/>}
      </div>
    </header>
    {(item.jobs.length > 0 || item.tools.length > 0) && <div className="connection-facts">
      {item.jobs.length > 0 && <ul aria-label={moteText('取数任务')}>{item.jobs.map((job, index) => <Job key={`${job.kind}:${index}`} job={job}/>)}</ul>}
      {item.tools.length > 0 && <ul aria-label={moteText('助理工具')}>{item.tools.map(tool => <li key={tool} className="connection-tool"><code>{tool}</code></li>)}</ul>}
    </div>}
    {(canSync || canDryRun || canReauthorize || settings) && <div className="connection-actions-inline connection-service-actions">
      {canSync && <button data-action="sync" className="text-button" disabled={current?.busy} onClick={() => void run('sync')}>{moteText('立即同步')}</button>}
      {canDryRun && <button data-action="dry-run" className="text-button" disabled={current?.busy} onClick={() => void run('dry-run')}>{moteText('试运行')}</button>}
      {canReauthorize && <a className="text-button" data-action="reauth" href={settings}>{moteText('重新授权')}</a>}
      {settings && <a className="text-button" data-action="settings" href={settings}>{moteText('设置')}</a>}
    </div>}
    {current?.failed ? <p role="alert">{moteText('操作失败')}</p> : current?.count !== undefined
      ? <p role="status">{moteText('试运行 · {0} 条', current.count)}</p> : current?.synced && <p role="status">{moteText('已发起同步')}</p>}
  </article>;
}

export function ConnectionsPage({api, onOpen}: {api: Api; onOpen?: (ref: string) => void}) {
  const revisions = useContext(NavStateContext)?.revisions;
  const navRevision = revisions ? `${revisions.plugins}:${revisions.sources}` : undefined;
  const services = useResource<unknown>(api, servicesPath, 30_000, navRevision);
  useForegroundResources(api, [servicesPath]);
  const sources = useResource<{items: SourceConnection[]}>(api, sourcesPath);
  const plugins = useResource<PluginCenterView>(api, '/api/plugins', undefined, revisions?.plugins);
  const [deviceSheet, setDeviceSheet] = useState<{api: Api; deviceId: string; opener: HTMLButtonElement}>();
  const parsed = services.data !== undefined && servicesViewSchema.safeParse(services.data);
  const view = !services.error && parsed && parsed.success ? parsed.data : undefined;
  const sourceItems = sources.error ? [] : sources.data?.items ?? [];
  const contributions = plugins.error ? [] : plugins.data?.sourceContributions ?? [];
  const devices = view?.devices ?? [];
  const cards = view?.services.flatMap(item => {
    if (item.kind !== 'service') return [];
    const target = connectionTarget(item, sourceItems, contributions);
    return target ? [{item, target}] : [];
  }) ?? [];
  const access = view?.services.filter(item => item.kind === 'ai-access') ?? [];
  const activeDevice = deviceSheet?.api === api ? devices.find(device => device.id === deviceSheet.deviceId) : undefined;
  const failure = services.error ? connectionReadState(services.error) : parsed && !parsed.success ? 'failed' : undefined;
  const hasContent = devices.length > 0 || cards.length > 0 || access.length > 0;
  const loading = !failure && (!view || !hasContent && (sources.loading || plugins.loading));

  return <section className="connections-overview" aria-labelledby="connections-heading" data-state={failure ?? (loading ? 'loading' : sources.error ? 'partial' : 'ready')}>
    <header className="connection-line connections-heading">
      <h1 id="connections-heading">{moteText('连接')}</h1>
      <div className="connection-actions-inline">
        {view && !loading && !hasContent && <AgentViewLink api={api}/>}
        <a className="button" href={'#/' + connectionCatalogRoute}><Plus size={16} aria-hidden="true"/>{moteText('新建')}</a>
      </div>
    </header>
    {loading && <Loading/>}
    {failure && <p className="connection-feedback" role="alert">{failure === 'expired' ? moteText('已失效') : failure === 'offline' ? moteText('没连上') : moteText('读取失败')}
      {' '}<button className="text-button" onClick={services.refresh}>{moteText('重试')}</button>
    </p>}
    {view && Boolean(sources.error) && <p className="connection-feedback" role="alert">{moteText('部分内容读取失败')}
      {' '}<button className="text-button" onClick={sources.refresh}>{moteText('重试')}</button>
    </p>}
    {view && (hasContent ? <>
      {devices.length > 0 && <section className="connection-section connection-devices" aria-labelledby="connection-devices-title">
        <header className="connection-line connection-section-head">
          <h2 id="connection-devices-title">{moteText('我的设备')}</h2>
          <a className="text-button" href={'#/' + pageRoutes.connections + '/pair'}><Plus size={15} aria-hidden="true"/>{moteText('连接设备')}</a>
        </header>
        <div className="connection-service-list">
          {devices.map(device => <DeviceCard key={device.id} device={device} onSettings={(chosen, opener) => setDeviceSheet({api, deviceId: chosen.id, opener})}/>)}
        </div>
      </section>}
      {cards.length > 0 && <section className="connection-section connection-services" aria-labelledby="connection-services-title">
        <header className="connection-line connection-section-head">
          <h2 id="connection-services-title">{moteText('外部服务')}</h2>
        </header>
        <div className="connection-service-list">
          {cards.map(({item, target}) => <ServiceCard key={item.id} api={api} item={item} target={target}/>)}
        </div>
      </section>}
      <AiAccessOverview api={api} items={access} onRevoked={() => refreshConnections(api, '/api/connections')}/>
      <OnboardingScan api={api} sources={sourceItems} disabled={sources.loading || Boolean(sources.error)}/>
    </> : !loading && !sources.error && <p className="connection-empty" role="status">{moteText('还没有连接')}</p>)}
    {deviceSheet?.api === api && activeDevice && <DeviceSheet
      api={api}
      name={activeDevice.name}
      syncMode={activeDevice.syncMode}
      connectionIds={activeDevice.connectionIds}
      opener={deviceSheet.opener}
      fallbackFocus={null}
      onOpen={onOpen}
      onClose={() => setDeviceSheet(undefined)}
      onRevoked={() => {
        setDeviceSheet(undefined);
        refreshConnections(api, '/api/connections');
      }}
    />}
  </section>;
}

export function ConnectionWorkspace({api, onOpen, onPage}: PageProps) {
  const [source] = useHashChoice('sourceId', readSource);
  const [setup] = useHashChoice('setup', readSetup);
  const [recording, chooseRecording] = useHashChoice('recordings', readRecording);
  if (source || setup) return <Sources api={api} onOpen={onOpen} onImport={() => onPage('imports')}/>;
  return <>
    <ConnectionsPage api={api} onOpen={onOpen}/>
    {recording && <RecordingSourcesSheet
      api={api}
      initialProvider={recording !== '1' ? recording : undefined}
      opener={null}
      fallbackFocus={null}
      onClose={() => {
        chooseRecording(null);
        refreshConnections(api, sourcesPath);
      }}
      onOpen={onOpen}
    />}
  </>;
}
