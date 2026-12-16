import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, EyeOff, Pencil, Plus, Receipt, RotateCcw, Sparkles, Trash2, X } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import {
  SPENDING_CATEGORIES,
  type SpendingAnalyzeResponse,
  type SpendingCategory,
  type SpendingLedgerEntry,
  type SpendingLedgerSummaryResponse,
} from '@mote/shared/spending-ledger';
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

function categoryLabel(category: SpendingCategory): string {
  switch (category) {
    case 'dining': return moteText('餐饮');
    case 'shopping': return moteText('购物');
    case 'transport': return moteText('交通');
    case 'digital': return moteText('数码与软件');
    case 'entertainment': return moteText('娱乐');
    case 'groceries': return moteText('日用生鲜');
    case 'bills': return moteText('账单缴费');
    case 'travel': return moteText('差旅');
    case 'health': return moteText('健康医疗');
    default: return moteText('其他');
  }
}

const CURRENCIES = ['CNY', 'USD', 'EUR', 'JPY', 'HKD', 'GBP'] as const;

export function SpendingLedgerPage({
  api,
  onOpen,
}: {
  api: Api;
  onOpen: (ref: string) => void;
}) {
  const tz = useMemo(() => browserTimeZone(), []);
  const today = useMemo(() => localToday(tz), [tz]);
  const [from, setFrom] = useState(() => shiftDate(today, -29));
  const [to, setTo] = useState(today);
  const [data, setData] = useState<SpendingLedgerSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [entryDate, setEntryDate] = useState(today);
  const [merchant, setMerchant] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('CNY');
  const [category, setCategory] = useState<SpendingCategory>('dining');
  const [itemSummary, setItemSummary] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editMerchant, setEditMerchant] = useState('');
  const [editAmount, setEditAmount] = useState('');
  const [editCurrency, setEditCurrency] = useState('CNY');
  const [editCategory, setEditCategory] = useState<SpendingCategory>('other');
  const [editSummary, setEditSummary] = useState('');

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
      const res = await api.request<SpendingLedgerSummaryResponse>(`/api/plugins/spending-ledger/summary?${qs}`, { signal: effectiveSignal });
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

  const addManualEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const num = Number(amount);
    if (!merchant.trim() || !Number.isFinite(num) || num <= 0) return;
    setError('');
    try {
      await api.request('/api/plugins/spending-ledger/entries', {
        method: 'POST',
        body: JSON.stringify({
          date: entryDate || today,
          merchant: merchant.trim(),
          amount: num,
          currency,
          category,
          itemSummary: itemSummary.trim(),
        }),
      });
      setMerchant('');
      setAmount('');
      setItemSummary('');
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const startEdit = (entry: SpendingLedgerEntry) => {
    setEditingId(entry.id);
    setEditMerchant(entry.merchant);
    setEditAmount(String(entry.amount));
    setEditCurrency(entry.currency || 'CNY');
    setEditCategory(entry.category);
    setEditSummary(entry.itemSummary);
  };

  const saveEdit = async (e: React.FormEvent, id: string) => {
    e.preventDefault();
    const num = Number(editAmount);
    if (!editMerchant.trim() || !Number.isFinite(num) || num <= 0) return;
    setError('');
    try {
      await api.request(`/api/plugins/spending-ledger/entries/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          merchant: editMerchant.trim(),
          amount: num,
          currency: editCurrency,
          category: editCategory,
          itemSummary: editSummary.trim(),
        }),
      });
      setEditingId(null);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const updateStatus = async (entry: SpendingLedgerEntry, status: SpendingLedgerEntry['status']) => {
    try {
      await api.request(`/api/plugins/spending-ledger/entries/${encodeURIComponent(entry.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const removeEntry = async (id: string) => {
    try {
      await api.request(`/api/plugins/spending-ledger/entries/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="page-shell spending-plugin-page">
      <style>{`
        .spending-plugin-page { max-width: 1080px; margin: 0 auto; padding: 24px 20px 64px; display: flex; flex-direction: column; gap: 18px; }
        .sp-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
        .sp-head h1 { margin: 0; font-size: 22px; display: flex; align-items: center; gap: 8px; }
        .sp-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .sp-controls input, .sp-form input, .sp-form select { padding: 6px 10px; border-radius: var(--mote-radius-control, 8px); border: 1px solid var(--mote-control-border, #e2e8f0); background: var(--mote-surface, #fff); color: inherit; }
        .sp-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
        .sp-card { padding: 14px 16px; border-radius: var(--mote-radius-container, 12px); border: 1px solid var(--mote-hair, #e2e8f0); background: var(--mote-surface, #fff); }
        .sp-card small { color: var(--mote-muted, #64748b); display: block; margin-bottom: 4px; }
        .sp-card strong { font-size: 20px; }
        .sp-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
        .sp-list { display: flex; flex-direction: column; gap: 10px; }
        .sp-row { padding: 12px 14px; border-radius: var(--mote-radius-container, 12px); border: 1px solid var(--mote-hair, #e2e8f0); background: var(--mote-surface, #fff); display: flex; justify-content: space-between; align-items: center; gap: 12px; }
        .sp-row.ignored { opacity: 0.55; }
        .sp-meta { font-size: 12px; color: var(--mote-muted, #64748b); display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
      `}</style>

      <header className="sp-head">
        <div>
          <h1><Receipt size={20} />{moteText('消费账本')}</h1>
          <small className="muted">{moteText('基于订单页面、支付通知与笔记自动汇总消费流水，支持核对与手动记账')}</small>
        </div>
        <div className="sp-controls">
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label={moteText('开始日期')} />
          <span>—</span>
          <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label={moteText('结束日期')} />
          <button type="button" className="button primary" disabled={analyzing || !data?.modelConfigured} onClick={() => void runAnalyze(false)}>
            <Sparkles size={15} />{analyzing ? moteText('识别中…') : moteText('AI 识别账单')}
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

      <form className="sp-card sp-form" onSubmit={e => void addManualEntry(e)}>
        <input type="date" value={entryDate} onChange={e => setEntryDate(e.target.value)} aria-label={moteText('消费日期')} />
        <input type="text" placeholder={moteText('商户名称')} value={merchant} onChange={e => setMerchant(e.target.value)} required />
        <input type="number" step="0.01" min="0.01" placeholder={moteText('金额')} value={amount} onChange={e => setAmount(e.target.value)} required style={{ width: 110 }} />
        <select value={currency} onChange={e => setCurrency(e.target.value)} aria-label={moteText('币种')}>
          {CURRENCIES.map(code => <option key={code} value={code}>{code}</option>)}
        </select>
        <select value={category} onChange={e => setCategory(e.target.value as SpendingCategory)} aria-label={moteText('分类')}>
          {SPENDING_CATEGORIES.map(c => <option key={c} value={c}>{categoryLabel(c)}</option>)}
        </select>
        <input type="text" placeholder={moteText('商品或备注（可选）')} value={itemSummary} onChange={e => setItemSummary(e.target.value)} style={{ flex: 1, minWidth: 160 }} />
        <button type="submit" className="button"><Plus size={14} />{moteText('手动记账')}</button>
      </form>

      {loading && !data ? <Loading /> : data && (
        <>
          <section className="sp-cards">
            {data.totalsByCurrency.length > 0 ? data.totalsByCurrency.map(item => (
              <div key={item.currency} className="sp-card">
                <small>{moteText('总支出')} ({item.currency})</small>
                <strong>{item.currency} {item.total.toFixed(2)}</strong>
              </div>
            )) : (
              <div className="sp-card">
                <small>{moteText('总支出')}</small>
                <strong>0.00</strong>
              </div>
            )}
            <div className="sp-card">
              <small>{moteText('有效笔数')}</small>
              <strong>{data.entries.filter(e => e.status !== 'ignored').length}</strong>
            </div>
            <div className="sp-card">
              <small>{moteText('最高分类')}</small>
              <strong>{data.byCategory[0] ? `${categoryLabel(data.byCategory[0].category)} (${data.byCategory[0].total.toFixed(0)})` : '—'}</strong>
            </div>
          </section>

          <section className="sp-list">
            {data.entries.length === 0 ? (
              <div className="sp-card muted">{moteText('该时间段暂无消费记录。')}</div>
            ) : data.entries.map(entry => (
              <article key={entry.id} className={`sp-row${entry.status === 'ignored' ? ' ignored' : ''}`}>
                {editingId === entry.id ? (
                  <form className="sp-form" style={{ flex: 1 }} onSubmit={e => void saveEdit(e, entry.id)}>
                    <input type="text" value={editMerchant} onChange={e => setEditMerchant(e.target.value)} aria-label={moteText('商户名称')} required />
                    <input type="number" step="0.01" min="0.01" value={editAmount} onChange={e => setEditAmount(e.target.value)} aria-label={moteText('金额')} required style={{ width: 100 }} />
                    <select value={editCurrency} onChange={e => setEditCurrency(e.target.value)} aria-label={moteText('币种')}>
                      {Array.from(new Set([...CURRENCIES, editCurrency])).map(code => <option key={code} value={code}>{code}</option>)}
                    </select>
                    <select value={editCategory} onChange={e => setEditCategory(e.target.value as SpendingCategory)} aria-label={moteText('分类')}>
                      {SPENDING_CATEGORIES.map(c => <option key={c} value={c}>{categoryLabel(c)}</option>)}
                    </select>
                    <input type="text" value={editSummary} onChange={e => setEditSummary(e.target.value)} aria-label={moteText('商品或备注（可选）')} style={{ flex: 1, minWidth: 140 }} />
                    <button type="submit" className="button primary">{moteText('保存')}</button>
                    <button type="button" className="text-button" aria-label={moteText('取消')} onClick={() => setEditingId(null)}><X size={14} /></button>
                  </form>
                ) : (
                  <>
                    <div>
                      <strong>{entry.merchant}</strong> {entry.itemSummary && <span>· {entry.itemSummary}</span>}
                      <div className="sp-meta">
                        <span>{entry.date}</span>
                        <span>{categoryLabel(entry.category)}</span>
                        {entry.channel && <span>{entry.channel}</span>}
                        <span>{entry.status === 'confirmed' ? moteText('已确认') : entry.status === 'ignored' ? moteText('已忽略') : moteText('待核对')}</span>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong>{entry.currency} {entry.amount.toFixed(2)}</strong>
                      {entry.evidenceId && (
                        <button type="button" className="text-button" onClick={() => onOpen(`capture:${entry.evidenceId}`)}>
                          {moteText('查看证据')}
                        </button>
                      )}
                      <button type="button" className="text-button" aria-label={moteText('编辑')} onClick={() => startEdit(entry)}>
                        <Pencil size={14} />
                      </button>
                      {entry.status !== 'confirmed' && (
                        <button type="button" className="text-button" aria-label={moteText('确认')} onClick={() => void updateStatus(entry, 'confirmed')}>
                          <Check size={14} />
                        </button>
                      )}
                      {entry.status !== 'ignored' && (
                        <button type="button" className="text-button" aria-label={moteText('忽略')} onClick={() => void updateStatus(entry, 'ignored')}>
                          <EyeOff size={14} />
                        </button>
                      )}
                      <button type="button" className="text-button" aria-label={moteText('移除')} onClick={() => void removeEntry(entry.id)}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </>
                )}
              </article>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
