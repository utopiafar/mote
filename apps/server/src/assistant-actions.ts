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
import {lockEvidence} from './pg-evidence.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,listEvidenceLinkTargets} from './evidence-links.js';

export function createAssistantActions(...args:ConstructorParameters<typeof AssistantActions>){
 return new AssistantActions(...args);
}

/** Links only: Todos and Actions remain the sole state/receipt authorities.
 * No model callback can reach command(), and this adapter has no sender. */
export class AssistantActions {
 constructor(private store:Store,private tasks:Pick<AssistantTasks,'actionSource'|'actionCurrent'>,
  private actions:Actions,private todos:TodoStore,private managed:ManagedCalendar){}
 async current(id:string){
  const link=await this.store.db.get("SELECT item_id AS task_id FROM assistant_control_state WHERE kind='assistant_action_link' AND content_text=$1 AND metadata_json->>'kind'!='todo.create'",[id]);
  if(!link)return true;
  const row=await this.store.db.get('SELECT json::text AS json FROM action_proposals WHERE id=$1',[id]);
  if(!row)return false;
  const action=JSON.parse(String(row.json)) as Awaited<ReturnType<Actions['get']>>;
  if(!['proposed','approved'].includes(action.status))return true;
  const taskId=String(link.task_id);if(!await this.tasks.actionCurrent(taskId))return false;
  const ids=await listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.task,taskId,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence);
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
  const result:AssistantActionResults={taskId,revision:source.task.revision,matterId:source.matterId,drafts:await asyncMap(source.output.actions,async (draft,index)=>{
   const link=await this.store.db.get("SELECT content_text AS object_id FROM assistant_control_state WHERE id=$1 AND kind='assistant_action_link'",[`aal:${taskId}:${index}`]);
   let linked:AssistantActionResults['drafts'][number]['linked'];
   if(link){const id=String(link.object_id);
    if(draft.kind==='todo.create'){const todo=await this.todos.get(id);linked={id,kind:draft.kind,status:todo.status};}
    else{const action=await this.actions.get(id);linked={id,kind:draft.kind,status:action.status,...(action.operationId?{operationId:action.operationId}:{}),...(action.externalId?{externalId:action.externalId}:{}),...(action.error?{error:action.error}:{})};}
   }
   return {index,draft,targets:draft.kind==='todo.create'?[]:await this.targets(source,draft.kind),...(linked?{linked}:{})};
  })};
  await this.tasks.actionSource(taskId,scope,source.task.revision);
  return result;
 }
 async byMatter(id:string,scope:QueryScope){
  const rows=await this.store.db.all("SELECT DISTINCT item_id AS task_id FROM assistant_control_state WHERE kind='assistant_action_link' AND metadata_json->>'matter_id'=$1 ORDER BY item_id",[id]);
  const items:AssistantActionResults[]=[];
  for(const row of rows)try{items.push(await this.get(String(row.task_id),scope));}catch(error){if(!(error instanceof StoreError&&[404,409].includes(error.statusCode)))throw error;}
  return {items};
 }
 async command(raw:unknown){
  const input=assistantActionCommandSchema.parse(raw),db=this.store.db;
  // Validation can durably retire an obsolete origin before a rejected command.
  await this.tasks.actionSource(input.taskId,input.scope,input.expectedRevision);
  return await db.transaction(async tx=>{
   await lockEvidence(tx,['actions:proposals','assistant-action:'+input.taskId]);
   const source=await this.tasks.actionSource(input.taskId,input.scope,input.expectedRevision),draft=source.output.actions[input.index];
   if(!draft)throw new StoreError('Assistant action draft not found',404);
   const hash=sha256(canonicalRecipeJson(input));
   const prior=await db.get("SELECT metadata_json->>'command_hash' AS command_hash FROM assistant_control_state WHERE id=$1 AND kind='assistant_action_link'",[`aal:${input.taskId}:${input.index}`]);
   if(prior){if(prior.command_hash!==hash)throw new StoreError('Assistant action command conflicts with its original request',409);}
   else{
    let id:string;
    if(draft.kind==='todo.create'){
     if(input.target)throw new StoreError('A Todo has no external target',400);
     // TodoStore references original captures; chunks/Material evidence remain
     // in the task lineage rather than being copied into another task body.
     const evidenceIds=(await asyncFilter(source.records,async record=>Boolean(await db.get('SELECT 1 FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL',[record.id])))).map(record=>record.id);
     if(evidenceIds.length>30)throw new StoreError('Choose a smaller task scope for this Todo',413);
     id=(await this.todos.create({...draft.todo,evidenceIds:[...new Set(evidenceIds)]})).id;
    }else{
     if(!input.target||!(await this.targets(source,draft.kind)).some(choice=>canonicalRecipeJson(choice.target)===canonicalRecipeJson(input.target)))
      throw new StoreError('The action grant does not cover this task and target',403);
     id=(await this.actions.proposeAssistant(draft,input.target)).id;
    }
    const now=new Date().toISOString();
    await db.run("INSERT INTO assistant_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'assistant_action_link',$3,$4,$5,true,$6,$7)",[`aal:${input.taskId}:${input.index}`,input.taskId,String(input.index),id,JSON.stringify({matter_id:source.matterId,kind:draft.kind,command_hash:hash}),now,now]);
   }
   return await this.get(input.taskId,input.scope);
  });
 }
}

export function registerAssistantActionRoutes(app:FastifyInstance,actions:AssistantActions,owner:(request:FastifyRequest)=>void){
 const scope=(raw:unknown)=>{const query=z.object({scope:z.string().max(16000)}).strict().parse(raw);let value:unknown;
  try{value=JSON.parse(query.scope);}catch{throw new StoreError('Invalid assistant action scope');}return queryScopeSchema.parse(value);};
 app.post('/api/assistant/action-commands',{bodyLimit:65536},async request=>{owner(request);return await actions.command(request.body);});
 app.get('/api/assistant/tasks/:id/actions',async request=>{owner(request);return await actions.get(z.object({id:z.string().uuid()}).parse(request.params).id,scope(request.query));});
 app.get('/api/assistant/matters/:id/actions',async request=>{owner(request);return await actions.byMatter(z.object({id:z.string().uuid()}).parse(request.params).id,scope(request.query));});
}
