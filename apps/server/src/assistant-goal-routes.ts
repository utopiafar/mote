import type {FastifyInstance,FastifyRequest} from 'fastify';
import {goalCreateInputSchema,queryScopeSchema} from '@mote/shared';
import {z} from 'zod';
import type {AssistantGoals} from './assistant-goals.js';
import {sendConditionalJson} from './http-etag.js';

const scopeParam=z.string().max(16000).transform((raw,context)=>{
 try{return queryScopeSchema.parse(JSON.parse(raw));}
 catch{context.addIssue({code:z.ZodIssueCode.custom,message:'Invalid goal scope'});return z.NEVER;}
});
const timeZone=z.string().max(100).refine(value=>{
 try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}
},{message:'Unknown time zone'});
const id=(request:FastifyRequest)=>z.object({id:z.string().uuid()}).parse(request.params).id;
const revision=z.number().int().positive().safe();

/** Owner-only projection over commitments, follow-up topics, Todos and calendar
 * Actions. Goal commands use the existing item and routine services. */
export function registerAssistantGoalRoutes(app:FastifyInstance,deps:{goals:Pick<AssistantGoals,'view'|'follow'|'create'|'correct'|'todoReference'>&Partial<Pick<AssistantGoals,'restoreAutoArchived'>>;owner:(request:FastifyRequest)=>void}){
 const {goals,owner}=deps;
 app.get('/api/assistant/goals',async(request,reply)=>{
  owner(request);
  const query=z.object({group:z.enum(['matter','person']),scope:scopeParam,tz:timeZone.optional()}).strict().parse(request.query);
  return sendConditionalJson(request,reply,await goals.view({group:query.group,scope:query.scope,...(query.tz?{timeZone:query.tz}:{})}));
 });
 app.get('/api/assistant/goals/todos/:id',async(request,reply)=>{
  owner(request);
  reply.header('Cache-Control','no-store');
  return goals.todoReference(id(request));
 });
 app.post('/api/assistant/goals',{bodyLimit:16384},async(request,reply)=>{
  owner(request);return reply.code(201).send(await goals.create(goalCreateInputSchema.parse(request.body)));
 });
 app.post('/api/assistant/goals/:id/follow',{bodyLimit:16384},async(request,reply)=>{
  owner(request);
  const body=z.object({expectedRevision:revision,scope:queryScopeSchema.optional()}).strict().parse(request.body);
  const result=await goals.follow({id:id(request),...body});
  return reply.header('Cache-Control','no-store').send(result);
 });
 app.post('/api/assistant/goals/:id/action',{bodyLimit:16384},async(request,reply)=>{
  owner(request);
  const body=z.object({kind:z.enum(['commitment','todo','event']),action:z.enum(['complete','dismiss','reject']),
   expectedRevision:revision,scope:queryScopeSchema.optional()}).strict().parse(request.body);
  const result=await goals.correct({id:id(request),...body});
  return reply.header('Cache-Control','no-store').send(result);
 });
 if(goals.restoreAutoArchived){
  const restore=goals.restoreAutoArchived.bind(goals);
  app.post('/api/assistant/goals/auto-archived/:id/restore',{bodyLimit:1024},async(request,reply)=>{
   owner(request);
   return reply.header('Cache-Control','no-store').send(await restore(id(request)));
  });
 }
}
