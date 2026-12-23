import { useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { getLocale, moteText } from '@mote/shared/i18n';
import type { LifePulseEvidenceItem, LifePulseSummaryResponse } from '@mote/shared/life-pulse';
import { trace } from './PulseKpiStrip';

type Day = LifePulseSummaryResponse['dailySeries'][number];
interface ChartProps {
  data: LifePulseSummaryResponse;
  onDay: (date: string) => void;
  onMonth: (date: string) => void;
  onItem: (item: LifePulseEvidenceItem) => void;
  onHour: (hour: number) => void;
}

function weekdays() {
  const formatter = new Intl.DateTimeFormat(getLocale(), { weekday: 'short', timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, i) => formatter.format(Date.UTC(2024, 0, 1 + i)));
}

function levelScale(days: Day[]) {
  const sorted = days.map(d => d.records).sort((a, b) => a - b);
  const peak = sorted[Math.floor((sorted.length - 1) * .92)] || sorted.at(-1) || 1;
  return (count: number) => Math.ceil(5 * Math.pow(Math.min(count / peak, 1), .86));
}

function tip(day: Day) {
  return moteText('{0} · {1} 条记录 · {2} 条洞察 · {3} 件要事', day.date, day.records, day.insights, day.milestones);
}

function HeatLegend() {
  return <div className="lp-legend">
    <span className="lp-ramp">{moteText('少')}{[1, 2, 3, 4, 5].map(n => <i data-level={n} key={n}/>)}{moteText('多')}</span>
    <span><i className="lp-dot lp-insight"/>{moteText('洞察')}</span>
    <span><i className="lp-dot lp-done"/>{moteText('要事')}</span>
  </div>;
}

function activate(e: KeyboardEvent<SVGElement>, action: () => void) {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); action(); }
}

function Calendar({ data, onDay }: Pick<ChartProps, 'data' | 'onDay'>) {
  const days = data.dailySeries;
  const level = levelScale(days);
  const offset = (new Date(data.from).getUTCDay() + 6) % 7;
  const week = weekdays();
  const year = data.granularity === 'year';
  const scroller = useRef<HTMLDivElement>(null);
  const lastActive = year ? days.map(day => day.total > 0).lastIndexOf(true) : -1;
  useLayoutEffect(() => {
    const node = scroller.current;
    if (node && lastActive >= 0 && node.scrollWidth > node.clientWidth) {
      node.scrollLeft = node.scrollWidth * (lastActive + 1) / days.length - node.clientWidth * .8;
    }
  }, [data.periodKey, days.length, lastActive]);
  const width = Math.ceil((days.length + offset) / 7) * 12 + 30;
  const slots = Math.ceil((days.length + offset) / 7) * 7;
  return <section className="lp-panel">
    <div className="lp-between lp-heading">
      <h2>{year ? moteText('全年活跃足迹') : moteText('记录日历')}</h2><HeatLegend/>
    </div>
    {year ? <div className="lp-scroll" ref={scroller}>
      <svg className="lp-year" viewBox={`0 0 ${width} 105`} aria-label={moteText('全年贡献热力图')}>
        {week.map((name, i) => i % 2 ? null : <text key={i} y={27 + i * 12}>{name}</text>)}
        {days.map((day, i) => {
          const x = 27 + 12 * Math.floor((i + offset) / 7), y = 18 + 12 * ((i + offset) % 7);
          const open = () => onDay(day.date);
          return <g key={day.date}>
            {day.date.endsWith('-01') && <text x={x} y={10}>{new Date(day.date).toLocaleString(getLocale(), { month: 'short', timeZone: 'UTC' })}</text>}
            <g role="button" tabIndex={day.total ? 0 : -1} data-date={day.date} aria-label={tip(day)}
              onClick={open} onKeyDown={e => activate(e, open)}>
              <title>{tip(day)}</title>
              <rect x={x} y={y} width={10} height={10} rx={2.4} data-level={level(day.records)}/>
              {!!day.insights && <circle className="lp-insight" cx={x + 2.5} cy={y + 2.5} r={1.7}/>}
              {!!day.milestones && <circle className="lp-done" cx={x + 7.5} cy={y + 2.5} r={1.7}/>}
            </g>
          </g>;
        })}
      </svg>
    </div> : <div className="lp-calendar">
      {week.map(name => <span className="lp-weekday" key={name}>{name}</span>)}
      {Array.from({ length: slots }, (_, index) => {
        const i = index - offset, day = days[i];
        if (!day) return <span className="lp-ghost" aria-hidden="true" key={i}>{new Date(Date.parse(data.from) + i * 86400000).getUTCDate()}</span>;
        return <button key={i} type="button" data-date={day.date} data-level={level(day.records)}
          aria-current={data.today === day.date ? 'date' : undefined} onClick={() => onDay(day.date)} title={tip(day)} aria-label={tip(day)}>
          {i + 1}
          <span>{!!day.insights && <i className="lp-dot lp-insight"/>}{!!day.milestones && <i className="lp-dot lp-done"/>}</span>
        </button>;
      })}
    </div>}
    <small className="lp-caption">{moteText('活跃 {0} / {1} 天 · 最长连续 {2} 天', data.activeDays, data.totalDays, data.streakDays)}</small>
  </section>;
}

function Trend({ data, onDay, onMonth, onHour }: ChartProps) {
  const id = useId();
  const day = data.granularity === 'day', year = data.granularity === 'year';
  const points = day ? data.hourlyPulse.map(hour => ({ ...hour, milestones: 0, compareTotal: null, key: `${String(hour.hour).padStart(2, '0')}:00` }))
    : year ? data.monthlySeries.map(row => ({ ...row, key: row.month })) : data.dailySeries.map(row => ({ ...row, key: row.date }));
  const title = day ? moteText('24 小时活跃脉冲') : year ? moteText('月度构成与跨年趋势') : moteText('每日趋势');
  const max = Math.max(4, ...points.map(p => Math.max(p.total, p.compareTotal ?? 0)));
  const ceiling = Math.ceil(max / 4) * 4;
  const step = 540 / points.length;
  const x = (i: number) => 46 + step * (i + .5);
  const y = (value: number) => 166 - 150 * value / ceiling;
  const line = trace(points.map((p, i) => [x(i), y(p.total)]));
  const comparison = trace(points.flatMap((point, i) => point.compareTotal === null ? [] : [[x(i), y(point.compareTotal)]]));
  const barWidth = step * .61;
  return <section className="lp-panel">
    <div className="lp-between lp-heading"><h2>{title}</h2><div className="lp-legend">
      <span><i className="lp-dot"/>{year ? moteText('记录') : moteText('活跃量')}</span>
      {!day && <span><i className="lp-dot lp-insight"/>{moteText('洞察')}</span>}
      {year && <span><i className="lp-dot lp-done"/>{moteText('要事')}</span>}
      {comparison && <span><i className="lp-dash"/>{data.comparePeriodKey}</span>}
    </div></div>
    <svg className="lp-trend" viewBox="0 0 600 199" aria-label={title}>
      <defs><linearGradient id={id} x2="0" y2="1">
        <stop stopColor="var(--mote-accent)" stopOpacity=".25"/><stop offset="1" stopColor="var(--mote-accent)" stopOpacity="0"/>
      </linearGradient></defs>
      {[0, 1, 2, 3, 4].map(i => {
        const value = ceiling * i / 4;
        return <g key={i}>
          <text x="38" y={y(value) + 4} textAnchor="end">{value >= 10000 ? (value / 1000).toFixed(0) + 'k' : value}</text>
          <path d={`M46 ${y(value)}H586`} stroke="var(--mote-hair)" strokeDasharray={i ? '3 4' : undefined}/>
        </g>;
      })}
      {!year && !day && line && <>
        <path d={`${line} L${x(points.length - 1)} 166 H${x(0)} Z`} fill={`url(#${id})`}/>
        <path d={line} stroke="var(--mote-accent)" strokeWidth="2.3" fill="none"/>
      </>}
      {points.map((p, i) => {
        const label = day ? p.key.slice(0, 2) : String(i + 1);
        const bars = day ? [p.total] : year ? [p.records, p.insights, p.milestones] : [0, p.insights];
        let stacked = 0;
        return <g key={p.key}>
          {i % (day ? 3 : year ? 1 : 4) === 0 && <text x={x(i)} y={189} textAnchor="middle">{label}</text>}
          {bars.map((value, j) => {
            const bottom = y(stacked);
            stacked += value;
            return value > 0 && <rect key={j} x={x(i) - barWidth / 2} y={y(stacked)} width={barWidth} height={bottom - y(stacked)}
              rx={2} fill={['var(--mote-accent)', 'var(--lp-insight)', 'var(--lp-done)'][j]} opacity={day ? .52 + .48 * value / max : .88}/>;
          })}
        </g>;
      })}
      {comparison && <path className="lp-compare" d={comparison} fill="none" stroke="var(--mote-muted)" strokeWidth="1.8" strokeDasharray="5 4"/>}
      {points.map((p, i) => {
        const label = moteText('{0} · 活跃量 {1} · 记录 {2} · 洞察 {3}', p.key, p.total, p.records, p.insights)
          + (p.compareTotal === null ? '' : moteText(' · 对比期 {0}', p.compareTotal));
        const open = () => day ? onHour(i) : year ? onMonth(p.key + '-01') : onDay(p.key);
        return <rect role="button" key={p.key} tabIndex={0} className="lp-hit" x={46 + i * step} y={10} width={step} height={156}
          aria-label={label} onClick={open} onKeyDown={e => activate(e, open)}><title>{label}</title></rect>;
      })}
    </svg>
    <small className="lp-caption">{year ? moteText('柱形按记录、洞察和要事堆叠，点选可进入该月。') : moteText('活跃量为记录、洞察和完成要事的数量之和。')}</small>
  </section>;
}

export function PulseCharts(props: ChartProps) {
  const { data, onItem } = props;
  const names = { conversation: moteText('对话'), capture: moteText('采集'), document: moteText('文档'), memory: moteText('记忆'), other: moteText('其他') };
  return <div className="lp-column">
    {data.granularity !== 'day' && <Calendar {...props}/>}
    <Trend {...props}/>
    <section className="lp-panel">
      <div className="lp-between lp-heading"><h2>{moteText('输入来源')}</h2><small>{moteText('共 {0} 条记录', data.kpis.records.value)}</small></div>
      {data.sourceBreakdown.length ? <>
        <div className="lp-mix">{data.sourceBreakdown.map(s => <i key={s.key} data-source={s.key} style={{ flex: s.count }}/>)}</div>
        <div className="lp-legend">{data.sourceBreakdown.map(s => <span key={s.key}>
          <i className="lp-dot" data-source={s.key}/>{names[s.key]} <b>{s.count}</b> {s.pct}%
        </span>)}</div>
      </> : <small>{moteText('本期暂无记录。')}</small>}
    </section>
    {data.granularity === 'day' && <section className="lp-panel">
      <div className="lp-between lp-heading"><h2>{moteText('当日关键节点')}</h2>
        <button className="text-button" onClick={() => props.onDay(data.from)}>{moteText('全部证据')}</button>
      </div>
      {data.timelineNodes.map(item => <button type="button" className="lp-node" key={item.id} onClick={() => onItem(item)}>
        <time>{clockTime(item.occurredAt, data.timeZone)}</time><i className="lp-dot" data-source={item.kind}/>
        <span>{item.title}</span><ChevronRight size={15}/>
      </button>)}
      {!data.timelineNodes.length && <small>{moteText('当天暂无关键节点。')}</small>}
    </section>}
  </div>;
}

export function clockTime(iso: string, timeZone: string) {
  return new Date(iso).toLocaleTimeString('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
}
