import type {monitorEventLoopDelay} from 'node:perf_hooks';
import type {Socket} from 'node:net';
import type {FastifyInstance} from 'fastify';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import type {ConfigurationPlatform} from '../plugins/configuration-platform.js';
import type {ExecutionPlatform} from '../plugins/execution-platform.js';
import type {SourcePipelineRuntime} from '../source-pipelines.js';
import type {QueryRuns} from '../query-runs.js';
import type {MemoryPhasePipelinePlatform} from '../plugins/memory-phase-pipeline.js';
import type {MemoryLifecycleServicePlatform} from '../plugins/memory-lifecycle-service.js';

/** Shared shutdown latch. Admission paths poll it while handlers still run;
 * the close-order hooks set it before interrupting transports. */
export interface ServerLifecycle {
  readonly isClosing:()=>boolean;
  readonly markClosing:()=>void;
}

export function createServerLifecycle():ServerLifecycle{
  let closing=false;
  const isClosing=()=>closing;
  return Object.freeze({isClosing,markClosing:()=>{closing=true;}});
}

export interface ServerLifecycleHookDependencies {
  readonly lifecycle:ServerLifecycle;
  readonly configurationPlatform:ConfigurationPlatform;
  readonly sourcePipelines:SourcePipelineRuntime;
  readonly executionPlatform:ExecutionPlatform;
  readonly eventLoop:ReturnType<typeof monitorEventLoopDelay>;
  readonly queryRuns:QueryRuns;
  readonly memoryLifecycleService:Pick<MemoryLifecycleServicePlatform,'quiesce'>;
  readonly memoryPhasePipeline:Pick<MemoryPhasePipelinePlatform,'quiesce'>;
  readonly resources:ServerResources;
  readonly diagnostics:ServerDiagnostics;
}

/** The preClose/onClose order app.ts previously held inline: stop admission,
 * quiesce platforms, interrupt polling and transports while handlers and
 * stores are still live, then release every registered resource. */
export function installServerLifecycleHooks(app:FastifyInstance,dependencies:ServerLifecycleHookDependencies){
  const {lifecycle,configurationPlatform,sourcePipelines,executionPlatform,eventLoop,queryRuns,memoryLifecycleService,memoryPhasePipeline,resources,diagnostics}=dependencies;
  // Node's idle sweep misses preconnects, partial headers and responses
  // finishing after server.close(). Count accepted HTTP requests per socket
  // so even pipelined replies can flush before we retire the transport.
  const requests=new Map<Socket,number>();
  app.server.on('connection',socket=>{
    if(lifecycle.isClosing()){socket.destroy();return;}
    requests.set(socket,0);
    socket.once('close',()=>requests.delete(socket));
  });
  app.server.prependListener('request',(request,response)=>{
    const socket=request.socket;
    if(!requests.has(socket))return;
    requests.set(socket,requests.get(socket)!+1);
    response.once('finish',()=>{
      const active=requests.get(socket);
      if(active===undefined)return;
      requests.set(socket,active-1);
      if(active===1&&lifecycle.isClosing())socket.destroySoon();
    });
  });
  app.addHook('preClose',async()=>{
    lifecycle.markClosing();
    for(const [socket,active] of requests)if(!active)socket.destroySoon();
    // Preserve the active window before shutting down the pipeline it can still call.
    memoryLifecycleService.quiesce('shutdown');
    // Withdraw reply admission before source/model dependencies drain. An
    // accepted read must see a temporarily absent provider, not obsolete work.
    try{await memoryPhasePipeline.quiesce('shutdown');}catch(error){
      // Report the error from resource disposal after all owners have drained.
      resources.beforeClose(()=>{throw error;});
    }
    // Stop watcher/subscriptions and join accepted configuration transactions
    // while execution/model consumers are still alive; a config-service failure
    // must not abort the remaining cleanup. Bootstrap retains final close.
    let configDrainFailure:unknown;
    try{await configurationPlatform.quiesce('shutdown');}catch(error){configDrainFailure=error;}
    try{
    // Polling/admission stops without retiring the runtime's Memory authority;
    // the runtime closes only after accepted engine work is interrupted/drained.
    sourcePipelines.quiesce();
    executionPlatform.quiesce('shutdown');
    eventLoop.disable();queryRuns.interrupt();
    // Interrupt transports while handlers, checkpoints and storage remain live.
    await resources.stop();
    }finally{if(configDrainFailure)try{diagnostics.record('config.shutdown_drain_failed',{category:'internal'},'error');}catch{/* cleanup continues */}}
  });
  app.addHook('onClose',async()=>resources.close());
}
