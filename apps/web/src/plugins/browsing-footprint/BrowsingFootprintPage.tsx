import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Globe, RotateCcw, Sparkles, Trash2 } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import {
  BROWSING_ITEM_KINDS,
  type BrowsingAnalyzeResponse,
  type BrowsingFootprintSummaryResponse,
  type BrowsingItemKind,
} from '@mote/shared/browsing-footprint';
import { errorMessage, isAbortError, type Api } from '../../api';
import { Loading } from '../../Loading';
import { resources } from '../../resource-cache';
import { useResource } from '../../useResource';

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

function kindLabel(kind: BrowsingItemKind): string {
  switch (kind) {
    case 'post': return moteText('帖子');
    case 'product': return moteText('商品');
    case 'article': return moteText('文章');
    case 'video': return moteText('视频');
    case 'webpage': return moteText('页面');
    case 'chat_topic': return moteText('对话主题');
    default: return moteText('其他');
  }
}

export function BrowsingFootprintPage({
  api,
  onOpen,
}: {
  api: Api;
  onOpen: (ref: string) => void;
}) {
  const tz = useMemo(() => browserTimeZone(), []);
  const today = useMemo(() => localToday(tz), [tz]);
  const [from, setFrom] = useState(() => shiftDate(today, -6));
  const [to, setTo] = useState(today);
  const [kindFilter, setKindFilter] = useState<BrowsingItemKind | 'all'>('all');
  const summaryPath = useMemo(() => {
    const qs = new URLSearchParams({ from, to, tz });
    return `/api/plugins/browsing-footprint/summary?${qs}`;
  }, [from, to, tz]);
  const summary = useResource<BrowsingFootprintSummaryResponse>(api, summaryPath);
  const data = summary.data ?? null;
  const loading = summary.loading && !data;
  const [analyzing, setAnalyzing] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const error = actionError || (summary.error !== undefined && !isAbortError(summary.error) ? errorMessage(summary.error) : '');

  const analyzeControllerRef = useRef<AbortController | null>(null);

  useEffect(() => { setActionError(''); }, [api, summaryPath]);
  useEffect(() => () => { analyzeControllerRef.current?.abort(); }, [api]);

  const invalidateSummary = () => {
    resources(api).invalidate(key => key.startsWith('/api/plugins/browsing-footprint/summary'));
  };

  const runAnalyze = async (force = false) => {
    analyzeControllerRef.current?.abort();
    const controller = new AbortController();
    analyzeControllerRef.current = controller;
    setAnalyzing(true);
    setActionError('');
    setNotice('');
    try {
      const res = await api.request<BrowsingAnalyzeResponse>('/api/plugins/browsing-footprint/analyze', {
        method: 'POST',
        body: JSON.stringify({ from, to, timeZone: tz, force }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const baseNotice = res.analyzedDates.length > 0
        ? moteText('已完成浏览足迹整理（分析 {0} 天，保存 {1} 条）', String(res.analyzedDates.length), String(res.itemsSaved))
        : moteText('当前范围无需更新');
      setNotice(
        res.truncatedDays && res.cappedFrom
          ? `${baseNotice} · ${moteText('单次最多分析最近 31 天（自 {0} 起，略过更早的 {1} 天）。', res.cappedFrom, String(res.truncatedDays))}`
          : baseNotice,
      );
      if (res.failed.length) setActionError(res.failed.map(f => `${f.date}: ${f.reason}`).join('; '));
      invalidateSummary();
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) setActionError(errorMessage(err));
    } finally {
      if (analyzeControllerRef.current === controller) {
        analyzeControllerRef.current = null;
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    }
  };

  const removeItem = async (id: string) => {
    try {
      await api.request(`/api/plugins/browsing-footprint/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
      invalidateSummary();
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  const visibleItems = useMemo(
    () => (data?.items ?? []).filter(item => kindFilter === 'all' || item.kind === kindFilter),
    [data, kindFilter],
  );

  return (
    <div className="page-shell insight-plugin-page">
      <style>{`
        .insight-plugin-page { max-width: 1080px; margin: 0 auto; padding: 24px 20px 64px; display: flex; flex-direction: column; gap: 18px; }
        :root[data-embed="mobile"] .insight-plugin-page { padding: 0 0 24px; }
        .ip-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
        .ip-head h1 { margin: 0; font-size: 22px; display: flex; align-items: center; gap: 8px; }
        .ip-controls { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .ip-controls input[type="date"] { padding: 6px 10px; min-width: 0; max-width: 100%; border-radius: var(--mote-radius-control, 8px); border: 1px solid var(--mote-control-border, #e2e8f0); background: var(--mote-surface, #fff); color: inherit; }
        .ip-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 12px; }
        .ip-card { min-width: 0; overflow-wrap: anywhere; padding: 14px 16px; border-radius: var(--mote-radius-container, 12px); border: 1px solid var(--mote-hair, #e2e8f0); background: var(--mote-surface, #fff); }
        .ip-card small { color: var(--mote-muted, #64748b); display: block; margin-bottom: 4px; }
        .ip-card strong { font-size: 20px; }
        .ip-chips { display: flex; flex-wrap: wrap; gap: 6px; }
        .ip-chip { padding: 4px 10px; border-radius: var(--mote-radius-indicator, 999px); border: 1px solid var(--mote-hair, #e2e8f0); background: transparent; cursor: pointer; font-size: 13px; color: inherit; }
        .ip-chip.active { background: var(--mote-accent, #111827); color: var(--mote-primary-ink, #fff); border-color: transparent; }
        .ip-list { display: flex; flex-direction: column; gap: 10px; }
        .ip-row { padding: 12px 14px; border-radius: var(--mote-radius-container, 12px); border: 1px solid var(--mote-hair, #e2e8f0); background: var(--mote-surface, #fff); display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
        .ip-row-main { min-width: 0; flex: 1 1 200px; display: flex; flex-direction: column; gap: 4px; overflow-wrap: anywhere; }
        .ip-meta { font-size: 12px; color: var(--mote-muted, #64748b); display: flex; flex-wrap: wrap; gap: 8px; }
        .ip-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; max-width: 100%; }
        .ip-visits { max-width: 100%; min-width: 0; }
        .ip-visits summary { cursor: pointer; padding: 8px 4px; }
        .ip-visits > div { display: grid; max-height: 15rem; overflow: auto; gap: 4px; }
        .ip-visits button { min-height: 36px; justify-content: flex-start; }
        .ip-visits small { display: block; max-width: 16rem; overflow-wrap: anywhere; }
      `}</style>

      <header className="ip-head">
        <div>
          <h1><Globe size={20} />{moteText('浏览足迹')}</h1>
          <small className="muted">{moteText('汇总手机与电脑浏览过的帖子、商品、文章与网页足迹')}</small>
        </div>
        <div className="ip-controls">
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label={moteText('开始日期')} />
          <span>—</span>
          <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label={moteText('结束日期')} />
          <button type="button" className="button primary" disabled={analyzing} onClick={() => void runAnalyze(false)}>
            <Sparkles size={15} />{analyzing ? moteText('分析中…') : moteText('整理足迹')}
          </button>
          <button type="button" className="button subtle" disabled={analyzing} onClick={() => void runAnalyze(true)}>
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
          <section className="ip-cards">
            <div className="ip-card">
              <small>{moteText('累计足迹')}</small>
              <strong>{data.totalItems}</strong>
            </div>
            <div className="ip-card">
              <small>{moteText('覆盖应用')}</small>
              <strong>{data.byApp.length}</strong>
            </div>
            <div className="ip-card">
              <small>{moteText('商品与帖子')}</small>
              <strong>{(data.byKind.product ?? 0) + (data.byKind.post ?? 0)}</strong>
            </div>
            <div className="ip-card">
              <small>{moteText('热门主题')}</small>
              <strong>{data.topTopics[0]?.topic || '—'}</strong>
            </div>
          </section>

          {data.digests.length > 0 && (
            <section className="ip-list">
              {data.digests.slice(0, 3).map(digest => (
                <article key={digest.date} className="ip-card">
                  <div className="ip-meta"><strong>{digest.date}</strong><span>{digest.headline}</span></div>
                  {digest.summary && <p style={{ margin: '6px 0 0' }}>{digest.summary}</p>}
                </article>
              ))}
            </section>
          )}

          <div className="ip-chips" role="group" aria-label={moteText('按类型筛选')}>
            <button type="button" className={`ip-chip${kindFilter === 'all' ? ' active' : ''}`} onClick={() => setKindFilter('all')}>
              {moteText('全部')} ({data.totalItems})
            </button>
            {BROWSING_ITEM_KINDS.map(kind => (
              <button
                key={kind}
                type="button"
                className={`ip-chip${kindFilter === kind ? ' active' : ''}`}
                onClick={() => setKindFilter(kind)}
              >
                {kindLabel(kind)} ({data.byKind[kind] ?? 0})
              </button>
            ))}
          </div>

          <section className="ip-list">
            {visibleItems.length === 0 ? (
              <div className="ip-card muted">{moteText('该时间段暂无浏览足迹，点击「整理足迹」从统一事实层生成。')}</div>
            ) : visibleItems.map(item => (
              <article key={item.id} className="ip-row">
                <div className="ip-row-main">
                  <strong>{item.title}</strong>
                  {item.summary && <span style={{ fontSize: 13 }}>{item.summary}</span>}
                  <div className="ip-meta">
                    <span>{item.date}</span>
                    <span>{item.appName || item.appId}</span>
                    <span>{kindLabel(item.kind)}</span>
                    {item.browser ? <span>{moteText('浏览 {0} 次，前台共 {1} 秒', String(item.browser.visits),
                      String(Math.round(item.browser.foregroundMs / 1000)))}</span> : item.topic && <span>#{item.topic}</span>}
                    {item.platform && <span>{item.platform}</span>}
                  </div>
                </div>
                <div className="ip-actions">
                  {item.url && (
                    <a className="text-button" href={item.url} target="_blank" rel="noreferrer" aria-label={moteText('打开链接')}>
                      <ExternalLink size={14} />
                    </a>
                  )}
                  {item.browser && item.browser.visits > 1 ? (
                    <details className="ip-visits">
                      <summary>{moteText('查看证据')}</summary>
                      <div>{item.browser.evidenceRefs.map((ref, index) => (
                        <button key={ref} type="button" className="text-button" onClick={() => onOpen(ref)}>
                          {moteText('第 {0} 次浏览', String(item.browser!.visits - index))}
                        </button>
                      ))}</div>
                      {item.browser.evidenceRefsTruncated && <small>{moteText('仅列出最近 100 次，缩小日期范围可查看更早的原件。')}</small>}
                    </details>
                  ) : item.evidenceId && (
                    <button type="button" className="text-button" onClick={() => onOpen(`capture:${item.evidenceId}`)}>
                      {moteText('查看证据')}
                    </button>
                  )}
                  {!item.browser && <button type="button" className="text-button" aria-label={moteText('移除')} onClick={() => void removeItem(item.id)}>
                    <Trash2 size={14} />
                  </button>}
                </div>
              </article>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
