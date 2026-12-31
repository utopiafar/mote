import {asyncMap,asyncFlatMap,asyncFind,asyncSome,asyncFilter} from './async-collections.js';
import {lockEvidence} from './pg-evidence.js';
import {publishOperations} from './operation-journal.js';
import {organizerInputs,organizerRepairs} from './job-discovery.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {codingProjectContext} from './coding-project.js';
import {activityWindowBucket,activityWindowCaptureSource,uiPageCaptureSource} from './capture-memory-source.js';
import {isActivityWindowEligible} from './capture-memory-intake.js';
import {DAILY_EVENT_RECIPE_IDS} from './memory-range-selection-policy.js';
import {createHash} from 'node:crypto';
import {sourceContentTime,imageLocationSchema,documentLocationSchema,transcriptionEvidenceSchema,type CaptureRecord,type Transcript,type TranscriptionEvidence} from '@mote/shared';
import {materialId,MaterialStore,type MaterialDraft,type MaterialEvidenceContext} from './materials.js';
import {ArchivedFileStore,listArchivedFilesForCapture} from './archived-files.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {CaptureRawReader,captureRawRef} from './capture-raw-reader.js';
import {SourceItemRecipeCatalog,type SourceItemRecipePin} from './source-item-recipe.js';
import type {MaterialMemoryWork} from './material-memory-work.js';
import {readFileSpeakerAttributions} from './file-speaker-attribution.js';
import {fileChunkTimes} from './file-transcript-chunks.js';
import {fileAttachmentAvailable,fileAttachmentChildren,fileAttachmentParent,fileAttachmentVersions} from './file-attachments.js';
import {imageMaterialProjection,type ImageMaterialProjection} from './image-materials.js';
import {mediaActivity} from './media-activity.js';
import {observationKey} from './evidence-archive.js';
import {mediaIntervalIdentity} from './activity-media.js';

/** Organizers select declared source shapes, never infer a topic or user intent. */
export interface MaterialOrganizerFile {
  image?:ImageMaterialProjection;
  extraction?:{complete?:boolean;coverage?:string};
  transcription?:TranscriptionEvidence;
  processingRequired?:boolean;
  objectHash?:string;
  attachments:{id:string;hash:string;mimeType:string;relativePath?:string}[];
  chunks:{id:string;text:string;startMs:number|null;endMs:number|null;kind:string;speaker?:string;uncertain?:boolean;overlap?:boolean;transcription?:TranscriptionEvidence;
    imageLocation?:Transcript['segments'][number]['imageLocation'];
    documentLocation?:Transcript['segments'][number]['documentLocation'];
    speakerAttribution?:Awaited<ReturnType<typeof readFileSpeakerAttributions>>[string];artifact:{complete?:boolean;coverage?:string}}[];
  job?:{state:string;error:string|null};
  attachedFiles?:{fileId:string;record:CaptureRecord;file:MaterialOrganizerFile}[];
}

/** A build receives only evidence selected by its declared group. It has no SQL or write access. */
export interface MaterialOrganizerReader {
  capture():Promise<CaptureRecord|undefined>;
  sourceHead():Promise<CaptureRecord|undefined>;
  browserConversation():Promise<{records:CaptureRecord[]}>;
  codingSession():Promise<{records:CaptureRecord[]}>;
  screenGroup():Promise<{records:CaptureRecord[]}>;
  uiPageGroup():Promise<{records:CaptureRecord[]}>;
  mediaIntervals():Promise<{records:CaptureRecord[]}>;
  activityWindow():Promise<{records:CaptureRecord[]}>;
  file(captureId:string):Promise<MaterialOrganizerFile|undefined>;
}

export interface MaterialOrganizer {
  id:string;
  version:string;
  /** Only one matching organizer in a structural slot runs. A trusted plugin may replace a fallback. */
  slot?:string;
  priority?:number;
  /** Suppress matching organizers in other slots when this organizer owns the source shape. */
  exclusive?:boolean;
  select(record:CaptureRecord):Record<string,string>|undefined;
  identity(group:Record<string,string>):string|undefined;
  build(reader:MaterialOrganizerReader,group:Record<string,string>):MaterialDraft|undefined|Promise<MaterialDraft|undefined>;
}

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const capture=async(store:Store,id:string)=>(await store.evidence([id]))[0];
const current=(store:Store,id:string)=>store.isCurrentEvidence(id);
const member=(record:CaptureRecord)=>({id:record.id,kind:'capture' as const,ref:`capture:${record.id}`,revision:record.provenance?.revision});
const iso=(value:string)=>new Date(value).toISOString();
const uiPageObservation=(r:CaptureRecord)=>{
  const page=r.metadata?.uiPage;if(page?.version!==3)throw Error('Expected structured page evidence');
  return {captureId:r.id,...(r.metadata?.captureObservation?{captureObservation:r.metadata.captureObservation}:{}),extractionMethod:r.metadata?.collector?.method,appVersion:page.appVersion,adapterId:page.adapterId,adapterVersion:page.adapterVersion,
    activity:page.activity,status:page.status,truncated:page.truncated,...page.observations};
};
const observedUiIdentity=(record:CaptureRecord)=>{
  const page=record.metadata?.uiPage;if(page?.version!==3)return;
  const fields=page.objects[0]!.fields.filter(field=>field.values.length===1);
  const item=fields.find(field=>field.name==='item_id'&&field.values[0]!.source!=='state');if(item)return item;
  return fields.find(field=>{
    if(field.name!=='url')return false;
    // Browser URLs are observed document state, bound by the native/DOM producer
    // contract. Ordinary state fields remain ineligible as source identity.
    if(field.values[0]!.source==='state'&&!(record.platform==='macos'&&record.appId==='com.google.Chrome'&&record.metadata?.collector?.method==='browser_dom'))return false;
    const text=field.values[0]!.text;
    if(!/^https?:\/\//i.test(text)||/\s/.test(text))return false;
    try{const url=new URL(text);return Boolean(url.hostname)&&!url.username&&!url.password&&['http:','https:'].includes(url.protocol);}catch{return false;}
  });
};
const sourceKey=(prefix:string,deviceId:string)=>`${prefix}:${digest(deviceId)}`;
const canonicalGroup=(group:Record<string,string>):Record<string,string>=>Object.fromEntries(Object.entries(group).sort(([a],[b])=>a.localeCompare(b)));
/** Source declarations and processor contracts, never fields parsed from prose. */
const evidenceContext=(record:CaptureRecord,role?:MaterialEvidenceContext['document']['contentRole']):MaterialEvidenceContext=>{
  const document=record.provenance?.document;
  return {observedAt:record.capturedAt,document:{recordedAt:document?.recordedAt,occurredAt:document?.occurredAt,
    timeBasis:document?.timeBasis??'unknown',contentRole:role??document?.contentRole??'other'}};
};
/** Model-facing material text is an allowlist, not the stored capture JSON. The
 * latter can contain local file URIs, document paths and provider metadata. */
const captureText=(record:CaptureRecord)=>{
  const provenance=record.provenance,document=provenance?.document,coding=document?.coding,fileIndex=document?.fileIndex,activity=document?.activity;
  const media=record.metadata?.media;
  return JSON.stringify({
    captureId:record.id,capturedAt:record.capturedAt,source:record.source,
    ...(record.appName?{appName:record.appName}:{}),
    ...(record.durationMs?{durationMs:record.durationMs}:{}),
    ...(record.ocrText?{text:record.ocrText}:{}),
    ...(record.metadata?.noteOrigin?{noteOrigin:record.metadata.noteOrigin}:{}),
    ...(record.ocr?{ocrStatus:record.ocr.status}:{}),
    ...(record.stateSeries?{stateSeries:record.stateSeries}:{}),
    ...(record.metadata?.state?{state:record.metadata.state}:{}),
    ...(record.metadata?.deviceEvent?{deviceEvent:record.metadata.deviceEvent}:{}),
    ...(record.metadata?.notification?{notification:record.metadata.notification}:{}),
    ...(media?{media:{status:media.status,observedAt:media.observedAt,sessions:media.sessions.map(session=>({
      appId:session.appId,appName:session.appName,sessionId:session.sessionId,mediaId:session.mediaId,playbackState:session.playbackState,
      appVisibility:session.appVisibility,playbackType:session.playbackType,
      title:session.title,artist:session.artist,album:session.album,displaySubtitle:session.displaySubtitle,
      durationMs:session.durationMs,positionMs:session.positionMs,playbackSpeed:session.playbackSpeed,
    }))}}:{}),
    ...(provenance?{sourceVersion:{revision:provenance.revision,layer:provenance.layer,
      deleted:provenance.deleted,modifiedAt:provenance.modifiedAt,
      ...(provenance.calendar?{calendar:provenance.calendar}:{})}}:{}),
    ...(document?{documentTime:{recordedAt:document.recordedAt,occurredAt:document.occurredAt,
      timeBasis:document.timeBasis,contentRole:document.contentRole}}:{}),
    ...(activity?{documentActivity:{...activity,documentTitle:record.windowTitle,
      qualification:activity.evidenceBasis==='search-predicate'?'The provider matched the connected account activity predicate in this interval. This is not a complete human event log or an exact action timestamp.':'The provider returned activity metadata; preserve its stated precision and actor scope.',
      ...(activity.action==='opened'?{readingScope:'Opening does not establish reading duration, finished reading, understanding or agreement. Provider open matching may include connector access.'}:{}),
      revisionScope:activity.exactRevision?'The provider verified only the explicitly linked revision.':'The content fetched by the connector is the current body, not proof of the revision seen at this activity.',
    }}:{}),
    ...(fileIndex?{fileIndex:{mode:fileIndex.mode,coverage:fileIndex.coverage,parser:fileIndex.parser,
      status:fileIndex.status,totalCharacters:fileIndex.totalCharacters,offset:fileIndex.offset,length:fileIndex.length}}:{}),
    ...(coding?{coding:{provider:coding.provider,projectKey:coding.projectKey,sessionId:coding.sessionId,
      eventId:coding.eventId,role:coding.role,
      callId:coding.callId,parentSessionId:coding.parentSessionId,part:coding.part,parts:coding.parts}}:{}),
  });
};
/** Exact host projection used by the built-in authored Material. */
export const authoredRecordProjection=captureText;
const origin=(sourceId:string,externalId:string,records:CaptureRecord[],extra:Partial<MaterialDraft['origin']>={})=>{
  const times=records.map(sourceContentTime).map(iso).sort();
  return {sourceId,externalId,deviceId:records[0]?.deviceId,firstAt:times[0],lastAt:times.at(-1),...extra};
};
/** Chunk granularity only: text is split losslessly and never dropped. */
const MAX_BLOCK_TEXT=250_000;

function organizerReader(store:Store,selection:Record<string,string>,pinnedSourceHead?:CaptureRecord):MaterialOrganizerReader {
  const group={...selection},allowed=new Set<string>();
  const permit=async (record:CaptureRecord|undefined)=>{
    if(record&&await current(store,record.id)){allowed.add(record.id);return record;}
    return undefined;
  };
  // Preserve the group's query order and recheck eligibility after hydration,
  // without one pair of round trips per member inside the fenced commit.
  const permittedGroup=async (rows:{id:string}[])=>{
    const records=await store.evidence(rows.map(row=>row.id));
    const eligible=await store.currentEvidenceIds(records.map(record=>record.id));
    for(const id of eligible)allowed.add(id);
    return {records:records.filter(record=>eligible.has(record.id))};
  };
  const sourceHead=async ()=>{
    if(!group.sourceId||!group.externalId)return;
    const row=await store.db.get("SELECT content_text AS capture_id,CASE WHEN current=false THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=$1 AND revision=$2",[group.sourceId,group.externalId]) as {capture_id:string;deleted:number}|undefined;
    return row&&!row.deleted&&(pinnedSourceHead===undefined||row.capture_id===pinnedSourceHead.id)?await permit(pinnedSourceHead??await capture(store,row.capture_id)):undefined;
  };
  const browserConversation=async ()=>{
    if(!group.sourceId||!group.sessionId||!group.deviceId||!group.route||!group.part)return {records:[]};
    const first=Number(group.part)*BROWSER_PAGE;
    const rows=await store.db.all<{id:string;uri:string}>(`SELECT i.id,i.uri FROM items i
      JOIN connector_sync_state h ON h.kind='source_head' AND h.current AND h.content_text=i.id AND h.item_id=i.source_id
      WHERE i.source_id=$1 AND i.device_id=$2 AND i.deleted_at IS NULL
        AND i.fingerprint IS NOT NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
        AND i.provider_meta_json#>>'{browser,kind}'='message'
        AND i.provider_meta_json#>>'{browser,sessionId}'=$3
        AND (i.provider_meta_json#>>'{browser,order}')::bigint BETWEEN $4 AND $5
      ORDER BY (i.provider_meta_json#>>'{browser,order}')::bigint,i.context_at,i.id LIMIT $6`,
    [group.sourceId,group.deviceId,group.sessionId,first,first+BROWSER_PAGE-1,BROWSER_PAGE+1]);
    // Conflicting order ranges must never turn a partial read into a complete transcript.
    if(rows.length>BROWSER_PAGE)return {records:[]};
    return permittedGroup(rows.filter(row=>digest(row.uri)===group.route));
  };
  const codingSession=async ()=>{
    if(!group.sourceId||!group.provider||!group.projectKey||!group.sessionId)return {records:[]};
    const rows=await store.db.all(`SELECT c.id FROM items c JOIN connector_sync_state h ON h.kind='source_head' AND h.content_text=c.id
      WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND h.item_id=$1 AND h.current AND (c.payload_json#>>'{provenance,document,coding,provider}')=$2
      AND (c.payload_json#>>'{provenance,document,coding,projectKey}')=$3
      AND (c.payload_json#>>'{provenance,document,coding,sessionId}')=$4
      ORDER BY c.occurred_at DESC,c.id DESC`,[group.sourceId,group.provider,group.projectKey,group.sessionId]) as {id:string}[];
    return permittedGroup(rows);
  };
  const screenGroup=async ()=>{
    if(!group.groupKey||!group.deviceId)return {records:[]};
    const rows=await store.db.all(`SELECT c.id FROM items c
      WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND c.observation_key=$1 AND c.device_id=$2
      AND (c.capture_source='screen' OR (c.capture_source='ui_page' AND c.payload_json#>>'{metadata,uiPage,version}'='1'))
      ORDER BY c.occurred_at,c.id`,[group.groupKey,group.deviceId]) as {id:string}[];
    return permittedGroup(rows);
  };
  const uiPageGroup=async()=>{
    if(group.captureId)return {records:[await permit(await capture(store,group.captureId))].filter((r):r is CaptureRecord=>Boolean(r))};
    if(!group.deviceId||!group.appId||!group.kind||!group.identityType||!group.identityValue)return {records:[]};
    const rows=await store.db.all(`SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=$1
      AND capture_source='ui_page' AND payload_json#>>'{metadata,uiPage,version}'='3'
      AND (payload_json#>>'{appId}')=$2 AND (payload_json#>>'{metadata,uiPage,objects,0,kind}')=$3
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(items.payload_json#>'{metadata,uiPage,objects,0,fields}') field
        WHERE (field.value#>>'{name}')=$4 AND jsonb_array_length(field.value->'values')=1
          AND (field.value#>>'{values,0,text}')=$5)
      ORDER BY occurred_at DESC,id DESC`,[group.deviceId,group.appId,group.kind,group.identityType,group.identityValue]);
    const records:CaptureRecord[]=[];
    // Parse newest originals one at a time; the complete group remains available.
    for(const row of rows){
      const record=await capture(store,String(row.id));if(!record||!await current(store,record.id))continue;
      const page=record.metadata?.uiPage;if(page?.version!==3)continue;
      const identity=observedUiIdentity(record);if(identity?.name!==group.identityType||identity.values[0]!.text!==group.identityValue)continue;
      const permitted=await permit(record);if(permitted)records.push(permitted);
    }
    return {records};
  };
  const file=async(captureId:string,includeAttached=true):Promise<MaterialOrganizerFile|undefined>=>{
    if(!allowed.has(captureId))return;
    const original=await store.db.get("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'",[captureId]) as {object_hash:string|null}|undefined;
    const attachments=await listArchivedFilesForCapture(store,captureId);
    const chunkRows=await store.db.all(`SELECT c.id,c.artifact_id AS artifact_id,c.content_text AS text,COALESCE((c.metadata_json#>>'{metadata}'),'{}') AS metadata,c.start_offset AS start_ms,c.end_offset AS end_ms,a.revision AS kind FROM item_chunks c JOIN item_outputs a ON a.id=c.artifact_id AND a.kind='file_artifact'
      WHERE c.item_id=$1 AND a.current AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue')
      AND NOT EXISTS(SELECT 1 FROM item_outputs preferred WHERE preferred.item_id=a.item_id AND preferred.kind='file_artifact' AND preferred.current
        AND ((preferred.revision='corrected-dialogue' AND a.revision!='corrected-dialogue')
          OR (preferred.revision='refined-dialogue' AND a.revision NOT IN ('corrected-dialogue','refined-dialogue'))
          OR (preferred.revision='dialogue' AND a.revision IN ('transcript','text','image-text'))))
      ORDER BY c.start_offset,c.seq,c.id`,[captureId]) as {id:string;artifact_id:string;text:string;metadata:string|null;start_ms:number|null;end_ms:number|null;kind:string}[];
    const confirmations=new Map<string,Awaited<ReturnType<typeof readFileSpeakerAttributions>>>();
    for(const id of new Set(chunkRows.map(row=>row.artifact_id)))confirmations.set(id,await readFileSpeakerAttributions(store,captureId,id));
    // A transcript artifact contains the complete segment array. Project its
    // coverage once instead of copying that array into every segment, which
    // would make long recordings quadratic in memory and fingerprint size.
    const coverageOf=(artifact:any)=>{
      const transcript=artifact.transcript,declared=transcript?.extraction?.status;
      const coverage=declared?declared==='ready'?'full':transcript.segments?.length?'partial':'none':artifact.coverage??transcript?.coverage;
      return {complete:coverage==='partial'||coverage==='none'?false:artifact.complete,coverage};
    };
    const artifactCoverage=new Map<string,{complete?:boolean;coverage?:string}>();
    for(const row of chunkRows)if(!artifactCoverage.has(row.artifact_id)){
      const artifact=JSON.parse((await store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='file_artifact'",[row.artifact_id]) as {json:string}).json) as {complete?:boolean;coverage?:string};
      artifactCoverage.set(row.artifact_id,coverageOf(artifact));
    }
    const job=await store.db.get("SELECT revision AS state,(metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE id='fj:'||$1 AND kind='file_job'",[captureId]) as {state:string;error:string|null}|undefined;
    const attachedFiles=includeAttached?await asyncFlatMap((await fileAttachmentChildren(store,captureId)),async ({record,fileId})=>{
      await permit(record);const selected=await file(record.id,false);return selected?[{fileId,record,file:selected}]:[];
    }):[];
    if(includeAttached){
      const parent=await capture(store,captureId);
      if(parent?.source==='note')for(const id of parent.metadata?.attachments??[]){
        const record=await current(store,id)?await capture(store,id):undefined;
        if(!record)continue;
        await permit(record);const selected=await file(id,false);
        if(selected)attachedFiles.push({fileId:id,record,file:selected});
      }
    }
    const extraction=await store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND current AND revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue') ORDER BY created_at DESC,id DESC LIMIT 1",[captureId]);
    const extracted=extraction?JSON.parse(String(extraction.json)):undefined;
    return {image:await imageMaterialProjection(store,captureId),extraction:extracted?coverageOf(extracted):undefined,
      ...(!chunkRows.length&&extracted?.transcript?.transcription?.notices?.length?{transcription:transcriptionEvidenceSchema.parse(extracted.transcript.transcription)}:{}),
      processingRequired:!!original,objectHash:original?.object_hash??undefined,...(attachedFiles.length?{attachedFiles}:{}),
      attachments:attachments.map(({id,hash,mimeType,relativePath})=>({id,hash,mimeType:mimeType??'application/octet-stream',...(relativePath?{relativePath}:{})})),
      chunks:chunkRows.map(row=>{
        const metadata=JSON.parse(row.metadata??'{}'),speaker=typeof metadata.speaker==='string'?metadata.speaker:undefined;
        const speakerAttribution=speaker?confirmations.get(row.artifact_id)?.[speaker]:undefined;
        return {id:row.id,text:row.text,...fileChunkTimes(row,metadata),kind:row.kind,
          speaker,speakerAttribution,uncertain:typeof metadata.uncertain==='boolean'?metadata.uncertain:undefined,
          overlap:typeof metadata.overlap==='boolean'?metadata.overlap:undefined,
          transcription:metadata.transcription===undefined?undefined:transcriptionEvidenceSchema.parse(metadata.transcription),
          ...(metadata.imageLocation?{imageLocation:imageLocationSchema.parse(metadata.imageLocation)}:{}),
          ...(metadata.documentLocation?{documentLocation:documentLocationSchema.parse(metadata.documentLocation)}:{}),
          artifact:artifactCoverage.get(row.artifact_id)!};
      }),job};
  };
  const mediaIntervals=async ()=>{
    if(!group.deviceId||group.appId===undefined||!group.mediaKey)return {records:[]};
    const rows=await store.db.all("SELECT id,payload_json::text AS json FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=$1 AND capture_source='media' AND (payload_json#>>'{appId}')=$2 ORDER BY occurred_at DESC,id DESC",[group.deviceId,group.appId]);
    const records:CaptureRecord[]=[];
    for(const row of rows){if(mediaIntervalIdentity(JSON.parse(String(row.json)) as CaptureRecord)!==group.mediaKey)continue;
      const record=await permit(await capture(store,String(row.id)));if(record)records.push(record);
    }
    return {records};
  };
  const activityWindow=async ()=>{
    if(!group.deviceId||!group.windowStart||!group.windowEnd)return {records:[]};
    const rows=await store.db.all(`SELECT id FROM items
      WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=$1 AND occurred_at>=$2 AND occurred_at<$3
      AND capture_source IN ('notification','activity','media','device_event','ui_page','screen')
      ORDER BY occurred_at ASC,id ASC LIMIT 256`,[group.deviceId,group.windowStart,group.windowEnd]) as {id:string}[];
    return permittedGroup(rows);
  };
  return Object.freeze({capture:async ()=>group.captureId?await permit(await capture(store,group.captureId)):undefined,sourceHead,browserConversation,codingSession,screenGroup,uiPageGroup,mediaIntervals,activityWindow,file});
}

type ReaderCall={method:'capture'|'sourceHead'|'browserConversation'|'codingSession'|'screenGroup'|'uiPageGroup'|'mediaIntervals'|'activityWindow'|'file';captureId?:string;fingerprint:string};
function recordingReader(store:Store,group:Record<string,string>,pinnedSourceHead?:CaptureRecord){
  const base=organizerReader(store,group,pinnedSourceHead),calls:ReaderCall[]=[];
  const record=<T>(method:ReaderCall['method'],value:T,captureId?:string)=>{
    calls.push({method,...(captureId?{captureId}:{}),fingerprint:digest([value])});return value;
  };
  const reader:MaterialOrganizerReader=Object.freeze({
    capture:async ()=>record('capture',await base.capture()),sourceHead:async ()=>record('sourceHead',await base.sourceHead()),
    browserConversation:async ()=>record('browserConversation',await base.browserConversation()),
    codingSession:async ()=>record('codingSession',await base.codingSession()),screenGroup:async ()=>record('screenGroup',await base.screenGroup()),
    uiPageGroup:async ()=>record('uiPageGroup',await base.uiPageGroup()),
    mediaIntervals:async ()=>record('mediaIntervals',await base.mediaIntervals()),
    activityWindow:async ()=>record('activityWindow',await base.activityWindow()),
    file:async (id:string)=>record('file',await base.file(id),id),
  });
  return {reader,calls};
}
async function readerStillCurrent(store:Store,group:Record<string,string>,calls:readonly ReaderCall[]){
  const reader=organizerReader(store,group);
  for(const call of calls){
    const value=await (call.method==='file'?await reader.file(call.captureId!):await reader[call.method]());
    if(digest([value])!==call.fingerprint)return false;
  }
  return true;
}

/** Lossless text blocks: MAX_BLOCK_TEXT is only a chunk granularity. */
class MaterialBody {
  readonly blocks:MaterialDraft['blocks']=[];
  readonly members:MaterialDraft['members']=[];
  /** Declared evidence limitations unrelated to content size. */
  readonly limitations=new Set<string>();
  addMember(record:CaptureRecord){this.members.push(member(record));return true;}
  text(id:string,text:string,memberId:string|string[],format:'plain'|'json'|'transcript'|'speech-text'='plain',locator?:Record<string,unknown>,evidenceIds?:string[],context?:MaterialEvidenceContext){
    if(!text)return;
    let position=0,part=0;
    while(position<text.length){
      let end=Math.min(text.length,position+MAX_BLOCK_TEXT);
      if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1])&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
      const slice=text.slice(position,end);
      this.blocks.push({id:part?`${id}:${part}`:id,kind:'text',format,text:slice,memberIds:Array.isArray(memberId)?memberId:[memberId],
        ...(evidenceIds?{evidenceIds}:{}),
        ...(context?{evidenceContext:context}:{}),
        ...(locator||part?{locator:{...locator,textStart:position,textEnd:end}}:{})});
      position=end;part++;
    }
  }
  asset(id:string,hash:string,mimeType:string,memberId:string,locator?:Record<string,unknown>){
    this.blocks.push({id,kind:'asset',hash,mimeType,memberIds:[memberId],...(locator?{locator}:{})});
  }
  coverage(state:'complete'|'pending'|'partial'='complete',reason?:string):MaterialDraft['coverage'] {
    return reason?{state,reason}:{state};
  }
  fidelity(base:'lossless'|'derived'='lossless',limitations:string[]=[]):MaterialDraft['fidelity'] {
    const all=[...limitations,...this.limitations];
    return {state:all.length&&base==='lossless'?'derived':base,...(all.length?{limitations:all}:{})};
  }
}

const codingExternalId=(g:Record<string,string>)=>JSON.stringify([g.provider,g.projectKey,g.sessionId]);
function imageBlocks(body:MaterialBody,record:CaptureRecord,image:ImageMaterialProjection|undefined,prefix='image'):NonNullable<MaterialDraft['artifacts']>{
  if(!image||image.archiveOnly)return [];
  const originals:NonNullable<MaterialDraft['artifacts']>=[];
  if(image.original){
    const start=body.blocks.length;
    body.text(`${prefix}:original`,JSON.stringify({originalImage:{sha256:image.original.sha256},evidenceKind:'original_image_reference',
      instruction:'This locator contains no image contents. Use read_image on this evidence ID only when OCR cannot establish the needed visual fact. Interpretation text is navigation, never original proof.'}),record.id,'json',
      {memoryImageOriginal:image.original},undefined,evidenceContext(record,'reference'));
    originals.push({key:prefix==='image'?'image-original':`${prefix}/original-image`,state:'ready',revision:image.original.sha256,blockIds:body.blocks.slice(start).map(block=>block.id)});
  }
  if(prefix.startsWith('frame/')&&record.ocrText){
    const start=body.blocks.length;body.text(`${prefix}:ocr`,record.ocrText,record.id,'plain',undefined,undefined,evidenceContext(record,'other'));
    originals.push({key:`${prefix}/ocr`,state:'ready',blockIds:body.blocks.slice(start).map(block=>block.id)});
  }
  return [...originals,...image.jobs.filter(job=>job.kind&&job.kind!=='ocr').map(job=>{
    const product=image.products.find(p=>p.name===job.name),start=body.blocks.length;
    if(product?.text)body.text(`${prefix}:${job.name}`,JSON.stringify({imageInterpretation:product.text,regions:product.regions,originalEvidence:product.evidence,productVersion:product.revision,
      evidenceKind:'model_interpretation',attribution:'Preserve the depicted author and uncertainty; this is not a verbatim original or an owner statement.'}),record.id,'json',
      {imageEvidence:product.evidence,productVersion:product.revision},undefined,evidenceContext(record,'summary'));
    return {key:prefix==='image'?`image-${job.name}`:`${prefix}/${job.name}`,state:job.state,blockIds:body.blocks.slice(start).map(b=>b.id),...(product?{revision:product.revision}:{}),...(job.reason?{reason:job.reason}:{})};
  })];
}

function fileExtractionDependency(file:MaterialOrganizerFile):{state:NonNullable<MaterialDraft['artifacts']>[number]['state'];reason?:string}{
  const job=file.job,state=job?.state==='succeeded'?'ready':['waiting','running'].includes(job?.state??'waiting')?'pending':['blocked','failed','cancelled'].includes(job?.state??'')?'failed':'unavailable';
  if(!file.image)return {state,...(job?.error?{reason:job.error}:{})};
  const ocr=file.image.jobs.find(product=>product.kind==='ocr'),known=file.image.jobs.every(product=>Boolean(product.kind));
  // Only a declared OCR stage owns text readiness. An absent/failed OCR stage
  // must not turn back into pending because independent interpretation runs.
  return {state:file.image.products.some(product=>product.kind==='ocr')?'ready':ocr?.state??(file.image.archiveOnly||known?'unavailable':state),
    reason:ocr?.reason??(!file.image.archiveOnly&&!known?job?.error??undefined:undefined)};
}

function speechMetadata({speaker,speakerAttribution,imageLocation,uncertain,overlap,transcription}:MaterialOrganizerFile['chunks'][number]){
  return {speaker,speakerAttribution,imageLocation,uncertain,overlap,transcription};
}
/** Current version of the built-in mote.source-item organizer contract. */
export const SOURCE_ITEM_ORGANIZER_VERSION = 16;

/** A source item keeps its own identity; a coding session is assembled separately. */
const sourceItem:MaterialOrganizer={
  id:'mote.source-item',version:String(SOURCE_ITEM_ORGANIZER_VERSION),slot:'source-item',
  select:r=>r.provenance&&!r.provenance.document?.coding?{sourceId:r.provenance.sourceId,externalId:r.provenance.externalId}:undefined,
  identity:g=>materialId(g.sourceId,g.externalId),
  async build(reader,g){
    const r=await reader.sourceHead();if(!r)return;
    const file=await reader.file(r.id);if(!file)return;
    const {attachments,chunks,job}=file;
    const body=new MaterialBody();body.addMember(r);
    const {text:_body,...metadata}=JSON.parse(captureText(r));
    // Expose only the observed speaker label alongside the literal body.
    // Session identifiers and arbitrary provider metadata stay on the original.
    const browser=r.provenance?.providerMeta?.browser;
    const locator=browser?.kind==='message'?{observedRole:browser.role,roleBasis:'unverified_page_label'}:undefined;
    body.text('source-record',r.ocrText,r.id,'plain',locator,undefined,evidenceContext(r));
    const sourceBodyBlocks=body.blocks.map(block=>block.id);
    const metadataStart=body.blocks.length;
    body.text('source-metadata',JSON.stringify(metadata),r.ocrText&&!r.provenance?.document?.activity?[]:r.id,'json',undefined,undefined,evidenceContext(r));
    const sourceBlocks=body.blocks.map(block=>block.id),sourceMetadataBlocks=body.blocks.slice(metadataStart).map(block=>block.id);
    if(file.transcription)body.text('transcription-notices',JSON.stringify({transcription:file.transcription}),r.id,'json',undefined,undefined,evidenceContext(r,'transcript'));
    for(const c of chunks){
      const speech=speechMetadata(c),structured=Object.values(speech).some(value=>value!==undefined);
      const text=structured?JSON.stringify(speech)+'\n'+c.text:c.text;
      // The chunk writer preserves a real media timeline across corrections.
      // A corrected-dialogue container can also contain untimed document text.
      body.text(`chunk:${c.id}`,text,r.id,structured?'speech-text':c.startMs===null?'plain':'transcript',
        {chunkId:c.id,...(c.imageLocation?{imageLocation:c.imageLocation}:{}),...(c.documentLocation?{documentLocation:c.documentLocation}:{}),...(c.startMs===null?{}:{startMs:c.startMs,endMs:c.endMs})},[c.id],
        evidenceContext(r,c.startMs===null?undefined:'transcript'));
    }
    const extractedBlocks=body.blocks.filter(block=>!sourceBlocks.includes(block.id)).map(block=>block.id);
    const imageArtifacts=imageBlocks(body,r,file.image);
    const attachedArtifacts:NonNullable<MaterialDraft['artifacts']>=[];
    let attachmentPartial=false;
    for(const {fileId,record:attached,file:processed} of file.attachedFiles??[]){
      if(!body.addMember(attached))break;
      if(processed.chunks.some(c=>c.artifact.complete===false||c.artifact.coverage==='partial'))attachmentPartial=true;
      const blockIds:string[]=[];
      if(processed.transcription){
        const id=`attachment:${fileId}:transcription-notices`;
        body.text(id,JSON.stringify({transcription:processed.transcription}),[r.id,attached.id],'json',{fileId,captureId:attached.id},undefined,evidenceContext(attached,'transcript'));
        if(body.blocks.some(block=>block.id===id))blockIds.push(id);
      }
      for(const c of processed.chunks){
        const before=body.blocks.length;
        body.text(`attachment:${fileId}:${c.id}`,JSON.stringify({attachment:{fileId,captureId:attached.id,parentCaptureId:r.id},
          ...speechMetadata(c),text:c.text}),[r.id,attached.id],'json',
          {fileId,captureId:attached.id,chunkId:c.id,...(c.imageLocation?{imageLocation:c.imageLocation}:{}),...(c.documentLocation?{documentLocation:c.documentLocation}:{}),...(c.startMs===null?{}:{startMs:c.startMs,endMs:c.endMs})},[c.id],evidenceContext(attached,c.startMs===null?'other':'transcript'));
        blockIds.push(...body.blocks.slice(before).map(b=>b.id));
      }
      const extraction=fileExtractionDependency(processed);
      attachedArtifacts.push({key:`attachment/${fileId}/text`,blockIds,state:processed.extraction?'ready':extraction.state==='ready'?'unavailable':extraction.state,...(!processed.extraction&&extraction.reason?{reason:extraction.reason}:{})});
      attachedArtifacts.push(...imageBlocks(body,attached,processed.image,`attachment/${fileId}`));
    }
    for(const attachment of attachments.filter(a=>a.mimeType.startsWith('image/')&&!(file.attachedFiles??[]).some(f=>f.fileId===a.id))){
      attachedArtifacts.push({key:`attachment/${attachment.id}/text`,state:'pending',blockIds:[],reason:'attachment_admission_pending'});
      attachedArtifacts.push({key:`attachment/${attachment.id}/understanding`,state:'pending',blockIds:[],reason:'attachment_admission_pending'});
    }
    if(file.objectHash)body.asset('original',file.objectHash,r.provenance?.mimeType??'application/octet-stream',r.id);
    for(const attachment of attachments){
      body.asset(`attachment:${attachment.id}`,attachment.hash,attachment.mimeType,r.id,
        {fileId:attachment.id,...(attachment.relativePath?{relativePath:attachment.relativePath}:{})});
    }
    const artifact=file.extraction??chunks[0]?.artifact;
    // OCR publishes an independent product: a later visual interpretation can
    // fail without invalidating that completed extraction. Other file recipes
    // may replace intermediate text (for example ASR followed by alignment).
    const {state:extractionState,reason:extractionError}=fileExtractionDependency(file);
    let state:'complete'|'pending'|'partial'='complete',reason:string|undefined;
    if(file.processingRequired){
      if(['waiting','running'].includes(job?.state??'waiting')){state='pending';reason='processing_pending';}
      else if(job?.state==='blocked'||job?.state==='failed'){state='partial';reason=`processing_${job.state}`;}
      else if(job?.state==='succeeded'&&!artifact&&!file.image?.archiveOnly){state='partial';reason='processed_body_missing';}
      else if(artifact&&(artifact.complete===false||artifact.coverage==='partial')){state='partial';reason='processor_partial';}
    }
    if(r.provenance?.document?.fileIndex&&r.provenance.document.fileIndex.coverage!=='full'){state='partial';reason='source_index_partial';}
    if(r.provenance?.document?.bodyCoverage?.state==='partial'){state='partial';reason=`source_body_${r.provenance.document.bodyCoverage.reason}`;}
    if(attachmentPartial||attachedArtifacts.some(a=>a.state!=='ready')){state='partial';reason='attachment_processing_incomplete';}
    const reference=r.provenance?.layer==='reference'||r.provenance?.layer==='derived';
    const hasSourceBody=Boolean(r.ocrText?.trim());
    // Processing readiness belongs to coverage/artifacts. Changing an unrelated
    // processor's state must not change the identity of the authored body.
    const limitations=['metadata_projected',...(reference?['original_body_not_collected']:[])];
    const activity=r.provenance?.document?.activity;
    const artifacts:MaterialDraft['artifacts']=[
      ...(activity?[{key:'daily-events',state:'ready' as const,blockIds:sourceMetadataBlocks}]:[]),
      {key:'source-record',blockIds:sourceBodyBlocks.length?sourceBodyBlocks:sourceBlocks,state:'ready'},
      {key:'source-body',blockIds:sourceBodyBlocks,state:reference||!hasSourceBody?'unavailable':'ready',
        ...(reference?{reason:'original_body_not_collected'}:!hasSourceBody?{reason:'source_body_empty'}:{})},
      ...(file.objectHash?[{key:'original',blockIds:body.blocks.filter(b=>b.id==='original').map(b=>b.id),state:'ready' as const,revision:file.objectHash}]:[]),
      // A complete intermediate ASR artifact can still be replaced by dialogue
      // alignment/turn grouping. Do not consume the raw input's one Memory grant
      // until the selected file recipe has finished publishing its output.
      ...(file.processingRequired?[{key:'extracted-text',blockIds:extractedBlocks,state:extractionState==='ready'?artifact&&artifact.complete!==false&&artifact.coverage!=='partial'?'ready' as const:'unavailable' as const:extractionState,...(!artifact&&extractionError?{reason:extractionError}:{})}]:[]),
      ...imageArtifacts,
      ...attachedArtifacts,
    ];
    const start=r.provenance?.calendar?.start??sourceContentTime(r),end=r.provenance?.calendar?.end??start;
    return {id:materialId(g.sourceId,g.externalId),kind:r.source==='file'?'mote.file':`mote.${r.source}`,schemaVersion:2,
      title:r.windowTitle||r.appName||r.source,origin:origin(g.sourceId,g.externalId,[r],{firstAt:iso(start),lastAt:iso(end)}),
      blocks:body.blocks,members:body.members,coverage:body.coverage(state,reason),artifacts,fidelity:body.fidelity('derived',limitations),
      retention:{original:!!file.objectHash||attachments.length>0||!file.processingRequired&&!reference?'retained':'unavailable',policy:'keep'}};
  },
};

// A Library view over current turns. Original source-item artifacts remain
// the sole automatic Memory inputs, each with its own receipt and grant.
const BROWSER_PAGE=128;
const conversationExternalId=(g:Record<string,string>)=>'browser-conversation:'+digest([g.deviceId,g.sessionId,g.route,g.part]);
const browserConversation:MaterialOrganizer={
  id:'mote.browser-conversation',version:'1',
  select(record){
    const p=record.provenance,browser=p?.providerMeta?.browser;
    if(!p?.uri||browser?.kind!=='message')return;
    return {sourceId:p.sourceId,deviceId:record.deviceId,sessionId:browser.sessionId,route:digest(p.uri),
      part:String(Math.floor(browser.order/BROWSER_PAGE))};
  },
  identity:g=>materialId(g.sourceId,conversationExternalId(g)),
  async build(reader,g){
    const {records}=await reader.browserConversation();
    if(records.length<2)return;
    const externalId=conversationExternalId(g),body=new MaterialBody();
    for(const record of records){
      const message=record.provenance?.providerMeta?.browser;
      if(message?.kind!=='message'||message.sessionId!==g.sessionId||digest(record.provenance?.uri)!==g.route)return;
      body.addMember(record);
      body.text('message:'+record.id,record.ocrText,record.id,'transcript',
        {observedRole:message.role,roleBasis:'unverified_page_label',turnId:message.turnId,order:message.order},
        undefined,evidenceContext(record,'transcript'));
    }
    return {id:materialId(g.sourceId,externalId),kind:'mote.browser-conversation',schemaVersion:1,
      title:records[0].windowTitle||records[0].appName||'Browser',origin:origin(g.sourceId,externalId,records,{sessionId:g.sessionId}),
      blocks:body.blocks,members:body.members,coverage:body.coverage(),fidelity:body.fidelity('derived',['observed_turns_only']),
      retention:{original:'retained',policy:'keep'}};
  },
};

const codingSession:MaterialOrganizer={
  id:'mote.coding-session',version:'3',slot:'coding-session',
  select:r=>{const c=r.provenance?.document?.coding;return c?{sourceId:r.provenance!.sourceId,provider:c.provider,projectKey:c.projectKey,sessionId:c.sessionId}:undefined;},
  identity:g=>materialId(g.sourceId,codingExternalId(g)),
  async build(reader,g){
    const {records}=await reader.codingSession();
    if(!records.length)return;
    const externalId=codingExternalId(g),body=new MaterialBody();
    for(const [index,r] of records.entries()){
      if(!body.addMember(r))break;
      body.text(`event:${r.id}`,captureText(r),r.id,'json',{newestIndex:index},undefined,evidenceContext(r,'transcript'));
    }
    const order=new Map(records.map((r,index)=>[r.id,index]));
    body.blocks.sort((a,b)=>(order.get(b.memberIds[0]!)??0)-(order.get(a.memberIds[0]!)??0));
    body.members.reverse();
    const byId=new Map(records.map(r=>[r.id,r]));
    const included=body.members.map(m=>byId.get(m.id)!).filter(Boolean);
    const project=codingProjectContext(included.map(r=>r.provenance!.document!.coding!));
    return {id:materialId(g.sourceId,externalId),kind:'mote.coding-session',schemaVersion:1,
      title:project.projectName??g.sessionId,
      origin:origin(g.sourceId,externalId,included,{provider:g.provider,projectKey:g.projectKey,sessionId:g.sessionId,...project}),
      blocks:body.blocks,members:body.members,coverage:body.coverage(),fidelity:body.fidelity('derived',['metadata_projected']),retention:{original:'retained',policy:'keep'}};
  },
};

/** Logical grouping uses only an exactly observed provider URL or item ID.
 * Every other structural record keeps immutable capture identity. */
const uiPageExternalId=(g:Record<string,string>)=>digest([g.appId,g.kind,g.identityType,g.identityValue,g.captureId]);
const uiPageObject:MaterialOrganizer={
  id:'mote.ui-page-object',version:'3',slot:'ui-page-object',priority:10,
  select(r){
    const page=r.metadata?.uiPage;if(r.source!=='ui_page'||page?.version!==3||!r.appId)return;
    const object=page.objects[0]!,identity=observedUiIdentity(r);
    return {deviceId:r.deviceId,appId:r.appId,kind:object.kind,...(identity?
      {identityType:identity.name,identityValue:identity.values[0]!.text}:{captureId:r.id})};
  },
  identity:g=>materialId(uiPageCaptureSource(g.deviceId),uiPageExternalId(g)),
  async build(reader,g){
    const {records:input}=await reader.uiPageGroup();
    const records=input.sort((a,b)=>Date.parse(a.capturedAt)-Date.parse(b.capturedAt)||(a.metadata?.captureObservation?.objectIndex??0)-(b.metadata?.captureObservation?.objectIndex??0)||a.id.localeCompare(b.id));
    if(!records.length)return;
    const body=new MaterialBody(),observations:unknown[]=[];
    const values:{name:string;source:string;text:string;members:string[]}[]=[];
    // Exact equality and contiguous suffix/prefix overlap preserve repeated
    // displays without model-free semantic object/event inference.
    for(const r of records){
      const page=r.metadata?.uiPage;if(page?.version!==3)continue;
      body.addMember(r);observations.push(uiPageObservation(r));
      for(const field of page.objects[0]!.fields){
        const prior=values.filter(value=>value.name===field.name),incoming=field.values;
        let overlap=0;
        for(let size=Math.min(prior.length,incoming.length);size>0;size--)if(incoming.slice(0,size).every((value,index)=>value.text===prior[prior.length-size+index]!.text&&value.source===prior[prior.length-size+index]!.source)){overlap=size;break;}
        for(let index=0;index<overlap;index++){const members=prior[prior.length-overlap+index]!.members;if(!members.includes(r.id))members.push(r.id);}
        for(const value of incoming.slice(overlap))values.push({name:field.name,source:value.source,text:value.text,members:[r.id]});
      }
    }
    if(!body.members.length)return;
    for(const [index,value] of values.entries())body.text(`field:${index}`,JSON.stringify({name:value.name,source:value.source,text:value.text}),value.members,'json',{field:value.name},undefined,evidenceContext(records.find(record=>record.id===value.members[0])!));
    body.text('observations',JSON.stringify(observations),records[0]!.id,'json',undefined,undefined,evidenceContext(records[0]!));
    const pages=records.map(r=>r.metadata!.uiPage!).filter(p=>p.version===3),sourceId=uiPageCaptureSource(g.deviceId),externalId=uiPageExternalId(g);
    const title=values.findLast(value=>value.name==='title')?.text??records.at(-1)!.appName??g.kind;
    return {id:materialId(sourceId,externalId),kind:'mote.ui-page-object',schemaVersion:1,title:(title||g.kind).slice(0,500),
      origin:origin(sourceId,externalId,records,{firstAt:pages.map(p=>iso(p.observations.firstAt)).sort()[0],lastAt:pages.map(p=>iso(p.observations.lastAt)).sort().at(-1)}),
      blocks:body.blocks,members:body.members,coverage:body.coverage('partial','visible_window'),
      fidelity:body.fidelity('derived',['selected_page_fields','exact_overlap_only']),retention:{original:'retained',policy:'keep'},
      artifacts:[{key:'source-body',state:'ready',blockIds:body.blocks.map(b=>b.id)}]};
  },
};

const screenGroup:MaterialOrganizer={
  id:'mote.screen-segment',version:'4',slot:'screen-segment',
  select:r=>{if(r.source!=='screen'&&r.source!=='ui_page'||r.metadata?.uiPage?.version===3)return;const row=(r as CaptureRecord&{groupKey?:string}).groupKey;return {deviceId:r.deviceId,groupKey:row??''};},
  identity:g=>g.groupKey?materialId(sourceKey('screen',g.deviceId),g.groupKey):undefined,
  async build(reader,g){
    if(!g.groupKey)return;
    const {records}=await reader.screenGroup();
    if(!records.length)return;
    const sourceId=sourceKey('screen',g.deviceId),externalId=g.groupKey,body=new MaterialBody();
    for(const r of records)body.addMember(r);
    const frameIndices=[...new Set([0,Math.floor((records.length-1)/2),records.length-1])];
    const durationMs=records.reduce((sum,r)=>sum+Math.max(0,r.durationMs??0),0);
    const applications=new Map<string,{appId:string;appName:string;samples:number;durationMs:number}>();
    const distinctOcr=new Map<string,string>();
    const imageArtifacts:NonNullable<MaterialDraft['artifacts']>=[];
    for(const r of records){
      const appId=r.appId??'',appName=r.appName??'',key=JSON.stringify([appId,appName]);
      const item=applications.get(key)??{appId,appName,samples:0,durationMs:0};
      item.samples++;item.durationMs+=Math.max(0,r.durationMs??0);applications.set(key,item);
      const ocr=(r.ocrText??'').trim().replace(/\s+/g,' ');
      if(ocr&&!distinctOcr.has(ocr))distinctOcr.set(ocr,ocr);
      imageArtifacts.push(...imageBlocks(body,r,(await reader.file(r.id))?.image,`frame/${r.id}`));
    }
    const apps=[...applications.values()].sort((a,b)=>b.durationMs-a.durationMs||a.appId.localeCompare(b.appId));
    body.text('overview',JSON.stringify({sampleCount:records.length,firstAt:sourceContentTime(records[0]!),lastAt:sourceContentTime(records.at(-1)!),
      observedDurationMs:durationMs,applicationCount:apps.length,applications:apps.slice(0,8),distinctOcrCount:distinctOcr.size,
      keyframeCount:frameIndices.length,originalsRetained:true,
      sampleQualification:'Application and OCR entries here are overview samples, not complete evidence. Complete originals remain in this material and the source archive.'}),records[0]!.id,'json',undefined,undefined,
      {observedAt:records[0]!.capturedAt,document:{timeBasis:'unknown',contentRole:'summary'}});
    for(const [index,position] of frameIndices.entries()){
      const r=records[position]!;
      body.text(`keyframe:${index}`,JSON.stringify({capturedAt:r.capturedAt,appId:r.appId,appName:r.appName,
        ocrText:(r.ocrText??'').trim().slice(0,800),hasImage:Boolean(r.blobHash)}),r.id,'json',{capturedAt:r.capturedAt},undefined,evidenceContext(r));
    }
    body.text('ocr-distinct',JSON.stringify({items:[...distinctOcr.values()].slice(0,12).map(text=>text.slice(0,500)),
      total:distinctOcr.size,truncated:distinctOcr.size>12}),records[0]!.id,'json',undefined,undefined,
      {observedAt:records[0]!.capturedAt,document:{timeBasis:'unknown',contentRole:'other'}});
    const ocrPending=records.some(r=>r.ocr?.status==='pending'),ocrFailed=records.some(r=>r.ocr?.status==='failed');
    return {id:materialId(sourceId,externalId),kind:'mote.screen-segment',schemaVersion:1,title:records.at(-1)?.appName||'Screen',
      origin:origin(sourceId,externalId,records),blocks:body.blocks,members:body.members,
      coverage:body.coverage(ocrFailed?'partial':ocrPending?'pending':'complete',ocrFailed?'ocr_failed':ocrPending?'ocr_pending':undefined),
      artifacts:[{key:'screen-observations',state:'ready'},{key:'ocr',state:ocrFailed?'failed':ocrPending?'pending':'ready',...(ocrFailed?{reason:'ocr_failed'}:ocrPending?{reason:'ocr_pending'}:{})},...imageArtifacts,
        ...(['image-original','image-ocr','image-understanding'] as const).flatMap(key=>{const selected=imageArtifacts.filter(artifact=>key==='image-original'?artifact.key.endsWith('/original-image'):key==='image-ocr'?artifact.key.endsWith('/ocr'):!artifact.key.endsWith('/original-image')&&!artifact.key.endsWith('/ocr'));return selected.length?[{key,state:selected.some(a=>a.state==='failed')?'failed' as const:selected.every(a=>a.state==='ready')?'ready' as const:'pending' as const,blockIds:selected.flatMap(a=>a.blockIds??[])}]:[];})],
      fidelity:body.fidelity('derived',['metadata_projected','screen_samples_compressed']),retention:{original:'retained',policy:'keep'}};
  },
};

/** Immutable observation identity: article overlap and screen grouping cannot
 * replace another day's event proof. Semantics remain entirely model-owned. */
const captureEvent:MaterialOrganizer={
  id:'mote.capture-event',version:'1',slot:'capture-event',
  select:r=>r.source==='ui_page'&&r.metadata?.uiPage?.version===3||r.source==='screen'&&(Boolean(r.blobHash)||Boolean(r.ocrText?.trim()&&r.ocr?.status==='completed'))?{deviceId:r.deviceId,captureId:r.id,sourceId:r.source==='ui_page'?uiPageCaptureSource(r.deviceId):sourceKey('screen',r.deviceId)}:undefined,
  identity:g=>materialId(g.sourceId,JSON.stringify(['daily-event',g.captureId])),
  async build(reader,g){
    const r=await reader.capture();if(!r)return;
    const page=r.metadata?.uiPage,structured=page?.version===3,sourceId=g.sourceId;
    const textOnlyScreen=r.source==='screen'&&!r.blobHash&&Boolean(r.ocrText?.trim()&&r.ocr?.status==='completed');
    const image=(await reader.file(r.id))?.image,body=new MaterialBody();body.addMember(r);
    body.text('observation',JSON.stringify({capture:JSON.parse(captureText(r)),...(structured?{uiPage:page}:{}),
      ...(image?{imageProducts:image.products.filter(product=>product.kind!=='ocr').map(product=>({text:product.text,evidence:product.evidence,role:'model_interpretation'}))}:{})}),r.id,'json',undefined,undefined,evidenceContext(r));
    const ready=structured||textOnlyScreen||Boolean(image&&image.jobs.length&&image.jobs.every(job=>job.state==='ready'));
    const state=ready?'ready' as const:image?.jobs.some(job=>job.state==='failed')?'failed' as const:image?.jobs.some(job=>job.state==='unavailable')?'unavailable' as const:'pending' as const;
    return {id:materialId(sourceId,JSON.stringify(['daily-event',r.id])),kind:'mote.capture-event',schemaVersion:1,title:r.windowTitle||r.appName||'Capture event',
      origin:origin(sourceId,JSON.stringify(['daily-event',r.id]),[r]),blocks:body.blocks,members:body.members,
      coverage:body.coverage(structured||textOnlyScreen?'partial':ready?'complete':'pending',structured||textOnlyScreen?'visible_window':ready?undefined:'image_processing'),
      artifacts:[{key:'daily-events',state,blockIds:body.blocks.map(block=>block.id)}],fidelity:body.fidelity('derived',['captured_observation']),retention:{original:'retained',policy:'keep'}};
  },
};

const mediaIntervals:MaterialOrganizer={
  id:'mote.media-intervals',version:'1',slot:'state-series',priority:10,
  select:record=>record.source==='media'?{deviceId:record.deviceId,appId:record.appId,mediaKey:mediaIntervalIdentity(record)}:undefined,
  identity:group=>materialId(sourceKey('state',group.deviceId),'media:'+group.mediaKey),
  async build(reader,group){
    const {records}=await reader.mediaIntervals();if(!records.length)return;
    records.sort((a,b)=>Date.parse(a.capturedAt)-a.durationMs-(Date.parse(b.capturedAt)-b.durationMs)||a.id.localeCompare(b.id));
    const body=new MaterialBody();
    const intervals:{startAt:string;endAt:string}[]=[];
    for(const record of records){
      body.addMember(record);const measured=mediaActivity([record]),end=Date.parse(record.capturedAt),start=end-measured.totalDurationMs;
      if(measured.totalDurationMs){const previous=intervals.at(-1);if(previous&&start<=Date.parse(previous.endAt))previous.endAt=new Date(Math.max(end,Date.parse(previous.endAt))).toISOString();else intervals.push({startAt:new Date(start).toISOString(),endAt:record.capturedAt});}
    }
    const measured=mediaActivity(records),last=records.at(-1)!,sessions=last.metadata?.media?.sessions??[];
    body.text('playback-interval',JSON.stringify({availability:last.metadata?.media?.status??'unknown',measuredPlaybackMs:measured.totalDurationMs,intervals,
      coverage:'observed_intervals_only',sessions:sessions.map(session=>({appId:session.appId,sessionId:session.sessionId,mediaId:session.mediaId,title:session.title,artist:session.artist,album:session.album,state:session.playbackState,visibility:session.appVisibility,playbackType:session.playbackType})),
      qualification:'Overlapping or adjacent measured intervals merge only within this exact provider/session/content/state identity. Gaps remain unknown. Provider playback is not proof of hearing, attention or completion.'}),records[0]!.id,'json',undefined,undefined,evidenceContext(last));
    for(const record of records)body.text('observation:'+record.id,captureText(record),record.id,'json',undefined,undefined,evidenceContext(record));
    const sourceId=sourceKey('state',group.deviceId),externalId='media:'+group.mediaKey;
    return {id:materialId(sourceId,externalId),kind:'mote.state-series',schemaVersion:1,title:sessions[0]?.title||last.appName||'Media',origin:origin(sourceId,externalId,records),members:body.members,blocks:body.blocks,
      coverage:body.coverage(),artifacts:[{key:'state-series',state:'ready',blockIds:body.blocks.map(block=>block.id)}],fidelity:body.fidelity('derived',['measured_intervals_only']),retention:{original:'retained',policy:'keep'}};
  },
};

const stateSeries:MaterialOrganizer={
  id:'mote.state-series',version:'2',slot:'state-series',
  select:r=>r.stateSeries||['activity','device_event'].includes(r.source)?{deviceId:r.deviceId,captureId:r.id}:undefined,
  identity:g=>materialId(sourceKey('state',g.deviceId),g.captureId),
  async build(reader,g){
    const r=await reader.capture();if(!r)return;
    const sourceId=sourceKey('state',r.deviceId),body=new MaterialBody();body.addMember(r);
    body.text('samples',captureText(r),r.id,'json',undefined,undefined,evidenceContext(r));
    return {id:materialId(sourceId,r.id),kind:'mote.state-series',schemaVersion:1,title:r.appName||r.source,
      origin:origin(sourceId,r.id,[r],{firstAt:iso(r.capturedAt),lastAt:iso(r.stateSeries?.samples.at(-1)?.at??r.capturedAt)}),
      blocks:body.blocks,members:body.members,coverage:body.coverage(),artifacts:[{key:'state-series',state:'ready'}],fidelity:body.fidelity('derived',['metadata_projected']),retention:{original:'retained',policy:'keep'}};
  },
};

/** Session-windowed cross-source organizer: aggregates high-frequency notifications,
 * measured app durations, media playback, device events, and co-occurring page/screen
 * observations into a single chronological 15-minute Material entering the shared Memory pipeline. */
const activityWindow:MaterialOrganizer={
  id:'mote.activity-window',version:'1',slot:'activity-window',
  select(r){
    if(!isActivityWindowEligible(r))return;
    const bucket=activityWindowBucket(r.capturedAt);
    return {deviceId:r.deviceId,windowKey:bucket.key,windowStart:bucket.startIso,windowEnd:bucket.endIso};
  },
  identity:g=>materialId(activityWindowCaptureSource(g.deviceId),g.windowKey),
  async build(reader,g){
    const {records}=await reader.activityWindow();
    if(!records.length||!records.some(isActivityWindowEligible))return;
    const sourceId=activityWindowCaptureSource(g.deviceId),body=new MaterialBody();
    const appDurations=new Map<string,{appId:string;appName:string;durationMs:number;samples:number}>();
    let notificationCount=0,mediaCount=0,deviceEventCount=0,pageCount=0;
    for(const r of records){
      body.addMember(r);
      if(r.source==='activity'){
        const totalMs=r.stateSeries?.samples?.length
          ?r.stateSeries.samples.reduce((sum,s)=>sum+Math.max(0,s.durationMs),0)
          :Math.max(0,r.durationMs);
        const key=r.appId||r.appName;
        const entry=appDurations.get(key)??{appId:r.appId,appName:r.appName||r.appId,durationMs:0,samples:0};
        entry.durationMs+=totalMs;
        entry.samples+=r.stateSeries?.samples?.length||1;
        appDurations.set(key,entry);
      }else if(r.source==='notification'&&isActivityWindowEligible(r)){
        notificationCount++;
        const n=r.metadata!.notification!;
        body.text(`notification:${r.id}`,JSON.stringify({
          captureId:r.id,capturedAt:r.capturedAt,source:'notification',
          appId:r.appId,appName:r.appName,
          title:n.title,text:n.text,bigText:n.bigText,subText:n.subText,textLines:n.textLines,
        }),r.id,'json',{capturedAt:r.capturedAt},undefined,evidenceContext(r));
      }else if(r.source==='media'&&r.metadata?.media?.sessions?.length){
        mediaCount++;
        body.text(`media:${r.id}`,JSON.stringify({
          captureId:r.id,capturedAt:r.capturedAt,source:'media',
          appId:r.appId,appName:r.appName,durationMs:r.durationMs,
          sessions:r.metadata.media.sessions.map(s=>({appId:s.appId,appName:s.appName,title:s.title,artist:s.artist,album:s.album,playbackState:s.playbackState})),
        }),r.id,'json',{capturedAt:r.capturedAt},undefined,evidenceContext(r));
      }else if(r.source==='device_event'&&r.metadata?.deviceEvent){
        deviceEventCount++;
        body.text(`device:${r.id}`,JSON.stringify({
          captureId:r.id,capturedAt:r.capturedAt,source:'device_event',
          deviceEvent:r.metadata.deviceEvent,
        }),r.id,'json',{capturedAt:r.capturedAt},undefined,evidenceContext(r));
      }else if((r.source==='ui_page'||r.source==='screen')&&r.ocrText?.trim()){
        pageCount++;
        body.text(`context:${r.id}`,JSON.stringify({
          captureId:r.id,capturedAt:r.capturedAt,source:r.source,
          appId:r.appId,appName:r.appName,
          ...(r.windowTitle?{windowTitle:r.windowTitle}:{}),
          ...(r.metadata?.capture?.browserUrl?{browserUrl:r.metadata.capture.browserUrl}:{}),
          ...(r.metadata?.uiPage?.version===3?{pageKind:r.metadata.uiPage.objects[0]?.kind}:{}),
          text:r.ocrText.trim().slice(0,2000),
        }),r.id,'json',{capturedAt:r.capturedAt},undefined,evidenceContext(r));
      }
    }
    const durations=[...appDurations.values()].sort((a,b)=>b.durationMs-a.durationMs||a.appId.localeCompare(b.appId));
    body.text('window-summary',JSON.stringify({
      windowStart:g.windowStart,windowEnd:g.windowEnd,deviceId:g.deviceId,
      counts:{notifications:notificationCount,media:mediaCount,deviceEvents:deviceEventCount,pages:pageCount,activityApps:durations.length},
      appDurations:durations.slice(0,20),
    }),records.map(r=>r.id),'json',undefined,undefined,{observedAt:g.windowEnd,document:{timeBasis:'recorded',contentRole:'summary'}});
    if(!body.blocks.length)return;
    const title=`Activity window ${g.windowStart.slice(0,16).replace('T',' ')}`;
    return {
      id:materialId(sourceId,g.windowKey),kind:'mote.activity-window',schemaVersion:1,title,
      origin:origin(sourceId,g.windowKey,records,{firstAt:g.windowStart,lastAt:g.windowEnd}),
      blocks:body.blocks,members:body.members,coverage:body.coverage(),
      artifacts:[{key:'daily-events',state:'ready',blockIds:body.blocks.map(b=>b.id)}],
      fidelity:body.fidelity('derived',['window_aggregated_observations']),
      retention:{original:'retained',policy:'keep'},
    };
  },
};

const authored:MaterialOrganizer={
  id:'mote.authored-record',version:'4',slot:'authored-record',
  select:r=>r.provenance||['screen','ui_page','activity','media','device_event'].includes(r.source)?undefined:{deviceId:r.deviceId,captureId:r.id},
  identity:g=>materialId(sourceKey('authored',g.deviceId),g.captureId),
  async build(reader,g){
    const r=await reader.capture();if(!r)return;
    const sourceId=sourceKey('authored',r.deviceId),body=new MaterialBody();body.addMember(r);
    body.text('record',r.ocrText,r.id,'plain',undefined,undefined,evidenceContext(r,r.source==='note'?'authored':undefined));
    if(r.metadata?.noteOrigin?.text)body.text('shared-original',r.metadata.noteOrigin.text,r.id,'plain',undefined,undefined,evidenceContext(r,'reference'));
    const {text:_body,...metadata}=JSON.parse(captureText(r));
    if(metadata.noteOrigin){const {text:_shared,...origin}=metadata.noteOrigin;metadata.noteOrigin=origin;}
    body.text('record-metadata',JSON.stringify(metadata),r.ocrText?[]:r.id,'json',undefined,undefined,evidenceContext(r,r.source==='note'?'authored':undefined));
    const file=await reader.file(r.id);if(!file)return;
    for(const attachment of file.attachments)body.asset(`attachment:${attachment.id}`,attachment.hash,attachment.mimeType,r.id,{fileId:attachment.id,...(attachment.relativePath?{relativePath:attachment.relativePath}:{})});
    const artifacts:NonNullable<MaterialDraft['artifacts']>=[{key:'authored-record',state:'ready'}];
    for(const {record:attached,file:processed} of file.attachedFiles??[]){
      if(!body.addMember(attached))break;
      if(processed.extraction?.complete===false||processed.extraction?.coverage==='partial'||processed.chunks.some(chunk=>chunk.artifact.complete===false||chunk.artifact.coverage==='partial'))body.limitations.add('attachment_processing_incomplete');
      if(processed.objectHash)body.asset(`record-attachment:${attached.id}`,processed.objectHash,attached.provenance?.mimeType??'application/octet-stream',attached.id);
      const blockIds:string[]=[];
      for(const chunk of processed.chunks){
        const before=body.blocks.length;
        body.text(`record-attachment:${attached.id}:${chunk.id}`,chunk.text,[r.id,attached.id],chunk.startMs===null?'plain':'transcript',
          {captureId:attached.id,chunkId:chunk.id,...(chunk.startMs===null?{}:{startMs:chunk.startMs,endMs:chunk.endMs})},[chunk.id],evidenceContext(attached,chunk.startMs===null?'reference':'transcript'));
        blockIds.push(...body.blocks.slice(before).map(block=>block.id));
      }
      artifacts.push({key:`attachment/${attached.id}/text`,blockIds,state:processed.extraction?'ready':['failed','blocked'].includes(processed.job?.state??'')?'failed':['waiting','running'].includes(processed.job?.state??'waiting')?'pending':'unavailable'});
      artifacts.push(...imageBlocks(body,attached,processed.image,`attachment/${attached.id}`));
    }
    if((file.attachedFiles?.length??0)!==(r.metadata?.attachments?.length??0))body.limitations.add('attachment_unavailable');
    const partial=artifacts.some(item=>item.state!=='ready')||body.limitations.has('attachment_processing_incomplete')||body.limitations.has('attachment_unavailable');
    return {id:materialId(sourceId,r.id),kind:`mote.${r.source}`,schemaVersion:2,title:r.windowTitle||r.metadata?.notification?.title?.slice(0,500)||r.appName||r.source,
      origin:origin(sourceId,r.id,[r]),blocks:body.blocks,members:body.members,coverage:body.coverage(partial?'partial':'complete'),artifacts,fidelity:body.fidelity('derived',['metadata_projected']),retention:{original:'retained',policy:'keep'}};
  },
};

export class MaterialOrganizerRegistry {
  private organizers=new Map<string,MaterialOrganizer>();
  constructor(private readonly onRegister?:(organizer:MaterialOrganizer)=>void){}
  register(organizer:MaterialOrganizer){
    if(!/^[a-z0-9.-]+$/.test(organizer.id)||!organizer.version||this.organizers.has(organizer.id)||
      organizer.slot!==undefined&&!/^[a-z0-9.-]+$/.test(organizer.slot)||
      organizer.priority!==undefined&&(!Number.isSafeInteger(organizer.priority)||Math.abs(organizer.priority)>1000))throw Error('Invalid or duplicate material organizer');
    this.organizers.set(organizer.id,organizer);
    try{this.onRegister?.(organizer);}catch(error){this.organizers.delete(organizer.id);throw error;}
    return ()=>{if(this.organizers.get(organizer.id)===organizer)this.organizers.delete(organizer.id);};
  }
  get(id:string){return this.organizers.get(id);}
  select(record:CaptureRecord){
    const candidates=[...this.organizers.values()].flatMap(organizer=>{const group=organizer.select(record);return group?[{organizer,group:canonicalGroup(group)}]:[]});
    candidates.sort((a,b)=>(b.organizer.priority??0)-(a.organizer.priority??0)||a.organizer.id.localeCompare(b.organizer.id));
    const exclusive=candidates.filter(candidate=>candidate.organizer.exclusive);
    if(exclusive.length){if(exclusive.length>1&&(exclusive[0].organizer.priority??0)===(exclusive[1].organizer.priority??0))throw Error('Ambiguous exclusive material organizers');return [exclusive[0]];}
    const selected=new Map<string,(typeof candidates)[number]>();
    for(const candidate of candidates){
      const slot=candidate.organizer.slot??candidate.organizer.id,prior=selected.get(slot);
      if(prior){if((prior.organizer.priority??0)===(candidate.organizer.priority??0))throw Error(`Ambiguous material organizer slot: ${slot}`);continue;}
      selected.set(slot,candidate);
    }
    return [...selected.values()];
  }
  list(){return [...this.organizers.values()].map(({id,version,slot,priority,exclusive})=>({id,version,slot:slot??id,priority:priority??0,exclusive:Boolean(exclusive)}));}
}

type OrganizerJobInput=Record<string,unknown>&{groupKey:string;organizerId:string;version:string;group:Record<string,string>;materialId:string;generation:number;checkpoint:number;active:boolean;sourceChanged?:boolean;recipe?:SourceItemRecipePin};
type OrganizerResult={draft:MaterialDraft|undefined;calls:ReaderCall[];pinnedSourceHead?:string};
type OrganizerGroupRow={group_key:string;organizer_id:string;version:string;group_json:string;material_id:string;generation:number;checkpoint:number;active:number};
const ORGANIZER_STEP='material.organizer';

/** Cursors discover work; the shared execution engine alone commits materials.
 * Quiesce fences every accepted generation before draining so a deactivated
 * organizer cannot publish an old result from a long-running backlog. */
export class MaterialOrganizerRuntime {
  readonly registry:MaterialOrganizerRegistry;
  readonly executor:ExecutionEngine;
  private readonly ownsExecutor:boolean;
  private readonly ownedIndex:MaterialStore['index'];
  private closing?:Promise<void>;
  readonly sourceItemRecipes:SourceItemRecipeCatalog;
  private readonly failures=new Map<string,unknown>();
  private running?:Promise<void>;
  private afterTick?:()=>void|Promise<void>;
  private closed=false;
  private accepting=true;
  private unregister:()=>Promise<void>;
  private initialized=false;
  private readonly registrations=new Set<MaterialOrganizer>();
  constructor(private readonly store:Store,readonly materials:MaterialStore,additionalOrganizers:MaterialOrganizer[]=[],executor?:ExecutionEngine,private readonly memoryWork?:Pick<MaterialMemoryWork,'observe'|'withdraw'>){
    new ArchivedFileStore(store);
    this.sourceItemRecipes=new SourceItemRecipeCatalog(store,sourceItem.version);
    this.ownsExecutor=!executor;this.executor=executor??new ExecutionEngine(store);
    const index=materials.bindIndexEngine(this.executor);this.ownedIndex=this.ownsExecutor?index:undefined;
    this.unregister=this.executor.register({kind:ORGANIZER_STEP,pool:'material-organizer',concurrency:()=>8,policy:EXECUTION_POLICIES.deterministic,timeoutMs:900000,
      resourceKeys:step=>[`material:${(step.input as OrganizerJobInput).materialId}`],
      validate:async step=>!this.closed&&await this.valid(step),
      execute:async(step,signal)=>{try{
        signal.throwIfAborted();const input=step.input as OrganizerJobInput;
        if(!input.active)return {draft:undefined,calls:[]} satisfies OrganizerResult;
        const organizer=this.registry.get(input.organizerId);
        if(!organizer||organizer.version!==input.version)throw new ExecutionFailure('stale','organizer_changed');
        const pinnedSourceHead=input.group.sourceId&&input.group.externalId?
          await this.readSourceHead(input.group.sourceId,input.group.externalId,signal):undefined;
        const {reader,calls}=recordingReader(store,input.group,pinnedSourceHead),draft=await organizer.build(reader,input.group);
        signal.throwIfAborted();
        if(draft&&draft.id!==input.materialId)throw Error('Ambiguous material organizer identity');
        return {draft,calls,...(pinnedSourceHead?{pinnedSourceHead:pinnedSourceHead.id}:{})} satisfies OrganizerResult;
      }catch(error){this.failures.set(step.id,error);throw error;}},
      commit:async (step,result)=>{try{
        const input=step.input as OrganizerJobInput,prepared=result as OrganizerResult;
        // ExecutionEngine revalidates this generation inside the commit
        // transaction. The reader additionally owns the actual reads used.
        if(this.closed||!this.accepting||!await readerStillCurrent(store,input.group,prepared.calls))throw new ExecutionFailure('stale','input_changed');
        if(prepared.pinnedSourceHead&&input.group.sourceId&&input.group.externalId){
          const raw=new CaptureRawReader(store,{mayReadSource:id=>id===input.group.sourceId,
            mayReadGroup:(id,external)=>id===input.group.sourceId&&external===input.group.externalId,mayListKind:()=>false});
          if(await raw.currentRefForItem(input.group.sourceId,input.group.externalId)!==captureRawRef(prepared.pinnedSourceHead))
            throw new ExecutionFailure('stale','source_head_changed');
        }
        const other=await store.db.get("SELECT 1 FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=$1 AND content_text!=$2 AND current LIMIT 1",[input.materialId,input.groupKey]);
        if(input.active&&other)throw Error('Ambiguous material organizer identity');
        if(prepared.draft){
          const prior=await materials.get(input.materialId);
          if(!prior&&(await store.db.get("SELECT CASE WHEN current=false THEN 1 ELSE 0 END AS retired FROM material_state WHERE id='mh:'||$1 AND kind='material_head'",[input.materialId]) as {retired:number}|undefined)?.retired)await materials.forget(input.materialId);
          await materials.publish(prepared.draft,{expectedRevision:prior?.revision??null,processingStateTransition:input.organizerId===sourceItem.id});
          await materials.setSearchable(input.materialId,true);
          if(input.organizerId===sourceItem.id){
            const artifacts=prepared.draft.artifacts??[],image=artifacts.some(item=>item.key==='image-original');
            // Preserve pending OCR as a dependency before claiming the raw
            // input. Otherwise the frozen scope contains only image locators,
            // even when original-pixel disclosure is disabled for Memory.
            const required=image?['image-original',...artifacts.filter(item=>item.key==='extracted-text'&&(item.state==='pending'||item.state==='ready'&&item.blockIds?.length)).map(item=>item.key)]:[artifacts.some(item=>item.key==='original')?'extracted-text':'source-body'];
            const attachments=artifacts.filter(item=>item.key.startsWith('attachment/')&&(item.key.endsWith('/original-image')||item.key.endsWith('/text')&&(item.state==='pending'||item.state==='ready'&&item.blockIds?.length))).map(item=>item.key);
            const selected=prepared.pinnedSourceHead?await this.claimedImageRequirements(input.materialId,prepared.pinnedSourceHead,[...required,...attachments]):[...required,...attachments];
            const activity=Boolean(prepared.pinnedSourceHead&&(await capture(store,prepared.pinnedSourceHead))?.provenance?.document?.activity);
            if(prepared.pinnedSourceHead)await this.memoryWork?.observe(input.materialId,activity?['daily-events']:selected,{
              inputKey:prepared.pinnedSourceHead,change:input.sourceChanged?'source':'rebuild',
              ...(activity?{recipeIds:DAILY_EVENT_RECIPE_IDS}:{excludeRecipeIds:DAILY_EVENT_RECIPE_IDS}),
            });
          }else if(input.organizerId===uiPageObject.id){
            const last=prepared.draft.members.at(-1)?.id;
            if(last)await this.memoryWork?.observe(input.materialId,['source-body'],{inputKey:last,change:input.sourceChanged?'source':'rebuild',excludeRecipeIds:DAILY_EVENT_RECIPE_IDS},15000);
          }else if(input.organizerId===screenGroup.id){
            const last=prepared.draft.members.at(-1)?.id;
            if(last)await this.memoryWork?.observe(input.materialId,await this.claimedImageRequirements(input.materialId,last,prepared.draft.artifacts?.some(item=>item.key==='image-original')?['image-original',...(prepared.draft.artifacts?.some(item=>item.key==='image-ocr')?['image-ocr']:[])]:['ocr']),{inputKey:last,change:input.sourceChanged?'source':'rebuild',excludeRecipeIds:DAILY_EVENT_RECIPE_IDS},15000);
          }else if(input.organizerId===captureEvent.id){
            await this.memoryWork?.observe(input.materialId,['daily-events'],{inputKey:input.group.captureId,change:input.sourceChanged?'source':'rebuild',recipeIds:DAILY_EVENT_RECIPE_IDS},15000);
          }else if(input.organizerId===activityWindow.id){
            const lastEligible=(await asyncFind([...prepared.draft.members].reverse(),async m=>{const rec=await capture(store,m.id);return Boolean(rec&&isActivityWindowEligible(rec));}))?.id;
            if(lastEligible)await this.memoryWork?.observe(input.materialId,['daily-events'],{inputKey:lastEligible,change:input.sourceChanged?'source':'rebuild',recipeIds:DAILY_EVENT_RECIPE_IDS},60000);
          }else if(input.organizerId===authored.id&&prepared.draft.kind==='mote.note'){
            const artifacts=prepared.draft.artifacts??[];
            const required=['authored-record',...artifacts.filter(item=>item.key.startsWith('attachment/')&&(item.key.endsWith('/original-image')||item.key.endsWith('/text')&&(item.state==='pending'||item.state==='ready'&&item.blockIds?.length))).map(item=>item.key)];
            const last=prepared.draft.members[0]?.id;
            if(last)await this.memoryWork?.observe(input.materialId,await this.claimedImageRequirements(input.materialId,last,required),{inputKey:last,change:input.sourceChanged?'source':'rebuild',excludeRecipeIds:DAILY_EVENT_RECIPE_IDS});
          }
        }else if(!other){
          const prior=await materials.get(input.materialId);if(prior)await materials.retire(input.materialId,{expectedRevision:prior.revision});
          await this.memoryWork?.withdraw(input.materialId);
        }
      }catch(error){this.failures.set(step.id,error);throw error;}},
      classify:error=>error instanceof ExecutionFailure?error:new ExecutionFailure('permanent','organizer_failed'),
    });
    try{
      this.registry=new MaterialOrganizerRegistry(organizer=>this.registrations.add(organizer));
      for(const organizer of [sourceItem,browserConversation,codingSession,uiPageObject,screenGroup,captureEvent,activityWindow,mediaIntervals,stateSeries,authored])this.registry.register(organizer);
      for(const organizer of additionalOrganizers)this.registry.register(organizer);

    }catch(error){
      // A rejected plugin organizer must not leave this activation's handler or
      // owned executor/index bound to an object that never became usable.
      void this.close().catch(()=>{});
      throw error;
    }
  }
  async initialize(){
    if(this.initialized&&!this.registrations.size)return;
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['material:organizers']);
      await tx.run(`INSERT INTO runtime_state(key,value)
        SELECT 'material-organizer-cursor',coalesce(max(seq),0)::text FROM changes ON CONFLICT DO NOTHING`);
      // Restore missing projection membership from the durable generation.
      // Preserve execution receipts and never resurrect a scrubbed input.
      if(!this.initialized){
        const repaired=await tx.all<{operation_id:string}>(`UPDATE jobs j SET slot='organize',
          generation=j.input->>'generation',active=(j.input->>'generation'=g.metadata_json->>'generation')
          FROM pipeline_work_queue g WHERE g.kind='mo_group' AND g.content_text=j.input->>'groupKey'
            AND j.kind=$1 AND j.slot='' AND j.generation='' AND j.input->>'generation' IS NOT NULL
            AND j.operation_id='material-organizer:'||g.content_text RETURNING j.operation_id`,[ORGANIZER_STEP]);
        if(repaired.length)await publishOperations(this.store.db,repaired.map(row=>row.operation_id));
      }
      const fresh=await this.cursor()===0;
      const pending=[...this.registrations];
      for(const organizer of pending){
        if(this.registry.get(organizer.id)!==organizer)continue;
        await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,current)
          VALUES($1,$2,'mo_backfill',$3,'0',$4) ON CONFLICT(id) DO UPDATE SET
          revision=excluded.revision,content_text='0',current=excluded.current,metadata_json='{"rebuild":true}',updated_at=now()
          WHERE pipeline_work_queue.revision<>excluded.revision`,
          ['mo_bf:'+organizer.id,organizer.id,organizer.version,fresh]);
      }
      tx.afterCommit(()=>{
        for(const organizer of pending)this.registrations.delete(organizer);
        this.initialized=true;
      });
    });
  }
  /** Optional late OCR and vision results cannot replace an admitted set of inputs. */
  private async claimedImageRequirements(materialId:string,inputKey:string,proposed:string[]):Promise<string[]>{
    if(!this.memoryWork||!proposed.some(key=>key==='image-original'||key.endsWith('/original-image')))return proposed;
    const prior=await this.store.db.get("SELECT (metadata_json#>>'{source_required_json}') AS source_required_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1 AND content_text=$2 AND (metadata_json#>>'{job_id}') IS NOT NULL ORDER BY created_at,id LIMIT 1",[materialId,inputKey]);
    return prior?JSON.parse(String(prior.source_required_json)):proposed;
  }
  private async cursor(){return Number((await this.store.db.get("SELECT value FROM runtime_state WHERE key='material-organizer-cursor'"))?.value??0);}
  /** A fresh activation restores stale work once the change/backfill backlog is
   * empty. Groups fenced by quiesce or a recipe epoch keep their exact inputs;
   * a new generation revalidates them before anything can publish. */
  private readonly repairedGenerations=new Set<string>();
  private lastRepairStaleSignature='';
  private async hasBacklog(){
    const db=this.store.db;
    return await db.get('SELECT 1 FROM changes WHERE seq>$1 LIMIT 1',[await this.cursor()])||
      await db.get("SELECT 1 FROM pipeline_work_queue WHERE kind IN ('mo_backfill','mo_digest') AND current=false LIMIT 1");
  }
  private async repairStale({signature,ids}:Awaited<ReturnType<typeof organizerRepairs>>){
    const db=this.store.db;
    const rows=ids.length?(await db.all(`SELECT metadata_json::text FROM pipeline_work_queue
      WHERE id=ANY($1::text[]) AND kind='mo_group' AND current LIMIT 500`,[ids])).map(r=>JSON.parse(String(r.metadata_json)) as OrganizerGroupRow):[];
    if(!rows.length){this.lastRepairStaleSignature=signature;return [];}
    const candidates=rows.filter(prior=>!this.repairedGenerations.has(`${prior.group_key}:${prior.generation}`));
    if(!candidates.length){this.lastRepairStaleSignature=signature;return [];}
    return db.transaction(async tx=>{
      const committedRepairs:string[]=[],steps:string[]=[];
      await lockEvidence(tx,['material:organizers']);
      const nowIso=new Date().toISOString();
      for(const prior of candidates){
        const live=await tx.get("SELECT revision FROM pipeline_work_queue WHERE id=$1 AND current AND (metadata_json->>'generation')::bigint=$2 FOR UPDATE",['mo_grp:'+prior.group_key,prior.generation]);
        if(!live)continue;
        const attempt=`${prior.group_key}:${prior.generation}`;
        if(this.repairedGenerations.has(attempt))continue;
        const step=await this.executor.get(digest([ORGANIZER_STEP,prior.group_key,prior.generation]));
        if(step?.state!=='superseded')continue;
        const organizer=this.registry.get(prior.organizer_id);
        if(!organizer||organizer.version!==prior.version)continue;
        const group=canonicalGroup(JSON.parse(prior.group_json) as Record<string,string>);
        if(organizer.identity(group)!==prior.material_id)continue;
        const mapped=await db.all("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='mo_input' AND revision=$1 AND content_text=$2",[prior.organizer_id,prior.group_json]) as {capture_id:string}[];
        if(!await asyncSome(mapped,async row=>(await this.selectedFor(row.capture_id)).some(value=>value.organizer.id===prior.organizer_id&&JSON.stringify(value.group)===prior.group_json)))continue;
        let recipe:SourceItemRecipePin|undefined;
        if(prior.organizer_id===sourceItem.id)try{recipe=await this.sourceItemRecipes.resolveForSourceId(group.sourceId);}catch{continue;}
        const sourceChanged=Boolean((step.input as OrganizerJobInput).sourceChanged),groupJson=JSON.stringify(group);
        const input:OrganizerJobInput={groupKey:prior.group_key,organizerId:prior.organizer_id,version:prior.version,group,materialId:prior.material_id,
          generation:prior.generation+1,checkpoint:prior.checkpoint,active:true,...(sourceChanged?{sourceChanged:true}:{}),...(recipe?{recipe}:{})};
        const replayDigest=digest([prior.organizer_id,groupJson,prior.material_id,prior.version,true,prior.checkpoint,recipe??null,sourceChanged,
          mapped.map(row=>row.capture_id).sort()]);
        committedRepairs.push(attempt,`${prior.group_key}:${input.generation}`);
        await db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{generation}',to_jsonb($1::bigint)),updated_at=$2 WHERE id=$3 AND kind='mo_group'",[input.generation,nowIso,`mo_grp:${prior.group_key}`]);
        await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'mo_digest',$3,$4,'{}',true,$5,$6)
          ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,current=true,updated_at=excluded.updated_at`,[`mo_dig:${prior.group_key}`,prior.group_key,String(input.generation),replayDigest,nowIso,nowIso]);
        const id=digest([ORGANIZER_STEP,prior.group_key,input.generation]);
        await this.executor.enqueue(`material-organizer:${prior.group_key}`,ORGANIZER_STEP,input,{id,generation:{slot:'organize',version:String(input.generation)}});
        steps.push(id);
      }
      tx.afterCommit(()=>{
        for(const marker of committedRepairs)this.repairedGenerations.add(marker);
        if(!committedRepairs.length)this.lastRepairStaleSignature=signature;
      });
      return steps;
    });
  }
  private async selectedFor(captureId:string){
    const record=await capture(this.store,captureId);
    if(!record||!await current(this.store,record.id)||!await fileAttachmentAvailable(this.store,record.id))return [];
    return this.selectRecord(record);
  }
  private async selectRecord(record:CaptureRecord,attachment=true){
    return await asyncMap((await asyncFilter(this.registry.select(record),async ({organizer,group})=>organizer!==sourceItem||!await this.materials.isHostDerived(group.sourceId!,group.externalId!))),async ({organizer,group})=>{
      if(organizer===screenGroup)group.groupKey=observationKey(record);
      if(organizer===sourceItem&&attachment){const parent=(await fileAttachmentParent(this.store,record.id))?.record.provenance;if(parent)group={sourceId:parent.sourceId,externalId:parent.externalId};}
      return {organizer,group:canonicalGroup(group)};
    });
  }
  private async readSourceHead(sourceId:string,externalId:string,signal:AbortSignal){
    const raw=new CaptureRawReader(this.store,{
      mayReadSource:id=>id===sourceId,
      mayReadGroup:(id,external)=>id===sourceId&&external===externalId,
      mayListKind:()=>false,
    });
    signal.throwIfAborted();
    const snapshot=await raw.snapshotForItem(sourceId,externalId);
    if(!snapshot)throw new ExecutionFailure('stale','source_head_unavailable');
    return snapshot.capture;
  }

  private async retryReadyRetirements(){
    const ids:string[]=[];
    for(const row of await this.store.db.all(`SELECT e.id FROM jobs e WHERE e.kind=$1 AND e.state='blocked' AND e.error='dependency_failed'
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(e.depends_on) d JOIN jobs parent ON parent.id=d.value
        WHERE parent.state!='succeeded') AND (e.input->>'active')::boolean=false LIMIT 500`,[ORGANIZER_STEP]) as {id:string}[]){
      const step=await this.executor.get(row.id),input=step?.input as OrganizerJobInput|undefined;
      if(step&&input&&!input.active&&await this.valid(step)){this.failures.delete(row.id);await this.executor.retry(row.id);ids.push(row.id);}
    }
    return ids;
  }
  private async valid(step:ExecutionStep){
    if(!this.accepting)return false;
    const input=step.input as OrganizerJobInput,db=this.store.db;
    if(!input||!input.groupKey||!input.materialId||!Number.isSafeInteger(input.generation)||!Number.isSafeInteger(input.checkpoint))return false;
    const row=(await db.get<{metadata_json:OrganizerGroupRow}>("SELECT metadata_json FROM pipeline_work_queue WHERE id=$1 AND kind='mo_group'",['mo_grp:'+input.groupKey]))?.metadata_json;
    if(!row||row.organizer_id!==input.organizerId||row.version!==input.version||row.group_json!==JSON.stringify(canonicalGroup(input.group))||
      row.material_id!==input.materialId||row.generation!==input.generation||row.checkpoint!==input.checkpoint||Boolean(row.active)!==input.active)return false;
    const organizer=this.registry.get(input.organizerId);
    if(input.active&&(!organizer||organizer.version!==input.version||organizer.identity(input.group)!==input.materialId))return false;
    if(input.active&&input.organizerId===sourceItem.id){
      if(!input.group.sourceId||!input.recipe)return false;
      try{
        const pin=await this.sourceItemRecipes.resolveForSourceId(input.group.sourceId);
        if(pin.recipeId!==input.recipe.recipeId||pin.version!==input.recipe.version||pin.sourceKind!==input.recipe.sourceKind||
          pin.definitionFingerprint!==input.recipe.definitionFingerprint||pin.configFingerprint!==input.recipe.configFingerprint)return false;
      }catch{return false;}
    }
    const mapped=await db.all("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='mo_input' AND revision=$1 AND content_text=$2",[input.organizerId,row.group_json]) as {capture_id:string}[];
    if(Boolean(mapped.length)!==input.active)return false;
    // Revalidate the current evidence at each fence. Read bounded pages so
    // long sessions do not spend their lease on per-event round trips.
    for(let offset=0;offset<mapped.length;offset+=250){
      const ids=mapped.slice(offset,offset+250).map(entry=>entry.capture_id);
      const records=await this.store.evidence(ids);
      if(records.length!==ids.length)return false;
      const attachments=await fileAttachmentVersions(this.store,ids);
      for(const record of records){
        if(attachments.has(record.id)&&!await fileAttachmentAvailable(this.store,record.id))return false;
        if(!(await this.selectRecord(record,attachments.has(record.id))).some(value=>value.organizer.id===input.organizerId&&JSON.stringify(value.group)===row.group_json))return false;
      }
    }
    // A new capture, tombstone or file artifact may arrive before discovery.
    // Reject only changes that could alter this group; unrelated writes proceed.
    if(await db.get(`SELECT 1 FROM changes c JOIN pipeline_work_queue m ON m.item_id=c.id AND m.kind='mo_input'
      WHERE c.seq>$1 AND m.revision=$2 AND m.content_text=$3 LIMIT 1`,[input.checkpoint,input.organizerId,row.group_json]))return false;
    if(input.organizerId===authored.id&&await db.get(`SELECT 1 FROM changes c JOIN items parent ON parent.id=$1 AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL
      WHERE c.seq>$2 AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(parent.payload_json#>'{metadata,attachments}') a WHERE a.value=c.id) LIMIT 1`,[input.group.captureId,input.checkpoint]))return false;
    // The built-in source item has an exact declared identity. Unrelated source
    // backlog cannot join that group; do not run every organizer selector for
    // every later source on every lease check. Attachment children can join the
    // parent's group, so retain their host lineage as a conservative candidate.
    // Plugins retain the general selector path rather than inheriting this rule.
    const pendingIds=organizer===sourceItem
      ?(await db.all(`SELECT c.id FROM items original JOIN changes c ON c.id=original.id
          WHERE original.fingerprint IS NOT NULL AND original.deleted_at IS NULL AND c.seq>$1 AND original.source_id=$2 AND original.external_id=$3
        UNION
        SELECT c.id FROM items parent JOIN evidence_links l ON l.owner_type='file' AND l.owner_id=parent.id AND l.target_type='item' AND l.role='file_evidence' JOIN changes c ON c.id=l.target_id
          WHERE parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL AND c.seq>$4 AND parent.source_id=$5 AND parent.external_id=$6`,[input.checkpoint,input.group.sourceId,input.group.externalId,input.checkpoint,input.group.sourceId,input.group.externalId]) as {id:string}[]).map(row=>row.id)
      :[...new Set((await db.all('SELECT id FROM changes WHERE seq>$1',[input.checkpoint]) as {id:string}[]).map(row=>row.id))];
    for(const id of pendingIds){
      if((await this.selectedFor(id)).some(value=>value.organizer.id===input.organizerId&&JSON.stringify(value.group)===row.group_json))return false;
    }
    return true;
  }
  async status(){
    await this.initialize();
    const cursor=await this.cursor();
    const pendingChanges=(await this.store.db.get('SELECT COUNT(*) n FROM changes WHERE seq>$1',[cursor]) as {n:number}).n;
    const stepCounts:Record<string,number>={waiting:0,running:0,blocked:0,failed:0,succeeded:0,cancelled:0,stale:0};
    // Membership is the shared authority for current progress. History remains
    // readable, and a shared/parent membership must not multiply a step.
    for(const row of await this.store.db.all(`SELECT state,count(*) n FROM jobs WHERE kind=$1 AND active GROUP BY state`,[ORGANIZER_STEP]))stepCounts[String(row.state)]=Number(row.n);
    const pendingSteps=stepCounts.waiting+stepCounts.running;
    const backfills=await this.store.db.all("SELECT item_id AS id,revision AS version,CAST(content_text AS BIGINT) AS \"cursorRowid\",current AS complete FROM pipeline_work_queue WHERE kind='mo_backfill' ORDER BY item_id") as {id:string;version:string;cursorRowid:number;complete:boolean}[];
    return {cursor,pendingChanges,pendingSteps,blockedSteps:stepCounts.blocked,failedSteps:stepCounts.failed,stepCounts,organizers:this.registry.list(),backfills:backfills.map(row=>({...row,complete:Boolean(row.complete)}))};
  }
  private async discover(limit:number){
    const batchSize=Math.max(1,Math.min(limit,500));
    return await this.store.db.transaction(async db=>{
      await lockEvidence(db,['material:organizers']);
      const stepIds:string[]=[];
      const cursor=await this.cursor();
      const rows=await db.all<{seq:number;id:string}>('SELECT seq,id FROM changes WHERE seq>$1 ORDER BY seq LIMIT $2',[cursor,batchSize]);
      const backfills=await db.all<{id:string;version:string;cursorRowid:number;rebuild:boolean}>(`SELECT item_id AS id,revision AS version,
        metadata_json @> '{"rebuild":true}' AS rebuild,
        content_text::bigint AS "cursorRowid" FROM pipeline_work_queue WHERE kind='mo_backfill' AND NOT current ORDER BY item_id`);
      const backfill=backfills.find(row=>this.registry.get(row.id)?.version===row.version);
      const backfillRows=backfill?await db.all<{seq:number;id:string}>(`SELECT ingest_seq AS seq,id FROM items WHERE ingest_seq>$1
        AND fingerprint IS NOT NULL AND deleted_at IS NULL ORDER BY ingest_seq LIMIT $2`,[backfill.cursorRowid,batchSize]):[];
      let changedIds=[...new Set([...rows.map(row=>row.id),...backfillRows.map(row=>row.id)])];
      // Note attachments keep their own file processing identity. Rebuild each
      // exact referring note on completion, failure or withdrawal of that file.
      if(changedIds.length){
        const noteParents=await db.all(`SELECT note.id FROM items note
          CROSS JOIN LATERAL jsonb_array_elements_text(note.payload_json#>'{metadata,attachments}') attached
          JOIN unnest($1::text[]) WITH ORDINALITY changed(id,ordinal) ON attached.value=changed.id
          WHERE note.fingerprint IS NOT NULL AND note.deleted_at IS NULL AND note.capture_source='note'
          ORDER BY changed.ordinal,note.ingest_seq`,[changedIds]);
        // A new head can withdraw an attachment without changing the file
        // itself. Re-select its previous children before validating the group.
        const children=await db.all<{target_id:string}>(`SELECT target_id FROM evidence_links
          WHERE owner_type='file' AND role='file_evidence' AND target_type='item'
          AND owner_id=ANY($1::text[]) ORDER BY target_id`,[changedIds]);
        changedIds=[...new Set([...changedIds,...noteParents.map(row=>String(row.id)),...children.map(row=>row.target_id)])];
      }
      const changedSourceIds=new Set(rows.map(row=>row.id));
      const touched=new Map<string,{organizerId:string;group:Record<string,string>;priorMaterialId:string|null;sourceChanged:boolean}>();
      const replacements=new Map<string,Set<string>>();
      const touch=(organizerId:string,group:Record<string,string>,priorMaterialId:string|null=null,sourceChanged=false)=>{
        const key=digest([organizerId,group]),prior=touched.get(key);
        touched.set(key,{organizerId,group,priorMaterialId:prior?.priorMaterialId??priorMaterialId,sourceChanged:Boolean(prior?.sourceChanged||sourceChanged)});
      };
      const nowIso=new Date().toISOString();
      const invalidated=await db.all<{metadata_json:OrganizerGroupRow}>(`SELECT g.metadata_json
        FROM pipeline_work_queue d JOIN pipeline_work_queue g ON g.id='mo_grp:'||d.item_id
        WHERE d.kind='mo_digest' AND NOT d.current AND g.kind='mo_group' ORDER BY d.id LIMIT $1`,[batchSize]);
      for(const {metadata_json:row} of invalidated){
        touch(row.organizer_id,canonicalGroup(JSON.parse(row.group_json)),row.material_id,true);
      }
      const page=await organizerInputs(db,changedIds);
      // EvidenceStore.evidence already applies current visibility. Fetch the
      // bounded page once and only resolve lineage for actual attachments.
      for(let offset=0;offset<changedIds.length;offset+=100){
       const ids=changedIds.slice(offset,offset+100);
       const records=new Map((await this.store.evidence(ids)).map(record=>[record.id,record]));
       const attachments=await fileAttachmentVersions(this.store,ids);
       for(const captureId of ids){
        const previous=page.previous.get(captureId)??[];
        for(const row of previous)touch(row.organizer_id,canonicalGroup(JSON.parse(row.group_json) as Record<string,string>),row.material_id);
        const record=records.get(captureId),attachment=attachments.has(captureId);
        const selections=record&&(!attachment||await fileAttachmentAvailable(this.store,captureId))?await this.selectRecord(record,attachment):[];
        for(const old of previous){
          const oldKey=digest([old.organizer_id,canonicalGroup(JSON.parse(old.group_json) as Record<string,string>)]);
          for(const {organizer,group} of selections){
            const newKey=digest([organizer.id,group]);
            if(newKey===oldKey||!old.material_id||organizer.identity(group)===old.material_id)continue;
            const next=replacements.get(oldKey)??new Set<string>();next.add(newKey);replacements.set(oldKey,next);
          }
        }
        for(const {organizer,group} of selections){
          touch(organizer.id,group,null,changedSourceIds.has(captureId));
          page.add(captureId,organizer.id,group,organizer.identity(group)??null);
        }
       }
      }
      await page.save(nowIso);
      // Pin only the discovered change range. Later rows in this same batch
      // backlog must still invalidate a group before its fenced commit.
      const checkpoint=rows.at(-1)?.seq??await this.cursor();
      const prepared:{key:string;input:OrganizerJobInput;id:string}[]=[];
      for(const [key,{organizerId,group,priorMaterialId,sourceChanged:changed}] of touched){
        const rawPrior=await db.get("SELECT metadata_json::text FROM pipeline_work_queue WHERE id=$1 AND kind='mo_group'",[`mo_grp:${key}`]) as {metadata_json:string}|undefined;
        const organizer=this.registry.get(organizerId),prior=rawPrior?JSON.parse(rawPrior.metadata_json) as OrganizerGroupRow:undefined;
        const materialId=organizer?.identity(group)??priorMaterialId??prior?.material_id;
        if(!materialId)continue;
        if(priorMaterialId&&priorMaterialId!==materialId&&prior?.version===organizer?.version)throw Error('Material organizer identity changed without a version change');
        const groupJson=JSON.stringify(group),mapped=await db.all("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='mo_input' AND revision=$1 AND content_text=$2",[organizerId,groupJson]) as {capture_id:string}[];
        const active=Boolean(organizer&&(page.selected(organizerId,groupJson)||
          await asyncSome(mapped,async row=>(await this.selectedFor(row.capture_id)).some(value=>value.organizer.id===organizerId&&JSON.stringify(value.group)===groupJson))));
        const version=organizer?.version??prior?.version??'retired';
        const recipe=active&&organizerId===sourceItem.id?await this.sourceItemRecipes.resolveForSourceId(group.sourceId):undefined;
        const priorStep=prior?await this.executor.get(digest([ORGANIZER_STEP,key,prior.generation])):undefined;
        // A backfill revisiting this exact checkpoint must preserve its
        // original source-change flag when recomputing the replay digest.
        const sourceChanged=changed||Boolean(!backfill?.rebuild&&prior?.checkpoint===checkpoint&&(priorStep?.input as OrganizerJobInput|undefined)?.sourceChanged);
        // A replayed change range or backfill page names the same inputs. Reuse
        // its generation instead of organizing and notifying Memory again; a
        // changed recipe epoch, membership, material identity or activity state
        // produces a new digest and therefore a fresh generation.
        const replayDigest=digest([organizerId,groupJson,materialId,version,active,checkpoint,recipe??null,sourceChanged?true:false,
          mapped.map(row=>row.capture_id).sort()]);
        const priorDigest=await db.get("SELECT CAST(revision AS INTEGER) AS generation,content_text AS digest FROM pipeline_work_queue WHERE id=$1 AND kind='mo_digest'",[`mo_dig:${key}`]) as {generation:number;digest:string}|undefined;
        const replay=Boolean(prior?.version===version&&priorDigest?.generation===prior.generation&&priorDigest.digest===replayDigest&&
          priorStep&&!['stale','cancelled'].includes(priorStep.state));
        const generation=replay?prior!.generation:(prior?.generation??0)+1;
        const groupRow:OrganizerGroupRow={group_key:key,organizer_id:organizerId,version,group_json:groupJson,material_id:materialId,generation,checkpoint,active:Number(active)};
        await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'mo_group',$3,$4,$5,$6,$7,$8)
          ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=excluded.current,updated_at=excluded.updated_at`,[`mo_grp:${key}`,materialId,organizerId,key,JSON.stringify(groupRow),active,nowIso,nowIso]);
        await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'mo_digest',$3,$4,'{}',true,$5,$6)
          ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,current=true,updated_at=excluded.updated_at`,[`mo_dig:${key}`,key,String(generation),replayDigest,nowIso,nowIso]);
        const input:OrganizerJobInput={groupKey:key,organizerId,version,group,materialId,generation,checkpoint,active,sourceChanged,...(recipe?{recipe}:{})};
        prepared.push({key,input,id:digest([ORGANIZER_STEP,key,generation])});
      }
      const ids=new Map(prepared.map(item=>[item.key,item.id]));
      for(const item of prepared.filter(item=>item.input.active))stepIds.push(await this.executor.enqueue(`material-organizer:${item.key}`,ORGANIZER_STEP,item.input,{id:item.id,generation:{slot:'organize',version:String(item.input.generation)}}));
      for(const item of prepared.filter(item=>!item.input.active)){
        const dependencies=[...(replacements.get(item.key)??[])].flatMap(key=>ids.has(key)?[ids.get(key)!]:[]);
        stepIds.push(await this.executor.enqueue(`material-organizer:${item.key}`,ORGANIZER_STEP,item.input,{id:item.id,dependencies,generation:{slot:'organize',version:String(item.input.generation)}}));
      }
      if(rows.length)await db.run("INSERT INTO runtime_state(key,value,updated_at) VALUES('material-organizer-cursor',$1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",[String(rows.at(-1)!.seq),new Date().toISOString()]);
      if(backfill)await db.run("UPDATE pipeline_work_queue SET content_text=$1,current=$2,updated_at=$3 WHERE id=$4 AND kind='mo_backfill' AND revision=$5",[String(backfillRows.at(-1)?.seq??backfill.cursorRowid),backfillRows.length<batchSize,nowIso,`mo_bf:${backfill.id}`,backfill.version]);
      return {count:changedIds.length||invalidated.length,stepIds,scanned:rows.length};
    });
  }
  /** Fence every accepted generation while leaving readers and durable history. */
  quiesce(){this.accepting=false;}
  /** Drain work accepted before quiesce. Every still-running commit rechecks the
   * fence, so a deactivated organizer settles as stale instead of publishing. */
  async drainAccepted(){
    const ids=(await this.store.db.all("SELECT id FROM jobs WHERE kind=$1 AND state IN ('waiting','running') ORDER BY queue_seq",[ORGANIZER_STEP]) as {id:string}[]).map(row=>row.id);
    if(ids.length)await this.executor.drain(ids);
  }
  setAfterTick(callback:(()=>void|Promise<void>)|undefined){this.afterTick=callback;}
  async tick(limit=100){
    // A timer may already be organizing a different snapshot. A concurrent
    // drain must inspect its own change range before reporting an empty queue.
    while(this.running)await this.running;
    if(this.closed||!this.accepting)return 0;
    let release!:()=>void;
    this.running=new Promise<void>(resolve=>{release=resolve;});
    try{
      await this.initialize();
      if(!await this.hasBacklog()&&await this.store.db.get("SELECT 1 FROM jobs WHERE kind=$1 AND state='superseded' LIMIT 1",[ORGANIZER_STEP])){
        const repairs=await organizerRepairs(this.store.db,ORGANIZER_STEP,this.lastRepairStaleSignature);
        if(this.closed||!this.accepting)return 0;
        if(!await this.hasBacklog())await this.repairStale(repairs);
      }
      if(this.closed||!this.accepting)return 0;
      // A caller can request a range larger than one storage page. Discover
      // the complete requested range before draining, so late supersessions
      // in that range fence earlier generations.
      let count=0,remaining=limit;
      const stepIds:string[]=[];
      do{
        const page=await this.discover(remaining);
        stepIds.push(...page.stepIds);count+=page.count;remaining-=page.scanned;
        if(page.scanned<500)break;
      }while(remaining>0&&this.accepting&&!this.closed);
      const waiting=await this.store.db.all("SELECT id FROM jobs WHERE kind=$1 AND state='waiting' AND available_at<=$2 ORDER BY available_at LIMIT 500",[ORGANIZER_STEP,Date.now()]) as {id:string}[];
      await this.executor.drain([...new Set([...stepIds,...waiting.map(row=>row.id)])]);
      await this.executor.drain(await this.retryReadyRetirements());
      // OCR and other producers can finish between reading the file and
      // committing its Material. Only a durably superseded input can be
      // rebuilt. A newer change on the journal takes precedence over repair.
      let changed=false;
      for(const id of stepIds){
        const failure=this.failures.get(id);
        if(!failure)continue;
        this.failures.delete(id);
        if(!(failure instanceof ExecutionFailure&&failure.category==='stale'&&failure.code==='input_changed'))throw failure;
        const step=await this.executor.get(id);
        if(step?.state!=='superseded'||step.error!==failure.code)throw failure;
        changed=true;
      }
      if(changed&&this.accepting&&!this.closed&&!await this.hasBacklog()){
        const repairs=await organizerRepairs(this.store.db,ORGANIZER_STEP,this.lastRepairStaleSignature);
        const rebuilt=await this.repairStale(repairs);
        await this.executor.drain(rebuilt);
        for(const id of rebuilt){
          const failure=this.failures.get(id);this.failures.delete(id);
          if(failure)throw failure;
        }
      }
      await this.materials.index?.tick(limit);
      return count;
    }finally{this.running=undefined;release();if(this.accepting&&!this.closed)await this.afterTick?.();}
  }
  async stop(){
    this.quiesce();
    await this.drainAccepted();
    await this.close();
  }
  async close(){
    if(this.closing)return this.closing;this.closed=true;this.accepting=false;
    this.closing=(async()=>{try{await this.unregister();}finally{if(this.ownsExecutor){try{await this.ownedIndex?.close();}finally{await this.executor.close();}}}})();return this.closing;
  }

}

