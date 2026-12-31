import {asyncFlatMap} from './async-collections.js';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {matterTemplateSchema,queryScopeSchema,type OperationState,type QueryScope} from '@mote/shared';
import {z} from 'zod';
import {lockEvidence} from './pg-evidence.js';
import {ASSISTANT_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';

/** Owner-authored assistant matters. A matter stores a goal, the scope the
 * owner selected, its lifecycle state and links to existing work/evidence. It
 * never copies Memory, Todos, Actions or evidence bodies. */
export const matterStateSchema=z.enum(['active','paused','archived']);
export type MatterState=z.infer<typeof matterStateSchema>;

const MAX_SAFE=Number.MAX_SAFE_INTEGER;
const uuid=z.string().uuid();
const revision=z.number().int().positive().max(MAX_SAFE);
const timestamp=z.string().datetime({offset:true});
const ownerText=z.string().min(1).max(8000).refine(value=>value.trim().length>0,{message:'Input cannot be blank'});
const correctionText=z.string().min(1).max(4000).refine(value=>value.trim().length>0,{message:'Correction cannot be blank'});
const linkIds=z.array(uuid).max(100).refine(ids=>new Set(ids).size===ids.length,{message:'Linked IDs must be unique'}).transform(ids=>[...ids].sort());

export const matterSchema=z.object({
  id:uuid,goal:ownerText,template:matterTemplateSchema,scope:queryScopeSchema,state:matterStateSchema,revision,
  taskIds:linkIds,evidenceIds:linkIds,correction:correctionText.nullable(),
  createdAt:timestamp,updatedAt:timestamp,archivedAt:timestamp.nullable(),
}).strict().superRefine((value,context)=>{
  if((value.state==='archived')!==(value.archivedAt!==null))
    context.addIssue({code:z.ZodIssueCode.custom,message:'Archived state and time must agree'});
});
export type Matter=z.infer<typeof matterSchema>;

/** Existing stored JSON bodies predate the template field; the default reads
 * them as `project` without a migration. Edited and new bodies always write it. */
const matterPayloadSchema=z.object({
  goal:ownerText,template:matterTemplateSchema.default('project'),scope:queryScopeSchema,taskIds:linkIds,evidenceIds:linkIds,correction:correctionText.nullable(),
}).strict();
type MatterPayload=z.infer<typeof matterPayloadSchema>;

// The model sees the fixed list; a value outside it is stored as project instead
// of rejecting the rest of the command. The host performs no keyword matching.
const modelTemplate=matterTemplateSchema.catch('project');
const createFields={goal:ownerText,template:modelTemplate.optional(),scope:queryScopeSchema,taskIds:linkIds.default([]),evidenceIds:linkIds.default([]),correction:correctionText.nullable().default(null)};
const editFields={goal:ownerText.optional(),template:modelTemplate.optional(),scope:queryScopeSchema.optional(),taskIds:linkIds.optional(),evidenceIds:linkIds.optional(),correction:correctionText.nullable().optional()};
const transitionFields={matterId:uuid,expectedRevision:revision,correction:correctionText.optional()};

/** A model may propose these typed commands; only the host executes them.
 * Unknown fields, arbitrary states and edits that change nothing are refused. */
export const matterCommandSchema=z.discriminatedUnion('type',[
  z.object({type:z.literal('create'),requestId:uuid,...createFields}).strict(),
  z.object({type:z.literal('edit'),matterId:uuid,expectedRevision:revision,...editFields}).strict(),
  z.object({type:z.literal('pause'),...transitionFields}).strict(),
  z.object({type:z.literal('resume'),...transitionFields}).strict(),
  z.object({type:z.literal('archive'),...transitionFields}).strict(),
]).superRefine((value,context)=>{
  if(value.type==='edit'&&value.goal===undefined&&value.template===undefined&&value.scope===undefined&&value.taskIds===undefined&&
    value.evidenceIds===undefined&&value.correction===undefined)
    context.addIssue({code:z.ZodIssueCode.custom,message:'An edit requires at least one change'});
});
export type MatterCommand=z.infer<typeof matterCommandSchema>;

/** Current readable evidence for the caller's request. The saved matter scope
 * is never passed here as authorization: callers build this from the live
 * request/source grants, and omitted IDs are treated as unavailable. */
export type MatterEvidenceView={id:string;title:string;sourceId?:string;deviceId?:string;at:string};
/** Current task metadata. A stale task may be returned so the matter can show
 * that its link expired; an unavailable task is omitted. */
export type MatterTaskView={id:string;state:OperationState;revision:number;updatedAt:string};
export type MatterAuthority={
  currentEvidence(ids:readonly string[]):readonly MatterEvidenceView[]|Promise<readonly MatterEvidenceView[]>;
  currentTask(id:string):MatterTaskView|undefined|Promise<MatterTaskView|undefined>;
  /** Workbench commands depend on the displayed links surviving the wait
   * for the writer lock. Direct owner edits can still manage expired links. */
  assertLinkedEvidenceCurrent?(matter:Pick<Matter,'scope'|'evidenceIds'>):Promise<void>;
};
export type MatterCoverage='complete'|'partial';
/** `matter.taskIds`/`evidenceIds` are saved owner configuration. Render
 * `linkedTasks`/`linkedEvidence` for current disclosure; the raw link IDs are
 * not a claim that the linked item is still readable. */
export type MatterDetail={
  matter:Matter;linkedTasks:MatterTaskView[];linkedEvidence:MatterEvidenceView[];
  coverage:{tasks:MatterCoverage;evidence:MatterCoverage};
};

type MatterRow={id:string;created_at:Date;updated_at:Date;archived_at:Date|null;state:MatterState;revision:number;request_id:string;request_hash:string;json:unknown};

/** Deterministic saved-scope filter. Scope is a selection the owner saved for
 * future work, not a permission grant; currentEvidence() has already applied
 * the live authorization before this runs. */
export function matterScopeContains(scope:QueryScope,evidence:MatterEvidenceView){
  if(scope.deviceId!==undefined&&evidence.deviceId!==scope.deviceId)return false;
  if(scope.kind==='selection'&&scope.sourceIds!==undefined&&
    (evidence.sourceId===undefined||!scope.sourceIds.includes(evidence.sourceId)))return false;
  if(scope.evidenceIds!==undefined&&!scope.evidenceIds.includes(evidence.id))return false;
  const at=Date.parse(evidence.at);
  if(!Number.isFinite(at))return false;
  if(scope.after!==undefined&&at<Date.parse(scope.after))return false;
  if(scope.before!==undefined&&at>=Date.parse(scope.before))return false;
  return true;
}

/** Durable matters with revision-checked typed commands. Read projections take
 * a fresh authority on every call, so an old scope snapshot never authorizes
 * disclosure or a new link. */
export class AssistantMatters {
  constructor(private readonly store:Store,private readonly now=()=>new Date().toISOString()){}

  private async transaction<T>(run:()=>Promise<T>):Promise<T>{
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['assistant:matters']);
      return await run();
    });
  }
  private async finishWrite(id:string):Promise<Matter>{
    // Even a link-only change advances the revision carried by workbench commands.
    await bumpProjectionRevision(this.store.db,ASSISTANT_REVISION);
    return this.get(id);
  }
  private async row(id:string):Promise<MatterRow>{
    const row=await this.store.db.get('SELECT * FROM assistant_matters WHERE id=$1',[id]) as MatterRow|undefined;
    if(!row)throw new StoreError('Matter not found',404);
    return row;
  }
  private async current(id:string,expectedRevision:number):Promise<MatterRow>{
    const row=await this.row(id);
    if(!Number.isSafeInteger(expectedRevision)||expectedRevision<1||row.revision!==expectedRevision)
      throw new StoreError('Matter changed; reload before continuing',409);
    return row;
  }
  private payload(row:MatterRow):MatterPayload{
    const parsed=matterPayloadSchema.safeParse(row.json);
    if(!parsed.success)throw new StoreError('Stored matter is unavailable',409);
    return parsed.data;
  }
  private encode(payload:MatterPayload){return JSON.stringify(matterPayloadSchema.parse(payload));}
  private matter(row:MatterRow):Matter{
    const parsed=matterSchema.safeParse({...this.payload(row),id:row.id,state:row.state,revision:row.revision,
      createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),archivedAt:row.archived_at?.toISOString()??null});
    if(!parsed.success)throw new StoreError('Stored matter is unavailable',409);
    return parsed.data;
  }
  private async checkLinks(payload:MatterPayload,authority:MatterAuthority){
    const evidence=new Map((await authority.currentEvidence(payload.evidenceIds)).map(item=>[item.id,item]));
    for(const id of payload.evidenceIds){
      const item=evidence.get(id);
      if(!item)throw new StoreError('Matter evidence link is not currently readable',409);
      if(!matterScopeContains(payload.scope,item))throw new StoreError('Matter evidence link is outside the saved scope',409);
    }
    for(const id of payload.taskIds){
      const task=await authority.currentTask(id);
      if(!task)throw new StoreError('Matter task link is not currently readable',409);
      if(task.state==='stale')throw new StoreError('Matter task link is stale',409);
    }
  }

  async get(id:string):Promise<Matter>{return this.matter(await this.row(id));}

  /** Stable creation ordering: status edits do not move matters across pages. */
  async page(args:{state?:MatterState;limit?:number;cursor?:string}={}){
    const selected=z.object({state:matterStateSchema.optional(),limit:z.number().int().min(1).max(100).default(30),
      cursor:z.string().max(1000).optional()}).strict().parse(args);
    const where:string[]=[],values:(string|number)[]=[];
    if(selected.state!==undefined){where.push('state=$1');values.push(selected.state);}
    if(selected.cursor){
      let cursor:{at:string;id:string};
      try{cursor=z.object({at:timestamp,id:uuid}).strict().parse(JSON.parse(Buffer.from(selected.cursor,'base64url').toString()));}
      catch{throw new StoreError('Invalid matter cursor');}
      where.push(`(created_at,id)<($${values.length+1},$${values.length+2})`);values.push(cursor.at,cursor.id);
    }
    const rows=await this.store.db.all<MatterRow>(`SELECT * FROM assistant_matters ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY created_at DESC,id DESC LIMIT $${values.length+1}`,[...values,selected.limit+1]),items=rows.slice(0,selected.limit).map(row=>this.matter(row)),last=items.at(-1);
    return {items,nextCursor:rows.length>selected.limit&&last?Buffer.from(JSON.stringify({at:last.createdAt,id:last.id})).toString('base64url'):null};
  }

  /** Resolve links through current authority and the saved selection. Deleted
   * or revoked evidence disappears with its title; no stored body can leak. */
  async detail(id:string,authority:MatterAuthority):Promise<MatterDetail>{
    const matter=await this.get(id);
    const tasks=await asyncFlatMap(matter.taskIds,async id=>{
      const task=await authority.currentTask(id);
      return task?[{id:task.id,state:task.state,revision:task.revision,updatedAt:task.updatedAt}]:[];
    });
    const current=new Map((await authority.currentEvidence(matter.evidenceIds)).map(item=>[item.id,item]));
    const linkedEvidence=matter.evidenceIds.flatMap(id=>{
      const item=current.get(id);
      return item&&matterScopeContains(matter.scope,item)?[{...item,title:item.title.slice(0,300)}]:[];
    });
    return {matter,linkedTasks:tasks,linkedEvidence,
      coverage:{tasks:tasks.length===matter.taskIds.length?'complete':'partial',evidence:linkedEvidence.length===matter.evidenceIds.length?'complete':'partial'}};
  }

  /** A paused or archived matter admits no new automatic work. Existing tasks
   * keep their own lifecycle; this service never cancels or rewrites them. */
  async automaticWorkAllowed(id:string){return (await this.get(id)).state==='active';}
  async assertAutomaticWorkAllowed(id:string){
    const matter=await this.get(id);
    if(matter.state!=='active')throw new StoreError(`Matter is ${matter.state}; new automatic work is not admitted`,409);
    return matter;
  }

  /** One typed product command. Model text cannot write state directly. */
  async command(raw:unknown,authority:MatterAuthority):Promise<Matter>{
    const command=matterCommandSchema.parse(raw);
    if(command.type==='create')return await this.create(command,authority);
    if(command.type==='edit')return await this.edit(command,authority);
    return await this.transition(command,authority);
  }

  /** Attach a newly accepted task without deleting older links whose evidence
   * has since expired. Historical stale links remain metadata, not grants. */
  async attachTask(id:string,expectedRevision:number,taskId:string,authority:MatterAuthority):Promise<Matter>{
    uuid.parse(taskId);
    return await this.transaction(async ()=>{
      const row=await this.current(id,expectedRevision);
      if(row.state==='archived')throw new StoreError('Archived matters cannot be edited',409);
      const current=this.payload(row);
      if(current.taskIds.includes(taskId))return this.matter(row);
      const task=await authority.currentTask(taskId);
      if(!task||task.state==='stale')throw new StoreError('Matter task link is not currently readable',409);
      const payload=matterPayloadSchema.parse({...current,taskIds:[...current.taskIds,taskId]});
      const at=this.now(),nextRevision=row.revision+1;
      const changed=await this.store.db.run('UPDATE assistant_matters SET json=$1,revision=$2,updated_at=$3 WHERE id=$4 AND revision=$5',[this.encode(payload),nextRevision,at,id,row.revision]);
      if(!changed.changes)throw new StoreError('Matter changed; reload before continuing',409);
      return await this.finishWrite(id);
    });
  }

  private async create(command:Extract<MatterCommand,{type:'create'}>,authority:MatterAuthority):Promise<Matter>{
    const payload=matterPayloadSchema.parse({goal:command.goal,template:command.template??'project',scope:command.scope,
      taskIds:command.taskIds,evidenceIds:command.evidenceIds,correction:command.correction});
    const hash=sha256(JSON.stringify({type:'create',...payload}));
    return await this.transaction(async ()=>{
      const prior=await this.store.db.get('SELECT * FROM assistant_matters WHERE request_id=$1',[command.requestId]) as MatterRow|undefined;
      if(prior){if(prior.request_hash!==hash)throw new StoreError('Matter request ID was reused with different content',409);return this.matter(prior);}
      await this.checkLinks(payload,authority);
      const id=randomUUID(),at=this.now();
      await this.store.db.run('INSERT INTO assistant_matters(id,created_at,updated_at,archived_at,state,revision,request_id,request_hash,json) VALUES($1,$2,$3,NULL,$4,$5,$6,$7,$8)',[id,at,at,'active',1,command.requestId,hash,this.encode(payload)]);
      return await this.finishWrite(id);
    });
  }

  private async edit(command:Extract<MatterCommand,{type:'edit'}>,authority:MatterAuthority):Promise<Matter>{
    return await this.transaction(async ()=>{
      const row=await this.current(command.matterId,command.expectedRevision);
      if(row.state==='archived')throw new StoreError('Archived matters cannot be edited',409);
      const current=this.payload(row);
      const payload=matterPayloadSchema.parse({...current,
        ...(command.goal!==undefined?{goal:command.goal}:{}),
        ...(command.template!==undefined?{template:command.template}:{}),
        ...(command.scope!==undefined?{scope:command.scope}:{}),
        ...(command.taskIds!==undefined?{taskIds:command.taskIds}:{}),
        ...(command.evidenceIds!==undefined?{evidenceIds:command.evidenceIds}:{}),
        ...(command.correction!==undefined?{correction:command.correction}:{})});
      if(command.scope!==undefined||command.taskIds!==undefined||command.evidenceIds!==undefined)await this.checkLinks(payload,authority);
      // A typed edit must change an actual value, not merely repeat one. This
      // keeps no-op saves from consuming a revision and causing false conflicts.
      if(isDeepStrictEqual(payload,current))throw new StoreError('Matter edit did not change any field');
      await authority.assertLinkedEvidenceCurrent?.(payload);
      const at=this.now(),nextRevision=row.revision+1;
      const changed=await this.store.db.run('UPDATE assistant_matters SET json=$1,revision=$2,updated_at=$3 WHERE id=$4 AND revision=$5',[this.encode(payload),nextRevision,at,command.matterId,row.revision]);
      if(!changed.changes)throw new StoreError('Matter changed; reload before continuing',409);
      return await this.finishWrite(command.matterId);
    });
  }

  private async transition(command:Extract<MatterCommand,{type:'pause'|'resume'|'archive'}>,authority:MatterAuthority):Promise<Matter>{
    return await this.transaction(async ()=>{
      const row=await this.current(command.matterId,command.expectedRevision);
      if(row.state==='archived')throw new StoreError('Archived matters cannot change state',409);
      if(command.type==='pause'&&row.state!=='active')throw new StoreError('Only an active matter can be paused',409);
      if(command.type==='resume'&&row.state!=='paused')throw new StoreError('Only a paused matter can be resumed',409);
      const state:MatterState=command.type==='pause'?'paused':command.type==='resume'?'active':'archived';
      const current=this.payload(row),payload=matterPayloadSchema.parse({...current,
        ...(command.correction!==undefined?{correction:command.correction}:{})});
      await authority.assertLinkedEvidenceCurrent?.(payload);
      const at=this.now(),nextRevision=row.revision+1;
      const changed=await this.store.db.run('UPDATE assistant_matters SET json=$1,state=$2,revision=$3,updated_at=$4,archived_at=$5 WHERE id=$6 AND revision=$7',[this.encode(payload),state,nextRevision,at,state==='archived'?at:row.archived_at,command.matterId,row.revision]);
      if(!changed.changes)throw new StoreError('Matter changed; reload before continuing',409);
      return await this.finishWrite(command.matterId);
    });
  }
}
