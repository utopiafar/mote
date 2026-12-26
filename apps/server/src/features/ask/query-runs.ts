import {AgentNotConfiguredError} from '@mote/agent';
import type {FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {conversationMessageInputSchema} from '@mote/shared';
import {StoreError} from '../../evidence-store.js';
import {agentModelConnection} from '../../model-authorization-host.js';
import type {ModelConnection} from '../../background-model-authorization.js';
import type {ModelAuthorizationHost} from '../../model-authorization-host.js';
import type {ModelSettingsStore} from '../../model-settings.js';
import type {AgentRuntimeRegistry} from '../../agent-runtime-registry.js';
import {queryWithAttachmentsSchema} from '../../query-request.js';
import type {QueryRunsPort} from '../../plugins/query-runs.js';
import type {ConversationQueue} from '../../conversation-queue.js';
import type {ConversationRepository} from '../../plugins/central-contracts.js';

export interface QueryRunRouteDependencies {
  readonly queryRuns:()=>QueryRunsPort;
  readonly modelAuthorizationHost:Pick<ModelAuthorizationHost,'manual'>;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly modelSettings:Pick<ModelSettingsStore,'select'>;
  readonly agent:Pick<AgentRuntimeRegistry,'configured'>;
  readonly conversations:Pick<ConversationRepository,'main'|'hasMessage'>;
  readonly conversationQueue:()=>ConversationQueue;
  readonly legacySynchronousQuery:boolean;
}

/** Ask command receipts dispatch through the current plugin activation; a
 * stopped activation answers 503 without remounting this table. */
export function registerQueryRunRoutes(app:FastifyInstance,dependencies:QueryRunRouteDependencies){
  const queryRuns=()=>dependencies.queryRuns();
  const queue=()=>dependencies.conversationQueue();
  // A one-turn model choice is explicit owner intent. Snapshot its exact resolved
  // connection as well as the defaults; never add it to background approval.
  const queryConnections=(input:{modelProfileId?:string;modelOverride?:string})=>{
    const profile=dependencies.modelSettings.select('chat',input.modelProfileId);
    return [...dependencies.availableModelConnections(),agentModelConnection({kind:'profile',id:profile.id},{...profile.settings,model:input.modelOverride??profile.settings.model})];
  };
  // Existing deployments can migrate independently from the product clients.
  app.post('/api/query',async(req,reply)=>{
    reply.header('Deprecation','@1795996800');
    reply.header('Link','</api/query-runs>; rel="successor-version"');
    if(!dependencies.legacySynchronousQuery)return reply.code(410).send({error:'legacy_query_retired',message:'Use POST /api/query-runs or POST /api/conversations/messages'});
    if(!dependencies.agent.configured)throw new AgentNotConfiguredError();
    const id=randomUUID(),input=queryWithAttachmentsSchema.parse(req.body);
    return dependencies.modelAuthorizationHost.manual('owner-query:'+id,queryConnections(input),()=>queryRuns().perform(id,input));
  });
  app.post('/api/query-runs/:id/cancel',async req=>queryRuns().cancel(z.object({id:z.string().uuid()}).parse(req.params).id));
  app.get('/api/query-runs',async()=>({items:await queryRuns().list()}));
  app.get('/api/query-runs/:id',async req=>queryRuns().get(z.object({id:z.string().uuid()}).parse(req.params).id));
  app.get('/api/query-runs/:id/stream',async(req,reply)=>{
    const {id}=z.object({id:z.string().uuid()}).parse(req.params);
    // Validate run existence before hijacking so 404 uses standard JSON error handling.
    await queryRuns().get(id);
    reply.hijack();
    const res=reply.raw;
    res.writeHead(200,{
      'content-type':'text/event-stream; charset=utf-8',
      'cache-control':'no-cache, no-transform',
      connection:'keep-alive',
      'x-accel-buffering':'no',
    });
    res.flushHeaders?.();
    let closed=false;
    let unsubscribe=()=> {};
    const heartbeat=setInterval(()=>{
      if(!closed&&!res.writableEnded&&!res.destroyed)res.write(': keepalive\n\n');
    },15_000);
    heartbeat.unref();
    const cleanup=()=>{
      if(closed)return;
      closed=true;
      clearInterval(heartbeat);
      unsubscribe();
      if(!res.writableEnded&&!res.destroyed)res.end();
    };
    req.raw.once('close',cleanup);
    unsubscribe=await queryRuns().subscribe(id,event=>{
      if(closed||res.writableEnded||res.destroyed)return;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      if(event.type==='done')cleanup();
    });
    if(closed)unsubscribe();
  });
  app.post('/api/query-runs',async(req,reply)=>{
    const {id,input}=z.object({id:z.string().uuid(),input:queryWithAttachmentsSchema}).strict().parse(req.body);
    if(await dependencies.conversations.hasMessage(id))throw new StoreError('Run ID belongs to a conversation message',409);
    if(!dependencies.agent.configured)throw new AgentNotConfiguredError();
    return dependencies.modelAuthorizationHost.manual('owner-query:'+id,queryConnections(input),async()=>reply.code(202).send(await queryRuns().start(id,input)));
  });
  app.get('/api/conversations/main',async()=>dependencies.conversations.main());
  app.post('/api/conversations/messages',async(req,reply)=>reply.code(202).send(await queue().admit(conversationMessageInputSchema.parse(req.body))));
  app.get('/api/conversations/:id/messages/:messageId',async req=>{const params=z.object({id:z.string().uuid(),messageId:z.string().uuid()}).parse(req.params);return queue().get(params.id,params.messageId);});
  app.post('/api/conversations/:id/messages/:messageId/cancel',async req=>{const params=z.object({id:z.string().uuid(),messageId:z.string().uuid()}).parse(req.params);return queue().cancel(params.id,params.messageId);});
}
