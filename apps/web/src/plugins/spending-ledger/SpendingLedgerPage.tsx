import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, RotateCcw, SlidersHorizontal, Sparkles, Wallet, X } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import {
  normalizeSpendingViewPreferences, type SpendingAnalyzeResponse,
} from '@mote/shared/spending-ledger';
import { ApiError, errorMessage, isAbortError, type Api } from '../../api';
import { Loading } from '../../Loading';
import { resources } from '../../resource-cache';
import { readStoredSession } from '../../session';
import { useResource } from '../../useResource';
import { Panel } from './Controls';
import { CustomizerDrawer } from './CustomizerDrawer';
import { EntryForm, EvidenceDrawer, Ledger, type EntryActions } from './EntryModalsAndDrawers';
import { analyzeLedger, countLabel, dimensionName, fxNote, label, money, monthDays, monthOffset, pad,
  type Dimension, type Filters, type Focus, type Preferences, type Summary } from './types-and-model';
import { Widgets } from './widgets';

const base = '/api/plugins/spending-ledger/';
function summaryPath(from: string, to: string, tz: string) {
  return base + 'summary?' + new URLSearchParams({ from, to, tz });
}
function monthPath(month: string, tz: string) {
  return summaryPath(month + '-01', month + '-' + monthDays(month), tz);
}

function usePreferences(api: Api, data: Summary | undefined) {
  const key = useMemo(() => 'mote.spending-ledger.view.' + (readStoredSession(window.location.origin)?.viewScope ?? 'local'), [api]);
  const local = useMemo(() => {
    try { return JSON.parse(window.localStorage.getItem(key) ?? 'null'); }
    catch { return null; }
  }, [key]);
  const [edited, setEdited] = useState<Preferences>();
  const [failed, setFailed] = useState(false);
  const queue = useRef(Promise.resolve());
  const latest = useRef<Preferences | undefined>(undefined);
  const prefs = useMemo(() => edited ?? normalizeSpendingViewPreferences(
    local?.pending ? local : data?.viewPreferences ?? local,
  ), [edited, data, local]);
  useEffect(() => {
    latest.current = undefined;
    setEdited(undefined);
    setFailed(local?.pending === true);
  }, [api, local]);
  const save = (next: Preferences) => {
    const value = normalizeSpendingViewPreferences(next);
    latest.current = value;
    setEdited(value);
    const backup = (pending: boolean) => {
      try { window.localStorage.setItem(key, JSON.stringify(pending ? { ...value, pending } : value)); }
      catch { /* Private WebView storage may be disabled. */ }
    };
    backup(false);
    // Serialize snapshots to keep a slow response from reverting a later edit.
    queue.current = queue.current.then(async () => {
      try {
        await api.request(base + 'preferences', {
          method: 'PUT', body: JSON.stringify({ ...value, monthlyBudget: value.monthlyBudget ?? null }),
        });
        if (latest.current === value) setFailed(false);
      } catch (err) {
        if (latest.current !== value) return;
        if (err instanceof TypeError || (err instanceof ApiError && ![404, 405].includes(err.status))) {
          backup(true);
          setFailed(true);
        }
      }
    });
  };
  return { prefs, save, warning: failed ? moteText('视图偏好暂未同步，请检查连接后重试。') : '' };
}

function Budget({ currency, value, close, set }: {
  currency: string; value: number; close: () => void; set: (v?: number) => void;
}) {
  return <Panel title={moteText('月度预算')} close={close}>
    <div className="sp-flex sp-budget">
      {[6000, 8000, 12000].map(n => <button className="sp-btn" key={n} aria-pressed={n === value} onClick={() => set(n)}>{money(n, currency, true)}</button>)}
    </div>
    <form className="sp-flex sp-budget" onSubmit={e => {
      e.preventDefault();
      const v = Number((e.currentTarget.elements.namedItem('budget') as HTMLInputElement).value);
      if (Number.isFinite(v) && v >= 0 && v <= 10_000_000) set(v);
    }}>
      <input name="budget" type="number" min="0" max="10000000" step=".01" required defaultValue={value || ''}
        placeholder={moteText('自定义预算')} aria-label={moteText('自定义预算')} />{currency}
      <button className="sp-primary" type="submit">{moteText('保存')}</button>
    </form>
    <div className="sp-between">
      <button onClick={() => set(0)}>{moteText('关闭预算')}</button>
      <button className="sp-link" onClick={() => set()}>{moteText('恢复插件配置')}</button>
    </div>
  </Panel>;
}

type Overlay = 'add' | 'budget' | 'customize' | { ids: Set<string> } | { date: string };

export function SpendingLedgerPage({ api, onOpen }: { api: Api; onOpen: (ref: string) => void }) {
  const tz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai', []);
  const today = useMemo(() => {
    const now = new Date();
    return [now.getFullYear(), pad(now.getMonth()+1), pad(now.getDate())].join('-');
  }, []);
  const current = today.slice(0, 7);
  const [month, setMonth] = useState(current);
  const [filters, setFilters] = useState<Filters>({});
  const [overlay, setOverlay] = useState<Overlay>();
  const summary = useResource<Summary>(api, monthPath(month, tz));
  const data = summary.data;
  const previous = useResource<Summary>(api, monthPath(monthOffset(month, -1), tz));
  const { prefs, save, warning } = usePreferences(api, data);
  const year = month.slice(0, 4);
  const needYear = !!data && prefs.heatmapMode === 'year' && prefs.layout.some(w => w.id === 'calendar-heatmap' && w.enabled);
  const annual = useResource<Summary>(api, needYear ? summaryPath(year + '-01-01', year + '-12-31', tz) : null);
  const monthlyBudget = prefs.monthlyBudget;
  const model = useMemo(() => data && analyzeLedger(data, previous.data, filters, { monthlyBudget }),
    [data, previous.data, filters, monthlyBudget]);
  const [analyzing, setAnalyzing] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const error = actionError || (summary.error !== undefined && !isAbortError(summary.error) ? errorMessage(summary.error) : '');
  const analyzeControllerRef = useRef<AbortController | null>(null);
  useEffect(() => { setActionError(''); setNotice(''); }, [api, month]);
  useEffect(() => () => { analyzeControllerRef.current?.abort(); }, [api]);

  const invalidateSummary = (date?: string) => {
    resources(api).invalidate(key => {
      if (!key.startsWith(base + 'summary?')) return false;
      if (!date) return true;
      const query = new URLSearchParams(key.split('?')[1]);
      return (query.get('from') ?? '') <= date && (query.get('to') ?? '') >= date;
    });
  };

  const from = month + '-01', to = month === current ? today : month + '-' + monthDays(month);
  const runAnalyze = async (force = false) => {
    analyzeControllerRef.current?.abort();
    const controller = new AbortController();
    analyzeControllerRef.current = controller;
    setAnalyzing(true);
    setActionError('');
    setNotice('');
    try {
      const res = await api.request<SpendingAnalyzeResponse>('/api/plugins/spending-ledger/analyze', {
        method: 'POST',
        body: JSON.stringify({ from, to, timeZone: tz, force }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const baseNotice = res.analyzedDates.length > 0
        ? moteText('已完成账单识别（分析 {0} 天，新增 {1} 笔）', String(res.analyzedDates.length), String(res.entriesAdded))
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

  const pickMonth = (next: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(next) || next < '0002-01') return;
    setFilters({});
    setMonth(next);
  };
  const mutate = async (method: string, date: string, id?: string, body?: object, isCurrent = () => true) => {
    setActionError('');
    try {
      await api.request(base + 'entries' + (id ? '/' + encodeURIComponent(id) : ''), { method, body: JSON.stringify(body) });
      invalidateSummary(date);
      if (method === 'POST' && isCurrent()) pickMonth(date.slice(0, 7));
      return true;
    } catch (err) {
      if (isCurrent()) setActionError(errorMessage(err));
      return false;
    }
  };
  const patch: EntryActions['patch'] = (row, changes) => mutate('PATCH', row.date, row.id, changes);
  const inspect: EntryActions['inspect'] = rows => setOverlay({ ids: new Set(rows.map(e => e.id)) });
  const close = () => setOverlay(undefined);
  const focus: Focus = (key, value) => {
    const next = { ...filters };
    if (next[key] === value) delete next[key];
    else {
      next[key] = value;
      if (key === 'date') {
        setMonth(value.slice(0, 7));
        setOverlay({ date: value });
      }
    }
    setFilters(next);
  };
  const keys = Object.keys(filters) as Dimension[];
  const count = prefs.layout.filter(w => w.enabled).length;
  const budget = model?.monthlyBudget ?? 0;
  const budgetCurrency = model?.budgetCurrency ?? 'CNY';
  const fast = model && model.whole > model.budget * model.days / model.series.length;
  const detail = typeof overlay === 'object' && model ? 'ids' in overlay
    ? model.all.filter(e => overlay.ids.has(e.id)) : model.focused.filter(e => e.date === overlay.date && e.status !== 'ignored') : undefined;
  return <div className="page-shell spending-plugin-page">
    <header className="sp-head">
      <div className="sp-between">
        <div className="sp-flex sp-title">
          <h1>{moteText('消费账本')}</h1>
          <div className="sp-month">
            <button aria-label={moteText('上个月')} onClick={() => pickMonth(monthOffset(month, -1))}><ChevronLeft size={16} /></button>
            <input type="month" value={month} aria-label={moteText('选择月份')} onChange={e => pickMonth(e.target.value)} />
            <button aria-label={moteText('下个月')} onClick={() => pickMonth(monthOffset(month, 1))}><ChevronRight size={16} /></button>
          </div>
          {month !== current && <button className="sp-link" onClick={() => pickMonth(current)}>{moteText('回到本月')}</button>}
        </div>
        <div className="sp-controls">
          <button className="sp-btn" aria-label={moteText('月度预算')} disabled={!data} onClick={() => setOverlay('budget')}>
            <Wallet size={15} />{budget ? moteText('月度预算 {0}', money(budget, budgetCurrency, Number.isInteger(budget))) : moteText('设置预算')}</button>
          <button className="sp-btn" disabled={analyzing || !data?.modelConfigured} onClick={() => void runAnalyze(false)}>
            <Sparkles size={15} />{analyzing ? moteText('识别中…') : moteText('AI 识别账单')}</button>
          <button disabled={analyzing || !data?.modelConfigured} onClick={() => void runAnalyze(true)}>
            <RotateCcw size={14} />{moteText('重新分析')}</button>
          <button className="sp-btn" disabled={!data} onClick={() => setOverlay('add')}><Plus size={16} />{moteText('记一笔')}</button>
          <button className="sp-primary" disabled={!data} onClick={() => setOverlay('customize')}>
            <SlidersHorizontal size={16} />{moteText('定制视图 · {0}/9', count)}</button>
        </div>
      </div>
      {model && <div className="sp-between sp-summary">
        <div className="sp-flex">
          <span>{keys.length ? moteText('筛选支出') : moteText('本月有效支出')}</span>
          <strong>{model.fmt(model.total)}</strong>
          <span className={'sp-tag ' + (!budget ? '' : model.balance < 0 ? 'sp-negative' : fast ? 'sp-warning' : 'sp-positive')}>
            {!budget ? moteText('预算已关') : !model.complete || !model.budget ? moteText('汇率不全') :
              model.balance < 0 ? moteText('已超预算') : fast ? moteText('支出偏快') : moteText('预算内')}
          </span>
          <span>{countLabel(model.rows.length)}</span>
          {model.pending.length > 0 && <span>{moteText('{0} 笔待核对', model.pending.length)}</span>}
        </div>
        {data && !data.modelConfigured && <a className="sp-link" href="#/system/models">{moteText('前往模型与服务配置')}</a>}
        {(model.originals.length > 1 || !model.complete) && <small className="sp-full">
          {[...model.originals.filter(o => o.currency === model.currency).map(o => money(o.amount, o.currency)),
            fxNote(model.rows, model.currency)].filter(Boolean).join(' · ')}
        </small>}
        {!!budget && budgetCurrency !== model.currency && <small>{model.budget ?
          moteText('预算按固定参考汇率折合 {0}', model.fmt(model.budget)) : moteText('缺少预算币种的参考汇率。')}</small>}
      </div>}
    </header>
    {error && <div className="notice error" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
    {warning && <div role="status">{warning}<button className="sp-link" onClick={() => save(prefs)}>{moteText('重试')}</button></div>}
    {keys.length > 0 && <div className="sp-flex sp-filters">
      {keys.map(key => <button key={key} className="sp-tonal" onClick={() => focus(key, filters[key]!)}>
        {dimensionName(key)} · {label(key, filters[key]!)}<X size={13} /></button>)}
      <button className="sp-link" onClick={() => setFilters({})}>{moteText('一键清空')}</button>
    </div>}
    {summary.loading && !model && <Loading />}
    {model && <>
      {count > 0 ? <Widgets {...{ model, patch, inspect, focus, prefs, save }} year={annual.data}
        yearError={annual.error ? errorMessage(annual.error) : undefined} />
        : <button className="sp-empty" onClick={() => setOverlay('customize')}>{moteText('定制视图，添加图表')}</button>}
      <Ledger key={month + JSON.stringify(filters)} {...{ model, patch, inspect }} remove={e => void mutate('DELETE', e.date, e.id)} />
      {overlay === 'customize' && <CustomizerDrawer {...{ prefs, save, close }} />}
      {overlay === 'budget' && <Budget currency={budgetCurrency} value={budget} close={close}
        set={monthlyBudget => { save({ ...prefs, monthlyBudget }); close(); }} />}
      {overlay === 'add' && <Panel title={moteText('记一笔')} close={close}>
        {actionError && <p role="alert">{actionError}</p>}
        <EntryForm date={filters.date ?? (month === current ? today : from)} currency={budgetCurrency} close={close}
          submit={(body, isCurrent) => mutate('POST', body.date!, undefined, body, isCurrent)} />
      </Panel>}
      {detail && <EvidenceDrawer rows={detail} {...{ close, patch, onOpen }} error={actionError} />}
    </>}
  </div>;
}
