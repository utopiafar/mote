import { useState } from 'react';
import { moteText } from '@mote/shared/i18n';
import { categoryColor, categoryLabel, countLabel, dimensionName, group, label, percent,
  type Focus, type Model, type Preferences, type Row } from './types-and-model';
import { Segments } from './Controls';
import { accent, ink, muted, point, shortNumber } from './Plot';

type Props = { model: Model; focus: Focus };
const cut = (name: string, len: number) => name.length > len ? name.slice(0, len - 1) + '…' : name;
const columns = ['channel', 'category', 'nature'] as const;

export function Sankey({ model, focus }: Props) {
  const [hover, setHover] = useState<Row[]>();
  const rows = model.rows.filter(e => e.value > 0);
  const routes = group(rows, e => JSON.stringify(columns.map(k => e[k]))).map(g => ({ ...g, positions: [] as number[] }));
  const nodes = columns.map(key => group(rows, e => e[key]));
  const max = Math.max(...nodes.map(ns => ns.length));
  const H = Math.max(362, 240 + max * 21);
  const scale = (H - 54 - 21 * (max - 1)) / model.total;
  const xs = [148, 434, 775];
  // Stack the same transaction routes at each stop so both sides conserve value.
  const stops = nodes.map((ns, i) => {
    const extra = H - 54 - model.total * scale;
    let y = 36 + (ns.length === 1 ? extra / 2 : 0);
    const other = i === 0 ? 1 : i - 1;
    const order = (r: typeof routes[number]) => nodes[other].findIndex(n => n.key === r.rows[0][columns[other]]);
    return ns.map(n => {
      const top = y;
      const paths = routes.filter(r => r.rows[0][columns[i]] === n.key).sort((a, b) => order(a) - order(b));
      for (const r of paths) {
        r.positions[i] = y;
        y += r.value * scale;
      }
      y += extra / Math.max(1, ns.length - 1);
      return { ...n, top, height: n.value * scale };
    });
  });
  const band = (x: number, y: number, end: number, v: number, h: number) => {
    const mid = (x + end) / 2;
    return `M${x} ${y} C${mid} ${y} ${mid} ${v} ${end} ${v} v${h} C${mid} ${v+h} ${mid} ${y+h} ${x} ${y+h} Z`;
  };
  return <>
    <div className="sp-scroll">
      <svg className="sp-chart sp-sankey" style={{ minWidth: 830 }} viewBox={`0 0 950 ${H}`}
        onPointerLeave={() => setHover(undefined)}>
        {columns.map((k, i) => <text key={k} x={xs[i]} y="15" textAnchor={i ? 'start' : 'end'} fill={muted}>{dimensionName(k)}</text>)}
        {routes.map(({ key, rows: batch, positions: [a, b, c], value }) => {
          const h = value * scale;
          const name = columns.map(k => label(k, batch[0][k])).join(' → ');
          return <path key={key} d={band(xs[0]+10, a, xs[1], b, h) + band(xs[1]+10, b, xs[2], c, h)}
            fill={categoryColor(batch[0].category)} opacity={!hover ? .38 : hover.includes(batch[0]) ? .84 : .1}
            onPointerEnter={() => setHover(batch)}
            {...point(name + '\n' + model.detail(batch), () => { setHover(undefined); focus('category', batch[0].category); })} />;
        })}
        {stops.map((ns, i) => ns.map(({ key, rows: batch, value, top, height }, j) => {
          const name = label(columns[i], key);
          const y = top + height / 2, x = xs[i];
          const color = i === 1 ? categoryColor(key) : `var(--sp-cat-${(j + (i ? 4 : 2)) % 10})`;
          return <g key={i + '-' + key} data-dimension={columns[i]} data-node={key}
            onPointerEnter={() => setHover(batch)}
            {...point(name + '\n' + model.detail(batch), () => { setHover(undefined); focus(columns[i], key); })}>
            <rect x={x} y={y - Math.max(3, height) / 2} width="10" height={Math.max(3, height)} rx="2" fill={color} />
            <rect x={i ? x : 0} y={y - 10} width="165" height="20" fill="transparent" />
            <text x={i ? x + 17 : x - 9} y={y+4} className="sp-outline" textAnchor={i ? 'start' : 'end'}>
              {cut(name, i ? 18 : 10)}{i === 2 && '  ' + percent(value, model.total)}
            </text>
          </g>;
        }))}
      </svg>
    </div>
    <small className="sp-chart-foot">{moteText('点击节点筛选。订阅按摘要中的续费、包月等字样识别，其余按分类归入生活或享受。')}</small>
  </>;
}

function Tree({ model, focus }: Props) {
  const groups = group(model.rows.filter(e => e.value > 0), e => e.category);
  function split(items: typeof groups, x: number, y: number, w: number, h: number): React.ReactNode {
    if (items.length === 1) {
      const { key, value, rows } = items[0];
      const name = categoryLabel(key), amount = model.fmt(value, true);
      const delta = model.categories.find(c => c.key === key)?.delta;
      const showValue = h > 45 && w > amount.length * 8 + 12;
      const showDelta = showValue && h > 72 && w > 80 && delta !== '—';
      return <g data-tree={key} {...point(name + '\n' + model.detail(rows), () => focus('category', key))}>
        <rect x={x + 1} y={y + 1} width={Math.max(.5, w - 2)} height={Math.max(.5, h - 2)} rx="5"
          fill={categoryColor(key)} fillOpacity=".45" />
        {w > 34 && h > 20 && <text x={x+w/2} y={y+h/2 + (showDelta ? -14 : showValue ? -5 : 4)}
          textAnchor="middle" fontWeight="600">{cut(name, Math.floor((w - 6) / 12))}</text>}
        {showValue && <text x={x+w/2} y={y+h/2 + (showDelta ? 4 : 13)} textAnchor="middle">{amount}</text>}
        {showDelta && <text x={x+w/2} y={y+h/2+22} textAnchor="middle">{delta}</text>}
      </g>;
    }
    const total = items.reduce((s, g) => s + g.value, 0);
    let i = 1, part = items[0].value;
    while (i < items.length - 1 && Math.abs(part + items[i].value - total / 2) < Math.abs(part - total / 2)) {
      part += items[i++].value;
    }
    const f = part / total;
    return w >= h ? <>{split(items.slice(0, i), x, y, w*f, h)}{split(items.slice(i), x+w*f, y, w*(1-f), h)}</>
      : <>{split(items.slice(0, i), x, y, w, h*f)}{split(items.slice(i), x, y+h*f, w, h*(1-f))}</>;
  }
  return <div><p className="sp-note">{moteText('分类面积 · 按支出金额')}</p>
    <svg className="sp-chart" viewBox="0 0 520 280">{split(groups, 0, 0, 520, 280)}</svg></div>;
}

function Bubbles({ model, focus }: Props) {
  const merchants = group(model.rows.filter(e => e.rated), e => e.merchant);
  const maxN = Math.max(4, ...merchants.map(g => g.count));
  const maxAvg = Math.max(1, ...merchants.map(g => g.value / g.count));
  const x = (n: number) => 100 + 363 * (n - 1) / (maxN - 1);
  const y = (avg: number) => 236 - 178 * Math.sqrt(avg / maxAvg);
  const placed: { x: number; y: number; r: number }[] = [];
  const names: number[] = [];
  return <div><p className="sp-note">{moteText('商户频次 × 笔均 · 气泡大小代表总额')}</p>
    <div className="sp-scroll">
      <svg className="sp-chart" style={{ minWidth: 450 }} viewBox="0 0 520 280">
        {[0, .0625, .25, .5625, 1].map(f => <g key={f}>
          <line x1="50" y1={y(maxAvg*f)} x2="515" y2={y(maxAvg*f)} stroke="var(--mote-hair)" />
          <text x="45" y={y(maxAvg*f)+4} fill={muted} textAnchor="end">{shortNumber(maxAvg*f)}</text>
        </g>)}
        {Array.from({ length: Math.min(maxN, 8) }, (_, i) => {
          const n = Math.round(1 + (maxN - 1) * i / (Math.min(maxN, 8) - 1));
          return <text key={n} x={x(n)} y="264" textAnchor="middle" fill={muted}>{n}</text>;
        })}
        <text x="0" y="13" fill={muted}>{moteText('笔均')} · {model.currency}</text>
        <text x="519" y="264" fill={muted} textAnchor="end">{moteText('笔数')}</text>
        <path d={`M${x(2.5)} 20V245 M50 ${y(maxAvg / 4)}H515`} stroke={muted} strokeDasharray="4 4" fill="none" />
        <text x="53" y="34" fill={accent}>{moteText('大额单笔')}</text>
        <text x="512" y="168" textAnchor="end" fill={accent}>{moteText('高频小额')}</text>
        {merchants.map(({ key, value, count, rows }, i) => {
          const avg = value / count, cy = y(avg), r = 4 + 13 * Math.sqrt(value / merchants[0].value);
          let cx = x(count);
          for (let step = 0; step < 17; step++) {
            const px = x(count) + (step % 2 ? 1 : -1) * Math.ceil(step / 2) * 5;
            if (Math.abs(px - x(count)) > 160 / (maxN - 1)) break;
            if (!placed.some(p => Math.hypot(p.x - px, p.y - cy) < p.r + r + 1)) { cx = px; break; }
          }
          placed.push({ x: cx, y: cy, r });
          const show = (i < 4 || count >= 4) && !names.some(py => Math.abs(py - cy) < 16);
          if (show) names.push(cy);
          return <g key={key} data-merchant={key}
            {...point([key, model.detail(rows), moteText('笔均 {0}', model.fmt(avg))].join('\n'), () => focus('merchant', key))}>
            <circle cx={cx} cy={cy} r={r} fill={categoryColor(group(rows, e => e.category)[0].key)} fillOpacity=".8" stroke="var(--mote-surface)" />
            {show && <text className="sp-outline" x={cx + (cx > 370 ? -1 : 1)*(r+4)} y={cy+4} textAnchor={cx > 370 ? 'end' : 'start'} fill={ink}>{cut(key, 9)}</text>}
          </g>;
        })}
      </svg>
    </div>
  </div>;
}

export function Structure({ model, focus, prefs, save }: Props & { prefs: Preferences; save: (v: Preferences) => void }) {
  const mode = prefs.structureView ?? 'both';
  const top = group(model.rows, e => e.merchant).sort((a, b) => b.count - a.count)[0];
  return <>
    <div className="sp-modes"><Segments value={mode} options={[[ 'treemap', moteText('分类树图') ], ['bubble', moteText('商户气泡')], ['both', moteText('双图并排')]]}
      onChange={v => save({ ...prefs, structureView: v })} /></div>
    <div className={mode === 'both' ? 'sp-dual' : 'sp-single'}>
      {mode !== 'bubble' && <Tree {...{ model, focus }} />}
      {mode !== 'treemap' && <Bubbles {...{ model, focus }} />}
    </div>
    <div className="sp-between sp-chart-foot">
      <small>{moteText('笔均 {0}', model.fmt(model.total / model.rows.filter(e => e.rated).length))}</small>
      <button className="sp-link" onClick={() => focus('merchant', top.key)}>{top.key} · {countLabel(top.count)}</button>
    </div>
  </>;
}
