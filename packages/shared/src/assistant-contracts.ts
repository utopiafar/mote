import {z} from 'zod';
import {provenanceSchema,sourceIdSchema} from './sources.js';
import {sourceContextDeclarationSchema,type SourceContextDeclaration} from './material-context.js';
import type {MatterTemplate} from './workspace-template.js';
import {actionProposalTargetSchema,calendarDraftSchema,calendarEventSchema,messageSendDraftSchema,todoInputSchema,type ActionProposalTarget,type ActionStatus} from './actions.js';

/** Original capture IDs, including read-but-uncited evidence. Incomplete or
 * missing lineage requires conservative invalidation. This is not a grant. */
export const evidenceDependenciesSchema=z.object({
  version:z.literal(1),complete:z.boolean(),ids:z.array(z.string().uuid()),
}).strict();
export type EvidenceDependencies=z.infer<typeof evidenceDependenciesSchema>;

export const operationStepStateSchema=z.enum(['waiting','running','blocked','succeeded','failed','cancelled','superseded']);
export const operationStateSchema=z.enum([...operationStepStateSchema.options,'skipped','stale']);
export type OperationState=z.infer<typeof operationStateSchema>;
export type OperationCounts=Record<z.infer<typeof operationStepStateSchema>,number>;
export type OperationStateCounts={running:number;waiting:number;attention:number;completed:number};
export type OperationSummary={id:string;kind:string;title?:string;state:OperationState;total:number;notScheduled:number;optionalIssues?:number;waitingReason?:'awaiting_confirmation'|'processor_response_unknown';counts:OperationCounts;createdAt:number;updatedAt:number};
export type OperationPage={items:OperationSummary[];nextCursor:number|null;changeCursor:number;counts?:OperationStateCounts};
export type OperationStepView={id:string;kind:string;state:OperationState;attempts:number;availableAt:number;reason?:string;current:boolean;notScheduled:boolean;optional?:boolean;dependencies:string[];updatedAt:number};
export type OperationDetail={operation:OperationSummary;steps:OperationStepView[];nextCursor:number|null};
export type OperationChanges={ids:string[];cursor:number;reset:boolean;hasMore:boolean};

/** The discriminator distinguishes all sources from an explicit source or
 * evidence selection. Specified filters intersect: either empty array means no
 * originals. Neither a scope nor an anchor is an authorization. */
const queryScopeFilters={
  after:z.string().datetime({offset:true}).optional(),
  before:z.string().datetime({offset:true}).optional(),
  deviceId:sourceIdSchema.optional(),
  timeZone:z.string().min(1).max(100).refine(value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}},{message:'Unknown time zone'}).optional(),
  evidenceIds:z.array(z.string().uuid()).optional(),
};
export const queryScopeSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('all'),...queryScopeFilters}).strict(),
  z.object({kind:z.literal('selection'),sourceIds:z.array(sourceIdSchema).optional(),...queryScopeFilters}).strict(),
]).refine(value=>value.kind==='all'||value.sourceIds!==undefined||value.evidenceIds!==undefined,{message:'Selection requires sourceIds or evidenceIds'})
  .refine(value=>!value.after||!value.before||Date.parse(value.after)<Date.parse(value.before),{message:'Invalid time range'});
export type QueryScope=z.infer<typeof queryScopeSchema>;

/** Product work is a read-only projection of host receipts, never inferred from log text. */
export const workStateSchema=z.enum(['waiting','running','needs_input','completed','failed','cancelled','stale','excluded','superseded']);
export type WorkState=z.infer<typeof workStateSchema>;
export type WorkStage='preparing'|'planning'|'searching'|'checking'|'organizing'|'saving'|'finished';
export type WorkProgress=
 | {mode:'determinate';unit:'records'|'steps';total:number;completed:number;failed:number;needsInput:number;excluded:number}
 | {mode:'semantic';stage:WorkStage;returnedItems?:number;completedBranches?:number;totalBranches?:number;summary?:string};
export type WorkBranch={id:string;title:string;state:WorkState;progress?:WorkProgress;artifactIds:string[];operationId?:string;runId?:string};
export type WorkArtifact={id:string;kind:'answer'|'memory'|'import'|'insight'|'result';title:string;summary?:string;ref?:string;href?:string;count?:number};
export type WorkEvent={id:string;type:'work.started'|'plan.updated'|'branch.started'|'branch.completed'|'branch.replanned'|'artifact.created'|'work.needs_input'|'work.completed'|'work.failed'|'work.cancelled';at:string;branchId?:string;summary?:string;count?:number};
export type WorkActivityCounts={running:number;waiting:number;attention:number;completed:number};
export type WorkActivity={id:string;kind:string;goal:string;state:WorkState;waitingReason?:string;createdAt:string;updatedAt:string;progress:WorkProgress;branches:WorkBranch[];branchCounts?:{total:number;running:number;completed:number};branchesNextCursor?:number|null;artifacts:WorkArtifact[];evidence:{count:number;refs:string[];runId?:string};events:WorkEvent[];destination:string;technical:{operationIds:string[];runId?:string}};
export type WorkActivityPage={items:WorkActivity[];nextCursor:number|null;counts?:WorkActivityCounts;relation?:{coverage:'partial';materialId?:string;sourceId?:string}};
/** Tool receipts count returned items, not distinct evidence actually read. */
export type WorkQueryEvent={stage:'starting'|'model'|'tool'|'validating';at:string;tool?:string;message?:string;count?:number;phase?:'started'|'completed';step?:number};
export function queryWorkProgress(events:readonly WorkQueryEvent[],completed=false):WorkProgress {
 const last=events.at(-1),reads=events.filter(event=>event.stage==='tool'&&event.phase==='completed'&&Number.isSafeInteger(event.count)&&event.count!>=0);
 const stage:WorkStage=completed?'finished':!last||last.stage==='starting'?'preparing':last.stage==='validating'?'checking':last.stage==='tool'?'searching':'organizing';
 return {mode:'semantic',stage,...(reads.length?{returnedItems:reads.reduce((sum,event)=>sum+event.count!,0)}:{}),...(last?.message?{summary:last.message}:{})};
}

export const ownerQuestionProviderRefSchema=z.object({id:z.string().min(1).max(128),version:z.string().min(1).max(128)}).strict();
export const ownerQuestionChoiceSchema=z.object({id:z.string().min(1).max(128),label:z.string().min(1).max(500),answer:z.string().min(1).max(6000)}).strict();
export const ownerQuestionChoicesSchema=z.array(ownerQuestionChoiceSchema).max(8).refine(choices=>new Set(choices.map(choice=>choice.id)).size===choices.length,'Choice IDs must be unique');
export const ownerQuestionEvidenceSchema=z.object({id:z.string().min(1).max(256),quote:z.string().min(1).max(2000),offset:z.number().int().nonnegative().optional(),ref:z.string().min(1).max(512).optional()}).strict();
export const ownerQuestionResolutionSchema=z.enum(['answered','ignored','auto_resolved_by_identity','superseded']);
export type OwnerQuestionResolution=z.infer<typeof ownerQuestionResolutionSchema>;
export const ownerQuestionStateSchema=z.enum(['open','deferred','answered','closed','ignored','auto_resolved_by_identity','superseded']);
export const ownerQuestionSchema=z.object({
 id:z.string().uuid(),provider:ownerQuestionProviderRefSchema,operationId:z.string().min(1).max(512),workId:z.string().min(1).max(512),
 materialId:z.string().min(1).max(256).optional(),materialRef:z.string().min(1).max(512).optional(),title:z.string().max(500),prompt:z.string().max(6000),reason:z.string().max(2000).optional(),
 evidence:z.array(ownerQuestionEvidenceSchema).max(20),choices:ownerQuestionChoicesSchema,state:ownerQuestionStateSchema,revision:z.number().int().positive(),createdAt:z.string().datetime({offset:true}),updatedAt:z.string().datetime({offset:true}),
 messages:z.array(z.object({role:z.enum(['assistant','user']),text:z.string().max(6000),createdAt:z.string().datetime({offset:true})}).strict()),continuationId:z.string().min(1).max(512).optional(),outcome:z.string().max(6000).optional(),
}).strict();
export type OwnerQuestion=z.infer<typeof ownerQuestionSchema>;
export type OwnerQuestionChoice=z.infer<typeof ownerQuestionChoiceSchema>;
export type OwnerQuestionEvidence=z.infer<typeof ownerQuestionEvidenceSchema>;
export type OwnerQuestionProviderRef=z.infer<typeof ownerQuestionProviderRefSchema>;
export const ownerQuestionReplySchema=z.object({requestId:z.string().uuid(),expectedRevision:z.number().int().positive(),action:z.enum(['answer','unknown','defer']),answer:z.string().min(1).max(6000).refine(answer=>answer.trim().length>0,'Answer cannot be blank').optional(),choiceId:z.string().min(1).max(128).optional()}).strict().superRefine((reply,ctx)=>{
 if(reply.action==='answer'&&Number(reply.answer!==undefined)+Number(reply.choiceId!==undefined)!==1)ctx.addIssue({code:z.ZodIssueCode.custom,message:'An answer requires either text or one authored choice'});
 if(reply.action!=='answer'&&(reply.answer!==undefined||reply.choiceId!==undefined))ctx.addIssue({code:z.ZodIssueCode.custom,message:'This action does not accept answer text or a choice'});
});
export type OwnerQuestionReply=z.infer<typeof ownerQuestionReplySchema>;
export type OwnerQuestionPage={items:OwnerQuestion[];nextCursor:string|null};

/** Browser projections of the existing assistant domain objects. These names
 * and fields mirror the domain services; they confer no evidence permission. */
export type MatterState='active'|'paused'|'archived';
export type Matter={id:string;goal:string;template:MatterTemplate;scope:QueryScope;state:MatterState;revision:number;taskIds:string[];evidenceIds:string[];
 correction:string|null;createdAt:string;updatedAt:string;archivedAt:string|null};
export type MatterEvidenceView={id:string;title:string;sourceId?:string;deviceId?:string;at:string};
export type MatterTaskView={id:string;state:OperationState;revision:number;updatedAt:string};
export type MatterDetail={matter:Matter;linkedTasks:MatterTaskView[];linkedEvidence:MatterEvidenceView[];coverage:{tasks:'complete'|'partial';evidence:'complete'|'partial'}};
export type RoutineTrigger={kind:'daily';localTime:string}|{kind:'weekly';weekday:number;localTime:string}|{kind:'before-event';leadMinutes:number};
export type RoutineSchedule={revision:number;timeZone:string;trigger:RoutineTrigger};
export type Routine={delivery?:'reminder';eventTitle?:string;id:string;revision:number;enabled:boolean;nextDue:string|null;goal:string;scope:QueryScope;schedule:RoutineSchedule;
 matterId:string|null;event:{sourceId:string;externalId:string}|null};
export type CommitmentStatus='pending_confirmation'|'confirmed'|'completed'|'cancelled';
export type CommitmentChanges={title?:string;status?:CommitmentStatus;deadline?:{text:string;at:string|null}|null;
 matterId?:string|null;personMemoryId?:string|null;todoId?:string|null};
export type CommitmentEvent={commitmentId:string;eventId:string;occurredAt:string|null;summary:string;
 evidence:{id:string;offset:number;quote:string;ref?:string}[];evidenceDependencies:EvidenceDependencies;sourceContextDependencies?:SourceContextDeclaration[];
 changes:CommitmentChanges;origin:'proposal'|'owner';kind?:'commitment'|'progress'|'status'|'reminder';targetEventId?:string;createdAt:string};
export type CommitmentDirection='theirs'|'mine';
export type Commitment={id:string;revision:number;title:string;status:CommitmentStatus;deadline?:{text:string;at:string|null}|null;
 dueState:'none'|'unknown'|'closed'|'overdue'|'upcoming';matterId:string|null;personMemoryId:string|null;todoId:string|null;direction?:CommitmentDirection;
 timeline:CommitmentEvent[];evidenceDependencies:EvidenceDependencies;sourceContextDependencies?:SourceContextDeclaration[];createdAt:string;updatedAt:string};

const uuid=z.string().uuid();
const revision=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ownerText=z.string().min(1).max(8000).refine(value=>value.trim().length>0,{message:'Input cannot be blank'});

export const codingNextStepSchema=z.object({kind:z.enum(['prepare','decision']),
  whyNow:z.string().trim().min(1).max(1000),goal:z.string().trim().min(1).max(1000)}).strict();
export type CodingNextStep=z.infer<typeof codingNextStepSchema>;
export type AssistantEvidenceOrigin={id:string;offset?:number;sourceId?:string;
  provider?:string;speaker?:'user'|'owner'|'agent';recordedAt?:string;appName?:string};

/** Identifies one original source revision; neither this pin nor its capture
 * ID confers access. Artifact refs and workRecords are never originals. */
export const sourceEvidenceRevisionSchema=provenanceSchema.pick({sourceId:true,externalId:true,revision:true}).extend({
  externalId:z.string().min(1).max(1000),revision:z.string().min(1).max(200),captureId:uuid,
  layer:provenanceSchema.shape.layer.exclude(['derived']),
}).strict();
export type SourceEvidenceRevision=z.infer<typeof sourceEvidenceRevisionSchema>;

/** The key is stable across retries. The host must return the original result
 * for the same key and input, and reject the same key with different input. */
const conversationMessageFields={
  conversationId:uuid,clientRequestId:uuid,question:ownerText,scope:queryScopeSchema,
  supplementTaskId:uuid.optional(),
  attachmentIds:z.array(uuid).max(4).optional(),
  anchorEvidenceIds:z.array(uuid).min(1).max(30).optional(),
  anchorMaterialRef:z.string().regex(/^material:mat_[a-f0-9]{64}@[a-f0-9]{64}$/).optional(),
  /** The same one-turn model intent accepted by the legacy query contract. */
  modelProfileId:z.union([z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/),z.literal('env:deployment')]).optional(),
  modelOverride:z.string().trim().min(1).max(512).refine(value=>!/[\u0000-\u001f\u007f]/.test(value)).optional(),
};
const singleAnchor=(value:{anchorEvidenceIds?:string[];anchorMaterialRef?:string})=>!(value.anchorEvidenceIds&&value.anchorMaterialRef);
export const conversationMessageInputSchema=z.object(conversationMessageFields).strict().refine(singleAnchor,{message:'Choose one anchor'})
  .refine(value=>!value.supplementTaskId||!(value.attachmentIds?.length||value.anchorEvidenceIds||value.anchorMaterialRef||value.modelProfileId||value.modelOverride),{message:'Task supplements use the original task scope and model'});
export type ConversationMessageInput=z.infer<typeof conversationMessageInputSchema>;
export const moteConversationSourceId='mote.conversations';
export const conversationMessageStateSchema=z.enum(['accepted','queued','running','completed','failed','cancelled']);
export const conversationSteeringSchema=z.object({targetMessageId:uuid,targetRunId:z.string().min(1).max(200),state:z.enum(['pending','accepted','continuation','unknown','cancelled'])}).strict();
export const conversationTaskSteeringSchema=z.object({targetTaskId:uuid,targetOperationId:z.string().min(1).max(512),targetRevision:revision,scope:queryScopeSchema,origin:z.object({conversationId:uuid,turnId:uuid}).strict().optional(),state:conversationSteeringSchema.shape.state}).strict();
/** Result bodies and recovery are outside this admission contract. */
export const conversationMessageSchema=z.object({
  ...conversationMessageFields,id:uuid,seq:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  revision,status:conversationMessageStateSchema,createdAt:z.string().datetime({offset:true}),runId:z.string().min(1).max(200).optional(),
  evidenceDeleted:z.boolean().optional(),evidenceStale:z.boolean().optional(),evidenceUnavailable:z.boolean().optional(),
  historyEvidenceDependencies:evidenceDependenciesSchema.optional(),
  steering:conversationSteeringSchema.optional(),amendedBy:z.array(uuid).optional(),supersededBy:z.array(uuid).optional(),
  taskSteering:conversationTaskSteeringSchema.optional(),
}).strict().refine(singleAnchor,{message:'Choose one anchor'});
export type ConversationMessage=z.infer<typeof conversationMessageSchema>;

/** The owner explicitly starts work; model-generated text is not a command.
 * Same requestId + same input is one request; different input is a conflict. */
const assistantTaskFields={requestId:uuid,goal:ownerText,scope:queryScopeSchema};
export const assistantTaskInputSchema=z.object(assistantTaskFields).strict();
export type AssistantTaskInput=z.infer<typeof assistantTaskInputSchema>;
export const assistantTaskRecordSchema=z.object({
  id:uuid,...assistantTaskFields,revision,state:workStateSchema,
  evidenceDependencies:evidenceDependenciesSchema,
  sourceEvidenceRevisions:z.array(sourceEvidenceRevisionSchema).optional(),
  sourceContextDependencies:z.array(sourceContextDeclarationSchema).optional(),
}).strict();
export type AssistantTaskRecord=z.infer<typeof assistantTaskRecordSchema>;
export type ConversationTaskStatus={
  task:Pick<AssistantTaskRecord,'id'|'state'|'revision'> & Partial<Pick<AssistantTaskRecord,'goal'|'scope'>>;
  turnId?:string;workId?:string;error?:string;resultAvailable:boolean;
};

/** A model may propose a goal, never an identity, scope, permission or effect.
 * The host binds the remaining fields after validating the current answer. */
export const currentCalendarProposalSchema=z.object({goal:ownerText,input:z.literal('current-action'),action:z.object({kind:z.enum(['calendar.create','calendar.update','calendar.cancel']),event:calendarEventSchema,targetId:uuid}).strict()}).strict();
export type CurrentCalendarProposal=z.infer<typeof currentCalendarProposalSchema>;
export const currentArchiveTaskProposalSchema=z.object({
  goal:ownerText,input:z.literal('current-archive-task'),
  archiveScope:z.object({
    sourceIds:z.array(sourceIdSchema).min(1).max(24).nullable(),
    after:z.string().datetime({offset:true}).nullable(),
    before:z.string().datetime({offset:true}).nullable(),
  }).strict(),
}).strict();
export type CurrentArchiveTaskProposal=z.infer<typeof currentArchiveTaskProposalSchema>;
export const assistantDraftProposalSchema=z.union([z.object({goal:ownerText,input:z.literal('current-instruction').optional()}).strict(),currentArchiveTaskProposalSchema,currentCalendarProposalSchema]);
export type AssistantDraftProposal=z.infer<typeof assistantDraftProposalSchema>;
/** A Host-issued link to the existing Action receipt, never an authorization. */
export type CurrentActionReference={id:string;kind:CurrentCalendarProposal['action']['kind']};

/** Commands the host can offer for a validated draft. The model never chooses
 * these; they are computed from the handlers installed by the product host. */
export const assistantDraftCapabilitySchema=z.enum(['assistant.task.start','assistant.task.preview']);
export type AssistantDraftCapability=z.infer<typeof assistantDraftCapabilitySchema>;

/** One host-validated draft attached to a completed answer. `requestId` is
 * stable for retries; `revision` changes only for an explicit owner edit. */
export const assistantDraftSchema=z.object({
  requestId:uuid,revision,goal:ownerText,scope:queryScopeSchema,input:z.enum(['current-instruction','current-archive-task']).optional(),
  capabilities:z.array(assistantDraftCapabilitySchema).min(1).refine(values=>new Set(values).size===values.length,{message:'Draft capabilities must be unique'}),
}).strict();
export type AssistantDraft=z.infer<typeof assistantDraftSchema>;

/** An owner command for a stored answer draft. The command carries the same
 * requestId/goal/scope core as the task input, plus the exact stored answer and
 * the draft version the owner acted on. The host compares both with the stored
 * draft before dispatching to a domain handler. */
export const assistantDraftCommandSchema=assistantTaskInputSchema.extend({
  conversationId:uuid,turnId:uuid,expectedRevision:revision,
  capability:assistantDraftCapabilitySchema,
}).strict();
export type AssistantDraftCommand=z.infer<typeof assistantDraftCommandSchema>;

/** Proposed content only. Models cannot choose an execution target, grant,
 * identity or success state. The owner command creates an existing domain object. */
const actionProof=z.array(z.object({id:uuid,quote:z.string().min(1).max(2000)}).strict()).min(1).max(20);
export const assistantActionDraftSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('todo.create'),todo:todoInputSchema.omit({id:true,evidenceIds:true}),evidence:actionProof}).strict(),
  z.object({kind:z.literal('calendar.create'),event:calendarDraftSchema,uncertainty:z.string().max(2000),evidence:actionProof}).strict(),
  z.object({kind:z.literal('message.send'),message:messageSendDraftSchema,evidence:actionProof}).strict(),
]);
export type AssistantActionDraft=z.infer<typeof assistantActionDraftSchema>;
export const assistantTaskOutputSchema=z.object({answer:z.string().trim().min(1).max(100000),actions:z.array(assistantActionDraftSchema).max(8)}).strict();
export const assistantActionCommandSchema=z.object({taskId:uuid,expectedRevision:revision,index:z.number().int().min(0).max(7),scope:queryScopeSchema,target:actionProposalTargetSchema.optional()}).strict();
export type AssistantActionCommand=z.infer<typeof assistantActionCommandSchema>;
export type AssistantActionResults={taskId:string;revision:number;matterId:string|null;drafts:{index:number;draft:AssistantActionDraft;
  targets:{name:string;target:ActionProposalTarget}[];
  linked?:{id:string;kind:AssistantActionDraft['kind'];status:ActionStatus|'open'|'completed'|'cancelled';operationId?:string;externalId?:string;error?:string};
}[]};
