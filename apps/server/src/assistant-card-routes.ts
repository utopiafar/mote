import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {feedQuerySchema,queryScopeSchema,type FeedFollowupRetryResult,type FeedFollowupStatus,type QueryScope} from '@mote/shared';
import {AssistantCards,assistantCardFeedbackSchema} from './assistant-cards.js';
import {StoreError} from './evidence-store.js';
import type {AssistantNotifications} from './assistant-notifications.js';
import {etagMatches} from './file-thumbnails.js';
import {responseReadFences} from './read-lanes.js';
import {computeJsonEtag} from './http-etag.js';
import {requestLocale} from './i18n.js';

/** Owner feed and feedback project the same persisted card. Producers use the
 * domain service directly; this transport does not accept model publications. */
export function registerAssistantCardRoutes(app:FastifyInstance,cards:AssistantCards,options:{credential:(request:FastifyRequest)=>unknown;assertRequestActive:(request:FastifyRequest)=>void;notifications:AssistantNotifications;followup?:{policy:()=>import('./assistant-followup-status.js').FollowupPolicy;status:()=>FeedFollowupStatus;retryBlocked:(assertActive:()=>void)=>Promise<FeedFollowupRetryResult>}}){
 const owner=(request:FastifyRequest)=>{options.assertRequestActive(request);if(options.credential(request))throw new StoreError('Owner access required',403);};
 const id=(params:unknown)=>z.object({id:z.string().uuid()}).parse(params).id;
 const scope=(raw:string):QueryScope=>{
  let parsed:unknown;try{parsed=JSON.parse(raw);}catch{throw new StoreError('Invalid assistant card scope');}
  return queryScopeSchema.parse(parsed);
 };
 const page=z.object({scope:z.string().max(16000),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().max(1000).optional()}).strict();
 const single=z.object({scope:z.string().max(16000)}).strict();
 const isUnrestrictedScope=(value:QueryScope)=>value.kind==='all'&&!value.deviceId&&!value.after&&!value.before&&!value.evidenceIds;
 app.get('/api/assistant-notifications',async(request,reply)=>{owner(request);const q=single.parse(request.query);reply.header('Cache-Control','no-store');return options.notifications.snapshot(scope(q.scope));});
 const feedSnapshots=new Map<string,{body:string;etag:string}>();
 let cachedBytes=0;
 const rememberFeedSnapshot=(key:string,snapshot:{body:string;etag:string})=>{
  if(!feedSnapshots.delete(key))cachedBytes+=Buffer.byteLength(snapshot.body);
  feedSnapshots.set(key,snapshot);
  while(feedSnapshots.size>64||cachedBytes>8*1024*1024){
   const oldest=feedSnapshots.keys().next().value;
   if(oldest===undefined)break;
   cachedBytes-=Buffer.byteLength(feedSnapshots.get(oldest)!.body);
   feedSnapshots.delete(oldest);
  }
 };
 app.get('/api/assistant-cards',async(request,reply)=>{
  owner(request);
  const query=feedQuerySchema.parse(request.query);
  const locale=requestLocale.getStore()??'zh-CN';
  const followup=isUnrestrictedScope(query.scope)?options.followup:undefined;
  const key=()=>cards.feedCacheKey(query,{locale,followup:Boolean(followup)});
  for(let attempt=0;attempt<4;attempt++){
   const cacheKey=key();
   let snapshot=feedSnapshots.get(cacheKey);
   if(!snapshot){
    const pool=cards.readPool;
    if(pool){
     const {dbPath,interactive}=pool;
     const status=followup?(await interactive.run({type:'assistant.followupStatus',dbPath,policy:followup.policy()})).status:undefined;
     const result=await interactive.run({type:'assistant.feed',dbPath,query,locale,exposure:cards.readExposure(),status});
     snapshot=result.snapshot;
    }else{
     const status=followup?.status(),result=cards.feed(query);
     snapshot=computeJsonEtag(status&&(status.pendingCount||status.blockedCount)?{...result,followupStatus:status}:result);
    }
    // A concurrent writer may revoke a grant or remove an original while a
    // request waits for its worker. Never publish or memoize that response.
    owner(request);
    if(cacheKey!==key())continue;
   }
   responseReadFences.set(request,()=>cacheKey===key());
   rememberFeedSnapshot(cacheKey,snapshot);
   reply.header('Cache-Control','no-store').header('ETag',snapshot.etag);
   if(etagMatches(request.headers['if-none-match'],snapshot.etag))return reply.code(304).send();
   return reply.type('application/json; charset=utf-8').send(snapshot.body);
  }
  throw new StoreError('Assistant feed changed during read',503);
 });
 if(options.followup){
  const followup=options.followup;
  app.post('/api/assistant/followup/retry-blocked',{bodyLimit:4096},async request=>{
   owner(request);
   if(request.body!==undefined&&request.body!==null)z.object({}).strict().parse(request.body);
   return followup.retryBlocked(()=>owner(request));
  });
 }
 app.get('/api/assistant-cards/:id',async request=>{owner(request);const q=single.parse(request.query);return cards.get(id(request.params),scope(q.scope));});
 app.get('/api/assistant-cards/:id/history',async request=>{owner(request);const q=page.parse(request.query);return cards.history(id(request.params),{scope:scope(q.scope),limit:q.limit,cursor:q.cursor});});
 app.post('/api/assistant-cards/:id/feedback',{bodyLimit:16384},async request=>{owner(request);const q=single.parse(request.query);return cards.feedback(id(request.params),assistantCardFeedbackSchema.parse(request.body),scope(q.scope));});
}
