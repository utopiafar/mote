import type {FastifyInstance,FastifyReply} from 'fastify';
import {ALL_SCOPES as DEFAULT_DOMAINS,projectionRevisionSource} from './projection-revisions.js';

const initialRevisions=Object.fromEntries(DEFAULT_DOMAINS.map(domain=>[domain,0]));

export interface EventsSseOptions {
  readonly projections?:ReturnType<typeof projectionRevisionSource>;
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
  const projections=options.projections??projectionRevisionSource();
  const debounceMs=options.debounceMs??250;
  const heartbeatMs=options.heartbeatMs??25_000;
  const maxConnections=options.maxConnections??32;
  const connections=new Set<()=>void>();
  let closed=false;

  app.get('/api/events',async(_request,reply)=>{
    if(closed)return reply.code(503).send();
    if(connections.size>=maxConnections)return reply.code(429).header('Retry-After','30').send({error:'events_limit'});
    // Subscribe first so a commit during the initial SELECT cannot be lost.
    const sent={...initialRevisions};
    const pending=new Map<string,number>();
    let ready=false;
    let debounce:NodeJS.Timeout|undefined;
    const schedule=()=>{if(!debounce)debounce=setTimeout(flush,debounceMs);};
    const unsubscribe=projections.subscribe((domain,revision)=>{
      if(revision<=(sent[domain]??0))return;
      pending.set(domain,Math.max(pending.get(domain)??0,revision));
      if(ready)schedule();
    });
    connections.add(unsubscribe);
    try{Object.assign(sent,await projections.snapshot());}
    catch(error){unsubscribe();throw error;}
    finally{connections.delete(unsubscribe);}
    if(reply.raw.destroyed||reply.raw.writableEnded){unsubscribe();return reply;}
    if(closed){unsubscribe();return reply.code(503).send();}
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

    const clearDebounce=()=>{if(debounce)clearTimeout(debounce);debounce=undefined;};
    const cleanup=()=>{
      if(!active)return;
      active=false;
      clearDebounce();
      clearInterval(heartbeat);
      unsubscribe();
      connections.delete(cleanup);
      if(!response.destroyed&&!response.writableEnded)response.end();
    };
    const flush=()=>{
      debounce=undefined;
      if(!active||!pending.size)return;
      const snapshot=Object.fromEntries(pending);
      const domains=[...pending.keys()].filter(domain=>snapshot[domain]>(sent[domain]??0)).sort();
      pending.clear();
      if(!domains.length)return;
      const revisions=Object.fromEntries(domains.map(domain=>[domain,snapshot[domain]]));
      Object.assign(sent,revisions);
      writeEvent(reply,'revision',{domains,revisions,ts:Date.now()});
    };
    ready=true;
    if(pending.size)schedule();
    const heartbeat=setInterval(()=>{if(active)response.write(': ping\n\n');},heartbeatMs);
    heartbeat.unref();
    connections.add(cleanup);
    response.on('close',cleanup);
    response.on('error',cleanup);
    writeEvent(reply,'ready',{revisions:sent,ts:Date.now()});
    return reply;
  });

  const controller:EventsSseController={
    get activeConnections(){return connections.size;},
    close(){closed=true;for(const cleanup of [...connections])cleanup();},
  };
  // Hijacked responses keep the HTTP server open until the stream ends.
  app.addHook('preClose',async()=>controller.close());
  return controller;
}
