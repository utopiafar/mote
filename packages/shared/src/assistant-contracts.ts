import {z} from 'zod';
import {workStateSchema} from './activity.js';
import {evidenceDependenciesSchema} from './evidence-dependencies.js';
import {queryScopeSchema} from './query-scope.js';
import {provenanceSchema,sourceIdSchema} from './sources.js';
import {sourceContextDeclarationSchema} from './material-context.js';
import {actionProposalTargetSchema,calendarDraftSchema,calendarEventSchema,messageSendDraftSchema,todoInputSchema,type ActionProposalTarget,type ActionStatus} from './actions.js';

const uuid=z.string().uuid();
const revision=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ownerText=z.string().min(1).max(8000).refine(value=>value.trim().length>0,{message:'Input cannot be blank'});

export const codingNextStepSchema=z.object({kind:z.enum(['prepare','decision']),
  whyNow:z.string().trim().min(1).max(1000),goal:z.string().trim().min(1).max(1000)}).strict();
export type CodingNextStep=z.infer<typeof codingNextStepSchema>;
export type AssistantEvidenceOrigin={id:string;offset?:number;sourceId?:string;
  provider?:'codex'|'claude'|'kimi'|'opencode';speaker?:'user'|'owner'|'agent';recordedAt?:string;appName?:string};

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
  turnId:string;workId?:string;error?:string;resultAvailable:boolean;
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
