import {ownerRelationSchema,sourceDescriptionDeclarationSchema,sourceOwnerAccountSchema,type OwnerRelation} from './material-context.js';
import type {SourceCapabilities} from './source-capabilities.js';
import {z} from 'zod';
import {sourceItemKinds} from './source-kinds.js';
export {sourceItemKinds};
import {sourceMetadataSchema} from './metadata.js';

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
const originalMetadataSchema=z.record(z.unknown()).superRefine((value,ctx)=>{
  const stack:{value:unknown;depth:number}[]=[{value,depth:0}];let valid=true;
  while(stack.length&&valid){const item=stack.pop()!;
    if(item.depth>8){valid=false;break;}
    if(item.value===null||typeof item.value==='boolean'||typeof item.value==='string')continue;
    if(typeof item.value==='number'){valid=Number.isFinite(item.value);continue;}
    if(typeof item.value!=='object'){valid=false;break;}
    const entries=Object.entries(item.value);
    if(entries.length>200||(!Array.isArray(item.value)&&Object.getPrototypeOf(item.value)!==Object.prototype&&Object.getPrototypeOf(item.value)!==null)){valid=false;break;}
    for(const [key,child] of entries){if(['__proto__','prototype','constructor'].includes(key)){valid=false;break;}stack.push({value:child,depth:item.depth+1});}
  }
  if(!valid||JSON.stringify(value).length>32000)ctx.addIssue({code:'custom',message:'Original metadata must be bounded JSON (32,000 characters, depth 8)'});
});
const codingNativeId=z.string().min(1).max(200);
export const codingEvidenceSchema=z.object({
  version:z.literal(1),provider:z.enum(['claude','codex','kimi','opencode']),sessionId:z.string().min(1).max(500),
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
}).strict().refine(value=>!value.childSession||value.provider==='codex')
  .refine(value=>value.parentBeforeEntry===undefined||value.provider==='codex'&&Boolean(value.parentSessionId))
  .refine(value=>!value.launch||(value.provider==='codex'&&value.role==='tool_result'&&value.part===0&&value.parts===1&&value.launch.childSessionId!==value.sessionId));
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
/** Recognize complete provider-owned envelopes only. Mentioning these names,
 * quoting an envelope, or appending a human request does not match. This is a
 * protocol parser; it never dispatches intent, topics or memory value. */
export function codingHostEnvelope(provider:CodingEvidence['provider'],text:string):boolean {
  if(provider!=='codex')return false;
  const value=text.trim();
  const envelope=(body:string,tag:string)=>body.startsWith(`<${tag}>`)&&body.endsWith(`</${tag}>`)&&body.indexOf(`</${tag}>`)===body.length-tag.length-3;
  if(/^<external_codex_apps_open_page>\s*\{[\s\S]*\}\s*<\/external_codex_apps_open_page>$/.test(value)){
    try{const body=JSON.parse(value.slice(value.indexOf('>')+1,value.lastIndexOf('</')));return body!==null&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===1&&('page_id' in body)&&(body.page_id===null||typeof body.page_id==='string');}catch{return false;}
  }
  if(['environment_context','browser_context','browser_ambient_context'].some(tag=>envelope(value,tag)))return true;
  const agents=/^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/.exec(value);
  if(!agents)return false;
  const close=value.indexOf('</INSTRUCTIONS>',agents[0].length);if(close<0)return false;
  const suffix=value.slice(close+'</INSTRUCTIONS>'.length).trim();
  return !suffix||envelope(suffix,'environment_context');
}
/** Remove leading, explicitly delimited provider context envelopes from a
 * human message. Quoted examples and text following them remain literal data. */
export function codingDialogueText(coding:CodingEvidence,text:string):string {
  if(coding.role!=='user'||coding.provider!=='codex')return text;
  let value=text;
  for(;;){
    const agents=/^\s*# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/.exec(value);
    if(agents){const end=value.indexOf('</INSTRUCTIONS>',agents[0].length);if(end<0)break;value=value.slice(end+'</INSTRUCTIONS>'.length).trimStart();continue;}
    const match=/^\s*<(environment_context|browser_context|browser_ambient_context|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>/.exec(value);
    if(!match)break;
    const close=`</${match[1]}>`,end=value.indexOf(close,match[0].length);
    if(end<0)break;
    value=value.slice(end+close.length).trimStart();
  }
  return value;
}
/** The central conversation projection admits text roles only. Raw archive
 * retention is independent and never grants an agent access to tool bodies. */
export function codingConversationEvidence(coding:CodingEvidence,text?:string):boolean {
  const dialogue=coding.role==='user'&&coding.attribution==='human'||
    coding.role==='assistant'&&coding.attribution==='agent'&&['final','commentary','partial_answer'].includes(coding.channel??'');
  return dialogue&&!(coding.role==='user'&&text!==undefined&&codingHostEnvelope(coding.provider,text));
}
/** Provider activity evidence is a bounded observation, never proof of attention,
 * reading duration, endorsement, or of the revision a human saw. */
export const documentActivitySchema=z.object({
  version:z.literal(1),provider:z.literal('lark'),documentId:z.string().min(1).max(500),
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
}).strict();
export type SourceDocument=z.infer<typeof documentSchema>;
export const eventTimeBases=['occurred','recorded','scheduled','observed','inferred','unknown'] as const;
export type EventTimeBasis=(typeof eventTimeBases)[number];
export const eventTimePrecisions=['instant','day','month','year','range'] as const;
export type EventTimePrecision=(typeof eventTimePrecisions)[number];
export interface ResolvedEventTime {
  /** Authoritative or inferred event start (UTC ISO), or null when `basis === 'unknown'`. */
  readonly start:string|null;
  /** Authoritative or inferred event end (UTC ISO), or null when `basis === 'unknown'`. */
  readonly end:string|null;
  /** Non-null chronological index timestamp (`start ?? capturedAt`). */
  readonly effectiveAt:string;
  /** Non-null chronological range end (`end ?? stateSeries last sample ?? effectiveAt`). */
  readonly effectiveEnd:string;
  readonly basis:EventTimeBasis;
  readonly precision:EventTimePrecision;
  readonly source:string;
}
export type EventTimeRecordInput={
  capturedAt:string;
  source?:string;
  mime?:string|null;
  windowTitle?:string;
  durationMs?:number;
  stateSeries?:{samples?:ReadonlyArray<{at?:string;durationMs?:number}>};
  metadata?:{uiPage?:{observations?:{firstAt?:string;lastAt?:string}}};
  provenance?:{
    mimeType?:string;
    calendar?:{start?:string;end?:string;allDay?:boolean;timeZone?:string};
    metadata?:{file?:{deviceTimeZone?:string}};
    document?:SourceDocument;
  };
};
function isoOrNull(raw:string|undefined):string|null {
  if(!raw)return null;
  const ms=Date.parse(raw);
  return Number.isFinite(ms)?new Date(ms).toISOString():null;
}
function extractMetadataInferredDate(meta:Record<string,unknown>|undefined):{iso:string;precision:EventTimePrecision;source:string}|null {
  if(!meta||typeof meta!=='object')return null;
  const candidates:Array<[unknown,string]>=[
    [meta.inferredAt,'originalMetadata.inferredAt'],
    [meta.inferredDate,'originalMetadata.inferredDate'],
    [meta.filenameDate,'originalMetadata.filenameDate'],
    [meta.inferred_date,'originalMetadata.inferred_date'],
    [(meta.dateInference as Record<string,unknown>|undefined)?.date,'originalMetadata.dateInference'],
    [(meta.filenameInference as Record<string,unknown>|undefined)?.date,'originalMetadata.filenameInference'],
  ];
  for(const [raw,source] of candidates){
    if(typeof raw!=='string')continue;
    const trimmed=raw.trim();
    if(!trimmed)continue;
    if(/^\d{4}-\d{2}-\d{2}$/.test(trimmed)){
      // Noon UTC keeps civil date-only inferences on the exact date across UTC-11..UTC+12.
      const iso=isoOrNull(`${trimmed}T12:00:00.000Z`);
      if(iso)return {iso,precision:'day',source};
    }
    if(/^\d{4}-\d{2}$/.test(trimmed)){
      const iso=isoOrNull(`${trimmed}-15T12:00:00.000Z`);
      if(iso)return {iso,precision:'month',source};
    }
    if(/^\d{4}$/.test(trimmed)){
      const iso=isoOrNull(`${trimmed}-07-01T12:00:00.000Z`);
      if(iso)return {iso,precision:'year',source};
    }
    const exact=isoOrNull(trimmed);
    if(exact)return {iso:exact,precision:'instant',source};
  }
  return null;
}
function extractCallRecordingFilenameDate(record:EventTimeRecordInput):{iso:string;precision:EventTimePrecision;source:string}|null {
  const mime=record.mime??record.provenance?.mimeType??'';
  const rawName=record.windowTitle||record.provenance?.document?.path||'';
  if(!rawName)return null;
  const isAudio=mime.startsWith('audio/')||/\.(?:mp3|m4a|wav|amr|aac|ogg|opus|flac|3gp|wma)$/i.test(rawName);
  if(!isAudio)return null;
  const stem=(rawName.split(/[\\/]/).pop()??rawName).replace(/\.[a-z0-9]{1,8}$/i,'').trim();
  let y='',m='',d='',H='',M='',S='';
  const p1=/^.+?\([+\d\s-]{3,20}\)_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:_\d+)?$/.exec(stem)
    ??/^([+\d][\d\s-]{1,18}\d)_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:_\d+)?$/.exec(stem);
  if(p1){
    const offset=p1.length===8?2:1;
    [y,m,d,H,M,S]=[p1[offset]!,p1[offset+1]!,p1[offset+2]!,p1[offset+3]!,p1[offset+4]!,p1[offset+5]!];
  }else{
    const p3=/^.+?[_-](\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:[_-]\d+)?$/.exec(stem)
      ??/^.+?[_-](\d{4})-(\d{2})-(\d{2})[\s_T-](\d{2})[:-](\d{2})[:-](\d{2})(?:[_-]\d+)?$/.exec(stem)
      ??/^(\d{4})-(\d{2})-(\d{2})[\s_T](\d{2})[:-](\d{2})[:-](\d{2})(?:[_-].+)?$/.exec(stem);
    if(p3)[y,m,d,H,M,S]=[p3[1]!,p3[2]!,p3[3]!,p3[4]!,p3[5]!,p3[6]!];
  }
  if(!y)return null;
  const year=Number(y),month=Number(m),day=Number(d),hour=Number(H),minute=Number(M),second=Number(S);
  if(year<2000||year>2100||month<1||month>12||day<1||day>31||hour>23||minute>59||second>59)return null;
  // Without an explicit device timezone we avoid fabricating a clock offset and keep civil-day precision (noon UTC).
  const tz=record.provenance?.metadata?.file?.deviceTimeZone;
  if(tz){
    try{
      const targetWall=Date.UTC(year,month-1,day,hour,minute,second);
      let guess=targetWall;
      const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
      for(let i=0;i<2;i++){
        const parts=fmt.formatToParts(new Date(guess));
        const get=(t:string)=>Number(parts.find(p=>p.type===t)?.value??'0');
        const wall=Date.UTC(get('year'),get('month')-1,get('day'),get('hour')===24?0:get('hour'),get('minute'),get('second'));
        guess-=wall-targetWall;
      }
      return {iso:new Date(guess).toISOString(),precision:'instant',source:'filename.call_recording'};
    }catch{/* fall through to day precision */}
  }
  const iso=isoOrNull(`${y}-${m}-${d}T12:00:00.000Z`);
  return iso?{iso,precision:'day',source:'filename.call_recording'}:null;
}
/** Single source of truth for resolving a capture's event time and time-basis
 * provenance (`occurred`, `recorded`, `scheduled`, `observed`, `inferred`, `unknown`)
 * so undated imports are never silently confused with real event dates. */
export function resolveCaptureEventTime(record:EventTimeRecordInput):ResolvedEventTime {
  const capturedIso=isoOrNull(record.capturedAt)??record.capturedAt;
  const stateLast=isoOrNull(record.stateSeries?.samples?.at(-1)?.at);
  const calendar=record.provenance?.calendar;
  const calStart=isoOrNull(calendar?.start);
  if(calStart){
    const calEnd=isoOrNull(calendar?.end)??calStart;
    return {
      start:calStart,end:calEnd,effectiveAt:calStart,effectiveEnd:calEnd,
      basis:'scheduled',precision:calendar?.allDay?'day':'instant',source:'calendar',
    };
  }
  const document=record.provenance?.document;
  if(document?.timeBasis==='occurred'){
    const occurred=isoOrNull(document.occurredAt);
    if(occurred)return {start:occurred,end:occurred,effectiveAt:occurred,effectiveEnd:occurred,basis:'occurred',precision:'instant',source:'document.occurredAt'};
  }
  if(document?.timeBasis!=='unknown'){
    const recorded=isoOrNull(document?.recordedAt);
    if(recorded)return {start:recorded,end:recorded,effectiveAt:recorded,effectiveEnd:recorded,basis:'recorded',precision:'instant',source:'document.recordedAt'};
  }
  if(document?.coding?.role==='transcript'&&document.codingMessages?.length){
    const times=document.codingMessages.map(span=>Date.parse(span.recordedAt??''));
    if(times.every(Number.isFinite)){
      const start=new Date(Math.min(...times)).toISOString(),end=new Date(Math.max(...times)).toISOString();
      return {start,end,effectiveAt:start,effectiveEnd:end,basis:'recorded',precision:'instant',source:'coding.messages'};
    }
  }
  const actStart=isoOrNull(document?.activity?.time?.start);
  if(actStart){
    const actEnd=isoOrNull(document?.activity?.time?.end)??actStart;
    const rawPrec=document?.activity?.time?.precision;
    const precision:EventTimePrecision=rawPrec==='day'?'day':rawPrec==='range'?'range':'instant';
    return {start:actStart,end:actEnd,effectiveAt:actStart,effectiveEnd:actEnd,basis:'recorded',precision,source:'document.activity'};
  }
  const explicitInferred=isoOrNull(document?.inferredAt);
  if(explicitInferred){
    return {
      start:explicitInferred,end:explicitInferred,effectiveAt:explicitInferred,effectiveEnd:explicitInferred,
      basis:'inferred',precision:document?.inferredPrecision??'day',source:document?.inferredBasis??'document.inferredAt',
    };
  }
  const metaInferred=extractMetadataInferredDate(document?.originalMetadata as Record<string,unknown>|undefined);
  if(metaInferred){
    return {
      start:metaInferred.iso,end:metaInferred.iso,effectiveAt:metaInferred.iso,effectiveEnd:metaInferred.iso,
      basis:'inferred',precision:metaInferred.precision,source:metaInferred.source,
    };
  }
  if(record.source==='file'||document?.timeBasis==='unknown'){
    const callInferred=extractCallRecordingFilenameDate(record);
    if(callInferred){
      return {
        start:callInferred.iso,end:callInferred.iso,effectiveAt:callInferred.iso,effectiveEnd:callInferred.iso,
        basis:'inferred',precision:callInferred.precision,source:callInferred.source,
      };
    }
  }
  if(document?.timeBasis==='unknown'||(record.source==='file'&&!document?.occurredAt&&!document?.recordedAt)){
    const fallbackEnd=stateLast??capturedIso;
    return {start:null,end:null,effectiveAt:capturedIso,effectiveEnd:fallbackEnd,basis:'unknown',precision:'instant',source:'added_fallback'};
  }
  const effectiveEnd=stateLast??capturedIso;
  return {start:capturedIso,end:effectiveEnd,effectiveAt:capturedIso,effectiveEnd,basis:'observed',precision:'instant',source:'capture.live'};
}
/** A document's event/recording time, including calendar schedules and dated
 * Coding blocks. Keep its observation timestamp independent of content date. */
export function sourceContentTime(record:EventTimeRecordInput):string {
  return resolveCaptureEventTime(record).effectiveAt;
}
export const sourceIdSchema=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
/** Built-in source kinds remain stable; deployment plugins use a bounded dotted namespace. */
export const sourceKindSchema=z.union([
  z.enum(['local-calendar','local-files','local-meeting-recording','coding-agent','google-calendar','gmail','lark-docs','lark-calendar','mcp','upload','custom']),
  z.string().min(3).max(128).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/),
]);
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
}).strict().superRefine((v,ctx)=>{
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
export const provenanceSchema=z.object({sourceId:sourceIdSchema,externalId:z.string().max(1000),revision:z.string().max(200),mimeType:z.string().max(200).optional(),layer:z.enum(['snapshot','reference','original','derived']),uri:z.string().max(4000).optional(),modifiedAt:timestamp.optional(),calendar:calendarSchema.optional(),deleted:z.boolean().default(false),metadata:sourceMetadataSchema.optional(),document:documentSchema.optional()}).strict();

/** Explicit pins are followed continuously. Discovery snapshots follow provider activity. */
export interface LarkSelection {
  documents:string[];calendarIds:string[];pastDays:number;futureDays:number;timeZone:string;autoSync:boolean;
  /** Omitted on an existing selection means discovery was not authorized. */
  documentDiscovery?:{created:boolean;edited:boolean;opened:boolean;firstSyncDays:number};
  folders?:string[];wikiRoots?:string[];excludedDocuments?:string[];
}
export interface LarkDocumentSyncStatus {sourceId?:string;confirmed?:boolean;preview?:Array<{reference:string;title?:string}>;previewTotal?:number;previewAt?:string;documents:number;activities:number;failed:number;pending:number;errors:Array<{reference:string;code:string}>;lastAttemptAt?:string}
export interface LarkJob {id:string;kind:'install'|'setup'|'configure'|'login'|'selection'|'preview'|'sync';state:'running'|'waiting'|'completed'|'failed'|'cancelled';authorizationUrl?:string;expiresAt?:string;error?:string;result?:{imported:number;duplicates:number;discovered?:number;activities?:number;documentFailures?:number}}
export interface LarkStatus {installed:boolean;version?:string;configured:boolean;connected:boolean;accountName?:string;missingScopes:string[];calendarWriteAuthorized?:boolean;selection:LarkSelection;job?:LarkJob;lastSyncAt?:string;error?:string;documentSync?:LarkDocumentSyncStatus;syncIntervalSeconds?:number}
export interface LarkCalendar {id:string;name:string;primary:boolean}

export const recordingSelectionSchema=z.object({
 enabled:z.boolean(),start:z.string().datetime({offset:true}),end:z.string().datetime({offset:true}).optional(),
 autoSync:z.boolean(),backupAudio:z.literal(true).default(true),
}).strict().refine(v=>!v.end||Date.parse(v.end)>=Date.parse(v.start),{message:'Invalid recording range'});
export type RecordingSelection=z.infer<typeof recordingSelectionSchema>;
export interface RecordingStatus {
 category?:'recordings';label?:string;setup?:{description?:string;command?:string;documentationUrl?:string};
 authorization?:RecordingAuthorizationStatus;
 provider:string;connected:boolean;accountName?:string;sourceId?:string;ownerRelation?:OwnerRelation;selection:RecordingSelection;
 steps:{id:string;phase:string;state:string;attempts:number;title?:string;availableAt?:number;error?:string}[];
 stepsTotal?:number;
 counts:{transcripts:number;audio:number;empty?:number;pending:number;failed:number};error?:string;
}
export interface RecordingEnvironment {installed:boolean;version?:string;configured:boolean;error?:string}
export interface RecordingAuthorizationStatus {
 revision:string;environment?:RecordingEnvironment;
 task?:{id:string;kind:'setup'|'configure'|'login';state:'running'|'waiting'|'completed'|'failed'|'cancelled';authorizationUrl?:string;expiresAt?:string;error?:string};
}
