import { getLocale, moteText } from '@mote/shared/i18n';
import {
  SPENDING_CATEGORIES,
  type SpendingCategory, type SpendingLedgerEntry, type SpendingLedgerSummaryResponse,
  type SpendingLedgerViewPreferences, type SpendingWidgetId, type SpendingWidgetLayoutItem,
} from '@mote/shared/spending-ledger';

export type Preferences = SpendingLedgerViewPreferences;
export type Widget = SpendingWidgetLayoutItem;
export type Summary = SpendingLedgerSummaryResponse;
export type Dimension = 'date' | 'category' | 'channel' | 'merchant' | 'slot' | 'nature';
export type Filters = Partial<Record<Dimension, string>>;
export type Focus = (dimension: Dimension, value: string) => void;
export type Row = SpendingLedgerEntry & { value: number; rated: boolean; slot: string; nature: string };

export function presetNames() {
  return {
    balanced: moteText('日常均衡'), atlas: moteText('消费气象'), deep: moteText('深度剖析'), all: moteText('全量全景'),
  };
}

export function widgets(): Record<SpendingWidgetId, { title: string; tag: string; description: string }> {
  const rhythm = moteText('节奏'), heat = moteText('热力'), analysis = moteText('分析');
  return {
    'pulse-gauge': { title: moteText('预算水位与消费节奏'), tag: rhythm, description: moteText('剩余预算、今日额度和月底结余') },
    'ai-triage': { title: moteText('待核对账单'), tag: rhythm, description: moteText('逐笔核对识别结果与原始证据') },
    'calendar-heatmap': { title: moteText('消费气象热力图'), tag: heat, description: moteText('从月历或全年矩阵定位消费高峰') },
    'category-donut': { title: moteText('分类占比'), tag: analysis, description: moteText('对比各类支出和上月同期变化') },
    'budget-burnup': { title: moteText('预算燃烧与月底预测'), tag: rhythm, description: moteText('对照预算线和实际支出曲线') },
    'sankey-flow': { title: moteText('钱去哪儿了'), tag: analysis, description: moteText('追踪支付渠道、分类和消费属性') },
    'time-heatmap': { title: moteText('星期 × 时段'), tag: heat, description: moteText('找出一周中容易消费的时段') },
    'structure-bubble': { title: moteText('分类树图与商户气泡'), tag: analysis, description: moteText('按面积看结构，按频次看商户') },
    'ai-insights': { title: moteText('财务体检'), tag: analysis, description: moteText('从支出变化回看相关账单') },
  };
}

export function pairedWidgets(layout: Widget[]) {
  const visible = layout.filter(item => item.enabled);
  const paired = new Set<SpendingWidgetId>();
  for (let i = 0; i + 1 < visible.length; i++) {
    if (visible[i].span === 'half' && visible[i + 1].span === 'half') {
      paired.add(visible[i].id);
      paired.add(visible[++i].id);
    }
  }
  return paired;
}

export function moveWidget(layout: Widget[], id: SpendingWidgetId, target: SpendingWidgetId, after: boolean) {
  const item = layout.find(part => part.id === id);
  if (!item || target === id) return layout;
  const result = layout.filter(part => part !== item);
  const index = result.findIndex(part => part.id === target);
  if (index < 0) return layout;
  result.splice(index + Number(after), 0, item);
  return result;
}

export function categoryLabel(category: string) {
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

export const categoryColor = (key: string) => `var(--sp-cat-${SPENDING_CATEGORIES.indexOf(key as SpendingCategory)})`;
export const periodBounds = [0, 6, 11, 14, 18, 22, 24];
export const periods = () => [moteText('凌晨'), moteText('早晨'), moteText('午间'), moteText('下午'), moteText('晚间'), moteText('深夜')];
export const weekdays = () => [moteText('周一'), moteText('周二'), moteText('周三'), moteText('周四'), moteText('周五'), moteText('周六'), moteText('周日')];

export function dimensionName(key: Dimension) {
  return {
    date: moteText('日期'), category: moteText('分类'), channel: moteText('支付渠道'),
    merchant: moteText('商户'), slot: moteText('时段'), nature: moteText('消费属性'),
  }[key];
}

export function label(key: Dimension, value: string) {
  if (key === 'category') return categoryLabel(value);
  if (key === 'channel' && value === 'manual') return moteText('手动记账');
  if (key === 'channel' && !value) return moteText('未标明渠道');
  if (key === 'nature') return [moteText('刚性生活'), moteText('弹性享受'), moteText('固定订阅')][Number(value)];
  if (key === 'slot') {
    const [weekday, period] = value.split('-').map(Number);
    return `${weekdays()[weekday]} · ${periods()[period]} ${pad(periodBounds[period])}:00–${pad(periodBounds[period + 1])}:00`;
  }
  return value;
}

export const pad = (n: number) => String(n).padStart(2, '0');
export const weekday = (date: string) => (new Date(date).getUTCDay() + 6) % 7;
export function monthOffset(month: string, delta: number) {
  const d = new Date(month + '-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + delta);
  return d.toISOString().slice(0, 7);
}
export function monthDays(month: string) {
  const d = new Date(month + '-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.getUTCDate();
}
export function monthDates(month: string) {
  return Array.from({ length: monthDays(month) }, (_, i) => month + '-' + pad(i + 1));
}

// Fixed, illustrative CNY per unit. No live quotes and no implicit 1:1 fallback.
const rates = new Map(Object.entries({ CNY: 1, USD: 7.2, EUR: 7.8, JPY: 0.048, HKD: 0.92, GBP: 9.2 }));
export const currencies = [...rates.keys()];
const symbols = new Map(Object.entries({ CNY: '¥', USD: '$', EUR: '€', JPY: 'JP¥', HKD: 'HK$', GBP: '£' }));
function rate(from: string, to: string) {
  if (from === to) return 1;
  const a = rates.get(from), b = rates.get(to);
  return a && b ? a / b : undefined;
}
export function money(n: number, currency: string, short = false) {
  return (symbols.get(currency) ?? currency + ' ') + n.toLocaleString(getLocale(), {
    minimumFractionDigits: short ? 0 : 2, maximumFractionDigits: short && Math.abs(n) >= 1 ? 0 : 2,
  });
}
export const percent = (n: number, total: number) => total ? (n / total * 100).toFixed(1) + '%' : '—';
export const change = (n: number, prev: number) => prev ? (n >= prev ? '+' : '−') + percent(Math.abs(n - prev), prev) : '—';
// Keep sub-cent precision for reference rates, round at the display boundary.
export const sum = (rows: Row[]) => rows.reduce((s, row) => s + row.value, 0);
export const countLabel = (n: number) => moteText('{0} 笔', n);

export function group<T extends string>(rows: Row[], key: (row: Row) => T) {
  const groups = new Map<T, Row[]>();
  for (const row of rows) {
    const k = key(row);
    const batch = groups.get(k);
    if (batch) batch.push(row);
    else groups.set(k, [row]);
  }
  return Array.from(groups, ([key, items]) => ({ key, rows: items, value: sum(items), count: items.length }))
    .sort((a, b) => b.value - a.value);
}

function originals(entries: SpendingLedgerEntry[]) {
  const totals = new Map<string, number>();
  for (const e of entries) totals.set(e.currency, (totals.get(e.currency) ?? 0) + Math.round(e.amount * 100));
  return [...totals].sort((a, b) => b[1] - a[1]).map(([currency, cents]) => ({ currency, amount: cents / 100 }));
}

export function fxNote(rows: Row[], base: string) {
  return originals(rows).map(({ currency, amount }) => {
    if (currency === base) return '';
    const r = rate(currency, base);
    return r ? moteText('{0} · 参考汇率 1 {1} ≈ {2} {3}', money(amount, currency), currency, Number(r.toPrecision(5)), base)
      : moteText('{0} 无参考汇率，未计入金额', money(amount, currency));
  }).filter(Boolean).join(' · ');
}

function prepare(summary: Summary | undefined, currency: string) {
  if (!summary) return [];
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: summary.timeZone, weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  });
  return summary.entries.map(entry => {
    const instant = new Date(entry.occurredAt);
    let slot = '';
    if (Number.isFinite(instant.getTime())) {
      const parts = clock.formatToParts(instant);
      const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.find(p => p.type === 'weekday')!.value);
      const hour = Number(parts.find(p => p.type === 'hour')!.value);
      slot = dow + '-' + (periodBounds.findIndex(limit => hour < limit) - 1);
    }
    const nature = /续费|订阅|包月|月卡|话费套餐|subscription|renewal|monthly plan/i.test(entry.itemSummary)
      ? '2' : ['shopping', 'travel', 'entertainment', 'digital', 'other'].includes(entry.category) ? '1' : '0';
    const factor = rate(entry.currency, currency);
    return { ...entry, nature, slot, rated: factor !== undefined, value: entry.amount * (factor ?? 0) };
  });
}

function matches(row: Row, filters: Filters, except?: Dimension, previous = false) {
  return (Object.keys(filters) as Dimension[]).every(key => key === except ||
    (key === 'date' && previous ? row.date.slice(-2) === filters.date?.slice(-2) : row[key] === filters[key]));
}

export function daySeries(month: string, entries: Row[], today: string) {
  const byDate = new Map(group(entries, row => row.date).map(g => [g.key, g]));
  const dates = monthDates(month);
  const elapsed = dates.filter(date => date <= today).length;
  const threshold = 2 * sum(entries.filter(e => e.date <= today)) / Math.max(1, elapsed);
  return dates.map(date => {
    const { value = 0, rows = [] } = byDate.get(date) ?? {};
    return {
      date, value, rows, future: date > today && !rows.length,
      spike: value > threshold && date <= today,
      category: group(rows, row => row.category)[0]?.key,
    };
  });
}

function chartCurrency(data: Summary) {
  const totals = originals(data.entries.filter(e => e.status !== 'ignored'));
  return totals.length === 1 ? totals[0].currency : data.defaultCurrency || totals[0]?.currency || 'CNY';
}

function formatter(currency: string) {
  const fmt = (amount: number, short = false) => money(amount, currency, short);
  const detail = (items: Row[]) => [countLabel(items.length), fmt(sum(items)), fxNote(items, currency)].filter(Boolean).join(' · ');
  return { currency, fmt, detail };
}

export function analyzeLedger(data: Summary, previous: Summary | undefined, filters: Filters, prefs: Pick<Preferences, 'monthlyBudget'>) {
  const month = data.from.slice(0, 7);
  const currency = chartCurrency(data);
  const budgetCurrency = data.defaultCurrency || currency;
  const monthlyBudget = prefs.monthlyBudget ?? data.monthlyBudget ?? 0;
  // A single-currency month stays in its original unit, even when the budget uses another.
  const budget = monthlyBudget * (rate(budgetCurrency, currency) ?? 0);
  const all = prepare(data, currency);
  const active = all.filter(e => e.status !== 'ignored');
  const focused = all.filter(e => matches(e, filters));
  const rows = focused.filter(e => e.status !== 'ignored');
  const total = sum(rows), whole = sum(active);
  const series = daySeries(month, rows, data.today);
  const days = series.filter(d => d.date <= data.today).length;
  const remaining = series.length - days;
  const prior = prepare(previous, currency).filter(e => e.status !== 'ignored' && Number(e.date.slice(-2)) <= days);
  const comparable = prior.filter(e => matches(e, filters, 'category', true));
  const otherCategories = active.filter(e => matches(e, filters, 'category'));
  const categories = group(otherCategories, e => e.category).map(g => {
    const before = comparable.filter(e => e.category === g.key);
    const current = g.rows.filter(e => e.date <= data.today);
    const prev = sum(before);
    return { ...g, prev, previousFx: fxNote(before, currency), delta: [...current, ...before].every(e => e.rated) ? change(sum(current), prev) : '—' };
  });
  const sparse = rows.length < 8 || series.filter(d => d.rows.length).length < 4;
  const predictable = days > 0 && !sparse && remaining > 0 && rows.every(e => e.rated && e.date <= data.today);
  const projected = predictable ? total * series.length / days : undefined;
  const balance = Math.round((budget - whole) * 100) / 100;
  const complete = active.every(e => e.rated);
  const forecast = !remaining ? balance : days && active.length >= 8 && active.every(e => e.date <= data.today)
    ? budget - whole * series.length / days : undefined;
  return {
    month, today: data.today, ...formatter(currency), filters, rows, all, focused, total, whole, days, remaining,
    pending: rows.filter(e => e.status === 'detected'), series, categories, sparse, balance, forecast, projected,
    budget, monthlyBudget, budgetCurrency, complete, originals: originals(rows),
    slots: group(active.filter(e => e.slot && matches(e, filters, 'slot')), row => row.slot),
    calendar: filters.date ? daySeries(month, active.filter(e => matches(e, filters, 'date')), data.today) : series,
  };
}
export type Model = ReturnType<typeof analyzeLedger>;

export function yearCalendar(year: Summary, filters: Filters) {
  const currency = chartCurrency(year);
  const entries = prepare(year, currency).filter(e => e.status !== 'ignored' && matches(e, filters, 'date'));
  const months = new Map(group(entries, e => e.date.slice(0, 7)).map(g => [g.key, g.rows]));
  const calendar = Array.from({ length: 12 }, (_, i) => {
    const key = year.from.slice(0, 5) + pad(i + 1);
    return daySeries(key, months.get(key) ?? [], year.today);
  }).flat();
  return { calendar, ...formatter(currency) };
}

export function insights(model: Model) {
  const { rows, series, fmt, total, currency, categories, filters } = model;
  const cards: { title: string; headline: string; text: string; rows: Row[]; bars: number[] }[] = [];
  const peak = series.filter(d => d.spike).sort((a, b) => b.value - a.value)[0];
  if (peak && !model.sparse) {
    const merchant = group(peak.rows, e => e.merchant)[0];
    cards.push({
      title: moteText('单日大额突刺'), headline: `${peak.date} · ${fmt(peak.value)}`,
      text: moteText('{0} 支出 {1}，占当天的 {2}。', merchant.key, fmt(merchant.value), percent(merchant.value, peak.value)),
      rows: peak.rows, bars: series.slice(0, model.days).map(d => d.value),
    });
  }
  const small = group(rows.filter(e => e.rated && e.value <= 50 / (rates.get(currency) ?? Infinity)), e => e.merchant)
    .sort((a, b) => b.count - a.count)[0];
  if (small && small.count >= 3) {
    cards.push({
      title: moteText('高频小额'), headline: `${small.key} · ${countLabel(small.count)}`,
      text: moteText('笔均 {0}，累计 {1}。', fmt(small.value / small.count), fmt(small.value)),
      rows: small.rows, bars: series.map(d => small.rows.filter(e => e.date === d.date).length),
    });
  }
  const shift = categories.find(c => (!filters.category || filters.category === c.key) && c.prev && c.delta !== '—'
    && Math.abs(c.value / c.prev - 1) >= 0.2 && c.rows.every(e => e.date <= model.today));
  if (shift) {
    cards.push({
      title: moteText('分类环比'), headline: `${categoryLabel(shift.key)} · ${shift.delta}`,
      text: moteText('上月同期 {0}，本月 {1}。', fmt(shift.prev), fmt(shift.value)),
      rows: shift.rows, bars: [shift.prev, shift.value],
    });
  }
  if (model.originals.length > 1) {
    cards.push({
      title: moteText('多币种支出'), headline: moteText('{0} 种货币', model.originals.length),
      text: model.originals.map(g => money(g.amount, g.currency)).join(' · '),
      rows, bars: group(rows, e => e.currency).map(g => g.value),
    });
  }
  const weekend = rows.filter(e => weekday(e.date) >= 5);
  const rest = sum(weekend);
  if (!model.sparse && rest && rest < total) {
    cards.push({
      title: moteText('工作日与周末'), headline: moteText('周末占 {0}', percent(rest, total)),
      text: moteText('工作日 {0}，周末 {1}。', fmt(total - rest), fmt(rest)),
      rows, bars: [total - rest, rest],
    });
  }
  if (!cards.length && rows.length && total) {
    const top = group(rows, e => e.merchant)[0];
    cards.push({
      title: moteText('支出最多的商户'), headline: top.key,
      text: moteText('{0} 笔共 {1}，占支出的 {2}。', top.count, fmt(top.value), percent(top.value, total)),
      rows: top.rows, bars: series.map(d => sum(d.rows.filter(e => e.merchant === top.key))),
    });
  }
  return cards.slice(0, 4);
}
