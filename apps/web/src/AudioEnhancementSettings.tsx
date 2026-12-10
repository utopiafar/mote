import {useState} from 'react';
import {moteText} from '@mote/shared/i18n';
import type {ServerConfiguration} from '@mote/shared';
import {type Api,errorMessage} from './api';
import {useResource} from './useResource';
import {invalidateConfiguration} from './configuration-cache';

type HotwordEntry={id:string;term:string;tier:string;category:string;aliases:string[]};
type HotwordView={items:HotwordEntry[];providers:{id:string}[];maxInjectedPerChunk:number};
type VoiceprintView={
  enabled:boolean;
  ownerAnchor:{state:'confirmed'|'pending_confirmation'|'dismissed'|'insufficient_data';ownerProfile?:{id:string;name:string};candidate?:{captureId:string;artifactId:string;speakerLabel:string;distinctPhones:number}};
  profiles:{id:string;name:string;role:'owner'|'contact';confirmed:boolean;sampleCount:number}[];
};
type RefinementView={mode:'auto'|'always'|'manual'|'off'};
type AuxiliaryAsrView={enabled:boolean;endpoint:string;engine:string;apiKeyConfigured:boolean};

/** Lightweight settings panel for audio hotwords, cross-call voiceprints,
 * auto-refinement, optional dual-ASR slot, and opt-in worker warm-up (default off). */
export function AudioEnhancementSettings({api}:{api:Api}){
  const hotwords=useResource<HotwordView>(api,'/api/hotwords');
  const voiceprints=useResource<VoiceprintView>(api,'/api/voiceprints');
  const refinement=useResource<RefinementView>(api,'/api/audio-refinement/settings');
  const auxAsr=useResource<AuxiliaryAsrView>(api,'/api/audio-auxiliary-asr');
  const config=useResource<ServerConfiguration>(api,'/api/configuration');
  const [term,setTerm]=useState(''),[alias,setAlias]=useState('');
  const [auxEndpoint,setAuxEndpoint]=useState(''),[auxDirty,setAuxDirty]=useState(false);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');

  async function run(task:()=>Promise<void>){
    setBusy(true);setNotice('');setError('');
    try{await task();}catch(err){setError(errorMessage(err));}finally{setBusy(false);}
  }

  const mediaDomain=config.data?.domains.find(d=>d.id==='media');
  const savedMedia=(mediaDomain?.saved??{}) as Record<string,unknown>;
  const keepWarm=savedMedia.asrKeepWarm===true;

  async function toggleKeepWarm(next:boolean){
    if(!config.data)return;
    await run(async()=>{
      await api.request('/api/configuration/media',{
        method:'PUT',
        body:JSON.stringify({value:{...savedMedia,asrKeepWarm:next},revision:config.data!.revision}),
      });
      invalidateConfiguration(api);
      config.refresh();
      setNotice(moteText('已保存，重启后生效。'));
    });
  }

  const ownerAnchor=voiceprints.data?.ownerAnchor;
  const effectiveAuxEndpoint=auxDirty?auxEndpoint:(auxAsr.data?.endpoint??'http://127.0.0.1:9012/transcribe');

  return <section className="panel audio-enhancement-settings" aria-label={moteText('录音增强与隐私')}>
    <h3>{moteText('录音增强与隐私')}</h3>

    {ownerAnchor?.state==='pending_confirmation'&&ownerAnchor.candidate&&<div className="notice" role="status">
      <p>{moteText('发现疑似本人声纹（跨 {0} 个号码），试听确认。',ownerAnchor.candidate.distinctPhones)}</p>
      <audio controls preload="none" src={`/api/files/${encodeURIComponent(ownerAnchor.candidate.captureId)}/assets?${new URLSearchParams({artifactId:ownerAnchor.candidate.artifactId,name:`speaker_samples/${ownerAnchor.candidate.speakerLabel}.wav`})}`}/>
      <div className="source-toolbar">
        <button type="button" className="button primary" disabled={busy} onClick={()=>void run(async()=>{
          await api.request('/api/voiceprints/owner-confirm',{method:'POST',body:JSON.stringify({
            captureId:ownerAnchor.candidate!.captureId,artifactId:ownerAnchor.candidate!.artifactId,speakerLabel:ownerAnchor.candidate!.speakerLabel,
          })});
          voiceprints.refresh();setNotice(moteText('已确认本人声纹。'));
        })}>{moteText('确认是我')}</button>
        <button type="button" className="text-button" disabled={busy} onClick={()=>void run(async()=>{
          await api.request('/api/voiceprints/owner-confirm',{method:'POST',body:JSON.stringify({action:'dismiss'})});
          voiceprints.refresh();
        })}>{moteText('暂不确认')}</button>
      </div>
    </div>}

    <div className="preference-grid">
      <label className="preference-field">
        {moteText('自动精修策略')}
        <select disabled={busy||!refinement.data} value={refinement.data?.mode??'auto'} onChange={event=>void run(async()=>{
          await api.request('/api/audio-refinement/settings',{method:'POST',body:JSON.stringify({mode:event.target.value})});
          refinement.refresh();setNotice(moteText('精修策略已更新。'));
        })}>
          <option value="auto">{moteText('自动判断')}</option>
          <option value="always">{moteText('始终精修')}</option>
          <option value="manual">{moteText('手动精修')}</option>
          <option value="off">{moteText('关闭')}</option>
        </select>
        <small>{moteText('复用文件模型；未配置模型时自动本地降级。')}</small>
      </label>

      <label className="processing-check">
        <input type="checkbox" disabled={busy||!config.data} checked={keepWarm} onChange={event=>void toggleKeepWarm(event.target.checked)}/>
        <span>{moteText('语音模型常驻内存（默认关闭）')}</span>
      </label>
    </div>
    <p className="fine-print">{moteText('常驻可减少启动耗时，但会占用额外内存。')}</p>

    <details className="processing-policy-details">
      <summary>{moteText('个人热词库')} · {hotwords.data?.items.length??0}</summary>
      <div className="source-toolbar">
        <input aria-label={moteText('添加热词')} placeholder={moteText('输入专有名词或人名')} maxLength={48} value={term} disabled={busy} onChange={e=>setTerm(e.target.value)}/>
        <input aria-label={moteText('常见误识词')} placeholder={moteText('易误识词（选填）')} maxLength={48} value={alias} disabled={busy} onChange={e=>setAlias(e.target.value)}/>
        <button type="button" className="button primary" disabled={busy||term.trim().length<2} onClick={()=>void run(async()=>{
          await api.request('/api/hotwords',{method:'POST',body:JSON.stringify({term:term.trim(),aliases:alias.trim()?[alias.trim()]:[],source:'owner-manual'})});
          setTerm('');setAlias('');hotwords.refresh();setNotice(moteText('热词已添加。'));
        })}>{moteText('添加热词')}</button>
        <button type="button" className="button" disabled={busy} onClick={()=>void run(async()=>{
          await api.request('/api/hotwords/refresh',{method:'POST',body:'{}'});
          hotwords.refresh();setNotice(moteText('已同步来源热词。'));
        })}>{moteText('同步来源')}</button>
      </div>
      {hotwords.data?.items.length?<ul>{hotwords.data.items.slice(0,40).map(item=><li key={item.id}>
        <strong>{item.term}</strong> <small>{item.tier}{item.aliases.length?` · ${item.aliases.join(' / ')}`:''}</small>{' '}
        <button type="button" className="text-button" disabled={busy} onClick={()=>void run(async()=>{
          await api.request('/api/hotwords/'+encodeURIComponent(item.id),{method:'DELETE'});
          hotwords.refresh();
        })}>{moteText('移除热词')}</button>
      </li>)}</ul>:<p className="fine-print">{moteText('暂无个人热词。')}</p>}
    </details>

    <details className="processing-policy-details">
      <summary>{moteText('跨通话声纹')} · {voiceprints.data?.profiles.length??0}</summary>
      <label className="processing-check">
        <input type="checkbox" disabled={busy||!voiceprints.data} checked={voiceprints.data?.enabled!==false} onChange={event=>void run(async()=>{
          await api.request('/api/voiceprints/settings',{method:'POST',body:JSON.stringify({enabled:event.target.checked})});
          voiceprints.refresh();
        })}/>
        <span>{moteText('启用跨通话声纹识别')}</span>
      </label>
      <div className="source-toolbar">
        <button type="button" className="button" disabled={busy||!(voiceprints.data?.profiles.length)} onClick={()=>void run(async()=>{
          await api.request('/api/voiceprints',{method:'DELETE'});
          voiceprints.refresh();setNotice(moteText('全部声纹已清空。'));
        })}>{moteText('清空声纹')}</button>
      </div>
    </details>

    <details className="processing-policy-details">
      <summary>{moteText('双引擎交叉校对（可选插件）')}</summary>
      <label className="processing-check">
        <input type="checkbox" disabled={busy||!auxAsr.data} checked={auxAsr.data?.enabled===true} onChange={event=>void run(async()=>{
          await api.request('/api/audio-auxiliary-asr',{method:'POST',body:JSON.stringify({enabled:event.target.checked,endpoint:effectiveAuxEndpoint})});
          setAuxDirty(false);auxAsr.refresh();
        })}/>
        <span>{moteText('启用本地辅助转写引擎')}</span>
      </label>
      <div className="source-toolbar">
        <input aria-label={moteText('辅助引擎地址')} type="url" value={effectiveAuxEndpoint} disabled={busy} onChange={e=>{setAuxEndpoint(e.target.value);setAuxDirty(true);}}/>
        <button type="button" className="button" disabled={busy||!auxDirty} onClick={()=>void run(async()=>{
          await api.request('/api/audio-auxiliary-asr',{method:'POST',body:JSON.stringify({endpoint:effectiveAuxEndpoint})});
          setAuxDirty(false);auxAsr.refresh();setNotice(moteText('辅助引擎地址已保存。'));
        })}>{moteText('保存')}</button>
      </div>
    </details>

    {notice&&<p role="status">{notice}</p>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
