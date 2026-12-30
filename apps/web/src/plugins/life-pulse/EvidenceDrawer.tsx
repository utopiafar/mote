import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, ArrowUpRight, X } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import type { LifePulseCounts, LifePulseDayEvidenceResponse, LifePulseEvidenceItem, LifePulseSummaryResponse } from '@mote/shared/life-pulse';
import { type Api, errorMessage } from '../../api';
import { containDialogFocus } from '../../dialog-focus';
import { Loading } from '../../Loading';
import { useOverlayBack } from '../../useOverlayBack';
import { useResource } from '../../useResource';
import { clockTime } from './PulseCharts';
import { metrics } from './PulseKpiStrip';

export type EvidenceSelection =
  | { date: string; hour?: number }
  | { title: string; ids: string[] }
  | { metric: keyof LifePulseCounts };

function MetricDetail({ data, metric }: { data: LifePulseSummaryResponse; metric: keyof LifePulseCounts }) {
  const { value, previousValue, delta } = data.kpis[metric];
  return <>
    <p>{metrics().find(m => m.key === metric)?.meaning}</p>
    <div className="lp-between"><span>{data.periodKey}</span><b>{value}</b></div>
    {previousValue !== null && <>
      <div className="lp-between"><span>{data.comparePeriodKey}</span><b>{previousValue}</b></div>
      <div className="lp-between"><span>{moteText('变化量')}</span><b>{delta! > 0 ? '+' : ''}{delta}</b></div>
    </>}
  </>;
}

// The shared reader accepts capture and memory refs. Resolve a card through
// the owner card API first, then open its original evidence just like the feed.
function CardDetail({ api, id, open }: { api: Api; id: string; open: (ref: string) => void }) {
  const query = new URLSearchParams({ scope: JSON.stringify({ kind: 'all' }) });
  const detail = useResource<{ body: string; evidence: Array<{ ref?: string; id: string }> }>(
    api, `/api/assistant-cards/${encodeURIComponent(id)}?${query}`,
  );
  if (detail.error) return <small role="alert">{errorMessage(detail.error)}</small>;
  if (!detail.data) return <Loading rows={1}/>;
  return <div><p>{detail.data.body}</p>{detail.data.evidence.map((entry, i) =>
    <button key={i} className="text-button" onClick={() => open(entry.ref || `capture:${entry.id}`)}>
      {moteText('查看原始记录 {0}', i + 1)} <ArrowUpRight size={13}/>
    </button>)}</div>;
}

export function EvidenceDrawer({ api, data, selection, onOpen, onClose, onDay }: {
  api: Api; data: LifePulseSummaryResponse; selection: EvidenceSelection;
  onOpen: (ref: string) => void; onClose: () => void; onDay: (date: string) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [cardId, setCardId] = useState('');
  const date = 'date' in selection ? selection.date : undefined;
  const hour = 'hour' in selection ? selection.hour : undefined;
  const { timeZone } = data;
  const day = useResource<LifePulseDayEvidenceResponse>(api,
    date ? `/api/plugins/life-pulse/evidence?${new URLSearchParams({ date, tz: timeZone })}` : null);
  const title = 'metric' in selection ? metrics().find(item => item.key === selection.metric)?.label :
    'title' in selection ? selection.title : moteText('当日证据');
  const items = 'ids' in selection ? selection.ids.map(id => data.evidenceIndex[id]).filter(Boolean)
    : (day.data?.items ?? []).filter(item => hour === undefined || Number(clockTime(item.occurredAt, timeZone).slice(0, 2)) === hour);
  const kinds = { capture: moteText('记录'), document: moteText('文档'), conversation: moteText('对话'),
    memory: moteText('记忆'), card: moteText('洞察卡片') };
  const open = (ref: string) => { onClose(); onOpen(ref); };
  function inspect(item: LifePulseEvidenceItem) {
    const target = item.openTarget;
    if (!target) return;
    if (target.kind === 'card') setCardId(cardId === target.id ? '' : target.id);
    else open(`${target.kind}:${target.id}`);
  }
  useOverlayBack(onClose);
  useLayoutEffect(() => containDialogFocus(panel.current!, document.activeElement as HTMLElement | null), []);
  return createPortal(<div className="lp-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={panel} className="lp-drawer" role="dialog" aria-modal="true" aria-label={title}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div className="lp-between">
        <h2>{title}</h2><button className="button subtle" aria-label={moteText('关闭')} onClick={onClose}><X size={17}/></button>
      </div>
      <div className="lp-drawer-body">
        {'metric' in selection ? <MetricDetail data={data} metric={selection.metric}/> : <>
          {date && <h3>{date} {hour !== undefined && `${String(hour).padStart(2, '0')}:00`}</h3>}
          {day.data && hour === undefined && <div className="lp-counts">
            {metrics().map(({ key, label }) => <div key={key}><small>{label}</small><b>{day.data!.counts[key]}</b></div>)}
          </div>}
          {day.data?.brief && hour === undefined && <p>{day.data.brief.headline}</p>}
          {day.error ? <p role="alert">{errorMessage(day.error)}</p> : day.loading && !day.data ? <Loading/> :
            !items.length ? <p>{moteText('这里还没有可查看的证据。')}</p> :
            items.map(item => <article className="lp-evidence" key={item.id}>
              <div className="lp-row">
                <span className="lp-tag">{kinds[item.kind]}</span>
                <small>{item.sourceLabel} {item.status === 'resolved' && moteText('已解决')}{item.status === 'open' && moteText('未解决')}</small>
                <time>{new Date(item.occurredAt).toLocaleDateString('en-CA', { timeZone })} {clockTime(item.occurredAt, timeZone)}</time>
              </div>
              {item.openTarget ? <button className="lp-row" onClick={() => inspect(item)}>
                {item.title}<ArrowUpRight size={15}/>
              </button> : <b>{item.title}</b>}
              {item.openTarget?.kind === 'card' && cardId === item.openTarget.id ?
                <CardDetail api={api} id={cardId} open={open}/> : item.excerpt !== item.title && <p>{item.excerpt}</p>}
            </article>)}
        </>}
      </div>
      {date && data.granularity !== 'day' && <button className="button primary" onClick={() => onDay(date)}>
        {moteText('进入该日视图')}<ArrowRight size={15}/>
      </button>}
    </div>
  </div>, document.body);
}
