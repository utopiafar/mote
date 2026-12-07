import {Fragment,useEffect,useRef,useState,type ReactNode} from 'react';
import type {PluginCenterView} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import type {Api} from '../../api';
import {resources} from '../../resource-cache';
import {useResource} from '../../useResource';
import {connectorFailure} from '../../source-connectors-ui';
import {Loading} from '../../Loading';
import {refreshConnections,setConnectionEnabled} from './connection-services';

/** A stopped connector keeps its authorization and archived source. Explain
 * the plugin selection before asking the owner to authorize the account again. */
export function BundledConnector({api,id,children}:{api:Api;id:string;children:ReactNode}){
  const status=useResource<{pluginStates?:Record<string,{enabled:boolean}>}>(api,'/api/connectors/status',3000);
  type EnableState={api:Api;id:string;busy:boolean;error:string};
  const [enableState,setEnableState]=useState<EnableState>();
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>{request.current?.abort();request.current=null;},[api,id]);
  const current=enableState?.api===api&&enableState.id===id?enableState:undefined;
  const busy=current?.busy??false,error=current?.error??'';
  async function enable(){
    if(request.current)return;
    const controller=new AbortController();
    request.current=controller;setEnableState({api,id,busy:true,error:''});
    try{
      await setConnectionEnabled(api,{buildId:'bundled:'+id},true,AbortSignal.any([controller.signal,AbortSignal.timeout(20_000)]));
      if(!controller.signal.aborted&&request.current===controller){
        resources(api).invalidate(key=>key==='/api/connectors/status'||key==='/api/plugins'||key==='/api/plugin-builds'||key.startsWith('/api/plugin-builds/'));
        refreshConnections(api,'/api/plugins');
      }
    }catch(cause){if(!controller.signal.aborted&&request.current===controller)setEnableState({api,id,busy:false,error:connectorFailure(cause)});}
    finally{if(request.current===controller){request.current=null;setEnableState(state=>state?.api===api&&state.id===id?{...state,busy:false}:state);}}
  }
  if(status.data?.pluginStates?.[id]?.enabled===false)return <section className="connector-section"><p role="status">{moteText('插件已停用。可在插件中心重新开启。')}</p>{error&&<p role="alert">{error}</p>}<div className="connector-actions"><button type="button" className="button" disabled={busy} onClick={()=>void enable()}>{moteText('重新开启')}</button><a className="text-button" href="#/system/plugins?tab=installed">{moteText('前往插件中心')}</a></div></section>;
  return children;
}

/** Installed service packages use their actual instance lifecycle, separate
 * from bundled connector switches. Unmounting withdraws every account form. */
export function InstalledConnector({api,packageId,contributionId,children}:{api:Api;packageId:string;contributionId:string;children:(instanceId:string)=>ReactNode}){
 const page=useResource<PluginCenterView>(api,'/api/plugins',3000);
 const identity=packageId+'\0'+contributionId;
 type EnableState={api:Api;identity:string;busy:boolean;error:string};
 const [enableState,setEnableState]=useState<EnableState>();
 const request=useRef<AbortController|null>(null);
 useEffect(()=>()=>{request.current?.abort();request.current=null;},[api,identity]);
 const current=enableState?.api===api&&enableState.identity===identity?enableState:undefined;
 const busy=current?.busy??false,error=current?.error??'';
 if(page.error)return <section className="connector-section"><p role="alert">{connectorFailure(page.error)}</p></section>;
 if(!page.data)return <Loading/>;
 const entry=page.data.catalog.find(item=>item.packageId===packageId);
 const packages=page.data.packages.filter(item=>item.state==='installed'&&item.source.repository===entry?.repository);
 const contributions=page.data.sourceContributions?.filter(item=>item.contributionId===contributionId&&packages.some(pkg=>pkg.id===item.packageId))??[];
 const active=contributions.flatMap(item=>page.data!.instances.filter(instance=>instance.id===item.instanceId&&instance.packageId===item.packageId&&instance.desired&&instance.observed==='ready'));
 const disabledInstances=contributions.flatMap(item=>page.data!.instances.filter(instance=>instance.id===item.instanceId&&instance.packageId===item.packageId&&!instance.desired&&instance.allowedActions.includes('enable')));
 const enableInstance=async()=>{
  const instance=disabledInstances[0];
  if(!instance||request.current)return;
  const controller=new AbortController();
  request.current=controller;setEnableState({api,identity,busy:true,error:''});
  try{
   await api.request(`/api/plugin-instances/${encodeURIComponent(instance.id)}/enable`,{
    method:'POST',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20_000)]),
    body:JSON.stringify({expectedRevision:instance.revision,operationId:crypto.randomUUID()}),
   });
   if(!controller.signal.aborted&&request.current===controller){
    resources(api).invalidate(key=>key==='/api/plugins'||key==='/api/connectors/status'||key.startsWith('/api/plugin-instances'));
    refreshConnections(api,'/api/plugins');
   }
  }catch(cause){if(!controller.signal.aborted&&request.current===controller)setEnableState({api,identity,busy:false,error:connectorFailure(cause)});}
  finally{if(request.current===controller){request.current=null;setEnableState(state=>state?.api===api&&state.identity===identity?{...state,busy:false}:state);}}
 };
 if(active.length!==1)return <section className="connector-section"><p role="status">{moteText(!packages.length?'尚未安装':contributions.some(item=>item.state==='installed'||item.state==='configured')?'已安装，待配置':'插件已停用。可在插件中心重新开启。')}</p>{error&&<p role="alert">{error}</p>}<div className="connector-actions">{disabledInstances.length===1&&<button type="button" className="button" disabled={busy} onClick={()=>void enableInstance()}>{moteText('启用插件')}</button>}<a className="text-button" href={'#/system/plugins?tab='+(packages.length?'installed':'discover')}>{moteText('前往插件中心')}</a></div></section>;
 return <Fragment key={active[0].id+':'+active[0].revision}>{children(active[0].id)}</Fragment>;
}
