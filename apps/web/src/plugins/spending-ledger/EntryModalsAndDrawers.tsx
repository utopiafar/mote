import { useState, type FormEvent } from 'react';
import { Check, EyeOff, FileText, Pencil, Search, Trash2, X } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import { SPENDING_CATEGORIES, type SpendingCategory, type SpendingEntryPatchRequest, type SpendingLedgerEntry } from '@mote/shared/spending-ledger';
import { categoryColor, categoryLabel, countLabel, currencies, label, money, type Model, type Row } from './types-and-model';
import { Panel, Segments } from './Controls';

export type EntryActions = {
  patch: (entry: Row, changes: SpendingEntryPatchRequest) => Promise<boolean>;
  inspect: (rows: Row[]) => void;
};
type Submit = (body: { merchant: string; amount: number; currency: string; category: SpendingCategory;
  itemSummary: string; date?: string; channel?: string }, isCurrent: () => boolean) => Promise<boolean>;

const statusLabel = (e: SpendingLedgerEntry) => e.status === 'confirmed' ? moteText('已确认')
  : e.status === 'ignored' ? moteText('已忽略') : moteText('待核对');

export function CategoryPicker({ entry, patch }: { entry: Row; patch: EntryActions['patch'] }) {
  return <select aria-label={moteText('改分类 · {0}', entry.merchant)} value={entry.category}
    onChange={e => void patch(entry, { category: e.target.value as SpendingCategory })}>
    {SPENDING_CATEGORIES.map(c => <option key={c} value={c}>{categoryLabel(c)}</option>)}
  </select>;
}

export function EntryForm({ entry, date, currency, close, submit }: {
  entry?: Row; date?: string; currency: string; close: () => void; submit: Submit;
}) {
  const [saving, setSaving] = useState(false);
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving) return;
    const form = e.currentTarget;
    const field = (key: string) => (form.elements.namedItem(key) as HTMLInputElement).value.trim();
    const merchant = field('merchant'), amount = Number(field('amount'));
    if (!merchant || !Number.isFinite(amount) || amount <= 0) return;
    setSaving(true);
    // Back can dismiss this form and open another Add before the write finishes.
    const isCurrent = () => form.isConnected;
    const ok = await submit({
      merchant, amount, currency: field('currency'), itemSummary: field('itemSummary'), category: field('category') as SpendingCategory,
      ...(!entry && { date: field('date'), channel: field('channel') || undefined }),
    }, isCurrent);
    if (!isCurrent()) return;
    if (ok) close();
    else setSaving(false);
  };
  return <form className="sp-form" onSubmit={onSubmit}>
    {!entry && <label className="sp-wide">{moteText('消费日期')}
      <input name="date" type="date" defaultValue={date} aria-label={moteText('消费日期')} required /></label>}
    <label className="sp-wide">{moteText('商户名称')}
      <input name="merchant" type="text" defaultValue={entry?.merchant} placeholder={moteText('商户名称')} maxLength={120} required /></label>
    <label>{moteText('金额')}
      <input name="amount" type="number" step="0.01" min="0.01" max="10000000" defaultValue={entry?.amount} required /></label>
    <label>{moteText('币种')}
      <select name="currency" defaultValue={currency} aria-label={moteText('币种')}>
        {[...new Set([...currencies, currency])].map(code => <option key={code}>{code}</option>)}
      </select></label>
    <label>{moteText('分类')}
      <select name="category" defaultValue={entry?.category ?? 'dining'} aria-label={moteText('分类')}>
        {SPENDING_CATEGORIES.map(c => <option key={c} value={c}>{categoryLabel(c)}</option>)}
      </select></label>
    {!entry && <label>{moteText('支付渠道')}<input type="text" name="channel" maxLength={60} placeholder={moteText('手动记账')} /></label>}
    <label className={entry ? '' : 'sp-wide'}>{moteText('商品或备注（可选）')}
      <input type="text" name="itemSummary" defaultValue={entry?.itemSummary} maxLength={200} /></label>
    <div className="sp-actions sp-wide">
      <button type="button" onClick={close}>{moteText('取消')}</button>
      <button type="submit" disabled={saving} className="sp-primary">{entry ? moteText('保存') : moteText('手动记账')}</button>
    </div>
  </form>;
}

export function EvidenceDrawer({ rows, close, patch, onOpen, error }: {
  rows: Row[]; close: () => void; patch: EntryActions['patch']; onOpen: (ref: string) => void; error: string;
}) {
  return <Panel drawer title={moteText('明细与证据溯源')} close={close}>
    {error && <p role="alert">{error}</p>}
    {!rows.length && <p className="sp-note">{moteText('该时间段暂无消费记录。')}</p>}
    {rows.map(entry => <section key={entry.id} className="sp-evidence">
      <div className="sp-between"><strong>{entry.merchant}</strong><b>{money(entry.amount, entry.currency)}</b></div>
      <small>{[entry.date, label('channel', entry.channel), statusLabel(entry),
        entry.source === 'owner' ? moteText('手动记账') : moteText('自动识别')].join(' · ')}</small>
      {entry.itemSummary && <p>{entry.itemSummary}</p>}
      {entry.ownerNote && <p>{entry.ownerNote}</p>}
      {entry.evidenceExcerpt && <blockquote>{entry.evidenceExcerpt}</blockquote>}
      <div className="sp-flex">
        <CategoryPicker entry={entry} patch={patch} />
        {entry.status !== 'confirmed' && <button className="sp-tonal" onClick={() => void patch(entry, { status: 'confirmed' })}>
          <Check size={14} />{moteText('确认入账')}</button>}
        {entry.status !== 'ignored' && <button onClick={() => void patch(entry, { status: 'ignored' })}>{moteText('忽略')}</button>}
      </div>
      {entry.evidenceId && <button className="sp-link" onClick={() => { close(); onOpen('capture:' + entry.evidenceId); }}>
        <FileText size={15} />{moteText('打开原始证据')}</button>}
    </section>)}
  </Panel>;
}

export function Ledger({ model, patch, inspect, remove }: EntryActions & { model: Model; remove: (row: Row) => void }) {
  const [editing, setEditing] = useState('');
  const [status, setStatus] = useState<'all' | 'confirmed' | 'detected'>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('new');
  const [limit, setLimit] = useState(30);
  const [deleting, setDeleting] = useState('');
  const rows = model.focused.filter(e => (status === 'all' || status === e.status)
    && [e.merchant, e.itemSummary, e.ownerNote, categoryLabel(e.category), label('channel', e.channel)]
      .some(text => text.toLowerCase().includes(query.trim().toLowerCase())));
  rows.sort((a, b) => {
    if (sort === 'new' || sort === 'old') {
      const byDate = Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.date.localeCompare(b.date);
      return sort === 'new' ? -byDate : byDate;
    }
    if (a.rated !== b.rated) return a.rated ? -1 : 1;
    return (sort === 'high' ? -1 : 1) * (a.value - b.value);
  });
  // Keep the keyed editor and its pending submit together while a filter hides
  // the row. Cancel or editing another row still disconnects the original form.
  const visible = rows.slice(0, limit);
  const hiddenEdit = editing && !visible.some(e => e.id === editing)
    ? model.focused.find(e => e.id === editing) : undefined;
  return <section id="sp-ledger" className="sp-card sp-list">
    <div className="sp-between"><h2>{moteText('消费流水')} <small>{countLabel(rows.length)}</small></h2>
      <Segments value={status} options={[[ 'all', moteText('全部') ], ['detected', moteText('待核对')], ['confirmed', moteText('已确认')]]}
        onChange={v => { setStatus(v); setLimit(30); }} />
    </div>
    <div className="sp-between sp-search">
      <label className="sp-flex"><Search size={16} /><input type="search" placeholder={moteText('搜索商户、分类或备注')}
        value={query} onChange={e => { setQuery(e.target.value); setLimit(30); }} /></label>
      <select aria-label={moteText('流水排序')} value={sort} onChange={e => setSort(e.target.value)}>
        <option value="new">{moteText('日期从新到旧')}</option><option value="old">{moteText('日期从旧到新')}</option>
        <option value="high">{moteText('金额从高到低')}</option><option value="low">{moteText('金额从低到高')}</option>
      </select>
    </div>
    {(hiddenEdit ? [...visible, hiddenEdit] : visible).map(e => <article key={e.id} hidden={e === hiddenEdit} className={'sp-row ' + e.status}>
      {editing === e.id ? <EntryForm entry={e} currency={e.currency} close={() => setEditing('')} submit={body => patch(e, body)} /> : <>
        <div className="sp-meta">
          <span className="sp-dot" style={{ background: categoryColor(e.category) }} />
          <div className="sp-grow"><strong>{e.merchant}</strong>{e.itemSummary && <span> · {e.itemSummary}</span>}
            <small>{[e.date, categoryLabel(e.category), label('channel', e.channel)].join(' · ')}</small>
          </div>
        </div>
        <div className="sp-row-total"><strong>{e.currency} {e.amount.toFixed(2)}</strong>
          <small>{statusLabel(e)}{e.currency !== model.currency && e.rated && ' · ≈ ' + model.fmt(e.value)}</small></div>
        <div className="sp-actions">
          <button className="sp-link" onClick={() => inspect([e])}>{e.evidenceId ? moteText('查看证据') : moteText('查看明细')}</button>
          <button aria-label={moteText('编辑')} onClick={() => setEditing(e.id)}><Pencil size={14} /></button>
          {e.status !== 'confirmed' && <button aria-label={moteText('确认')} onClick={() => void patch(e, { status: 'confirmed' })}><Check size={15} /></button>}
          {e.status !== 'ignored' && <button aria-label={moteText('忽略')} onClick={() => void patch(e, { status: 'ignored' })}><EyeOff size={15} /></button>}
          {deleting === e.id ? <>
            <button className="sp-danger" onClick={() => { remove(e); setDeleting(''); }}>{moteText('确认删除')}</button>
            <button aria-label={moteText('取消')} onClick={() => setDeleting('')}><X size={14} /></button>
          </> : <button aria-label={moteText('移除')} onClick={() => setDeleting(e.id)}><Trash2 size={14} /></button>}
        </div>
      </>}
    </article>)}
    {rows.length === 0 && <div className="sp-empty">{moteText('该时间段暂无消费记录。')}</div>}
    {rows.length > limit && <button className="sp-link" onClick={() => setLimit(limit + 30)}>{moteText('加载更多')}</button>}
  </section>;
}
