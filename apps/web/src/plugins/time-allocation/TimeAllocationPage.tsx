import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, RotateCcw, Sparkles } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import {
  TIME_ALLOCATION_CATEGORIES,
  type TimeAllocationAnalyzeResponse,
  type TimeAllocationCategory,
  type TimeAllocationSummaryResponse,
} from '@mote/shared/time-allocation';
import { errorMessage, isAbortError, type Api } from '../../api';
import { Loading } from '../../Loading';

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function localToday(tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const y = parts.find(p => p.type === 'year')?.value ?? '2026';
  const m = parts.find(p => p.type === 'month')?.value ?? '01';
  const d = parts.find(p => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function shiftDate(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function formatDuration(ms: number): string {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function categoryLabel(category: TimeAllocationCategory): string {
  switch (category) {
    case 'work': return moteText('工作创作');
    case 'communication': return moteText('沟通协作');
    case 'learning': return moteText('学习阅读');
    case 'shopping': return moteText('购物消费');
    case 'entertainment': return moteText('影音娱乐');
    case 'life': return moteText('生活工具');
    default: return moteText('其他');
  }
}

const CAT_COLORS: Record<TimeAllocationCategory, string> = {
  work: '#2563eb',
  communication: '#0891b2',
  learning: '#16a34a',
  shopping: '#ea580c',
  entertainment: '#9333ea',
  life: '#ca8a04',
  other: '#64748b',
};

export function TimeAllocationPage({ api }: { api: Api }) {
  const tz = useMemo(() => browserTimeZone(), []);
  const today = useMemo(() => localToday(tz), [tz]);
  const [from, setFrom] = useState(() => shiftDate(today, -6));
  const [to, setTo] = useState(today);
  const [data, setData] = useState<TimeAllocationSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadControllerRef = useRef<AbortController | null>(null);
  const analyzeControllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({ from, to, tz });
      const res = await api.request<TimeAllocationSummaryResponse>(`/api/plugins/time-allocation/summary?${qs}`, { signal: effectiveSignal });
      if (effectiveSignal.aborted) return;
      setData(res);
    } catch (err) {
      if (!effectiveSignal.aborted && !isAbortError(err)) setError(errorMessage(err));
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
        if (!effectiveSignal.aborted) setLoading(false);
      }
    }
  }, [api, from, to, tz]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => { controller.abort(); loadControllerRef.current?.abort(); };
  }, [load]);

  useEffect(() => () => { analyzeControllerRef.current?.abort(); }, [api]);

  const runAnalyze = async (force = false) => {
    analyzeControllerRef.current?.abort();
    const controller = new AbortController();
    analyzeControllerRef.current = controller;
    setAnalyzing(true);
    setError('');
    setNotice('');
    try {
      const res = await api.request<TimeAllocationAnalyzeResponse>('/api/plugins/time-allocation/analyze', {
        method: 'POST',
        body: JSON.stringify({ from, to, timeZone: tz, force }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const baseNotice = res.analyzedDates.length > 0
        ? moteText('已完成时间分配洞察（分析 {0} 天）', String(res.analyzedDates.length))
        : moteText('当前范围无需更新');
      setNotice(
        res.truncatedDays && res.cappedFrom
          ? `${baseNotice} · ${moteText('单次最多分析最近 31 天（自 {0} 起，略过更早的 {1} 天）。', res.cappedFrom, String(res.truncatedDays))}`
          : baseNotice,
      );
      if (res.failed.length) setError(res.failed.map(f => `${f.date}: ${f.reason}`).join('; '));
      await load(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) setError(errorMessage(err));
    } finally {
      if (analyzeControllerRef.current === controller) {
        analyzeControllerRef.current = null;
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    }
  };

  const setOverride = async (appId: string, category: TimeAllocationCategory) => {
    try {
      await api.request('/api/plugins/time-allocation/overrides', {
        method: 'PUT',
        body: JSON.stringify({ appId, category }),
      });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="page-shell time-plugin-page">
      <style>{`
        .time-plugin-page { max-width: 1080px; margin: 0 auto; padding: 24px 20px 64px; display: flex; flex-direction: column; gap: 18px; }
        .ta-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
        .ta-head h1 { margin: 0; font-size: 22px; display: flex; align-items: center; gap: 8px; }
        .ta-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .ta-controls input, .ta-row select { padding: 6px 10px; border-radius: var(--mote-radius-control, 8px); border: 1px solid var(--mote-control-border, #e2e8f0); background: var(--mote-surface, #fff); color: inherit; }
        .ta-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
        .ta-card { padding: 14px 16px; border-radius: var(--mote-radius-container, 12px); border: 1px solid var(--mote-hair, #e2e8f0); background: var(--mote-surface, #fff); }
        .ta-card small { color: var(--mote-muted, #64748b); display: block; margin-bottom: 4px; }
        .ta-card strong { font-size: 20px; }
        .ta-bar { display: flex; height: 14px; border-radius: var(--mote-radius-indicator, 999px); overflow: hidden; background: var(--mote-fill, #e2e8f0); margin-top: 10px; }
        .ta-legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 10px; font-size: 13px; }
        .ta-dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; }
        .ta-list { display: flex; flex-direction: column; gap: 10px; }
        .ta-row { padding: 12px 14px; border-radius: var(--mote-radius-container, 12px); border: 1px solid var(--mote-hair, #e2e8f0); background: var(--mote-surface, #fff); display: flex; justify-content: space-between; align-items: center; gap: 12px; }
      `}</style>

      <header className="ta-head">
        <div>
          <h1><Clock size={20} />{moteText('时间分配')}</h1>
          <small className="muted">{moteText('基于手机与电脑实测使用时长与上下文，呈现每日工作、沟通与娱乐分布')}</small>
        </div>
        <div className="ta-controls">
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label={moteText('开始日期')} />
          <span>—</span>
          <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label={moteText('结束日期')} />
          <button type="button" className="button primary" disabled={analyzing || !data?.modelConfigured} onClick={() => void runAnalyze(false)}>
            <Sparkles size={15} />{analyzing ? moteText('分析中…') : moteText('AI 洞察分析')}
          </button>
          <button type="button" className="button subtle" disabled={analyzing || !data?.modelConfigured} onClick={() => void runAnalyze(true)}>
            <RotateCcw size={14} />{moteText('重新分析')}
          </button>
          {data && !data.modelConfigured && (
            <a className="text-button" href="#/system/models">{moteText('前往模型与服务配置')}</a>
          )}
        </div>
      </header>

      {error && <div className="notice error" role="alert">{error}</div>}
      {notice && <div className="notice" role="status">{notice}</div>}

      {loading && !data ? <Loading /> : data && (
        <>
          <section className="ta-cards">
            <div className="ta-card">
              <small>{moteText('实测总时长')}</small>
              <strong>{formatDuration(data.totalMeasuredMs)}</strong>
            </div>
            <div className="ta-card">
              <small>{moteText('媒体播放时长')}</small>
              <strong>{formatDuration(data.totalMediaPlaybackMs)}</strong>
            </div>
            <div className="ta-card">
              <small>{moteText('工作与学习')}</small>
              <strong>{formatDuration((data.categories.work ?? 0) + (data.categories.learning ?? 0))}</strong>
            </div>
            <div className="ta-card">
              <small>{moteText('影音与购物')}</small>
              <strong>{formatDuration((data.categories.entertainment ?? 0) + (data.categories.shopping ?? 0))}</strong>
            </div>
          </section>

          <section className="ta-card">
            <strong>{moteText('分类占比')}</strong>
            <div className="ta-bar">
              {data.totalMeasuredMs > 0 && TIME_ALLOCATION_CATEGORIES.map(cat => {
                const ms = data.categories[cat] ?? 0;
                if (!ms) return null;
                return (
                  <span
                    key={cat}
                    style={{ width: `${(ms / data.totalMeasuredMs) * 100}%`, background: CAT_COLORS[cat] }}
                    title={`${categoryLabel(cat)} ${formatDuration(ms)}`}
                  />
                );
              })}
            </div>
            <div className="ta-legend">
              {TIME_ALLOCATION_CATEGORIES.map(cat => (
                <span key={cat}>
                  <span className="ta-dot" style={{ background: CAT_COLORS[cat] }} />
                  {categoryLabel(cat)}: {formatDuration(data.categories[cat] ?? 0)}
                </span>
              ))}
            </div>
          </section>

          {data.days.some(d => d.summary || d.focusInsight) && (
            <section className="ta-list">
              {data.days.filter(d => d.summary || d.focusInsight).slice(0, 5).map(day => (
                <article key={day.date} className="ta-card">
                  <strong>{day.date}</strong> · <span className="muted">{formatDuration(day.totalMeasuredMs)}</span>
                  {day.summary && <p style={{ margin: '6px 0 4px' }}>{day.summary}</p>}
                  {day.focusInsight && <small>{day.focusInsight}</small>}
                </article>
              ))}
            </section>
          )}

          <section className="ta-list">
            {data.topApps.length === 0 ? (
              <div className="ta-card muted">{moteText('该时间段暂无实测应用时长数据。')}</div>
            ) : data.topApps.map(app => (
              <article key={`${app.platform}:${app.appId}`} className="ta-row">
                <div>
                  <strong>{app.appName}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{app.appId} · {app.platform}</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <strong>{formatDuration(app.durationMs)}</strong>
                  <select
                    value={app.category}
                    aria-label={`${app.appName} ${moteText('分类')}`}
                    onChange={e => void setOverride(app.appId, e.target.value as TimeAllocationCategory)}
                  >
                    {TIME_ALLOCATION_CATEGORIES.map(c => <option key={c} value={c}>{categoryLabel(c)}</option>)}
                  </select>
                </div>
              </article>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
