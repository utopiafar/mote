import {ownerRelationSchema,sourceDescriptionDeclarationSchema,sourceOwnerAccountSchema,type OwnerRelation} from './material-context.js';
import type {SourceCapabilities} from './source-capabilities.js';
import {z} from 'zod';
import {sourceItemKinds} from './source-kinds.js';
export {sourceItemKinds};
import {sourceMetadataSchema} from './metadata.js';
import {boundedJsonRecordSchema} from './event-time.js';
import {isBrowserEvidenceUrl,sourceProviderMetadataSchema} from './browser-evidence.js';
export {browserEvidenceSchema,isBrowserEvidenceUrl,type BrowserEvidence,type SourceProviderMetadata} from './browser-evidence.js';
export {
  boundedJsonRecordSchema,
  effectiveContentTimeMs,
  eventTimeBases,
  eventTimePrecisions,
  isHistoricalContentBackfill,
  MODIFIED_AT_EARLIER_THRESHOLD_MS,
  parseCallRecordingFilename,
  resolveCaptureEventTime,
  resolveLocalTimestampToIso,
  sourceContentTime,
  type CallRecordingMetadata,
  type ContentTimeFallbackInput,
  type EventTimeBasis,
  type EventTimePrecision,
  type EventTimeRecordInput,
  type ResolvedEventTime,
} from './event-time.js';

/** Positions are UTF-16 text offsets in the central parser's versioned output.
 * length/coverage describe that processed output extent and completeness, not
 * text carried by a SourceItem DTO, and they grant no original read access. */
export const fileIndexSchema=z.object({
 version:z.literal(1),fileId:z.string().min(1).max(200),contentVersion:z.string().regex(/^[a-f0-9]{64}$/),
 mode:z.enum(['catalog','index','archive']),coverage:z.enum(['none','full','lightweight','excerpt']),
 warnings:z.array(z.string().max(1000)).max(30).optional(),
 parser:z.string().min(1).max(100),status:z.enum(['ready','pending','unsupported','blocked']),
 totalCharacters:z.number().int().min(0).max(10000000),offset:z.number().int().min(0).max(10000000).default(0),
 maxIndexCharacters:z.number().int().min(1).max(100000).optional(),
 length:z.number().int().min(0).max(100000),allowRead:z.boolean().default(false),
}).strict();
export type FileIndex=z.infer<typeof fileIndexSchema>;

/** Every client and source shares one platform vocabulary. `other` stays a
 * server connection admission label, never a capture platform. */
export const platformSchema=z.enum(['macos','windows','linux','android','ios','import']);
const timestamp=z.string().max(64).datetime({offset:true});
// Authored/document time is independent of the time a connector observed a revision.
// Preserve provider metadata as bounded JSON evidence; it is never interpreted as instructions.
const originalMetadataSchema=boundedJsonRecordSchema;
const providerSlugSchema=z.string().min(1).max(64).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);
const codingNativeId=z.string().min(1).max(200);
export const codingEvidenceSchema=z.object({
  version:z.literal(1),provider:providerSlugSchema,sessionId:z.string().min(1).max(500),
  projectIdentity:z.enum(['workspace','session','unknown']).optional(),
  projectKey:z.string().min(1).max(200),cwd:z.string().max(4000).optional(),
  projectName:z.string().max(400).optional(),repositoryKey:z.string().regex(/^[a-f0-9]{64}$/).optional(),branch:z.string().max(500).optional(),
  eventId:z.string().min(1).max(200),role:z.enum(['user','assistant','tool_call','tool_result','assistant_delta','tool_call_delta','transcript']),
  /** Provider protocol metadata, not a semantic classification of the message. */
  channel:z.string().min(1).max(64).optional(),
  /** Native session journal position (JSONL byte offset or database seq), then the event within that entry. */
  order:z.object({entry:z.number().int().nonnegative().safe(),event:z.number().int().nonnegative().safe()}).strict().optional(),
  attribution:z.enum(['human','agent','host','unknown']).optional(),
  callId:z.string().max(500).optional(),parentSessionId:z.string().max(500).optional(),
  childSession:z.literal(true).optional(),parentBeforeEntry:z.number().int().nonnegative().safe().optional(),
  turnId:codingNativeId.optional(),
  launch:z.object({childSessionId:z.string().uuid(),turnId:z.string().uuid()}).strict().optional(),
  part:z.number().int().min(0),parts:z.number().int().min(1),
  providerMeta:originalMetadataSchema.optional(),
}).strict()
  .refine(value=>value.parentBeforeEntry===undefined||Boolean(value.parentSessionId))
  .refine(value=>!value.launch||(value.role==='tool_result'&&value.part===0&&value.parts===1&&value.launch.childSessionId!==value.sessionId));
export type CodingEvidence=z.infer<typeof codingEvidenceSchema>;
export const codingMessageSpanSchema=z.object({
  start:z.number().int().nonnegative(),end:z.number().int().positive(),eventId:codingNativeId,
  speaker:z.enum(['user','agent']),turnId:codingNativeId.optional(),entry:z.number().int().nonnegative().safe().optional(),
  recordedAt:timestamp.optional(),
}).strict().refine(span=>span.start<span.end);
export type CodingMessageSpan=z.infer<typeof codingMessageSpanSchema>;
/** Model-visible Coding evidence is a protocol-selected dialogue, never a raw
 * transcript. These bounds apply before indexing or any model invocation. */
export const CODING_DIALOGUE_SCHEMA_VERSION=7;
/** The central conversation projection admits verified human/agent text roles only.
 * Provider-specific host envelope stripping stays in each collector driver. */
export function codingConversationEvidence(coding:CodingEvidence,_text?:string):boolean {
  return coding.role==='user'&&coding.attribution==='human'||
    coding.role==='assistant'&&coding.attribution==='agent'&&['final','commentary','partial_answer'].includes(coding.channel??'');
}
/** Provider activity evidence is a bounded observation, never proof of attention,
 * reading duration, endorsement, or of the revision a human saw. */
export const documentActivitySchema=z.object({
  version:z.literal(1),provider:providerSlugSchema,documentId:z.string().min(1).max(500),
  actor:z.object({accountId:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  action:z.enum(['created','edited','opened']),
  evidenceBasis:z.enum(['provider-metadata','search-predicate']),
  time:z.object({precision:z.enum(['exact','hour','day','range','unknown']),start:timestamp.optional(),end:timestamp.optional()}).strict().superRefine((value,ctx)=>{
    if(value.precision==='unknown'&&(value.start||value.end)||value.precision!=='unknown'&&!value.start||value.end&&!value.start||value.start&&value.end&&Date.parse(value.end)<Date.parse(value.start))ctx.addIssue({code:'custom',message:'Invalid document activity time bounds'});
    if(['hour','day','range'].includes(value.precision)&&!value.end)ctx.addIssue({code:'custom',message:'Aggregated document activity requires an end bound'});
    if(value.precision==='exact'&&value.end&&value.start!==value.end)ctx.addIssue({code:'custom',message:'Exact document activity cannot span a range'});
  }),
  observedAt:timestamp,
  /** Set only when the provider verifies the revision connected to this activity. */
  exactRevision:z.string().min(1).max(200).optional(),
  limitations:z.array(z.literal('provider-open-may-include-connector-access')).max(1).optional(),
}).strict().superRefine((value,ctx)=>{
  if(value.evidenceBasis==='search-predicate'&&value.exactRevision)ctx.addIssue({code:'custom',message:'A search predicate cannot verify an activity revision'});
});
export type DocumentActivity=z.infer<typeof documentActivitySchema>;
export const documentSchema=z.object({
  fileIndex:fileIndexSchema.optional(),
  /** Provider body traversal coverage; an unknown full length is not a file index. */
  bodyCoverage:z.object({state:z.enum(['partial','complete']),reason:z.enum(['pagination_pending','unsupported_content','source_changed']).optional()}).strict().superRefine((value,ctx)=>{
    if(value.state==='partial'&&!value.reason||value.state==='complete'&&value.reason)ctx.addIssue({code:'custom',message:'Body coverage requires a reason only while partial'});
  }).optional(),
  coding:codingEvidenceSchema.optional(),
  /** Host-organized message coordinates within a Coding transcript block. */
  codingMessages:z.array(codingMessageSpanSchema).max(256).optional(),
  activity:documentActivitySchema.optional(),
  fileId:z.string().min(1).max(200).optional(),path:z.string().max(4000).optional(),
  recordedAt:timestamp.describe('Explicit original authored/recording date; never the import or observation time. Omit when unknown.').optional(),occurredAt:timestamp.describe('Explicit time of the described event; omit when unknown.').optional(),
  inferredAt:timestamp.describe('Explicitly inferred event/document date (e.g. from filename); never presented as original source metadata.').optional(),
  inferredPrecision:z.enum(['instant','day','month','year']).optional(),
  inferredBasis:z.string().min(1).max(200).optional(),
  timeBasis:z.enum(['recorded','occurred','unknown']).optional(),
  contentRole:z.enum(['authored','transcript','summary','reference','other']).optional(),
  /** A host-verified attachment relationship. This declaration alone never grants access. */
  attachmentOf:z.object({captureId:z.string().uuid(),fileId:z.string().uuid()}).strict().optional(),
  attachments:z.array(z.object({id:z.string().min(1).max(200).optional(),name:z.string().max(1000).optional(),path:z.string().max(4000).optional(),uri:z.string().max(4000).optional(),mimeType:z.string().max(200).optional()}).strict()).max(100).optional(),
  originalMetadata:originalMetadataSchema.optional(),
  providerMeta:originalMetadataSchema.optional(),
}).strict();
export type SourceDocument=z.infer<typeof documentSchema>;
export const sourceIdSchema=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
/** Open lowercase source kind slug (supports all built-in and dotted plugin namespaces
 * without hardcoding vendor literals in `@mote/shared`). */
export const sourceKindSchema=z.string().min(2).max(128).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);
export const sourceConnectionSchema=z.object({
  id:sourceIdSchema,name:z.string().trim().min(1).max(200),
  kind:sourceKindSchema,
  deviceId:sourceIdSchema,platform:platformSchema,
  ownerRelation:ownerRelationSchema.optional(),ownerRelationVersion:z.number().int().positive().optional(),
  /** Host-managed verified connector account identity. Public registrations and collectors cannot set this. */
  ownerAccount:sourceOwnerAccountSchema.optional(),
  /** Owner API only. Source manifests and collectors cannot set this identity. */
  sourceContext:sourceDescriptionDeclarationSchema.omit({sourceId:true}).optional(),
  /** Read-only host generation for the effective synchronization range. */
  syncScopeVersion:z.number().int().nonnegative().safe().optional(),
  /** Read-only pause generation. A resumed source retains the history range
   * but may not complete a request admitted before its last pause. */
  syncAccessVersion:z.number().int().nonnegative().safe().optional(),
  /** Read-only owner history-policy generation. Authorization-only resets
   * change syncScopeVersion while preserving this approved range identity. */
  syncPolicyVersion:z.number().int().nonnegative().safe().optional(),
  initialSync:z.enum(['all','new_only']).optional(),retention:z.enum(['snapshot','reference','archive']).default('archive'),enabled:z.boolean().default(true),
}).strict();
/** Coverage is independent of whether a connector is running. Processed/remaining count
 * source entries in this scan window, not attempts or document characters.
 * Failed counts unresolved read failures; a failed page is one failure, never
 * a guessed number of source entries.
 * Bounds include their endpoints so providers may safely replay boundary entries;
 * they describe actual query/observation bounds, never a provider history snapshot.
 * Missing coverage means unknown. Unknown remaining work must stay null. */
export const sourceCoverageSchema=z.object({
  state:z.enum(['partial','complete']),
  window:z.object({from:timestamp.optional(),to:timestamp}).strict().refine(value=>!value.from||Date.parse(value.from)<=Date.parse(value.to),{message:'Invalid source coverage window'}),
  processed:z.number().int().nonnegative().safe(),remaining:z.number().int().nonnegative().safe().nullable(),failed:z.number().int().nonnegative().safe(),
  limitations:z.array(z.enum(['pagination_pending','content_partial'])).max(2),updatedAt:timestamp,
}).strict().superRefine((value,ctx)=>{
  if(new Set(value.limitations).size!==value.limitations.length)ctx.addIssue({code:'custom',message:'Duplicate source coverage limitation'});
  if(value.state==='complete'&&(value.remaining!==0||value.failed!==0||value.limitations.length!==0))ctx.addIssue({code:'custom',message:'Complete source coverage requires no remaining, failed or partial work'});
});
export type SourceCoverage=z.infer<typeof sourceCoverageSchema>;
export const sourceStatusSchema=z.object({state:z.enum(['idle','syncing','error','permission_required']),code:z.string().max(2000).optional(),lastSyncAt:timestamp.optional(),coverage:sourceCoverageSchema.optional()}).strict();
export type SourceStatus=z.infer<typeof sourceStatusSchema>;
export type SourceConnection=z.infer<typeof sourceConnectionSchema>&{capabilities?:SourceCapabilities;createdAt:string;updatedAt:string;status?:SourceStatus};
export const calendarSchema=z.object({start:timestamp,end:timestamp,allDay:z.boolean(),timeZone:z.string().max(100).optional(),status:z.enum(['confirmed','tentative','cancelled']).default('confirmed')}).strict().refine(v=>Date.parse(v.end)>=Date.parse(v.start),{message:'Calendar end must not precede start'});
export const sourceItemSchema=z.object({
  externalId:z.string().min(1).max(1000),revision:z.string().min(1).max(200),observedAt:timestamp.describe('Actual source observation time. For document imports without an explicit source observation timestamp, copy the request importedAt exactly. Never substitute recordedAt, createdAt, modifiedAt, or an event date.'),modifiedAt:timestamp.optional(),
  title:z.string().default(''),text:z.string().default(''),
  uri:z.string().max(4000).optional(),kind:z.enum(sourceItemKinds),
  layer:z.enum(['snapshot','reference','original','derived']),mimeType:z.string().max(200).optional(),calendar:calendarSchema.optional(),
  deleted:z.boolean().default(false),
  metadata:sourceMetadataSchema.optional(),
  document:documentSchema.optional(),
  providerMeta:sourceProviderMetadataSchema.optional(),
}).strict().superRefine((v,ctx)=>{
  const browser=v.providerMeta?.browser;
  if(browser){
    const message=browser.kind==='message';
    if(v.kind!==(message?'message':'event')||v.layer!=='snapshot'||v.deleted||!v.text.trim()||!isBrowserEvidenceUrl(v.uri)||
        v.title.length>500||v.metadata||v.mimeType!==undefined||v.modifiedAt||
        (message?v.document?.contentRole!=='transcript'||Object.keys(v.document).length!==1:v.document!==undefined))
      ctx.addIssue({code:'custom',message:'Browser observations require a visible snapshot and a clean page URL'});
  }
  if(v.document?.fileIndex){const i=v.document.fileIndex;
    // A ready snapshot SourceItem with empty text is a processed-metadata
    // projection: SourceStore never loads snapshot_text into this DTO, so both
    // allowRead values can have empty parent text. index.length/coverage describe
    // the Central parser's UTF-16 output extent/completeness, not text carried by
    // this DTO and not read permission. Only this projection is exempt from the
    // length===text.length rule; every access, size, coverage and catalog rule stays.
    const processedSnapshotMetadata=v.layer==='snapshot'&&i.mode==='index'&&i.status==='ready'&&v.text.length===0;
    if(v.kind!=='file'||i.offset+i.length>i.totalCharacters||(!v.deleted&&i.mode==='index'&&i.length!==v.text.length&&!processedSnapshotMetadata)||i.coverage==='full'&&(i.offset!==0||i.length!==i.totalCharacters)||i.mode==='catalog'&&(i.allowRead||v.text))ctx.addIssue({code:'custom',message:'Invalid file index coverage'});}
  if(v.document?.activity&&v.kind!=='event')ctx.addIssue({code:'custom',message:'Document activities require separate event items'});
  if(v.document?.activity&&v.document.coding)ctx.addIssue({code:'custom',message:'Document activities cannot be Coding evidence'});
  if(v.kind==='calendar'&&!v.calendar&&!v.deleted)ctx.addIssue({code:'custom',message:'Calendar items require event times'});
  if(v.kind!=='calendar'&&v.calendar)ctx.addIssue({code:'custom',message:'Calendar metadata belongs to calendar items'});
  if(v.kind!=='file'&&v.metadata?.file)ctx.addIssue({code:'custom',message:'File metadata belongs to file items'});
  if(!v.deleted&&v.metadata?.file?.deletionObservedAt)ctx.addIssue({code:'custom',message:'Deletion observation requires a deletion revision'});
  if(v.deleted&&v.text)ctx.addIssue({code:'custom',message:'Deletion revisions retain metadata only'});
  if(v.layer==='reference'&&v.text)ctx.addIssue({code:'custom',message:'References retain metadata only'});
  if(v.uri&&(/^[\u0000-\u0020]/.test(v.uri)||/[\u0000-\u001f]/.test(v.uri)))ctx.addIssue({code:'custom',message:'Invalid source URI'});
  if(v.uri){try{const u=new URL(v.uri);if(u.username||u.password||!['https:','http:','file:','content:','mcp:','nas:','calendar:'].includes(u.protocol))throw Error();}catch{ctx.addIssue({code:'custom',message:'Use a credential-free supported source URI'});}}
});
export type SourceItem=z.infer<typeof sourceItemSchema>;
export type SourceItemRecord=SourceItem&{captureId:string;sourceId:string;receivedAt:string;current:boolean};
export const provenanceSchema=z.object({sourceId:sourceIdSchema,externalId:z.string().max(1000),revision:z.string().max(200),mimeType:z.string().max(200).optional(),layer:z.enum(['snapshot','reference','original','derived']),uri:z.string().max(4000).optional(),modifiedAt:timestamp.optional(),calendar:calendarSchema.optional(),deleted:z.boolean().default(false),metadata:sourceMetadataSchema.optional(),document:documentSchema.optional(),providerMeta:sourceProviderMetadataSchema.optional()}).strict();
