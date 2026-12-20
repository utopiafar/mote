import type {FastifyInstance,FastifyReply} from 'fastify';
import {projectionRevisionSnapshot,subscribeProjectionRevisions} from './projection-revisions.js';

const DEFAULT_DOMAINS=['assistant','climate-map','memory-results','owner-questions','plugin-builds'] as const;

export interface EventsSseOptions {
  readonly debounceMs?:number;
  readonly heartbeatMs?:number;
  readonly maxConnections?:number;
}

export interface EventsSseController {
  readonly activeConnections:number;
  close():void;
}

function writeEvent(reply:FastifyReply,event:string,data:unknown):void{
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function registerEventsSseRoute(app:FastifyInstance,options:EventsSseOptions={}):EventsSseController{
  const debounceMs=options.debounceMs??250;
  const heartbeatMs=options.heartbeatMs??25_000;
  const maxConnections=options.maxConnections??32;
  const connections=new Set<()=>void>();

  app.get('/api/events',async(_request,reply)=>{
    if(connections.size>=maxConnections)return reply.code(429).header('Retry-After','30').send({error:'events_limit'});
    reply.hijack();
    const response=reply.raw;
    response.writeHead(200,{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-cache',
      'X-Accel-Buffering':'no',
      Connection:'keep-alive',
    });
    response.flushHeaders();

    let active=true;
    let debounce:NodeJS.Timeout|undefined;
    const pending=new Map<string,number>();
    const clearDebounce=()=>{if(debounce)clearTimeout(debounce);debounce=undefined;};
    const cleanup=()=>{
      if(!active)return;
      active=false;
      clearDebounce();
      clearInterval(heartbeat);
      unsubscribe();
      connections.delete(cleanup);
    };
    const flush=()=>{
      debounce=undefined;
      if(!active||!pending.size)return;
      const domains=[...pending.keys()].sort();
      const revisions=Object.fromEntries(domains.map(domain=>[domain,pending.get(domain)!]));
      pending.clear();
      writeEvent(reply,'revision',{domains,revisions,ts:Date.now()});
    };
    const unsubscribe=subscribeProjectionRevisions((domain,revision)=>{
      if(!active)return;
      pending.set(domain,revision);
      if(!debounce)debounce=setTimeout(flush,debounceMs);
    });
    const heartbeat=setInterval(()=>{if(active)response.write(': ping\n\n');},heartbeatMs);
    heartbeat.unref();
    connections.add(cleanup);
    response.on('close',cleanup);
    response.on('error',cleanup);
    writeEvent(reply,'ready',{revisions:{...Object.fromEntries(DEFAULT_DOMAINS.map(domain=>[domain,0])),...projectionRevisionSnapshot()},ts:Date.now()});
    return reply;
  });

  const controller:EventsSseController={
    get activeConnections(){return connections.size;},
    close(){for(const cleanup of [...connections])cleanup();},
  };
  app.addHook('onClose',async()=>controller.close());
  return controller;
}
