import { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, GitCompareArrows } from 'lucide-react';
import { getLocale, moteText } from '@mote/shared/i18n';
import {
  LIFE_PULSE_NAVIGATION, type LifePulseAnalyzeResponse, type LifePulseCompareMode, type LifePulseGranularity,
  type LifePulseSummaryResponse,
} from '@mote/shared/life-pulse';
import { errorMessage, isAbortError, type Api } from '../../api';
import { Loading } from '../../Loading';
import { resources } from '../../resource-cache';
import { useResource } from '../../useResource';
import { PulseKpiStrip } from './PulseKpiStrip';
import { PulseCharts } from './PulseCharts';
import { PulseBriefPanel } from './PulseBriefPanel';
import { EvidenceDrawer, type EvidenceSelection } from './EvidenceDrawer';

const length = { day: 10, month: 7, year: 4 };

function move(date: string, unit: LifePulseGranularity, step: number) {
  const [year, month, day] = date.split('-').map(Number);
  const y = year + (unit === 'year' ? step : 0);
  const m = month + (unit === 'month' ? step : 0);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d = unit === 'day' ? day + step : Math.min(day, last);
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

export function LifePulsePage({ api, onOpen, revision }: { api: Api; onOpen: (ref: string) => void; revision?: number }) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const [granularity, setGranularity] = useState<LifePulseGranularity>('month');
  const [compare, setCompare] = useState<LifePulseCompareMode>('previous');
  const [date, setDate] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: tz }));
  const [selection, setSelection] = useState<EvidenceSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const controller = useRef<AbortController | null>(null);
  const period = date.slice(0, length[granularity]);
  const path = `/api/plugins/life-pulse/summary?${new URLSearchParams({ granularity, period, compare, tz })}`;
  const summary = useResource<LifePulseSummaryResponse>(api, path, 60_000, revision);
  const data = summary.data;
  const today = data?.today ?? new Date().toLocaleDateString('en-CA', { timeZone: tz });
  const labels = { day: moteText('日'), month: moteText('月'), year: moteText('年') };
  const back = { day: moteText('回到今天'), month: moteText('回到本月'), year: moteText('回到今年') };
  const dateLabel = new Date(date).toLocaleDateString(getLocale(), {
    year: 'numeric', month: granularity === 'year' ? undefined : 'short',
    day: granularity === 'day' ? 'numeric' : undefined, timeZone: 'UTC',
  });

  useEffect(() => {
    setNotice('');
    setBusy(false);
    return () => { controller.current?.abort(); };
  }, [api, period, tz]);

  function navigate(next: string, unit = granularity) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(next) || next < '1001-01-01' || next > '9998-12-31') return;
    setSelection(null);
    setDate(next);
    setGranularity(unit);
  }

  async function analyze() {
    if (!data || busy) return;
    const run = new AbortController();
    controller.current = run;
    setBusy(true);
    setNotice('');
    try {
      const result = await api.request<LifePulseAnalyzeResponse>('/api/plugins/life-pulse/analyze', {
        method: 'POST', signal: run.signal,
        body: JSON.stringify({ granularity, period, timeZone: tz, force: !!data.brief }),
      });
      if (run.signal.aborted) return;
      setNotice(result.reason ?? (result.analyzed ? moteText('简报已更新。') : moteText('已是最新简报。')));
      resources(api).invalidate(key => key.startsWith('/api/plugins/life-pulse/'));
    } catch (error) {
      if (!run.signal.aborted && !isAbortError(error)) setNotice(errorMessage(error));
    } finally {
      if (!run.signal.aborted) setBusy(false);
    }
  }

  return <div className="life-pulse">
    <header className="lp-between lp-header">
      <div>
        <div className="lp-row"><h1>{LIFE_PULSE_NAVIGATION.label()}</h1>
          {getLocale() === 'zh-CN' && <span className="lp-name">Life Pulse</span>}
        </div>
        <small className="lp-row"><i className="lp-dot lp-insight"/>{moteText('实时统计')} · {tz}</small>
      </div>
      <div className="lp-row lp-controls">
        <div className="lp-segment" role="group" aria-label={moteText('时间粒度')}>
          {(['day', 'month', 'year'] as const).map(unit => <button type="button" key={unit} aria-pressed={granularity === unit}
            onClick={() => navigate(date, unit)}>{labels[unit]}</button>)}
        </div>
        <div className="lp-period">
          <button aria-label={moteText('上一期')} onClick={() => navigate(move(date, granularity, -1))}><ChevronLeft size={16}/></button>
          <label className="lp-row"><CalendarDays size={15}/>{dateLabel}<ChevronDown size={13}/>
            <input type="date" aria-label={moteText('选择日期')} min="1001-01-01" max="9998-12-31" value={date}
              onChange={e => navigate(e.currentTarget.value)}/>
          </label>
          <button aria-label={moteText('下一期')} onClick={() => navigate(move(date, granularity, 1))}><ChevronRight size={16}/></button>
        </div>
        <label className="lp-row lp-select"><GitCompareArrows size={15}/>
          <select aria-label={moteText('对比基准')} value={compare} onChange={e => setCompare(e.target.value as LifePulseCompareMode)}>
            <option value="none">{moteText('不对比')}</option>
            <option value="previous">{moteText('对比上期')}</option>
            <option value="year_ago">{moteText('对比去年同期')}</option>
          </select>
        </label>
        {period !== today.slice(0, period.length) &&
          <button className="text-button" onClick={() => navigate(today)}>{back[granularity]}</button>}
      </div>
    </header>
    {summary.error !== undefined && !isAbortError(summary.error) && <div role="alert" className="lp-between">
      {errorMessage(summary.error)}<button className="button" onClick={() => summary.refresh()}>{moteText('重试')}</button>
    </div>}
    {summary.loading && !data && <Loading rows={5}/>}
    {data && <>
      <PulseKpiStrip data={data} onMetric={metric => setSelection({ metric })}/>
      <div className="lp-layout">
        <PulseCharts data={data} onDay={date => setSelection({ date })} onMonth={date => navigate(date, 'month')}
          onItem={item => setSelection({ title: item.title, ids: [item.id] })} onHour={hour => setSelection({ date, hour })}/>
        <PulseBriefPanel data={data} busy={busy} notice={notice} analyze={analyze}
          onEvidence={(title, ids) => setSelection({ title, ids })}/>
      </div>
      {selection && <EvidenceDrawer api={api} data={data} selection={selection} onClose={() => setSelection(null)}
        onDay={date => navigate(date, 'day')} onOpen={onOpen}/>}
    </>}
  </div>;
}
