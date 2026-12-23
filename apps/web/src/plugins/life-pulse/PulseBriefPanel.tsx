import { ChevronRight, CircleCheck, Lightbulb, RefreshCw, Sparkles } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import type { LifePulseSummaryResponse } from '@mote/shared/life-pulse';

function Landscape() {
  return <svg className="lp-landscape" viewBox="0 0 400 118" preserveAspectRatio="none" aria-hidden="true">
    <circle cx="318" cy="42" r="21" fill="var(--lp-done)" opacity=".58"/>
    <g fill="var(--mote-accent)">
      <path opacity=".12" d="M0 67 Q55 51 74 59 T140 59 Q170 45 196 57 T270 51 Q307 42 347 54 L400 42 V118 H0Z"/>
      <path opacity=".19" d="M0 53 Q43 41 75 58 T153 72 Q194 63 241 78 L400 59 V118 H0Z"/>
      <path opacity=".33" d="M0 91 Q56 66 124 81 T231 76 Q258 59 297 69 Q324 74 352 58 L400 51 V118 H0Z"/>
      <path opacity=".52" d="M0 71 Q40 69 94 87 Q145 104 210 95 T312 86 Q365 86 400 73 V118 H0Z"/>
      <path opacity=".75" d="M0 110 Q82 90 155 103 T280 103 Q345 103 400 89 V118 H0Z"/>
    </g>
    <path d="M220 41q5-2 8 2q2-6 8-6 M247 32q4-1 6 2q2-5 6-5" stroke="var(--mote-accent)" fill="none" strokeWidth="1.4" strokeLinecap="round"/>
  </svg>;
}

export function PulseBriefPanel({ data, busy, notice, analyze, onEvidence }: {
  data: LifePulseSummaryResponse;
  busy: boolean;
  notice: string;
  analyze: () => void;
  onEvidence: (title: string, ids: string[]) => void;
}) {
  const { brief, modelConfigured, activeDays } = data;
  const status = busy ? moteText('AI 提炼中…') : brief?.stale ? moteText('有新数据待更新')
    : brief?.source === 'llm' ? moteText('AI 提炼 · 已缓存') : moteText('尚未提炼');
  const fallback = !activeDays ? moteText('这段时间还没有记录') : data.granularity === 'day'
    ? moteText('共 {0} 条记录', data.kpis.records.value) : moteText('本期有 {0} 天留下了记录', activeDays);
  return <aside className="lp-panel lp-brief" aria-busy={busy}>
    <div className="lp-between lp-heading">
      <h2 className="lp-row"><Sparkles size={17}/>{moteText('AI 周期简报')}</h2>
      <button type="button" className="button subtle lp-analyze" disabled={!modelConfigured || !activeDays || busy} onClick={analyze}>
        {brief ? <RefreshCw size={13}/> : <Sparkles size={13}/>}
        {busy ? moteText('提炼中…') : brief ? moteText('重新提炼') : moteText('提炼')}
      </button>
    </div>
    <span className="lp-tag" data-stale={brief?.stale}>{status}</span>
    <div className="lp-cover">
      <strong>{brief?.headline ?? fallback}</strong>
      <small>{data.periodKey} · {data.granularity === 'day' && !brief ? data.timeZone : moteText('共 {0} 条记录', data.kpis.records.value)}</small>
      <Landscape/>
    </div>
    {notice && <p className="lp-notice" role="status">{notice}</p>}
    {!modelConfigured && <p className="lp-note">{moteText('在设置中配置模型后即可提炼简报。实时统计始终可用。')}</p>}
    {brief ? <>
      <p className="lp-summary">{brief.summary}</p>
      <h3>{moteText('本期完成要事')}</h3>
      {brief.milestones.map(item => <button className="lp-story" key={item.id} onClick={() => onEvidence(item.title, item.evidenceIds)}>
        <span className="lp-icon"><CircleCheck size={18}/></span>
        <span><b>{item.title}</b><small>{item.date} · {item.category}</small><small>{item.detail}</small></span>
        <ChevronRight size={15}/>
      </button>)}
      {!brief.milestones.length && <small>{moteText('本期没有提炼出完成要事。')}</small>}
      <h3>{moteText('模式洞察')}</h3>
      {brief.insights.map(item => <button className="lp-story lp-pattern" key={item.id} onClick={() => onEvidence(item.title, item.evidenceIds)}>
        <Lightbulb size={17}/><span><b>{item.title}</b><small>{item.detail}</small><em>{item.tag}</em></span>
        <ChevronRight size={15}/>
      </button>)}
      {!brief.insights.length && <small>{moteText('当前证据还不足以识别模式。')}</small>}
    </> : <p className="lp-note">{activeDays ? moteText('提炼后可在这里回顾完成的要事和反复出现的模式，点选条目即可查看证据。')
      : moteText('试试其他日期，或在有新记录后回来查看。')}</p>}
  </aside>;
}
