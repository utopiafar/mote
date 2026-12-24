import {useEffect,useRef,useState} from 'react';
import {Package,Plug,Plus,RefreshCw,Search,Settings2,X} from 'lucide-react';
import {moteText} from '@mote/shared/i18n';
import {pageHash,type PluginBuildView,type PluginCenterView,type PluginInstanceView,type PluginPackageView,type ServerConfiguration} from '@mote/shared';
import {errorMessage,type Api} from '../../api';
import {containDialogFocus} from '../../dialog-focus';
import {webFeatures} from '../../features/registry';
import {Loading} from '../../Loading';
import {invalidatePluginPages,resources} from '../../resource-cache';
import {confirmNavigation} from '../../unsaved';
import {useForegroundResources} from '../../useForegroundResources';
import {useResource} from '../../useResource';
import {canPinPage,usePluginPagePolicies,pinnedPageIds,savePinnedPages,type PinnablePage} from './pinned-pages';
import {PluginConfiguration} from './PluginConfiguration';

export type SkillsPageProps={api:Api;pages?:readonly PinnablePage[]};

type SkillRow={
  key:string;name:string;enabled:boolean;failed:boolean;
  contributions:string[];pages:readonly PinnablePage[];pkg?:PluginPackageView;instance?:PluginInstanceView;build?:PluginBuildView;
};

const TRANSITIONING_INSTANCE_STATES=new Set(['checking','starting','draining','stopping','installing','queued']);

function logicalPackageId(id:string){
  const separator=id.indexOf('@');
  return separator>0?id.slice(0,separator):id;
}

function shortDisambiguators(packages:readonly NonNullable<PluginCenterView['packages']>[number][],minLength=7):string[]{
  const commits=packages.map(pkg=>pkg.source.commit);
  const useCommits=commits.every(Boolean)&&new Set(commits).size===commits.length;
  const digests=packages.map(pkg=>pkg.source.digest);
  const values=useCommits?commits:new Set(digests).size===digests.length?digests:packages.map(pkg=>pkg.id);
  const maxLength=Math.max(minLength,...values.map(value=>value.length));
  for(let length=minLength;length<=maxLength;length++){
    const prefixes=values.map(value=>value.slice(0,length));
    if(new Set(prefixes).size===prefixes.length)return prefixes;
  }
  return values;
}

function contributionLabels(connectors:number,pages:number,capabilities:readonly string[],external:boolean):string[]{
  const labels:string[]=[];
  if(connectors)labels.push(moteText('连接器'));
  if(pages){labels.push(moteText('页面'));if(external)labels.push(moteText('第三方'));}
  if(capabilities.some(id=>id.startsWith('agent.runtime')))labels.push(moteText('推理插件'));
  if(capabilities.some(id=>id.startsWith('memory.')))labels.push(moteText('记忆'));
  if(capabilities.some(id=>id.includes('export')))labels.push(moteText('导出'));
  return labels;
}

export function SkillsPage({api,pages=webFeatures.pages()}:SkillsPageProps){
  const [pollMs,setPollMs]=useState(15_000);
  const pluginResource=useResource<PluginCenterView>(api,'/api/plugins',pollMs),buildResource=useResource<PluginBuildView[]>(api,'/api/plugin-builds',pollMs);
  const policies=usePluginPagePolicies(api);
  const configuration=useResource<ServerConfiguration>(api,'/api/configuration');
  useForegroundResources(api,['/api/plugins','/api/plugin-builds','/api/configuration']);
  const [query,setQuery]=useState(''),[busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [configureDialog,setConfigureDialog]=useState<{kind:'instance';pkg:PluginPackageView;instance:PluginInstanceView}|{kind:'build';build:PluginBuildView}>();
  const dialogRef=useRef<HTMLElement>(null),openerRef=useRef<HTMLElement|null>(null);
  useEffect(()=>configureDialog&&dialogRef.current?containDialogFocus(dialogRef.current,openerRef.current):undefined,[configureDialog]);
  const view=pluginResource.data,builds=buildResource.data??[],pinned=pinnedPageIds(configuration.data);
  const transitioning=Boolean(
    busy||
    builds.some(build=>build.observed==='queued'||build.observed==='starting'||build.observed==='draining')||
    view?.instances.some(instance=>instance.observed==='installing'||instance.observed==='starting'||instance.observed==='draining'||instance.observed==='stopping'||instance.observed==='queued')||
    view?.packages.some(pkg=>pkg.state==='installing'),
  );
  useEffect(()=>{setPollMs(transitioning?3000:15_000);},[transitioning]);
  /** A page contribution keeps its declaring package ID even when an external
   * package runs under a scoped instance. */
  const contributedPages=(packageId:string)=>pages.filter(page=>page.featureId===packageId&&!page.navItem);
  const refreshPlugins=()=>{
    invalidatePluginPages(api);
    resources(api).invalidate(key=>key==='/api/plugins'||key==='/api/plugin-builds'||key.startsWith('/api/plugin-builds/')||key.startsWith('/api/plugin-instances')||key==='/api/agent-runtime-settings'||key.startsWith('/api/model-settings')||key==='/api/climate-map/settings');
  };

  async function command(key:string,path:string,init:RequestInit,after:()=>void,onSuccess?:()=>void){
    if(busy)return;
    setBusy(key);setError('');setNotice('');
    try{await api.request(path,init);after();onSuccess?.();}
    catch(cause){setError(errorMessage(cause));after();}
    finally{setBusy('');}
  }
  function openConfigure(pkg:PluginPackageView,instance:PluginInstanceView,trigger?:HTMLElement){
    if(!confirmNavigation())return;
    openerRef.current=trigger??document.activeElement as HTMLElement;
    setError('');setNotice('');
    setConfigureDialog({kind:'instance',pkg,instance});
  }
  function openConfigureBuild(build:PluginBuildView,trigger?:HTMLElement){
    if(!confirmNavigation())return;
    openerRef.current=trigger??document.activeElement as HTMLElement;
    setError('');setNotice('');
    setConfigureDialog({kind:'build',build});
  }
  function closeConfigure(){
    if(!busy&&confirmNavigation())setConfigureDialog(undefined);
  }
  function saveConfigure(body:Record<string,unknown>){
    if(!configureDialog)return;
    if(configureDialog.kind==='build'){
      const latest=builds.find(item=>item.id===configureDialog.build.id)??configureDialog.build;
      void command(
        'configure-build:'+latest.id,
        '/api/plugin-builds/'+encodeURIComponent(latest.id)+'/configuration',
        {method:'PATCH',body:JSON.stringify({configuration:body.configuration,expectedRevision:latest.revision,operationId:crypto.randomUUID()})},
        refreshPlugins,
        ()=>{setConfigureDialog(undefined);setNotice(moteText('配置已保存。'));},
      );
      return;
    }
    const latest=view?.instances.find(item=>item.id===configureDialog.instance.id)??configureDialog.instance;
    void command(
      'configure:'+latest.id,
      '/api/plugin-instances/'+encodeURIComponent(latest.id),
      {method:'PATCH',body:JSON.stringify({...body,expectedRevision:latest.revision,operationId:crypto.randomUUID()})},
      refreshPlugins,
      ()=>{setConfigureDialog(undefined);setNotice(moteText('配置已保存。'));},
    );
  }
  function toggleBuild(build:PluginBuildView){
    const selection=build.desired?null:{packageId:build.packageId,version:build.version||'1',configurationRevision:0};
    void command('build:'+build.id,'/api/plugin-builds/'+encodeURIComponent(build.id),{method:'PATCH',body:JSON.stringify({expectedRevision:build.revision,operationId:crypto.randomUUID(),selection})},refreshPlugins);
  }
  function retryBuild(build:PluginBuildView){
    void command('retry:'+build.id,'/api/plugin-builds/'+encodeURIComponent(build.id),{method:'PATCH',body:JSON.stringify({expectedRevision:build.revision,operationId:crypto.randomUUID(),selection:build.desired})},refreshPlugins);
  }
  function toggleInstance(instance:PluginInstanceView){
    const action=instance.desired?'disable':'enable';
    void command('instance:'+instance.id,'/api/plugin-instances/'+encodeURIComponent(instance.id)+'/'+action,{method:'POST',body:JSON.stringify({expectedRevision:instance.revision,operationId:crypto.randomUUID()})},refreshPlugins);
  }
  function retryPackage(){resources(api).invalidate(key=>key==='/api/plugins'||key==='/api/features'||key==='/api/plugin-builds'||key.startsWith('/api/plugin-builds/'));}
  async function togglePin(pageId:string){
    const current=configuration.data;
    if(busy||!current)return;
    const key='pin:'+pageId;
    setBusy(key);setError('');
    try{
      const ids=pinnedPageIds(current),next=ids.includes(pageId)?ids.filter(id=>id!==pageId):[...ids,pageId];
      await savePinnedPages(api,current.revision,next);
      resources(api).invalidate(entry=>entry==='/api/configuration');
    }catch(cause){setError(errorMessage(cause));resources(api).invalidate(entry=>entry==='/api/configuration');}
    finally{setBusy('');}
  }

  const packageGroups=new Map<string,NonNullable<PluginCenterView['packages']>[number][]>();
  for(const pkg of view?.packages??[]){
    const groupId=logicalPackageId(pkg.id)+'\0'+pkg.source.repository,list=packageGroups.get(groupId);
    if(list)list.push(pkg);else packageGroups.set(groupId,[pkg]);
  }
  const packageRows:SkillRow[]=[...packageGroups.values()].flatMap(group=>{
    const isBusyOrActionable=(pkg:NonNullable<PluginCenterView['packages']>[number])=>{
      if(pkg.state==='installing'||pkg.state==='failed')return true;
      const instances=(view?.instances??[]).filter(instance=>instance.packageId===pkg.id);
      return instances.some(instance=>instance.desired||TRANSITIONING_INSTANCE_STATES.has(instance.observed)||instance.issues.length>0);
    };
    const hasActive=group.some(pkg=>(view?.instances??[]).some(instance=>instance.packageId===pkg.id&&instance.desired));
    const latestInstalled=group.filter(pkg=>pkg.state==='installed').at(-1);
    const filtered=group.length<=1?group:group.filter(pkg=>isBusyOrActionable(pkg)||(!hasActive&&pkg===latestInstalled));
    const visible=filtered.length>0?filtered:[group.at(-1)!];
    const tags=visible.length>1?shortDisambiguators(visible):[];
    return visible.map((pkg,index)=>{
      const instances=(view?.instances??[]).filter(instance=>instance.packageId===pkg.id),instance=instances.find(entry=>entry.desired)??instances[0];
      const packagePages=contributedPages(pkg.id),connectors=(view?.sourceContributions??[]).filter(entry=>entry.packageId===pkg.id);
      const capabilities=instances.flatMap(entry=>entry.capabilities.map(capability=>capability.id));
      const contributions=contributionLabels(connectors.length,packagePages.length,capabilities,true);
      if(typeof instance?.configuration.maxConcurrency==='number')contributions.push(moteText('最大并发 {0}',instance.configuration.maxConcurrency));
      if(tags[index])contributions.push(tags[index]!);
      return {key:'package:'+pkg.id,name:pkg.name,
        enabled:instance?instance.desired:false,failed:pkg.state==='failed',
        contributions,pages:packagePages,pkg,instance};
    });
  });
  const buildRows:SkillRow[]=builds.filter(build=>!build.retired&&build.runtime==='host'&&Boolean(build.allowedActions?.includes('disable'))).map(build=>{
    const buildPages=contributedPages(build.packageId),connector=Boolean(build.sourceConnector??(build.id.startsWith('bundled:')&&build.packageId.startsWith('mote.connector.')));
    const contributions=contributionLabels(connector?1:0,buildPages.length,build.capabilities?.map(capability=>capability.id)??[],false);
    if(build.desired&&build.configuration?.autoAnalyze===true)contributions.push(moteText('自动分析'));
    return {key:'build:'+build.id,name:build.name??build.id,
      enabled:Boolean(build.desired),failed:build.observed==='blocked',
      contributions,pages:build.observed==='active'?buildPages:[],build};
  });
  const rows=[...buildRows,...packageRows];
  const normalized=query.trim().toLocaleLowerCase();
  const visibleRows=rows.filter(row=>!normalized||row.name.toLocaleLowerCase().includes(normalized)||row.contributions.join(' ').toLocaleLowerCase().includes(normalized)||row.pages.some(page=>(page.label??page.id).toLocaleLowerCase().includes(normalized)));
  const pluginLoading=pluginResource.loading&&!pluginResource.data&&buildResource.loading&&!buildResource.data;

  return <div className="plugin-center skills-page">
    <style>{skillsStyles}</style>
    <div className="page-heading split-heading"><div><h1>{moteText('插件与扩展')}</h1></div><button className="button subtle" onClick={()=>{window.location.hash=pageHash('skills',{tab:'discover'});}}><Plus size={16}/>{moteText('添加')}</button></div>
    <label className="skills-search"><Search size={16} aria-hidden="true"/><input aria-label={moteText('搜索插件与扩展')} placeholder={moteText('搜索插件与扩展')} value={query} onChange={event=>setQuery(event.target.value)}/></label>
    {error&&<p className="notice error" role="alert">{error}</p>}
    {notice&&<p className="notice" role="status">{notice}</p>}
    <section className="skills-panel" aria-label={moteText('插件与能力')}>
      <div className="skills-panel-head"><h2>{moteText('插件与能力')}</h2><div className="skills-panel-links"><a className="text-button" href={pageHash('connections')}>{moteText('连接')}</a><a className="text-button" href={pageHash('skills',{tab:'installed'})}>{moteText('已安装插件')}</a></div></div>
      {pluginResource.error!==undefined&&<p className="notice error" role="alert">{errorMessage(pluginResource.error)}<button className="text-button" onClick={pluginResource.refresh}>{moteText('重试')}</button></p>}
      {buildResource.error!==undefined&&<p className="notice error" role="alert">{errorMessage(buildResource.error)}<button className="text-button" onClick={buildResource.refresh}>{moteText('重试')}</button></p>}
      {configuration.error!==undefined&&<p className="notice error" role="alert">{errorMessage(configuration.error)}<button className="text-button" onClick={configuration.refresh}>{moteText('重试')}</button></p>}
      {pluginLoading&&<Loading/>}
      {!pluginLoading&&!visibleRows.length&&<p className="plugin-empty">{normalized?moteText('没有匹配的插件。'):moteText('还没有安装外部插件。')}</p>}
      <div className="skills-list">{visibleRows.map(row=>{
        const action=row.build?(row.build.desired?'disable':'enable'):row.instance?(row.instance.desired?'disable':'enable'):undefined;
        const allowed=row.build?Boolean(row.build.allowedActions?.includes(action as 'enable'|'disable'))&&!['starting','draining'].includes(row.build.observed):Boolean(row.instance?.allowedActions.includes(action as 'enable'|'disable'));
        return <article className="skills-row" key={row.key} data-skill-id={row.key} data-skill-state={row.failed?'failed':row.enabled?'enabled':'disabled'}>
          <span className="skills-row-icon">{row.contributions.includes(moteText('连接器'))?<Plug size={18}/>:<Package size={18}/>}</span>
          <div className="skills-row-main">
            <strong>{row.name}</strong>
            {row.contributions.length>0&&<small>{row.contributions.join(' · ')}</small>}
            {row.failed&&<span className="badge muted">{moteText('加载失败')}</span>}
            {row.pages.length>0&&<div className="skills-pins">{row.pages.map(page=><span className="skills-pin" key={page.id} data-page-id={page.id} data-pinned={canPinPage(page,policies)&&pinned.includes(page.id)?'true':'false'}>{page.label!==row.name&&<span>{page.label??page.id}</span>}<a className="text-button" href={'#/'+(page.route??page.id)}>{moteText('打开')}</a>
              {canPinPage(page,policies)&&<><span aria-hidden="true">{moteText('固定到侧栏')}</span><button type="button" role="switch" className="skills-switch" aria-checked={pinned.includes(page.id)} aria-label={(page.label??page.id)+' · '+moteText(pinned.includes(page.id)?'取消固定':'固定到侧栏')} disabled={Boolean(busy)||configuration.data===undefined} onClick={()=>void togglePin(page.id)}/></>}
            </span>)}</div>}
          </div>
          <div className="skills-row-actions">
            {row.failed&&<button className="text-button" disabled={Boolean(busy)} onClick={row.build?()=>retryBuild(row.build!):retryPackage}><RefreshCw size={14}/>{moteText('重试')}</button>}
            {row.build&&row.build.allowedActions?.includes('configure')&&(row.build.configurationSchema?.length??0)>0
              ? <button type="button" className="button subtle skills-configure-button" aria-label={row.name+' · '+moteText('设置')} disabled={Boolean(busy)} onClick={event=>openConfigureBuild(row.build!,event.currentTarget)}><Settings2 size={14} aria-hidden="true"/>{moteText('设置')}</button>
              : row.pkg&&row.instance&&row.instance.allowedActions.includes('configure')
                ? <button type="button" className="button subtle skills-configure-button" aria-label={row.name+' · '+moteText('设置')} disabled={Boolean(busy)} onClick={event=>openConfigure(row.pkg!,row.instance!,event.currentTarget)}><Settings2 size={14} aria-hidden="true"/>{moteText('设置')}</button>
                : row.pkg&&(row.pkg.configurationSchema?.length||row.instance?.configurationSchema?.length)
                  ? <a className="text-button" href={pageHash('skills',{tab:'installed',package:row.pkg.id})}>{moteText('设置')}</a>
                  : null}
            {action&&<button type="button" role="switch" className="skills-switch" aria-checked={row.enabled} aria-label={row.name} disabled={busy===('build:'+row.build?.id)||busy===('instance:'+row.instance?.id)||!allowed} onClick={()=>row.build?toggleBuild(row.build!):toggleInstance(row.instance!)}/>}
          </div>
        </article>;
      })}</div>
    </section>
    {configureDialog&&(()=>{
      if(configureDialog.kind==='build'){
        const latest=builds.find(item=>item.id===configureDialog.build.id);
        const title=configureDialog.build.name??configureDialog.build.id;
        return <div className="modal-backdrop plugin-modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)closeConfigure();}} onKeyDown={event=>{if(event.key==='Escape'&&!busy){event.stopPropagation();closeConfigure();}}}>
          <section className="modal plugin-modal" role="dialog" aria-modal="true" aria-label={title+' · '+moteText('设置')} ref={dialogRef}>
            <div className="section-heading"><h2>{title}</h2><button className="icon-button" aria-label={moteText('关闭详情')} disabled={Boolean(busy)} onClick={closeConfigure}><X size={20}/></button></div>
            {error&&<p className="notice error" role="alert">{error}</p>}
            {latest&&latest.revision!==configureDialog.build.revision&&<p className="notice">{moteText('配置已被其他会话更新；当前草稿尚未覆盖服务器。')}<button className="text-button" disabled={Boolean(busy)} onClick={()=>{if(confirmNavigation())setConfigureDialog({kind:'build',build:latest});}}>{moteText('重新读取配置并丢弃草稿')}</button></p>}
            <PluginConfiguration key={configureDialog.build.id+':'+configureDialog.build.revision} api={api} build={configureDialog.build} busy={Boolean(busy)} onSave={saveConfigure}/>
          </section>
        </div>;
      }
      const latest=view?.instances.find(item=>item.id===configureDialog.instance.id);
      return <div className="modal-backdrop plugin-modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)closeConfigure();}} onKeyDown={event=>{if(event.key==='Escape'&&!busy){event.stopPropagation();closeConfigure();}}}>
        <section className="modal plugin-modal" role="dialog" aria-modal="true" aria-label={configureDialog.pkg.name+' · '+moteText('配置实例')} ref={dialogRef}>
          <div className="section-heading"><h2>{configureDialog.pkg.name}</h2><button className="icon-button" aria-label={moteText('关闭详情')} disabled={Boolean(busy)} onClick={closeConfigure}><X size={20}/></button></div>
          {error&&<p className="notice error" role="alert">{error}</p>}
          {latest&&latest.revision!==configureDialog.instance.revision&&<p className="notice">{moteText('配置已被其他会话更新；当前草稿尚未覆盖服务器。')}<button className="text-button" disabled={Boolean(busy)} onClick={()=>{if(confirmNavigation())setConfigureDialog({...configureDialog,instance:latest});}}>{moteText('重新读取配置并丢弃草稿')}</button></p>}
          <PluginConfiguration key={configureDialog.instance.id+':'+configureDialog.instance.revision} api={api} item={configureDialog.pkg} instance={configureDialog.instance} busy={Boolean(busy)} onSave={saveConfigure}/>
        </section>
      </div>;
    })()}
  </div>;
}

const skillsStyles=`
.skills-page {display:grid;gap:8px;max-width:900px;}
.skills-search {display:flex;align-items:center;gap:10px;margin:0 0 14px;padding:10px 14px;border:1px solid var(--mote-hair);border-radius:var(--mote-radius-container);background:var(--mote-surface);}
.skills-search input {width:100%;border:0;outline:none;background:transparent;color:inherit;font:inherit;}
.skills-panel {margin:0;padding:0;border:0;background:transparent;}
.skills-panel h2 {margin:22px 0 6px;font-size:var(--mote-font-body);}
.skills-panel-head {display:flex;align-items:baseline;justify-content:space-between;gap:12px;}
.skills-panel-links {display:flex;align-items:center;gap:14px;}
.skills-list {display:flex;flex-direction:column;}
.skills-row {display:grid;grid-template-columns:28px minmax(0,1fr) auto;align-items:center;gap:12px;padding:15px 4px;border-bottom:1px solid var(--mote-hair);}
.skills-row-icon {display:flex;justify-content:center;color:var(--mote-muted);}
.skills-row-main {min-width:0;}
.skills-row-main strong {display:block;font-size:var(--mote-font-body);overflow-wrap:anywhere;}
.skills-row-main small {display:block;margin-top:4px;color:var(--mote-muted);font-size:var(--mote-font-meta);line-height:1.6;}
.skills-row-actions {display:flex;align-items:center;gap:12px;}
.skills-configure-button {display:inline-flex;align-items:center;gap:5px;padding:6px 10px;font-size:var(--mote-font-meta);}
.skills-pins {display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:7px;font-size:var(--mote-font-meta);}
.skills-pin {display:inline-flex;align-items:center;gap:8px;color:var(--mote-muted);}
.skills-switch {position:relative;flex:none;width:44px;height:26px;padding:0;border:0;border-radius:999px;background:var(--mote-hair);cursor:pointer;}
.skills-switch[aria-checked=true] {background:var(--mote-accent);}
.skills-switch::after {content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:999px;background:var(--mote-surface);transition:transform var(--mote-motion-feedback) var(--mote-motion-settle);}
.skills-switch[aria-checked=true]::after {transform:translateX(18px);}
.skills-switch:disabled {opacity:.5;cursor:default;}
@media (max-width:760px) {.skills-row {grid-template-columns:24px minmax(0,1fr) auto;gap:9px;} .skills-page {max-width:none;}}
`;
