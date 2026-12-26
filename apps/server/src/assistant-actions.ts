import {asyncFilter,asyncMap} from './async-collections.js';
import {assistantActionCommandSchema,queryScopeSchema,type AssistantActionResults,type QueryScope,type ActionProposalTarget} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {AssistantTasks} from './assistant-tasks.js';
import type {Actions} from './actions.js';
import type {ManagedCalendar} from './managed-calendar.js';
import type {TodoStore} from './todos.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {ActionStorage} from './action-storage.js';

export function createAssistantActions(...args:ConstructorParameters<typeof AssistantActions>){
 return new AssistantActions(...args);
}

/** Links only: Todos and Actions remain the sole state/receipt authorities.
 * No model callback can reach command(), and this adapter has no sender. */
export class AssistantActions {
 private readonly links:ActionStorage;
 constructor(store:Store,private tasks:Pick<AssistantTasks,'actionSource'|'actionCurrent'>,
  private actions:Actions,private todos:TodoStore,private managed:ManagedCalendar){this.links=new ActionStorage(store);}
 async current(id:string){
  const link=await this.links.origin(id);
  if(!link)return true;
  const {proposal:action,taskId,ids}=link;
  if(!action)return false;
  if(!['proposed','approved'].includes(action.status))return true;
  if(!await this.tasks.actionCurrent(taskId))return false;
  const records=(await this.actions.read(ids)).filter(record=>record.provenance?.layer!=='derived');
  return Boolean(records.length===ids.length&&action.target&&await this.managed.proposalGranted(action.kind,action.target,records));
 }
 currentTodo(_id:string){
  // User-created local Todos remain owned by the user; reading them never retires
  // the originating assistant task or hides/erases the Todo.
  return true;
 }
 private async targets(source:Awaited<ReturnType<AssistantTasks['actionSource']>>,kind:'calendar.create'|'message.send'){
  const choices=[...await this.actions.connectorTargets(),...(await this.actions.targets()).flatMap(device=>device.calendars.map(calendar=>({name:device.deviceName+' · '+calendar.title,target:{deviceId:device.deviceId,calendarId:calendar.id} as ActionProposalTarget})))];
  return await asyncFilter(choices,async choice=>await this.managed.proposalGranted(kind,choice.target,source.records));
 }
 async get(taskId:string,scope:QueryScope):Promise<AssistantActionResults>{
  const source=await this.tasks.actionSource(taskId,scope);
  const links=await this.links.linkedDrafts(taskId);
  const result:AssistantActionResults={taskId,revision:source.task.revision,matterId:source.matterId,drafts:await asyncMap(source.output.actions,async (draft,index)=>{
   const id=links.get(index);
   let linked:AssistantActionResults['drafts'][number]['linked'];
   if(id){
    if(draft.kind==='todo.create'){const todo=await this.todos.get(id);linked={id,kind:draft.kind,status:todo.status};}
    else{const action=await this.actions.get(id);linked={id,kind:draft.kind,status:action.status,...(action.operationId?{operationId:action.operationId}:{}),...(action.externalId?{externalId:action.externalId}:{}),...(action.error?{error:action.error}:{})};}
   }
   return {index,draft,targets:draft.kind==='todo.create'?[]:await this.targets(source,draft.kind),...(linked?{linked}:{})};
  })};
  await this.tasks.actionSource(taskId,scope,source.task.revision);
  return result;
 }
 async byMatter(id:string,scope:QueryScope){
  const taskIds=await this.links.matterTasks(id);
  const items:AssistantActionResults[]=[];
  for(const taskId of taskIds)try{items.push(await this.get(taskId,scope));}catch(error){if(!(error instanceof StoreError&&[404,409].includes(error.statusCode)))throw error;}
  return {items};
 }
 async command(raw:unknown){
  const input=assistantActionCommandSchema.parse(raw);
  // Validation can durably retire an obsolete origin before a rejected command.
  await this.tasks.actionSource(input.taskId,input.scope,input.expectedRevision);
  return this.links.linkDraft(input.taskId,input.index,sha256(canonicalRecipeJson(input)),async()=>{
   const source=await this.tasks.actionSource(input.taskId,input.scope,input.expectedRevision),draft=source.output.actions[input.index];
   if(!draft)throw new StoreError('Assistant action draft not found',404);
   return async()=>{
    let id:string;
    if(draft.kind==='todo.create'){
     if(input.target)throw new StoreError('A Todo has no external target',400);
     // TodoStore references original captures; chunks/Material evidence remain
     // in the task lineage rather than being copied into another task body.
     const evidenceIds=await this.links.originalIds(source.records.map(record=>record.id));
     if(evidenceIds.length>30)throw new StoreError('Choose a smaller task scope for this Todo',413);
     id=(await this.todos.create({...draft.todo,evidenceIds:[...new Set(evidenceIds)]})).id;
    }else{
     if(!input.target||!(await this.targets(source,draft.kind)).some(choice=>canonicalRecipeJson(choice.target)===canonicalRecipeJson(input.target)))
      throw new StoreError('The action grant does not cover this task and target',403);
     id=(await this.actions.proposeAssistant(draft,input.target)).id;
    }
    return {id,matterId:source.matterId,kind:draft.kind};
   };
  },()=>this.get(input.taskId,input.scope));
 }
}

export function registerAssistantActionRoutes(app:FastifyInstance,actions:AssistantActions,owner:(request:FastifyRequest)=>void){
 const scope=(raw:unknown)=>{const query=z.object({scope:z.string().max(16000)}).strict().parse(raw);let value:unknown;
  try{value=JSON.parse(query.scope);}catch{throw new StoreError('Invalid assistant action scope');}return queryScopeSchema.parse(value);};
 app.post('/api/assistant/action-commands',{bodyLimit:65536},async request=>{owner(request);return await actions.command(request.body);});
 app.get('/api/assistant/tasks/:id/actions',async request=>{owner(request);return await actions.get(z.object({id:z.string().uuid()}).parse(request.params).id,scope(request.query));});
 app.get('/api/assistant/matters/:id/actions',async request=>{owner(request);return await actions.byMatter(z.object({id:z.string().uuid()}).parse(request.params).id,scope(request.query));});
}
