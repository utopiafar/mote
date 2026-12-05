import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {PluginLifecycle,StopReason} from '@mote/plugin-api/contracts';
import {ActivityProjection,registerActivity,type ActivityDelegationReader} from '../activity.js';
import {registerOperations} from '../operations.js';
import {StoreError} from '../evidence-store.js';

/** Activity owns the read-only work-activity and operations projections.
 * Execution and Memory receipts retain their independent owners. */
export interface ActivityServicesDependencies {
  readonly store:ConstructorParameters<typeof ActivityProjection>[0];
  readonly operations:ConstructorParameters<typeof ActivityProjection>[1];
  readonly delegation?:ActivityDelegationReader;
  readonly isCollector:(request:FastifyRequest)=>boolean;
}

export interface ActivityServices extends PluginLifecycle {
  readonly activity:ActivityProjection;
  /** Mount the owned activity HTTP table once, before Fastify listen. */
  routes(app:FastifyInstance):void;
  close():Promise<void>;
}

const unavailable=()=>new StoreError('Activity services are unavailable',503);

export function createActivityServices(dependencies:ActivityServicesDependencies):ActivityServices {
  let phase:'created'|'prepared'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let projection:ActivityProjection|undefined;
  let closing:Promise<void>|undefined,stopping:Promise<void>|undefined;
  const mounted=new WeakSet<FastifyInstance>();
  const prepared=()=>{
    if(!projection||phase==='created'||phase==='stopped'||phase==='disposed')throw unavailable();
    return projection;
  };
  const quiesce=(_reason?:StopReason)=>{
    if(phase!=='active')return;
    phase='quiescing';
  };
  const stop=()=>{
    if(stopping)return stopping;
    if(phase==='disposed')return Promise.resolve();
    phase='stopped';
    stopping=Promise.resolve();
    return stopping;
  };
  const close=()=>{
    if(closing)return closing;
    closing=stop().then(()=>{
      projection?.close();
      projection=undefined;
      phase='disposed';
    });
    return closing;
  };
  return Object.freeze({
    get activity(){return prepared();},
    prepare(){
      if(phase!=='created')throw unavailable();
      projection=new ActivityProjection(dependencies.store,dependencies.operations,{get delegation(){return dependencies.delegation;}});
      phase='prepared';
    },
    start(){
      if(closing)throw unavailable();
      if(phase==='active')return;
      if(phase==='prepared'||phase==='stopped'){
        stopping=undefined;
        phase='active';
        return;
      }
      throw unavailable();
    },
    quiesce,
    stop:(_reason?:StopReason)=>stop(),
    dispose:close,
    close,
    /** Mounted once by the mote.activity feature bridge. Stopping and re-enabling
     * gates requests without remounting routes. */
    routes(app:FastifyInstance){
      if(mounted.has(app))throw new StoreError('Activity routes are already installed',409);
      const current=prepared();
      mounted.add(app);
      app.register(async child=>{
        child.addHook('onRequest',async(_request,reply)=>{
          if(phase!=='active')return reply.code(503).send({error:'feature_unavailable'});
        });
        current.prepareDelegation();
        registerActivity(child,current,dependencies.isCollector);
        registerOperations(child,dependencies.operations,dependencies.isCollector);
      });
    },
  });
}
export type ActivityServicesPlatform=ReturnType<typeof createActivityServices>;
