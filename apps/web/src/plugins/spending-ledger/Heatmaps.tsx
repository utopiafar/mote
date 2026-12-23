import { useMemo } from 'react';
import { moteText } from '@mote/shared/i18n';
import { categoryColor, categoryLabel, countLabel, fxNote, group, label, periods, weekday, weekdays, yearCalendar,
  type Focus, type Model, type Preferences, type Summary } from './types-and-model';
import { Segments } from './Controls';
import { accent, green, heat, ink, muted, point, shortNumber, usePlotWidth } from './Plot';

type Props = { model: Model; prefs: Preferences; save: (prefs: Preferences) => void; focus: Focus };

function Scale() {
  return <small className="sp-scale">{moteText('低')}{Array.from({ length: 7 }, (_, k) =>
    <i key={k} style={{ background: heat(k) }} />)}{moteText('高')}</small>;
}

export function Calendar({ model, year, prefs, save, focus, yearError }: Props & { year?: Summary; yearError?: string }) {
  const { ref, width } = usePlotWidth();
  const { heatmapMode = 'month', heatmapColor = 'amount' } = prefs;
  const annual = heatmapMode === 'year';
  const annualData = useMemo(() => annual && year ? yearCalendar(year, model.filters) : undefined, [annual, year, model.filters]);
  const { calendar: days, fmt, currency, detail } = annualData ?? model;
  const rhythm = heatmapColor === 'rhythm', category = heatmapColor === 'category', frequency = heatmapColor === 'count';
  // A leap year starting on Sunday otherwise spills its final Monday into a 54th column.
  const first = weekday(days[0].date);
  const sundayFirst = annual && days.length === 366 && first === 6;
  const week = weekdays();
  if (sundayFirst) week.unshift(week.pop()!);
  const start = sundayFirst ? 0 : first, weeks = Math.ceil((start + days.length) / 7);
  const W = annual ? Math.max(width, 840) : width;
  const cw = annual ? (W - 35) / weeks : W / 7;
  const ch = annual ? cw : W < 540 ? 50 : 68;
  const gap = annual ? 2 : W < 540 ? 3 : 6;
  const bw = cw - gap, bh = ch - gap;
  const xAt = (i: number) => annual ? 35 + Math.floor((i + start) / 7) * cw : ((i + start) % 7) * cw;
  const yAt = (i: number) => 24 + (annual ? (i + start) % 7 : Math.floor((i + start) / 7)) * ch;
  const peak = days.reduce((a, b) => a.value >= b.value ? a : b);
  const max = frequency ? Math.max(...days.map(d => d.rows.length)) : peak.value;
  const rows = days.flatMap(d => d.rows);
  return <>
    <div className="sp-between sp-modes">
      <Segments value={heatmapMode} options={[[ 'month', moteText('月历') ], ['year', moteText('全年')]]}
        onChange={mode => save({ ...prefs, heatmapMode: mode })} />
      <Segments value={heatmapColor} options={[[ 'amount', moteText('金额强度') ], ['rhythm', moteText('节奏标记')],
        ['category', moteText('主类目色块')], ['count', moteText('消费频次')]]}
        onChange={color => save({ ...prefs, heatmapColor: color })} />
    </div>
    <div className="sp-scroll" ref={ref}>
      {annual && !year ? <p className="sp-note">{yearError || moteText('正在读取全年账单…')}</p> :
        <svg className="sp-chart" style={{ minWidth: annual ? 840 : undefined }}
          viewBox={`0 0 ${W} ${25 + ch * (annual ? 7 : weeks)}`} aria-label={annual ? moteText('全年消费矩阵') : moteText('消费月历')}>
          {week.map((name, i) => <text key={i} x={annual ? 0 : (i + 0.5) * cw} y={annual ? 28 + ch * (i + 0.5) : 15}
            textAnchor={annual ? 'start' : 'middle'} fill={muted}>{name}</text>)}
          {days.map(({ date, value, rows: entries, category: top, future, spike }, i) => {
            const n = entries.length, x = xAt(i) + gap / 2, y = yAt(i) + gap / 2;
            const level = Math.ceil(6 * Math.sqrt((frequency ? n : value) / (max || 1)));
            const fill = future ? 'transparent' : category && top ? `color-mix(in srgb, ${categoryColor(top)} ${annual ? 87 : 37}%, var(--mote-surface))`
              : rhythm ? !n ? 'var(--mote-success-tint)' : heat(spike ? 6 : 0) : heat(level);
            const fg = !n ? muted : category || (rhythm ? !spike : level < 5) ? ink : 'var(--mote-on-accent)';
            const chosen = model.filters.date === date;
            const tip = [date, n ? detail(entries) : future ? moteText('还未到这一天') : moteText('无消费'),
              top && categoryLabel(top), spike && moteText('单日超过日均两倍')].filter(Boolean).join('\n');
            const text = category && top ? categoryLabel(top) : frequency ? countLabel(n) :
              n && entries.every(e => !e.rated) ? '—' : cw < 80 ? shortNumber(value) : fmt(value, true);
            return <g key={date} data-day={date} data-value={value} opacity={model.filters.date && !chosen ? 0.4 : 1}
              {...point(tip, () => focus('date', date))}>
              {annual && date.endsWith('-01') && <text x={x} y="14" fill={muted}>{moteText('{0}月', Number(date.slice(5, 7)))}</text>}
              <rect x={x} y={y} width={bw} height={bh} rx={annual ? 3 : 7} fill={fill}
                stroke={chosen || model.today === date ? accent : future ? 'var(--mote-border)' : 'none'}
                strokeDasharray={future && !chosen && !annual ? '3 3' : undefined} strokeWidth={chosen ? 2.5 : 1} />
              {!annual && <>
                <text x={x + 6} y={y + 16} fill={fg} fontWeight={model.today === date ? 700 : 500}>{Number(date.slice(-2))}</text>
                {n > 0 && <text x={x + bw / 2} y={y + bh - 9} fill={fg} textAnchor="middle" fontWeight="600"
                  fontSize={Math.min(cw < 80 ? 11 : 15, (bw - 6) / (text.length * (category ? 1 : 0.65)))}>{text}</text>}
                {cw > 80 && !rhythm && Array.from({ length: Math.min(n, 4) }, (_, j) =>
                  <circle key={j} cx={x + bw - 11 - j * 6} cy={y + 13} r="1.8" fill={fg} opacity=".65" />)}
              </>}
              {rhythm && !future && (!n || spike) && <g transform={`translate(${x + (annual ? bw / 2 : bw - 10)} ${y + (annual ? bh / 2 : 12)})`}>
                {spike ? <path className="sp-signal" d="M-6 0h3l2-4 2 8 2-4h3" fill="none" stroke={fg} strokeWidth="1.5" />
                  : <circle r={annual ? 2 : 3} fill={green} />}
              </g>}
            </g>;
          })}
        </svg>}
    </div>
    {(!annual || year) && <div className="sp-between sp-chart-foot">
      {peak.value > 0 ? <button className="sp-link" onClick={() => focus('date', peak.date)}>
        {moteText('峰值 · {0} · {1}', peak.date, fmt(peak.value))}</button> : <small>{moteText('暂无消费记录')}</small>}
      {rhythm ? <small className="sp-flex"><i className="sp-dot" style={{ background: green }} />{moteText('无消费')} · {moteText('单日超过日均两倍')}</small>
        : category ? <div className="sp-flex">{group(rows, e => e.category).map(g =>
          <button key={g.key} onClick={() => focus('category', g.key)}><i className="sp-dot" style={{ background: categoryColor(g.key) }} />{categoryLabel(g.key)}</button>,
        )}</div> : <Scale />}
      {annual && <small>{[currency, fxNote(rows, currency)].filter(Boolean).join(' · ')}</small>}
    </div>}
  </>;
}

export function TimeHeatmap({ model, prefs, save, focus }: Props) {
  const { ref, width } = usePlotWidth();
  const metric = prefs.timeHeatmapMetric ?? 'amount';
  const bySlot = new Map(model.slots.map(g => [g.key, g]));
  const peak = [...model.slots].sort((a, b) => metric === 'amount' ? b.value - a.value : b.count - a.count)[0];
  const max = peak && (metric === 'amount' ? peak.value : peak.count);
  const W = Math.max(width, 360), cw = (W - 36) / 6, ch = W > 650 ? 45 : 36;
  return <>
    <div className="sp-modes"><Segments value={metric} options={[[ 'amount', moteText('按金额') ], ['count', moteText('按笔数')]]}
      onChange={v => save({ ...prefs, timeHeatmapMetric: v })} /></div>
    <div className="sp-scroll sp-center" ref={ref}>
      <svg className="sp-chart" viewBox={`0 0 ${W} ${ch * 7 + 26}`} style={{ minWidth: 360 }}>
        {periods().map((name, i) => <text key={i} x={36 + (i + .5) * cw} y="14" textAnchor="middle" fill={muted} fontSize={W < 490 ? 10 : 12}>{name}</text>)}
        {weekdays().map((day, i) => <g key={i}>
          <text x="0" y={28 + ch * (i + .5)} fill={muted}>{day}</text>
          {periods().map((_, j) => {
            const id = i + '-' + j, x = 36 + j * cw, y = 24 + i * ch, slot = bySlot.get(id);
            const v = slot ? metric === 'count' ? slot.count : slot.value : 0;
            const level = Math.ceil(6 * Math.sqrt(v / (max || 1)));
            const selected = model.filters.slot === id;
            const tip = label('slot', id) + '\n' + (slot ? model.detail(slot.rows) : moteText('无消费'));
            return <g key={id} data-slot={id} data-count={slot?.count ?? 0} opacity={model.filters.slot && !selected ? .35 : 1}
              {...point(tip, () => focus('slot', id))}>
              <rect x={x + 2} y={y + 2} width={cw - 4} height={ch - 4} rx="5" fill={heat(level)}
                stroke={selected || peak?.key === id ? accent : 'none'} strokeWidth="1.8" />
              <text x={x + cw / 2} y={y + ch / 2 + 4} textAnchor="middle" fill={level >= 5 ? 'var(--mote-on-accent)' : ink}>
                {v ? shortNumber(v) : '·'}</text>
            </g>;
          })}
        </g>)}
      </svg>
    </div>
    <div className="sp-between sp-chart-foot">
      {peak && !model.sparse ? <button className="sp-link" onClick={() => focus('slot', peak.key)}>{label('slot', peak.key)} · {metric === 'amount' ? model.fmt(peak.value) : countLabel(peak.count)}</button>
        : <small>{moteText('样本较少，再记录几笔就能看出规律。')}</small>}<Scale />
    </div>
  </>;
}
