import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {feedQuerySchema,queryScopeSchema,type FeedFollowupRetryResult,type FeedFollowupStatus,type QueryScope} from '@mote/shared';
import {AssistantCards,assistantCardFeedbackSchema} from './assistant-cards.js';
import {StoreError} from './evidence-store.js';
import type {AssistantNotifications} from './assistant-notifications.js';
import {etagMatches} from './file-thumbnails.js';
import {computeJsonEtag} from './http-etag.js';
import {requestLocale} from './i18n.js';

/** Owner feed and feedback project the same persisted card. Producers use the
 * domain service directly; this transport does not accept model publications. */
export function registerAssistantCardRoutes(app:FastifyInstance,cards:AssistantCards,options:{credential:(request:FastifyRequest)=>unknown;assertRequestActive:(request:FastifyRequest)=>void;notifications:AssistantNotifications;followup?:{status:()=>FeedFollowupStatus;retryBlocked:()=>FeedFollowupRetryResult}}){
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
 const rememberFeedSnapshot=(key:string,snapshot:{body:string;etag:string})=>{
  feedSnapshots.delete(key);
  feedSnapshots.set(key,snapshot);
  if(feedSnapshots.size>128){
   const oldest=feedSnapshots.keys().next().value;
   if(oldest!==undefined)feedSnapshots.delete(oldest);
  }
 };
 app.get('/api/assistant-cards',async(request,reply)=>{
  owner(request);
  const query=feedQuerySchema.parse(request.query);
  const followupStatus=isUnrestrictedScope(query.scope)?options.followup?.status():undefined;
  const visibleFollowup=followupStatus&&(followupStatus.pendingCount>0||followupStatus.blockedCount>0)?followupStatus:undefined;
  const cacheKey=cards.feedCacheKey(query,{followupStatus:visibleFollowup??null,locale:requestLocale.getStore()??''});
  const cached=feedSnapshots.get(cacheKey);
  if(cached){
   rememberFeedSnapshot(cacheKey,cached);
   reply.header('Cache-Control','no-store').header('ETag',cached.etag);
   if(etagMatches(request.headers['if-none-match'],cached.etag))return reply.code(304).send();
   return reply.type('application/json; charset=utf-8').send(cached.body);
  }
  const result=cards.feed(query);
  const payload=visibleFollowup?{...result,followupStatus:visibleFollowup}:result;
  const snapshot=computeJsonEtag(payload);
  rememberFeedSnapshot(cacheKey,snapshot);
  reply.header('Cache-Control','no-store').header('ETag',snapshot.etag);
  if(etagMatches(request.headers['if-none-match'],snapshot.etag))return reply.code(304).send();
  return reply.type('application/json; charset=utf-8').send(snapshot.body);
 });
 if(options.followup){
  const followup=options.followup;
  app.post('/api/assistant/followup/retry-blocked',{bodyLimit:4096},async request=>{
   owner(request);
   if(request.body!==undefined&&request.body!==null)z.object({}).strict().parse(request.body);
   return followup.retryBlocked();
  });
 }
 app.get('/api/assistant-cards/:id',async request=>{owner(request);const q=single.parse(request.query);return cards.get(id(request.params),scope(q.scope));});
 app.get('/api/assistant-cards/:id/history',async request=>{owner(request);const q=page.parse(request.query);return cards.history(id(request.params),{scope:scope(q.scope),limit:q.limit,cursor:q.cursor});});
 app.post('/api/assistant-cards/:id/feedback',{bodyLimit:16384},async request=>{owner(request);const q=single.parse(request.query);return cards.feedback(id(request.params),assistantCardFeedbackSchema.parse(request.body),scope(q.scope));});
}
