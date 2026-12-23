import { useId } from 'react';
import { Brain, CheckCheck, Layers3, Lightbulb, TrendingDown, TrendingUp } from 'lucide-react';
import { getLocale, moteText } from '@mote/shared/i18n';
import type { LifePulseCounts, LifePulseKpiMetric, LifePulseSummaryResponse } from '@mote/shared/life-pulse';

export function metrics() {
  return [
    { key: 'records', icon: Layers3, label: moteText('记录总量'),
      meaning: moteText('可见采集、未重复的对话和有效记忆，按本地事件时间统计。记忆已计入记录总量。') },
    { key: 'memories', icon: Brain, label: moteText('记忆沉淀'),
      meaning: moteText('按事件时间归入本期的已发布记忆。已撤回或被替代的记忆不计入。') },
    { key: 'insights', icon: Lightbulb, label: moteText('洞察产出'),
      meaning: moteText('本期新建的洞察、简报、主题、建议和问题卡片，以及本期发布的整合记忆。') },
    { key: 'milestones', icon: CheckCheck, label: moteText('完成要事'),
      meaning: moteText('按解决时间统计当前已解决的助手卡片。AI 简报中的要事仅供回顾，不增加此计数。') },
  ] as const;
}

export function trace(points: number[][]) {
  return points.map(([x, y], i) => {
    if (i === 0) return `M${x} ${y}`;
    const [lastX, lastY] = points[i - 1];
    const mid = (lastX + x) / 2;
    return `C${mid} ${lastY} ${mid} ${y} ${x} ${y}`;
  }).join(' ');
}

function Sparkline({ values }: { values: number[] }) {
  const fill = useId();
  const max = Math.max(1, ...values);
  const points = values.map((value, i) => [i * 100 / Math.max(1, values.length - 1), 34 - 30 * Math.sqrt(value / max)]);
  const line = trace(points);
  if (!points.length) return null;
  return <svg className="lp-spark" viewBox="-2 0 106 40" aria-hidden="true">
    <defs><linearGradient id={fill} x2="0" y2="1">
      <stop stopColor="currentColor" stopOpacity=".26"/><stop offset="1" stopColor="currentColor" stopOpacity="0"/>
    </linearGradient></defs>
    <path d={line + ' L100 40 H0 Z'} fill={`url(#${fill})`}/>
    <path d={line} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none"/>
    <circle cx="100" cy={points[points.length - 1][1]} r="2.6" fill="currentColor" stroke="var(--mote-surface)"/>
  </svg>;
}

function Delta({ metric }: { metric: LifePulseKpiMetric }) {
  const { delta, deltaPct, previousValue } = metric;
  if (delta === null) return null;
  const Trend = delta > 0 ? TrendingUp : TrendingDown;
  return <span className="lp-delta" data-change={Math.sign(delta)}
    title={moteText('对比期 {0}，变化 {1}', previousValue, (delta > 0 ? '+' : '') + delta)}>
    {delta !== 0 && <Trend size={13}/>}
    {!delta ? moteText('持平') : deltaPct === null ? `+${delta.toLocaleString(getLocale())}` : `${Math.abs(deltaPct)}%`}
  </span>;
}

export function PulseKpiStrip({ data, onMetric }: {
  data: LifePulseSummaryResponse; onMetric: (key: keyof LifePulseCounts) => void;
}) {
  return <div className="lp-kpis">
    {metrics().map(({ key, icon: Icon, label }) => {
      const metric = data.kpis[key];
      return <button type="button" key={key} className="lp-panel lp-kpi" data-metric={key} onClick={() => onMetric(key)}>
        <span className="lp-between">
          <span className="lp-row"><span className="lp-icon"><Icon size={16}/></span>{label}</span>
          <Delta metric={metric}/>
        </span>
        <span className="lp-between lp-value">
          <strong>{metric.value.toLocaleString(getLocale())}</strong>
          <Sparkline values={metric.sparkline}/>
        </span>
      </button>;
    })}
  </div>;
}
