import { useId, useState } from 'react';
import { Activity, CalendarDays, Check, ChevronLeft, ChevronRight, Clock, Gauge, ListTree, PieChart, Sparkles, TrendingUp, Workflow } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import { categoryColor, categoryLabel, countLabel, insights, label, money, pairedWidgets, percent, widgets,
  type Focus, type Model, type Preferences, type Summary, type Widget } from './types-and-model';
import { WidgetTools } from './CustomizerDrawer';
import { CategoryPicker, type EntryActions } from './EntryModalsAndDrawers';
import { Calendar, TimeHeatmap } from './Heatmaps';
import { Sankey, Structure } from './Structure';
import { accent, green, muted, orange, Plots, point, shortNumber, soft, usePlotWidth } from './Plot';

type Chart = { model: Model; focus: Focus };
type Props = Chart & EntryActions & {
  year?: Summary; yearError?: string; prefs: Preferences; save: (next: Preferences) => void;
};
const icons = {
  'pulse-gauge': Gauge, 'ai-triage': Sparkles, 'calendar-heatmap': CalendarDays, 'category-donut': PieChart,
  'budget-burnup': TrendingUp, 'sankey-flow': Workflow, 'time-heatmap': Clock,
  'structure-bubble': ListTree, 'ai-insights': Activity,
};

function Pulse({ model, focus }: Chart) {
  const { total, whole, days, remaining, budget, series, fmt, balance, forecast, complete } = model;
  const ratio = budget ? Math.min(1, total / budget) : 0;
  const display = budget ? percent(total, budget) : fmt(total, true);
  const max = Math.max(1, ...series.map(d => d.value));
  const meter = useId();
  const path = 'M28 156A126 126 0 0 1 280 156';
  const projected = forecast === undefined ? moteText('样本较少') : fmt(Math.abs(forecast));
  const focused = Object.keys(model.filters).length > 0;
  const stats = [
    [focused ? moteText('聚焦支出') : moteText('本月已花'), fmt(total), ''],
    [balance < 0 && budget ? moteText('已超预算') : moteText('剩余预算'), budget && complete ? fmt(Math.abs(balance)) : '—', budget && balance < 0 ? 'sp-danger' : ''],
    [remaining ? moteText('今日可安心花') : moteText('日均支出'),
      remaining ? budget && days && complete ? fmt(Math.max(0, Math.floor(balance * 100 / (remaining + 1)) / 100)) : '—' : fmt(total / days), 'sp-good'],
    [(forecast ?? 0) < 0 && budget ? moteText('预计月底超支') : moteText('预计月底结余'),
      budget && complete ? projected : '—', budget && (forecast ?? 0) < 0 ? 'sp-danger' : 'sp-good'],
  ];
  const step = 480 / series.length;
  return <>
    <div className="sp-pulse">
      <svg className="sp-chart sp-gauge" viewBox="0 0 308 190" textAnchor="middle">
        <defs><linearGradient id={meter}><stop stopColor={accent} stopOpacity=".59" />
          <stop offset="1" stopColor={budget && total > budget ? 'var(--mote-danger)' : accent} /></linearGradient></defs>
        {Array.from({ length: 41 }, (_, i) => <path key={i} d={i % 5 ? 'M11 156h3' : 'M4 156h10'}
          stroke={i / 40 <= ratio && budget ? accent : 'var(--mote-border)'} strokeWidth="1.6" transform={`rotate(${i * 4.5} 154 156)`} />)}
        <g fill="none" strokeLinecap="round" strokeWidth="24">
          <path d={path} stroke={soft} />
          {ratio > 0 && <path d={path} pathLength="100" stroke={`url(#${meter})`} strokeDasharray={`${ratio * 100} 102`} />}
        </g>
        {ratio > 0 && <circle cx="28" cy="156" r="6" fill="var(--mote-surface)" transform={`rotate(${ratio * 180} 154 156)`} />}
        <text x="154" y="102" fontSize="15" fill={muted}>{budget ? moteText('预算已用') : moteText('已花金额')}</text>
        <text x="154" y="148" fontWeight="620" fontSize={Math.min(43, 315 / display.length)}>{display}</text>
        <text x="12" y="186" textAnchor="start" fill={muted}>0</text>
        <text x="296" y="186" textAnchor="end" fill={muted}>{budget ? fmt(budget, true) : moteText('未设预算')}</text>
      </svg>
      <div className="sp-stats" data-tip={moteText('预算余额和今日额度按整月有效支出 {0} 计算。', fmt(whole))}>
        {stats.map(([name, value, style]) => <div key={name}><small>{name}</small><strong className={style}>{value}</strong></div>)}
      </div>
    </div>
    <div className="sp-between sp-pulse-foot">
      <small>{moteText('每日支出')}</small>
      <div className="sp-flex">
        <span className="sp-tag sp-positive">{moteText('无消费 {0} 天', series.filter(d => !d.future && !d.rows.length).length)}</span>
        <span className="sp-tag sp-warning" data-tip={moteText('单日超过日均两倍')}>{moteText('突刺 {0} 天', series.filter(d => d.spike).length)}</span>
      </div>
    </div>
    <svg className="sp-chart sp-bars" viewBox="0 0 480 60">
      {series.map((d, i) => {
        const height = Math.max(3, 35 * Math.sqrt(d.value / max));
        return <g key={d.date} {...point(d.date + '\n' + model.detail(d.rows), () => focus('date', d.date))}>
          <rect x={i*step} width={step} height="42" fill="transparent" />
          <rect x={(i+.2)*step} y={39-height} width={step*.6} height={height} rx="2"
            fill={d.future ? 'var(--mote-border)' : d.spike ? orange : d.rows.length ? accent : green} opacity=".8" />
          {[1, 7, 14, 21, series.length].includes(i+1) && <text x={(i+.5)*step} y="57" textAnchor="middle" fill={muted}>{i+1}</text>}
        </g>;
      })}
    </svg>
  </>;
}

function Donut({ model, focus }: Chart) {
  const [hover, setHover] = useState<string>();
  const { categories, fmt, filters } = model;
  const total = categories.reduce((s, c) => s + c.value, 0);
  const selected = hover ?? filters.category;
  const current = categories.find(c => c.key === selected);
  let start = 0;
  const polar = (angle: number, r: number) => `${110 + r * Math.sin(angle)} ${110 - r * Math.cos(angle)}`;
  return <div className="sp-donut" onPointerLeave={() => setHover(undefined)}>
    <div className="sp-ring">
      <svg className="sp-chart" viewBox="0 0 220 220">
        {categories.filter(g => g.value > 0).map(({ key, value, rows }) => {
          const angle = 2 * Math.PI * value / total;
          const gap = Math.min(.012, angle * .11), from = start + gap, to = start + angle - gap;
          start += angle;
          const large = to - from > Math.PI ? 1 : 0;
          const d = `M${polar(from,104)} A104 104 0 ${large} 1 ${polar(to,104)} L${polar(to,74)} A74 74 0 ${large} 0 ${polar(from,74)} Z`;
          return <path key={key} data-category={key} d={d} fill={categoryColor(key)} opacity={selected && selected !== key ? .35 : 1}
            onPointerEnter={() => setHover(key)} onPointerLeave={() => setHover(undefined)}
            {...point([categoryLabel(key), model.detail(rows), percent(value, total)].join('\n'), () => focus('category', key))} />;
        })}
      </svg>
      <div><small>{current ? categoryLabel(current.key) : moteText('合计支出')}</small>
        <strong>{fmt(current?.value ?? total, true)}</strong>
        <small>{current ? percent(current.value, total) : countLabel(model.rows.length)}</small></div>
    </div>
    <div className="sp-legend">
      <div><span>{moteText('分类')}</span><span>{moteText('金额')}</span><span>{moteText('占比')}</span><span>{moteText('环比')}</span></div>
      {categories.map(({ key, value, prev, previousFx, delta, rows }) => <button key={key} data-category={key}
        data-tip={[model.detail(rows), prev ? moteText('上月同期 {0}', fmt(prev)) : '', previousFx].filter(Boolean).join('\n')}
        onPointerEnter={() => setHover(key)} onPointerLeave={() => setHover(undefined)}
        aria-pressed={filters.category === key} onClick={() => focus('category', key)}>
        <span><i className="sp-dot" style={{ background: categoryColor(key) }} />{categoryLabel(key)}</span>
        <b>{fmt(value, true)}</b><span>{percent(value, total)}</span>
        <span className={delta.startsWith('−') ? 'sp-good' : delta.startsWith('+') ? 'sp-warm' : ''}>{delta}</span>
      </button>)}
    </div>
  </div>;
}

function Review({ model, patch, inspect }: Props) {
  const [index, setIndex] = useState(0);
  const list = model.pending, n = list.length;
  const at = Math.min(n-1, index), entry = list[at];
  if (!entry) return <div className="sp-between sp-good"><span className="sp-flex"><Check size={16} />
    {Object.keys(model.filters).length || !model.rows.length ? moteText('暂无待核对账单') : moteText('本月账单已全部核对')}</span>
    <button className="sp-link" onClick={() => document.getElementById('sp-ledger')?.scrollIntoView()}>{moteText('查看流水')}<ChevronRight size={14} /></button></div>;
  return <div className="sp-review">
    <h2><Sparkles size={16} />{moteText('待核对账单')}<span className="sp-tag">{n}</span></h2>
    <div className="sp-between">
      <div className="sp-grow"><strong>{entry.merchant}</strong> · {entry.itemSummary}
        <small>{entry.date} · {categoryLabel(entry.category)} · {label('channel', entry.channel)}</small></div>
      <strong>{money(entry.amount, entry.currency)}</strong>
    </div>
    <div className="sp-flex">
      <button className="sp-tonal" onClick={() => void patch(entry, { status: 'confirmed' })}><Check size={14} />{moteText('确认入账')}</button>
      <CategoryPicker entry={entry} patch={patch} />
      <button onClick={() => void patch(entry, { status: 'ignored' })}>{moteText('忽略')}</button>
      <button onClick={() => inspect([entry])}>{moteText('看证据')}</button>
    </div>
    {n > 1 && <div className="sp-pager">
      <button aria-label={moteText('上一笔')} onClick={() => setIndex((at+n-1)%n)}><ChevronLeft size={14} /></button>
      {at+1}/{n}
      <button aria-label={moteText('下一笔')} onClick={() => setIndex((at+1)%n)}><ChevronRight size={14} /></button>
    </div>}
  </div>;
}

function Burn({ model, focus }: Chart) {
  const { ref, width } = usePlotWidth();
  const W = Math.max(340, width), H = W > 680 ? 250 : 220;
  const { series, days, fmt, projected, budget } = model;
  const n = series.length;
  const cumulative = [0];
  for (const day of series.slice(0, days)) cumulative.push(cumulative.at(-1)! + day.value);
  const total = cumulative.at(-1)!;
  const cap = Math.max(1, total, projected ?? 0, budget);
  const x = (d: number) => 48 + d * (W-66) / n;
  const y = (value: number) => H-25 - (H-40)*value / cap;
  const pts = cumulative.map((v, i) => x(i) + ',' + y(v)).join(' ');
  return <>
    <div className="sp-between"><strong>{fmt(total)}</strong><small>{projected !== undefined ? moteText('预计月底支出 {0}', fmt(projected))
      : model.remaining ? moteText('样本较少，积累更多记录后再预测。') : moteText('本月已结束')}</small></div>
    <div className="sp-scroll sp-center" ref={ref}>
      <svg className="sp-chart" style={{ minWidth: 340 }} viewBox={`0 0 ${W} ${H}`}>
        {[0, .25, .5, .75, 1].map(f => <g key={f}>
          <line x1={x(0)} x2={x(n)} y1={y(f*cap)} y2={y(f*cap)} stroke="var(--mote-border)" strokeDasharray="3 4" />
          <text x="42" y={y(f*cap)+4} textAnchor="end" fill={muted}>{shortNumber(f*cap)}</text></g>)}
        {[1, 7, 14, 21, n].map(d => <text key={d} x={x(d)} y={H-4} fill={muted} textAnchor="middle">{d}</text>)}
        <polygon fill={accent} opacity=".1" points={`${pts} ${x(days)},${y(0)}`} />
        {budget > 0 && <line x1={x(0)} x2={x(n)} y1={y(0)} y2={y(budget)} stroke={green} strokeWidth="2" strokeDasharray="6 5" />}
        <polyline points={pts} fill="none" stroke={accent} strokeWidth="2.8" strokeLinejoin="round" />
        {projected !== undefined && <line x1={x(days)} x2={x(n)} y1={y(total)} y2={y(projected)} stroke={orange} strokeWidth="2.5" strokeDasharray="4 4" />}
        <circle cx={x(days)} cy={y(total)} r="4" fill={accent} />
        {series.map(({ date }, i) => <rect key={date} x={x(i+.5)} y="4" width={x(1)-x(0)} height={H-20} fill="transparent"
          {...point([date, i < days ? moteText('累计支出 {0}', fmt(cumulative[i+1])) : projected !== undefined && moteText('预计累计 {0}', fmt(projected*(i+1)/n)),
            !!budget && moteText('匀速预算 {0}', fmt(budget*(i+1)/n))].filter(Boolean).join('\n'), () => focus('date', date))} />)}
      </svg>
    </div>
    <div className="sp-flex sp-chart-foot"><span style={{ color: accent }}>━ {moteText('累计支出')}</span>
      {budget > 0 && <span style={{ color: green }}>┄ {moteText('匀速预算')}</span>}
      {projected !== undefined && <span className="sp-warm">┄ {moteText('月底预测')}</span>}</div>
  </>;
}

function Insights({ model, inspect }: Props) {
  return <>
    {model.sparse && <p className="sp-note">{moteText('样本较少，再记录几笔就能看出规律。')}</p>}
    <div className="sp-insights">{insights(model).map(card => {
      const max = Math.max(...card.bars, 1);
      const step = 220 / card.bars.length;
      return <button key={card.title} onClick={() => inspect(card.rows)} data-tip={model.detail(card.rows)}>
        <span className="sp-link">{card.title}</span><b>{card.headline}</b><small>{card.text}</small>
        <svg viewBox="0 0 220 48">
          {card.bars.map((v, i) => {
            const h = 3 + v / max * 41;
            return <rect key={i} x={(i+.12)*step} y={47-h} width={step*.76} height={h} rx="2" fill={v === max ? orange : v ? accent : muted} opacity={v ? .8 : .3} />;
          })}
        </svg>
        <span className="sp-link">{moteText('支撑账单 · {0} 笔', card.rows.length)} ›</span>
      </button>;
    })}</div>
  </>;
}

function Body({ item, props }: { item: Widget; props: Props }) {
  const { model } = props;
  switch (item.id) {
    case 'pulse-gauge': return <Pulse {...props} />;
    case 'ai-triage': return <Review {...props} />;
    case 'calendar-heatmap': return <Calendar {...props} />;
    case 'time-heatmap': return <TimeHeatmap {...props} />;
    case 'budget-burnup': return <Burn {...props} />;
  }
  if (!(item.id === 'category-donut' ? model.categories.some(c => c.value > 0) : model.total > 0)) {
    return <div className="sp-empty">{model.rows.length ? moteText('暂无可折算的支出。') : Object.keys(model.filters).length ?
      moteText('没有符合条件的支出，清除筛选后可以查看其他账单。') : moteText('记下第一笔支出后，这里会显示分布。')}</div>;
  }
  switch (item.id) {
    case 'category-donut': return <Donut {...props} />;
    case 'sankey-flow': return <Sankey {...props} />;
    case 'structure-bubble': return <Structure {...props} />;
    case 'ai-insights': return <Insights {...props} />;
  }
}

export function Widgets(props: Props) {
  const { prefs, save, model } = props;
  const paired = pairedWidgets(prefs.layout);
  const meta = widgets();
  return <Plots>
    {prefs.layout.filter(item => item.enabled).map(item => {
      const id = item.id, Icon = icons[id];
      return <section key={id} data-widget={id} className={'sp-card' + (paired.has(id) ? '' : ' sp-wide')}>
        {prefs.inlineEdit && <WidgetTools {...{ item, prefs, save }} inline />}
        {id !== 'ai-triage' && <div className="sp-between sp-heading">
          <h2><Icon size={17} />{meta[id].title}</h2>
          {id === 'pulse-gauge' && <small>{model.remaining ? moteText('还剩 {0} 天', model.remaining) : moteText('本月已结束')}</small>}
          {id === 'category-donut' && <small>{moteText('{0} 个分类 · {1} 笔', model.categories.length, model.rows.length)}</small>}
          {id === 'sankey-flow' && <small>{model.detail(model.rows)}</small>}
        </div>}
        <Body item={item} props={props} />
      </section>;
    })}
  </Plots>;
}
