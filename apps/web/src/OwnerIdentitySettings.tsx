import {useEffect,useState} from 'react';
import {moteText} from '@mote/shared/i18n';
import type {KnownPerson,OwnerIdentityReprocessCandidates,OwnerIdentityReprocessResult,OwnerIdentityView,ServerConfiguration} from '@mote/shared';
import {type Api,errorMessage} from './api';
import {invalidateConfiguration} from './configuration-cache';
import {resources} from './resource-cache';
import {useResource} from './useResource';

type AssistantDomainSettings={
  backfillDays?:number;
  autoArchiveDays?:number;
  codingReviewIdeas?:'off'|'unresolved_only';
  codingMaxOpenPerRepo?:number;
  dedupCrossSourceContent?:boolean;
};

function parseAliasInput(value:string):string[]{
  return value.split(/[,，、\n]+/).map(item=>item.trim()).filter(Boolean);
}

/** Central owner-identity & assistant lifecycle settings panel.
 * Manages confirmed owner profile, known contacts, voiceprint anchor linkage,
 * backfill window, auto-archive window, Coding review gating, and cross-source dedup. */
export function OwnerIdentitySettings({api}:{api:Api}){
  const identity=useResource<OwnerIdentityView>(api,'/api/owner-identity');
  const candidates=useResource<OwnerIdentityReprocessCandidates>(api,'/api/owner-identity/reprocess-candidates');
  const config=useResource<ServerConfiguration>(api,'/api/configuration');
  const [canonicalName,setCanonicalName]=useState('');
  const [aliasesText,setAliasesText]=useState('');
  const [knownPeople,setKnownPeople]=useState<KnownPerson[]>([]);
  const [newPersonName,setNewPersonName]=useState('');
  const [newPersonAliases,setNewPersonAliases]=useState('');
  const [newPersonRelation,setNewPersonRelation]=useState('');
  const [callOwnerAlways,setCallOwnerAlways]=useState(true);
  const [monologueOwner,setMonologueOwner]=useState(true);
  const [autoVoiceprint,setAutoVoiceprint]=useState(true);
  const [dirtyIdentity,setDirtyIdentity]=useState(false);

  const [backfillDays,setBackfillDays]=useState(30);
  const [autoArchiveDays,setAutoArchiveDays]=useState(30);
  const [codingReviewIdeas,setCodingReviewIdeas]=useState<'off'|'unresolved_only'>('unresolved_only');
  const [codingMaxOpenPerRepo,setCodingMaxOpenPerRepo]=useState(2);
  const [dedupCrossSource,setDedupCrossSource]=useState(true);
  const [dirtyAssistant,setDirtyAssistant]=useState(false);

  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');

  useEffect(()=>{
    if(!identity.data||dirtyIdentity)return;
    const {profile,inference}=identity.data;
    setCanonicalName(profile.canonicalName||inference.canonicalName||'');
    const aliases=profile.aliases.length?profile.aliases:inference.aliases;
    setAliasesText(aliases.join('、'));
    setKnownPeople(profile.knownPeople.length?profile.knownPeople:inference.knownPeople);
    setCallOwnerAlways(profile.rules.callRecordingOwnerAlwaysPresent);
    setMonologueOwner(profile.rules.personalRecordingMonologueIsOwner);
    setAutoVoiceprint(profile.rules.autoEnrollVoiceprint);
  },[identity.data,dirtyIdentity]);

  const assistantDomain=config.data?.domains.find(domain=>domain.id==='assistant');
  const savedAssistant=(assistantDomain?.saved??assistantDomain?.effective??{}) as AssistantDomainSettings;

  useEffect(()=>{
    if(!config.data||dirtyAssistant)return;
    setBackfillDays(typeof savedAssistant.backfillDays==='number'?savedAssistant.backfillDays:30);
    setAutoArchiveDays(typeof savedAssistant.autoArchiveDays==='number'?savedAssistant.autoArchiveDays:30);
    setCodingReviewIdeas(savedAssistant.codingReviewIdeas==='off'?'off':'unresolved_only');
    setCodingMaxOpenPerRepo(typeof savedAssistant.codingMaxOpenPerRepo==='number'?savedAssistant.codingMaxOpenPerRepo:2);
    setDedupCrossSource(savedAssistant.dedupCrossSourceContent!==false);
  },[config.data,dirtyAssistant,savedAssistant.backfillDays,savedAssistant.autoArchiveDays,savedAssistant.codingReviewIdeas,savedAssistant.codingMaxOpenPerRepo,savedAssistant.dedupCrossSourceContent]);

  async function run(task:()=>Promise<void>){
    setBusy(true);setNotice('');setError('');
    try{await task();}catch(cause){setError(errorMessage(cause));}finally{setBusy(false);}
  }

  function addPerson(){
    const name=newPersonName.trim();
    if(!name)return;
    setKnownPeople(prev=>[...prev,{
      id:`manual:${Date.now()}:${Math.random().toString(36).slice(2,8)}`,
      name,
      aliases:parseAliasInput(newPersonAliases),
      phoneNumbers:[],
      ...(newPersonRelation.trim()?{relation:newPersonRelation.trim()}:{}),
    }]);
    setNewPersonName('');setNewPersonAliases('');setNewPersonRelation('');
    setDirtyIdentity(true);
  }

  async function saveIdentity(confirmed:boolean){
    await run(async()=>{
      const payload={
        canonicalName:canonicalName.trim(),
        aliases:parseAliasInput(aliasesText),
        knownPeople,
        rules:{
          callRecordingOwnerAlwaysPresent:callOwnerAlways,
          personalRecordingMonologueIsOwner:monologueOwner,
          autoEnrollVoiceprint:autoVoiceprint,
        },
        confirmed,
      };
      await api.request(confirmed?'/api/owner-identity/confirm':'/api/owner-identity',{
        method:confirmed?'POST':'PUT',
        body:JSON.stringify(payload),
      });
      setDirtyIdentity(false);
      resources(api).invalidate(key=>key==='/api/owner-identity'||key==='/api/owner-identity/reprocess-candidates'||key.startsWith('/api/assistant/ideas'));
      identity.refresh();
      candidates.refresh();
      setNotice(confirmed?moteText('本人身份已确认：将自动应用到后续排队任务，已完成的历史记忆保持不变；相关归属与声纹规则已生效。'):moteText('身份设置已保存。'));
    });
  }

  async function revokeIdentity(){
    await run(async()=>{
      await api.request('/api/owner-identity/revoke',{method:'POST',body:'{}'});
      setDirtyIdentity(false);
      resources(api).invalidate(key=>key==='/api/owner-identity'||key==='/api/owner-identity/reprocess-candidates'||key.startsWith('/api/assistant/ideas'));
      identity.refresh();
      candidates.refresh();
      setNotice(moteText('已撤销本人身份确认。'));
    });
  }

  async function reprocessCandidates(){
    await run(async()=>{
      const res=await api.request<OwnerIdentityReprocessResult>('/api/owner-identity/reprocess-candidates',{method:'POST',body:'{}'});
      resources(api).invalidate(key=>key==='/api/owner-identity/reprocess-candidates'||key.startsWith('/api/assistant/ideas'));
      candidates.refresh();
      setNotice(res.queued>0
        ?moteText('已为 {0} 条早期存疑资料排队重新梳理，可在处理动态查看进度。',res.queued)
        :moteText('当前没有需要重新梳理的存疑资料。'));
    });
  }

  async function saveAssistantSettings(){
    if(!config.data)return;
    await run(async()=>{
      const clampedBackfill=Math.max(1,Math.min(365,Math.round(Number(backfillDays)||30)));
      const clampedArchive=Math.max(7,Math.min(365,Math.round(Number(autoArchiveDays)||30)));
      const clampedRepoCap=Math.max(0,Math.min(5,Math.round(Number(codingMaxOpenPerRepo)||0)));
      await api.request('/api/configuration/assistant',{
        method:'PUT',
        body:JSON.stringify({
          revision:config.data!.revision,
          value:{
            backfillDays:clampedBackfill,
            autoArchiveDays:clampedArchive,
            codingReviewIdeas,
            codingMaxOpenPerRepo:clampedRepoCap,
            dedupCrossSourceContent:dedupCrossSource,
          },
        }),
      });
      setDirtyAssistant(false);
      invalidateConfiguration(api);
      resources(api).invalidate(key=>key.startsWith('/api/assistant/ideas')||key.startsWith('/api/assistant/goals'));
      config.refresh();
      setNotice(moteText('点子与目标处理策略已保存并生效。'));
    });
  }

  const profile=identity.data?.profile;
  const inference=identity.data?.inference;
  const pendingAnchor=inference?.pendingVoiceprintAnchor;

  return <section className="panel owner-identity-settings" aria-label={moteText('本人身份与点子目标策略')}>
    <div className="section-heading">
      <div>
        <h2>{moteText('本人身份与声纹归属')}</h2>
        <p>{moteText('确认一次本人称呼、常用别名和常见联系人后，录音与记忆会自动识别本人与对方，显著减少重复确认问题。')}</p>
      </div>
      {profile&&<span className={'badge '+(profile.confirmed?'':'muted')}>
        {profile.confirmed?moteText('已确认'):moteText('待确认')}
      </span>}
    </div>

    {error&&<p className="notice error" role="alert">{error}</p>}
    {notice&&<p className="notice" role="status">{notice}</p>}

    {inference&&inference.evidenceSummary.length>0&&!profile?.confirmed&&<div className="notice" role="status">
      <p>{moteText('已从现有资料中自动推断以下身份线索，确认后生效（可随时撤销）：')}</p>
      <ul>{inference.evidenceSummary.map((line,index)=><li key={index}>{line}</li>)}</ul>
    </div>}

    {pendingAnchor&&<div className="notice" role="status">
      <p>{moteText('发现疑似本人声纹（跨 {0} 个号码），试听确认。',pendingAnchor.distinctPhones)}</p>
      <audio controls preload="none" src={`/api/files/${encodeURIComponent(pendingAnchor.captureId)}/assets?${new URLSearchParams({artifactId:pendingAnchor.artifactId,name:`speaker_samples/${pendingAnchor.speakerLabel}.wav`})}`}/>
    </div>}

    {candidates.data&&candidates.data.count>0&&<div className="notice owner-identity-reprocess-banner" role="status">
      <p>
        {moteText('发现 {0} 条早期归属存疑的录音/资料，可按最新身份重新梳理',candidates.data.count)}
        {candidates.data.bySource.length>0&&<> · <span className="muted">{candidates.data.bySource.slice(0,3).map(item=>`${item.sourceName} ${item.count}`).join(' / ')}{candidates.data.estimatedBatches>0?` · ${moteText('预计 {0} 批',candidates.data.estimatedBatches)}`:''}</span></>}
      </p>
      <button type="button" className="button subtle" disabled={busy} onClick={()=>void reprocessCandidates()}>
        {moteText('按新身份重新梳理')}
      </button>
    </div>}

    <div className="preference-grid">
      <label className="preference-field">
        {moteText('本人称呼')}
        <input type="text" maxLength={100} value={canonicalName} disabled={busy} placeholder={moteText('例如：林舟 / Alex')}
          onChange={event=>{setCanonicalName(event.target.value);setDirtyIdentity(true);}}/>
      </label>
      <label className="preference-field">
        {moteText('常用别名与常见语音误识')}
        <input type="text" maxLength={300} value={aliasesText} disabled={busy} placeholder={moteText('多个别名用顿号或逗号分隔')}
          onChange={event=>{setAliasesText(event.target.value);setDirtyIdentity(true);}}/>
      </label>
    </div>

    <div className="owner-identity-rules">
      <label className="processing-check">
        <input type="checkbox" checked={callOwnerAlways} disabled={busy} onChange={event=>{setCallOwnerAlways(event.target.checked);setDirtyIdentity(true);}}/>
        <span>{moteText('通话录音默认包含本人，文件名联系人为对方')}</span>
      </label>
      <label className="processing-check">
        <input type="checkbox" checked={monologueOwner} disabled={busy} onChange={event=>{setMonologueOwner(event.target.checked);setDirtyIdentity(true);}}/>
        <span>{moteText('个人录音设备的单人语音备忘默认归属本人')}</span>
      </label>
      <label className="processing-check">
        <input type="checkbox" checked={autoVoiceprint} disabled={busy} onChange={event=>{setAutoVoiceprint(event.target.checked);setDirtyIdentity(true);}}/>
        <span>{moteText('确认身份时自动启用本人声纹匹配')}</span>
      </label>
    </div>

    <details className="processing-policy-details">
      <summary>{moteText('常见联系人与别名')} · {knownPeople.length}</summary>
      <div className="source-toolbar">
        <input aria-label={moteText('联系人姓名')} placeholder={moteText('姓名')} maxLength={60} value={newPersonName} disabled={busy} onChange={e=>setNewPersonName(e.target.value)}/>
        <input aria-label={moteText('联系人别名')} placeholder={moteText('别名/同音字（选填）')} maxLength={120} value={newPersonAliases} disabled={busy} onChange={e=>setNewPersonAliases(e.target.value)}/>
        <input aria-label={moteText('关系')} placeholder={moteText('关系（选填）')} maxLength={40} value={newPersonRelation} disabled={busy} onChange={e=>setNewPersonRelation(e.target.value)}/>
        <button type="button" className="button" disabled={busy||!newPersonName.trim()} onClick={addPerson}>{moteText('添加联系人')}</button>
      </div>
      {knownPeople.length>0&&<ul>{knownPeople.map(person=><li key={person.id}>
        <strong>{person.name}</strong>
        {person.aliases.length>0&&<small>{' · '}{person.aliases.join(' / ')}</small>}
        {person.relation&&<small>{' · '}{person.relation}</small>}
        {' '}
        <button type="button" className="text-button" disabled={busy} onClick={()=>{
          setKnownPeople(prev=>prev.filter(item=>item.id!==person.id));
          setDirtyIdentity(true);
        }}>{moteText('移除')}</button>
      </li>)}</ul>}
    </details>

    <div className="source-toolbar">
      {!profile?.confirmed
        ?<button type="button" className="button primary" disabled={busy} onClick={()=>void saveIdentity(true)}>{moteText('确认本人身份')}</button>
        :<button type="button" className="button primary" disabled={busy} onClick={()=>void saveIdentity(true)}>{moteText('保存身份设置')}</button>}
      {profile?.confirmed&&<button type="button" className="text-button" disabled={busy} onClick={()=>void revokeIdentity()}>{moteText('撤销确认')}</button>}
    </div>

    <hr/>

    <div className="section-heading">
      <div>
        <h3>{moteText('点子与目标过滤与归档策略')}</h3>
        <p>{moteText('控制历史资料回溯窗口、无进展卡片自动归档周期，以及 Coding 审查和重复文件的处理方式。')}</p>
      </div>
    </div>

    <div className="preference-grid">
      <label className="preference-field">
        {moteText('历史回溯窗口（天）')}
        <input type="number" min={1} max={365} value={backfillDays} disabled={busy||!config.data}
          onChange={event=>{setBackfillDays(Number(event.target.value));setDirtyAssistant(true);}}/>
        <small>{moteText('优先整理近期资料。更早的资料也可用于发现长期有用的点子和仍在进行的工作，不会触发过期提醒。')}</small>
      </label>

      <label className="preference-field">
        {moteText('自动归档周期（天）')}
        <input type="number" min={7} max={365} value={autoArchiveDays} disabled={busy||!config.data}
          onChange={event=>{setAutoArchiveDays(Number(event.target.value));setDirtyAssistant(true);}}/>
        <small>{moteText('无未来截止日期且无新进展的开放卡片超过该天数后自动归档，可随时一键恢复。')}</small>
      </label>

      <label className="preference-field">
        {moteText('Coding 审查进入点子')}
        <select value={codingReviewIdeas} disabled={busy||!config.data}
          onChange={event=>{setCodingReviewIdeas(event.target.value==='off'?'off':'unresolved_only');setDirtyAssistant(true);}}>
          <option value="unresolved_only">{moteText('仅跨会话未解决项')}</option>
          <option value="off">{moteText('关闭')}</option>
        </select>
        <small>{moteText('常规单会话审查与已合并修复不再进入点子，按仓库限制开放上限。')}</small>
      </label>

      <label className="preference-field">
        {moteText('单仓库最多开放 Coding 点子数')}
        <input type="number" min={0} max={5} value={codingMaxOpenPerRepo} disabled={busy||!config.data||codingReviewIdeas==='off'}
          onChange={event=>{setCodingMaxOpenPerRepo(Number(event.target.value));setDirtyAssistant(true);}}/>
      </label>
    </div>

    <label className="processing-check">
      <input type="checkbox" checked={dedupCrossSource} disabled={busy||!config.data}
        onChange={event=>{setDedupCrossSource(event.target.checked);setDirtyAssistant(true);}}/>
      <span>{moteText('跨来源内容完全相同的重复文件不重复生成点子与确认问题')}</span>
    </label>

    <div className="source-toolbar">
      <button type="button" className="button primary" disabled={busy||!config.data||!dirtyAssistant} onClick={()=>void saveAssistantSettings()}>
        {moteText('保存策略')}
      </button>
    </div>
  </section>;
}
