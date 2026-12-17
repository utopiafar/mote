import type {Context,Plugin} from '@deepseek-ai/cordis';
import {StoreError} from './evidence-store.js';
import type {BundledCordisConfig,MotePluginRegistration,PluginConnectorHost} from './plugin-center.js';
import type {BuildInstance,BuildSelection,PluginControlStore} from './plugins/plugin-control-store.js';

/** Optional connectors shipped with Central. MCP's host transport remains under
 * AI Access; archive/storage/authorization are required platform components.
 * These are existing native build selections, never downloadable packages. */
export const bundledConnectors = [
  {id:'gmail',name:'Gmail'},
  {id:'google-calendar',name:'Google Calendar'},
  {id:'lark',name:'Lark / Feishu'},
  {id:'feishu-recordings',name:'Feishu Minutes'},
  {id:'dingtalk-recordings',name:'DingTalk Recordings'},
] as const;

export function bundledConnector(buildId:string){return bundledConnectors.find(value=>buildId==='bundled:'+value.id);}
export function bundledConnectorSelection(id:string):BuildSelection{return {packageId:'mote.connector.'+id,version:'1',configurationRevision:0};}

/** Read the persisted selection before creating any provider, timer or route. */
export function prepareBundledConnectors(control:PluginControlStore,manifestIds:readonly string[]){
  const disabled:string[]=[];
  for(const connector of bundledConnectors){
    if(!manifestIds.includes(connector.id))continue;
    const id='bundled:'+connector.id;
    let record=control.build(id);
    if(!record){
      const selection=bundledConnectorSelection(connector.id);
      record={id,packageId:selection.packageId,version:selection.version,installationId:id,kind:'native',revision:1,
        desired:selection,retired:false,observed:'starting',blockers:[],operationId:'bootstrap:'+id} satisfies BuildInstance;
      control.saveBuild(record);
    }
    if(!record.desired)disabled.push(connector.id);
  }
  return disabled;
}

/** Build unified `MotePluginRegistration` Cordis entries for all 5 bundled connectors
 * (`gmail`, `google-calendar`, `lark`, `feishu-recordings`, `dingtalk-recordings`)
 * so `PluginCenter` manages them through the exact same lifecycle as insights and local processors. */
export function createBundledConnectorPlugins(getHost:()=>PluginConnectorHost|undefined):MotePluginRegistration[]{
  return bundledConnectors.map(connector=>{
    const buildId='bundled:'+connector.id;
    const selection=bundledConnectorSelection(connector.id);
    const isLive=()=>getHost()?.inventory().some(entry=>entry.id===connector.id&&entry.active)??false;
    const cordisPlugin:Plugin<BundledCordisConfig>={
      name:selection.packageId,
      async apply(ctx:Context){
        const host=getHost();
        if(!host)throw new StoreError('Bundled connector is unavailable',503);
        if(!isLive())await host.restart(connector.id);
        ctx.effect(()=>async()=>{
          const liveHost=getHost();
          if(liveHost)await liveHost.stop(connector.id);
        },`bundled-connector:${connector.id}`);
      },
    } as Plugin<BundledCordisConfig>;
    return Object.freeze<MotePluginRegistration>({
      id:buildId,
      packageId:selection.packageId,
      name:connector.name,
      version:selection.version,
      defaultEnabled:true,
      seedBuild:false,
      requireExistingBuild:true,
      skipStartRestore:true,
      strictVersion:true,
      sourceConnector:true,
      unavailableBlocker:'connector_unavailable',
      activationFailedBlocker:'connector_activation_failed',
      capabilities:()=>[{id:'source.connector',state:isLive()?'verified':'unknown'}],
      isActive:isLive,
      cordisPlugin,
      disable:async()=>{
        const host=getHost();
        if(host)await host.stop(connector.id);
      },
    });
  });
}
