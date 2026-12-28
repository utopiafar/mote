import {Context} from '@deepseek-ai/cordis';
import {FeatureRegistry} from '@mote/shared';
import {createOfficialReadPacks,defineToolDescriptor,type ToolDescriptor,type ReadPackRegistration,type ContextReader} from '@mote/agent';
import {StoreError} from '../evidence-store.js';
import type {HostContributionDescriptor} from '../feature-inventory.js';

const groups:Record<string,(keyof ContextReader)[]>={
  context:['catalog','search','timeline','evidence','facts'],materials:['materialCatalog','materialRead'],
  capture:['readImage','segments','activity'],files:['readFileEvidence','fileChunks'],media:['mediaActivity'],
  sources:['sourceHistory','sources','sourceContext','sourceItems'],memory:['memories'],devices:['devices'],
};

export interface ScopedCallable {
  readonly call: (...args: unknown[]) => unknown;
  readonly signal: AbortSignal;
}

/** Query agents and the owner-only inspector dispatch through the same read-only
 * registrations. Read tools stay scoped to their Cordis feature fiber; disabling
 * a feature or disposing a Cordis plugin revokes its tools immediately. */
export async function installAgentReadTools(root:Context,implementation:ContextReader,enabled:(featureId:string)=>boolean=()=>true){
  const rootLifetime=new AbortController();
  root.effect(()=>()=>rootLifetime.abort(new StoreError('Agent capability unavailable',503)));
  const registry=new FeatureRegistry<ScopedCallable>(),reader={} as ContextReader,fibers=new Map<string,{dispose():Promise<void>}>();

  reader.contextTools=facts=>{
    const batches:ReadPackRegistration[]=[];
    const seenNames=new Set<string>();
    const add=(descriptor:ToolDescriptor,owner?:ScopedCallable,ownerLifecycle?:ReadPackRegistration['lifecycle'])=>{
      if(seenNames.has(descriptor.name))return;
      // The paged catalog is implemented by the bounded Host session. Pin
      // its lifetime to the same reader as the original pages it indexes.
      const pins=descriptor.requires.flatMap(permission=>{
        if(permission==='progress'||permission==='actionCatalog')return [];
        const key='agent:'+(permission==='contextEvidenceCatalog'?'evidence':permission);
        return [{key,entry:registry.get(key)}];
      });
      if(pins.some(pin=>!pin.entry))return;
      const signals=[rootLifetime.signal,...(owner?[owner.signal]:[]),...(ownerLifecycle?[ownerLifecycle.signal]:[]),...pins.map(pin=>pin.entry!.signal)];
      const signal=AbortSignal.any(signals);
      seenNames.add(descriptor.name);
      batches.push({descriptors:[descriptor],lifecycle:{signal,assertCurrent(){
        signal.throwIfAborted();
        ownerLifecycle?.assertCurrent();
      }}});
    };
    for(const descriptor of createOfficialReadPacks(facts))add(descriptor);
    for(const entry of registry.list('agent'))if(entry.descriptor.id.startsWith('agent-tool:'))add(entry.value.call() as ToolDescriptor,entry.value);
    const agentService=root.get('moteAgent');
    if(agentService){
      for(const pack of agentService.toolRegistrations()){
        for(const descriptor of pack.descriptors)add(descriptor,undefined,pack.lifecycle);
      }
    }
    return Object.freeze(batches);
  };

  for(const [name,keys] of Object.entries(groups)){
    const featureId='mote.'+name;
    if(!enabled(featureId))continue;
    const fiber=root.plugin((ctx:Context)=>{
      const lifetime=new AbortController();ctx.effect(()=>()=>lifetime.abort(new StoreError('Agent capability unavailable',503)));
      ctx.effect(()=>registry.install({id:featureId,version:'1',components:keys.map(key=>({id:'agent:'+key,version:'1',surface:'agent'}))}));
      for(const key of keys){const fn=implementation[key];if(!fn)continue;
        const entry:ScopedCallable={call:(...args:unknown[])=>(fn as Function)(...args),signal:lifetime.signal};
        ctx.effect(()=>registry.register(featureId,{id:'agent:'+key,version:'1',surface:'agent'},entry));
        Object.defineProperty(reader,key,{enumerable:true,value:async(...args:unknown[])=>{
          const active=registry.get('agent:'+key);if(!active)throw new StoreError('Agent capability unavailable',503);
          const result=await active.call(...args);
          active.signal.throwIfAborted();
          return result;
        }});
      }
    });
    await fiber;fibers.set(featureId,fiber);
  }

  return {registry,reader,
    /** Read-tool registrations stay owned by their Agent feature scope; the
     * feature inventory projects them without exposing callables. */
    contributions():HostContributionDescriptor[]{
      const inventory=registry.inventory();
      return inventory.features.map(feature=>({
        id:'agent-feature:'+feature.id,version:feature.version,surface:'agent',runtime:'host',
        featureId:feature.id,featureVersion:feature.version,self:false,state:inventory.capabilities.some(capability=>capability.featureId===feature.id&&capability.state==='active')?'active':'unavailable',
        components:inventory.capabilities.filter(capability=>capability.featureId===feature.id).map(({featureId:_featureId,state,reason,...component})=>({...component,state,...(reason?{reason}:{})})),
      }));
    },
    registerTools:(featureId:string,contributions:readonly ToolDescriptor[])=>{
      const descriptors=contributions.map(defineToolDescriptor),ownerId=featureId+':tools';
      const fiber=root.plugin((ctx:Context)=>{
        const lifetime=new AbortController();ctx.effect(()=>()=>lifetime.abort(new StoreError('Agent capability unavailable',503)));
        const components=descriptors.map(tool=>({id:'agent-tool:'+tool.name,version:tool.version,surface:'agent' as const}));
        ctx.effect(()=>registry.install({id:ownerId,version:'1',components}));
        for(const [index,descriptor]of descriptors.entries()){
          const entry:ScopedCallable={call:()=>descriptor,signal:lifetime.signal};
          ctx.effect(()=>registry.register(ownerId,components[index],entry));
        }
        const agentService=ctx.get('moteAgent');
        if(agentService)agentService.registerTools(descriptors);
      });
      const existing=fibers.get(featureId);fibers.set(featureId,{dispose:async()=>{await fiber.dispose();await existing?.dispose();}});return fiber;
    },
    dispose:async(id:string)=>{await fibers.get(id)?.dispose();fibers.delete(id);},
  };
}
