import {createHash} from 'node:crypto';
import {z} from 'zod';
import {fileIndexSchema,fileEvidenceSchema,MAX_MEMORY_EVIDENCE_REFERENCES,memoryScopeRefsSchema,attributionContextSchema,imageViewSchema} from '@mote/shared';
import {memoryRecipeBindingSchema,memoryStrategyPinSchema,memoryIntegrationBindingSchema} from './memory-strategy-contract.js';

const timestamp=z.string().max(64).datetime({offset:true});
export const memoryEvidenceIdsSchema=z.array(z.string().uuid()).max(MAX_MEMORY_EVIDENCE_REFERENCES);
export const memoryEvidenceSchema=z.object({
  id:z.string().uuid(),deviceId:z.string().max(200).optional(),sourceId:z.string().max(128).optional(),externalId:z.string().max(1000).optional(),revision:z.string().max(200).optional(),
  capturedAt:timestamp,receivedAt:timestamp,recordedAt:timestamp.optional(),occurredAt:timestamp.optional(),inferredAt:timestamp.optional(),
  fileId:z.string().max(200).optional(),path:z.string().max(4000).optional(),uri:z.string().max(4000).optional(),
  timeBasis:z.enum(['recorded','occurred','unknown']).optional(),contentRole:z.enum(['authored','transcript','summary','reference','other']).optional(),
  offset:z.number().int().min(0).max(100000).optional(),length:z.number().int().min(0).max(100000).optional(),quote:z.string().optional(),
  originalAvailable:z.literal(false).optional(),
  image:imageViewSchema.optional(),
  fileEvidence:fileEvidenceSchema.optional(),fileIndex:fileIndexSchema.optional(),
  attributionContext:attributionContextSchema.optional(),
  contentHash:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const codingMemorySchema=z.object({
  kind:z.enum(['pitfall','decision','principle','preference']),scope:z.enum(['session','project','shared']),
  applicability:z.string().trim().min(1).max(2000),validation:z.enum(['observed','user_confirmed','tested','unverified']),
});
/** Shared host-owned contract for extraction and repair; semantic choice stays with the model. */
export const CODING_MEMORY_CONTRACT='Each candidate may select domain personal or coding by its meaning, regardless of source. Personal candidates omit coding. Coding candidates require a nested coding object: {kind:"pitfall"|"decision"|"principle"|"preference",scope:"session"|"project"|"shared",applicability:"evidenced context and limits",validation:"observed"|"user_confirmed"|"tested"|"unverified"}. Select one enum string for each enum field; explanations belong in uncertainty, not validation. applicability is inside coding, never a top-level field. A diary or other source without host-provided project identity can still support a coding memory: use session scope for limited/unresolved applicability, state the evidenced project name in prose, and never invent provider, session, repository or project keys. Project scope requires resolved host provenance; shared scope only permits principles/preferences with explicit transferability. scopeRefs are created by the host and must never be emitted by the model.';
export const memoryAdmissionSchema=z.object({
  layer:z.enum(['observation','memory']),
  reason:z.string().trim().min(1).max(1200),
  scope:z.string().trim().min(1).max(600),
  attribution:z.enum(['user','third_party','observed','inferred']),
});
export const memoryReviewReceiptSchema=z.object({
  strategy:memoryStrategyPinSchema.optional(),
  policy:z.enum(['bounded-exact-review@1','recipe-selected-review@1','direct-extraction@1']),decision:z.enum(['independent','reused','empty','not_required']),
  validation:z.literal('host-evidence@1').optional(),
  deletionSnapshot:z.string().regex(/^[a-f0-9]{64}$/).optional(),resultHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  draftRunId:z.string().max(200),reviewRunId:z.string().max(200).optional(),
  checkedAt:timestamp,contextTime:timestamp.optional(),inputHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),model:z.string().max(512).optional(),
}).strict().superRefine((value,context)=>{
  if(value.decision==='not_required'?(
    (value.policy==='recipe-selected-review@1'?!value.strategy:value.policy!=='direct-extraction@1'||value.strategy!==undefined)
    ||value.validation!=='host-evidence@1'||!value.resultHash||value.reviewRunId!==undefined
  ):value.policy!=='bounded-exact-review@1')context.addIssue({code:'custom',message:'Memory receipt must describe the selected review decision and host validation without inventing a reviewer run'});
});
export type MemoryReviewReceipt=z.infer<typeof memoryReviewReceiptSchema>;
export const memoryEventTimeSchema=z.object({
  start:timestamp,
  end:timestamp.optional(),
  precision:z.enum(['instant','day','month','year','range']).default('instant'),
  basis:z.enum(['occurred','recorded','inferred']).default('occurred'),
}).strict();
export type MemoryEventTime=z.infer<typeof memoryEventTimeSchema>;
export const memoryRelationSchema=z.object({kind:z.enum(['contradicts','supersedes']),memoryId:z.string().uuid(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),version:z.number().int().positive()}).strict();
export const memorySchema=z.object({
  strategy:memoryRecipeBindingSchema.optional(),
  integration:memoryIntegrationBindingSchema.optional(),
  version:z.number().int().positive(),relations:z.array(memoryRelationSchema).max(20).optional(),supersededBy:z.string().uuid().optional(),supersededAt:timestamp.optional(),
  correction:z.object({memoryId:z.string().uuid(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),noteId:z.string().uuid()}).strict().optional(),
  domain:z.enum(['personal','coding']),coding:codingMemorySchema.optional(),
  scopeRefs:memoryScopeRefsSchema.optional(),
  admission:memoryAdmissionSchema,contextPriority:z.literal('standing').optional(),reviewRunId:z.string().max(200).optional(),reviewReceipt:memoryReviewReceiptSchema.optional(),
  id:z.string().uuid(),tier:z.enum(['episode','consolidated']),kind:z.enum(['episodic','semantic','procedural']),relatedMemoryIds:z.array(z.string().uuid()).max(50).optional(),eventTime:memoryEventTimeSchema.optional(),validFrom:timestamp.optional(),validUntil:timestamp.optional(),title:z.string(),statement:z.string(),uncertainty:z.string(),
  evidenceIds:memoryEvidenceIdsSchema.min(1),evidence:z.array(memoryEvidenceSchema).max(100),
  createdAt:timestamp,updatedAt:timestamp.optional(),status:z.enum(['proposed','published','stale']),
  staleReason:z.enum(['evidence_changed','restored_archive','memory_deleted']).optional(),model:z.string().max(200),runId:z.string().max(200),
  skillVersion:z.string().max(200).optional(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type Memory=z.infer<typeof memorySchema>;
export type MemoryEvidence=z.infer<typeof memoryEvidenceSchema>;
export type EvidenceRange={id:string;offset:number;length:number};
/** Host validity and its update time can change without advancing a body revision. */
export function memoryBodyDigest(memory:Memory):string{return parsedMemoryBodyDigest(memorySchema.parse(memory));}
/** For canonical records just returned by MemoryStore.getMany. Field order
 * must come from memorySchema, never from the order of stored JSON keys. */
export function parsedMemoryBodyDigest(memory:Memory):string{const {status:_,staleReason:__,updatedAt:___,...body}=memory;return createHash('sha256').update(JSON.stringify(body)).digest('hex');}
