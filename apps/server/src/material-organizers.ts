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
import {fileAttachmentAvailable,fileAttachmentChildren,fileAttachmentParent} from './file-attachments.js';
import {imageMaterialProjection,type ImageMaterialProjection} from './image-materials.js';
import {linkOperation} from './operation-projection.js';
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
    speakerAttribution?:ReturnType<typeof readFileSpeakerAttributions>[string];artifact:{complete?:boolean;coverage?:string}}[];
  job?:{state:string;error:string|null};
  attachedFiles?:{fileId:string;record:CaptureRecord;file:MaterialOrganizerFile}[];
}

/** A build receives only evidence selected by its declared group. It has no SQL or write access. */
export interface MaterialOrganizerReader {
  capture():CaptureRecord|undefined;
  sourceHead():CaptureRecord|undefined;
  codingSession():{records:CaptureRecord[]};
  screenGroup():{records:CaptureRecord[]};
  uiPageGroup():{records:CaptureRecord[]};
  mediaIntervals():{records:CaptureRecord[]};
  activityWindow():{records:CaptureRecord[]};
  file(captureId:string):MaterialOrganizerFile|undefined;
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
  build(reader:MaterialOrganizerReader,group:Record<string,string>):MaterialDraft|undefined;
}

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const capture=(store:Store,id:string)=>store.evidence([id])[0];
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
  const permit=(record:CaptureRecord|undefined)=>{
    if(record&&current(store,record.id)){allowed.add(record.id);return record;}
    return undefined;
  };
  const sourceHead=()=>{
    if(!group.sourceId||!group.externalId)return;
    const row=store.db.prepare("SELECT content_text AS capture_id,CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(group.sourceId,group.externalId) as {capture_id:string;deleted:number}|undefined;
    return row&&!row.deleted&&(pinnedSourceHead===undefined||row.capture_id===pinnedSourceHead.id)?permit(pinnedSourceHead??capture(store,row.capture_id)):undefined;
  };
  const codingSession=()=>{
    if(!group.sourceId||!group.provider||!group.projectKey||!group.sessionId)return {records:[]};
    const rows=store.db.prepare(`SELECT c.id FROM items c JOIN connector_sync_state h ON h.kind='source_head' AND h.content_text=c.id
      WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND h.item_id=? AND h.current=1 AND json_extract(c.payload_json,'$.provenance.document.coding.provider')=?
      AND json_extract(c.payload_json,'$.provenance.document.coding.projectKey')=?
      AND json_extract(c.payload_json,'$.provenance.document.coding.sessionId')=?
      ORDER BY c.occurred_at DESC,c.id DESC`).all(group.sourceId,group.provider,group.projectKey,group.sessionId) as {id:string}[];
    return {records:rows.map(row=>permit(capture(store,row.id))).filter((r):r is CaptureRecord=>Boolean(r))};
  };
  const screenGroup=()=>{
    if(!group.groupKey||!group.deviceId)return {records:[]};
    const rows=store.db.prepare(`SELECT c.id FROM items c
      WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND c.observation_key=? AND c.device_id=?
      AND (json_extract(c.payload_json,'$.source')='screen' OR (json_extract(c.payload_json,'$.source')='ui_page' AND json_extract(c.payload_json,'$.metadata.uiPage.version')=1))
      ORDER BY c.occurred_at,c.id`).all(group.groupKey,group.deviceId) as {id:string}[];
    return {records:rows.map(row=>permit(capture(store,row.id))).filter((r):r is CaptureRecord=>Boolean(r))};
  };
  const uiPageGroup=()=>{
    if(group.captureId)return {records:[permit(capture(store,group.captureId))].filter((r):r is CaptureRecord=>Boolean(r))};
    if(!group.deviceId||!group.appId||!group.kind||!group.identityType||!group.identityValue)return {records:[]};
    const rows=store.db.prepare(`SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=?
      AND json_extract(payload_json,'$.source')='ui_page' AND json_extract(payload_json,'$.metadata.uiPage.version')=3
      AND json_extract(payload_json,'$.appId')=? AND json_extract(payload_json,'$.metadata.uiPage.objects[0].kind')=?
      AND EXISTS(SELECT 1 FROM json_each(items.payload_json,'$.metadata.uiPage.objects[0].fields') field
        WHERE json_extract(field.value,'$.name')=? AND json_array_length(field.value,'$.values')=1
          AND json_extract(field.value,'$.values[0].text')=?)
      ORDER BY occurred_at DESC,id DESC`).iterate(group.deviceId,group.appId,group.kind,group.identityType,group.identityValue);
    const records:CaptureRecord[]=[];
    // Parse newest originals one at a time; the complete group remains available.
    for(const row of rows){
      const record=capture(store,String(row.id));if(!record||!current(store,record.id))continue;
      const page=record.metadata?.uiPage;if(page?.version!==3)continue;
      const identity=observedUiIdentity(record);if(identity?.name!==group.identityType||identity.values[0]!.text!==group.identityValue)continue;
      records.push(permit(record)!);
    }
    return {records};
  };
  const file=(captureId:string,includeAttached=true):MaterialOrganizerFile|undefined=>{
    if(!allowed.has(captureId))return;
    const original=store.db.prepare("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id='fv:'||? AND kind='file_version'").get(captureId) as {object_hash:string|null}|undefined;
    const attachments=listArchivedFilesForCapture(store,captureId);
    const chunkRows=store.db.prepare(`SELECT c.id,json_extract(c.metadata_json,'$.artifact_id') AS artifact_id,c.text,COALESCE(json_extract(c.metadata_json,'$.metadata'),'{}') AS metadata,c.start_offset AS start_ms,c.end_offset AS end_ms,a.revision AS kind FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact'
      WHERE c.item_id=? AND a.current=1 AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue')
      AND NOT EXISTS(SELECT 1 FROM item_outputs preferred WHERE preferred.item_id=a.item_id AND preferred.kind='file_artifact' AND preferred.current=1
        AND ((preferred.revision='corrected-dialogue' AND a.revision!='corrected-dialogue')
          OR (preferred.revision='refined-dialogue' AND a.revision NOT IN ('corrected-dialogue','refined-dialogue'))
          OR (preferred.revision='dialogue' AND a.revision IN ('transcript','text','image-text'))))
      ORDER BY c.start_offset,c.seq,c.rowid`).all(captureId) as {id:string;artifact_id:string;text:string;metadata:string|null;start_ms:number|null;end_ms:number|null;kind:string}[];
    const confirmations=new Map([...new Set(chunkRows.map(row=>row.artifact_id))].map(id=>[id,readFileSpeakerAttributions(store,captureId,id)]));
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
      const artifact=JSON.parse((store.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='file_artifact'").get(row.artifact_id) as {json:string}).json) as {complete?:boolean;coverage?:string};
      artifactCoverage.set(row.artifact_id,coverageOf(artifact));
    }
    const job=store.db.prepare("SELECT revision AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE id='fj:'||? AND kind='file_job'").get(captureId) as {state:string;error:string|null}|undefined;
    const attachedFiles=includeAttached?fileAttachmentChildren(store,captureId).flatMap(({record,fileId})=>{
      permit(record);const selected=file(record.id,false);return selected?[{fileId,record,file:selected}]:[];
    }):[];
    if(includeAttached){
      const parent=capture(store,captureId);
      if(parent?.source==='note')for(const id of parent.metadata?.attachments??[]){
        const record=current(store,id)?capture(store,id):undefined;
        if(!record)continue;
        permit(record);const selected=file(id,false);
        if(selected)attachedFiles.push({fileId:id,record,file:selected});
      }
    }
    const extraction=store.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND current=1 AND revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue') ORDER BY rowid DESC LIMIT 1").get(captureId);
    const extracted=extraction?JSON.parse(String(extraction.json)):undefined;
    return {image:imageMaterialProjection(store,captureId),extraction:extracted?coverageOf(extracted):undefined,
      ...(!chunkRows.length&&extracted?.transcript?.transcription?.notices?.length?{transcription:transcriptionEvidenceSchema.parse(extracted.transcript.transcription)}:{}),
      processingRequired:!!original,objectHash:original?.object_hash??undefined,...(attachedFiles.length?{attachedFiles}:{}),
      attachments:attachments.map(({id,hash,mimeType,relativePath})=>({id,hash,mimeType:mimeType??'application/octet-stream',...(relativePath?{relativePath}:{})})),
      chunks:chunkRows.map(row=>{
        const metadata=JSON.parse(row.metadata??'{}'),speaker=typeof metadata.speaker==='string'?metadata.speaker:undefined;
        const speakerAttribution=speaker?confirmations.get(row.artifact_id)?.[speaker]:undefined;
        return {id:row.id,text:row.text,startMs:row.start_ms,endMs:row.end_ms,kind:row.kind,
          speaker,speakerAttribution,uncertain:typeof metadata.uncertain==='boolean'?metadata.uncertain:undefined,
          overlap:typeof metadata.overlap==='boolean'?metadata.overlap:undefined,
          transcription:metadata.transcription===undefined?undefined:transcriptionEvidenceSchema.parse(metadata.transcription),
          ...(metadata.imageLocation?{imageLocation:imageLocationSchema.parse(metadata.imageLocation)}:{}),
          ...(metadata.documentLocation?{documentLocation:documentLocationSchema.parse(metadata.documentLocation)}:{}),
          artifact:artifactCoverage.get(row.artifact_id)!};
      }),job};
  };
  const mediaIntervals=()=>{
    if(!group.deviceId||group.appId===undefined||!group.mediaKey)return {records:[]};
    const rows=store.db.prepare("SELECT id,payload_json AS json FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=? AND json_extract(payload_json,'$.source')='media' AND json_extract(payload_json,'$.appId')=? ORDER BY occurred_at DESC,id DESC").iterate(group.deviceId,group.appId);
    const records:CaptureRecord[]=[];
    for(const row of rows){if(mediaIntervalIdentity(JSON.parse(String(row.json)) as CaptureRecord)!==group.mediaKey)continue;
      const record=permit(capture(store,String(row.id)));if(record)records.push(record);
    }
    return {records};
  };
  const activityWindow=()=>{
    if(!group.deviceId||!group.windowStart||!group.windowEnd)return {records:[]};
    const rows=store.db.prepare(`SELECT id FROM items
      WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=? AND occurred_at>=? AND occurred_at<?
      AND json_extract(payload_json,'$.source') IN ('notification','activity','media','device_event','ui_page','screen')
      ORDER BY occurred_at ASC,id ASC LIMIT 256`).all(group.deviceId,group.windowStart,group.windowEnd) as {id:string}[];
    return {records:rows.map(row=>permit(capture(store,row.id))).filter((r):r is CaptureRecord=>Boolean(r))};
  };
  return Object.freeze({capture:()=>group.captureId?permit(capture(store,group.captureId)):undefined,sourceHead,codingSession,screenGroup,uiPageGroup,mediaIntervals,activityWindow,file});
}

type ReaderCall={method:'capture'|'sourceHead'|'codingSession'|'screenGroup'|'uiPageGroup'|'mediaIntervals'|'activityWindow'|'file';captureId?:string;fingerprint:string};
function recordingReader(store:Store,group:Record<string,string>,pinnedSourceHead?:CaptureRecord){
  const base=organizerReader(store,group,pinnedSourceHead),calls:ReaderCall[]=[];
  const record=<T>(method:ReaderCall['method'],value:T,captureId?:string)=>{
    calls.push({method,...(captureId?{captureId}:{}),fingerprint:digest([value])});return value;
  };
  const reader:MaterialOrganizerReader=Object.freeze({
    capture:()=>record('capture',base.capture()),sourceHead:()=>record('sourceHead',base.sourceHead()),
    codingSession:()=>record('codingSession',base.codingSession()),screenGroup:()=>record('screenGroup',base.screenGroup()),
    uiPageGroup:()=>record('uiPageGroup',base.uiPageGroup()),
    mediaIntervals:()=>record('mediaIntervals',base.mediaIntervals()),
    activityWindow:()=>record('activityWindow',base.activityWindow()),
    file:(id:string)=>record('file',base.file(id),id),
  });
  return {reader,calls};
}
function readerStillCurrent(store:Store,group:Record<string,string>,calls:readonly ReaderCall[]){
  const reader=organizerReader(store,group);
  for(const call of calls){
    const value=call.method==='file'?reader.file(call.captureId!):reader[call.method]();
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
  build(reader,g){
    const r=reader.sourceHead();if(!r)return;
    const file=reader.file(r.id);if(!file)return;
    const {attachments,chunks,job}=file;
    const body=new MaterialBody();body.addMember(r);
    const {text:_body,...metadata}=JSON.parse(captureText(r));
    body.text('source-record',r.ocrText,r.id,'plain',undefined,undefined,evidenceContext(r));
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

const codingSession:MaterialOrganizer={
  id:'mote.coding-session',version:'3',slot:'coding-session',
  select:r=>{const c=r.provenance?.document?.coding;return c?{sourceId:r.provenance!.sourceId,provider:c.provider,projectKey:c.projectKey,sessionId:c.sessionId}:undefined;},
  identity:g=>materialId(g.sourceId,codingExternalId(g)),
  build(reader,g){
    const {records}=reader.codingSession();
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
  build(reader,g){
    const {records:input}=reader.uiPageGroup();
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
  build(reader,g){
    if(!g.groupKey)return;
    const {records}=reader.screenGroup();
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
      imageArtifacts.push(...imageBlocks(body,r,reader.file(r.id)?.image,`frame/${r.id}`));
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
  build(reader,g){
    const r=reader.capture();if(!r)return;
    const page=r.metadata?.uiPage,structured=page?.version===3,sourceId=g.sourceId;
    const textOnlyScreen=r.source==='screen'&&!r.blobHash&&Boolean(r.ocrText?.trim()&&r.ocr?.status==='completed');
    const image=reader.file(r.id)?.image,body=new MaterialBody();body.addMember(r);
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
  build(reader,group){
    const {records}=reader.mediaIntervals();if(!records.length)return;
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
  build(reader,g){
    const r=reader.capture();if(!r)return;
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
  build(reader,g){
    const {records}=reader.activityWindow();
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
  build(reader,g){
    const r=reader.capture();if(!r)return;
    const sourceId=sourceKey('authored',r.deviceId),body=new MaterialBody();body.addMember(r);
    body.text('record',r.ocrText,r.id,'plain',undefined,undefined,evidenceContext(r,r.source==='note'?'authored':undefined));
    if(r.metadata?.noteOrigin?.text)body.text('shared-original',r.metadata.noteOrigin.text,r.id,'plain',undefined,undefined,evidenceContext(r,'reference'));
    const {text:_body,...metadata}=JSON.parse(captureText(r));
    if(metadata.noteOrigin){const {text:_shared,...origin}=metadata.noteOrigin;metadata.noteOrigin=origin;}
    body.text('record-metadata',JSON.stringify(metadata),r.ocrText?[]:r.id,'json',undefined,undefined,evidenceContext(r,r.source==='note'?'authored':undefined));
    const file=reader.file(r.id);if(!file)return;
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
  private running=false;
  private afterTick?:()=>void;
  private closed=false;
  private accepting=true;
  private unregister:()=>Promise<void>;
  constructor(private readonly store:Store,readonly materials:MaterialStore,additionalOrganizers:MaterialOrganizer[]=[],executor?:ExecutionEngine,private readonly memoryWork?:Pick<MaterialMemoryWork,'observe'|'withdraw'>){
    new ArchivedFileStore(store);
    store.db.exec(`
      DROP TABLE IF EXISTS material_organizer_inputs;
      DROP TABLE IF EXISTS material_organizer_backfills;
      DROP TABLE IF EXISTS material_organizer_groups;
      DROP TABLE IF EXISTS material_organizer_digests;
      DROP TRIGGER IF EXISTS material_capture_json_change;
      DROP TRIGGER IF EXISTS material_file_job_change;
      DROP TRIGGER IF EXISTS material_file_artifact_add;
      DROP TRIGGER IF EXISTS material_file_artifact_change;
      DROP TRIGGER IF EXISTS material_file_chunk_add;
      DROP TRIGGER IF EXISTS material_file_chunk_change;
      DROP TRIGGER IF EXISTS material_file_chunk_remove;`);
    // Installation may find an existing archive. Rebuild it deterministically
    // through backfill; only changes after installation count as new intake.
    store.db.prepare("INSERT OR IGNORE INTO runtime_state(key,value) SELECT 'material-organizer-cursor',CAST(coalesce(max(seq),0) AS TEXT) FROM changes").run();
    this.sourceItemRecipes=new SourceItemRecipeCatalog(store,sourceItem.version);
    this.ownsExecutor=!executor;this.executor=executor??new ExecutionEngine(store);
    const index=materials.bindIndexEngine(this.executor);this.ownedIndex=this.ownsExecutor?index:undefined;
    this.unregister=this.executor.register({kind:ORGANIZER_STEP,pool:'material-organizer',concurrency:()=>8,policy:EXECUTION_POLICIES.deterministic,timeoutMs:900000,
      resourceKeys:step=>[`material:${(step.input as OrganizerJobInput).materialId}`],
      validate:step=>!this.closed&&this.valid(step),
      execute:async(step,signal)=>{try{
        signal.throwIfAborted();const input=step.input as OrganizerJobInput;
        if(!input.active)return {draft:undefined,calls:[]} satisfies OrganizerResult;
        const organizer=this.registry.get(input.organizerId);
        if(!organizer||organizer.version!==input.version)throw new ExecutionFailure('stale','organizer_changed');
        const pinnedSourceHead=input.group.sourceId&&input.group.externalId?
          await this.readSourceHead(input.group.sourceId,input.group.externalId,signal):undefined;
        const {reader,calls}=recordingReader(store,input.group,pinnedSourceHead),draft=organizer.build(reader,input.group);
        signal.throwIfAborted();
        if(draft&&draft.id!==input.materialId)throw Error('Ambiguous material organizer identity');
        return {draft,calls,...(pinnedSourceHead?{pinnedSourceHead:pinnedSourceHead.id}:{})} satisfies OrganizerResult;
      }catch(error){this.failures.set(step.id,error);throw error;}},
      commit:(step,result)=>{try{
        const input=step.input as OrganizerJobInput,prepared=result as OrganizerResult;
        if(this.closed||!this.valid(step)||!readerStillCurrent(store,input.group,prepared.calls))throw new ExecutionFailure('stale','input_changed');
        if(prepared.pinnedSourceHead&&input.group.sourceId&&input.group.externalId){
          const raw=new CaptureRawReader(store,{mayReadSource:id=>id===input.group.sourceId,
            mayReadGroup:(id,external)=>id===input.group.sourceId&&external===input.group.externalId,mayListKind:()=>false});
          if(raw.currentRefForItem(input.group.sourceId,input.group.externalId)!==captureRawRef(prepared.pinnedSourceHead))
            throw new ExecutionFailure('stale','source_head_changed');
        }
        const other=store.db.prepare("SELECT 1 FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=? AND content_text!=? AND current=1 LIMIT 1").get(input.materialId,input.groupKey);
        if(input.active&&other)throw Error('Ambiguous material organizer identity');
        if(prepared.draft){
          const prior=materials.get(input.materialId);
          if(!prior&&(store.db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS retired FROM material_state WHERE id='mh:'||? AND kind='material_head'").get(input.materialId) as {retired:number}|undefined)?.retired)materials.forget(input.materialId);
          materials.publish(prepared.draft,{expectedRevision:prior?.revision??null,processingStateTransition:input.organizerId===sourceItem.id});
          materials.setSearchable(input.materialId,true);
          if(input.organizerId===sourceItem.id){
            const artifacts=prepared.draft.artifacts??[],image=artifacts.some(item=>item.key==='image-original');
            // Preserve pending OCR as a dependency before claiming the raw
            // input. Otherwise the frozen scope contains only image locators,
            // even when original-pixel disclosure is disabled for Memory.
            const required=image?['image-original',...artifacts.filter(item=>item.key==='extracted-text'&&(item.state==='pending'||item.state==='ready'&&item.blockIds?.length)).map(item=>item.key)]:[artifacts.some(item=>item.key==='original')?'extracted-text':'source-body'];
            const attachments=artifacts.filter(item=>item.key.startsWith('attachment/')&&(item.key.endsWith('/original-image')||item.key.endsWith('/text')&&(item.state==='pending'||item.state==='ready'&&item.blockIds?.length))).map(item=>item.key);
            const selected=prepared.pinnedSourceHead?this.claimedImageRequirements(input.materialId,prepared.pinnedSourceHead,[...required,...attachments]):[...required,...attachments];
            const activity=Boolean(prepared.pinnedSourceHead&&capture(store,prepared.pinnedSourceHead)?.provenance?.document?.activity);
            if(prepared.pinnedSourceHead)this.memoryWork?.observe(input.materialId,activity?['daily-events']:selected,{
              inputKey:prepared.pinnedSourceHead,change:input.sourceChanged?'source':'rebuild',
              ...(activity?{recipeIds:DAILY_EVENT_RECIPE_IDS}:{excludeRecipeIds:DAILY_EVENT_RECIPE_IDS}),
            });
          }else if(input.organizerId===uiPageObject.id){
            const last=prepared.draft.members.at(-1)?.id;
            if(last)this.memoryWork?.observe(input.materialId,['source-body'],{inputKey:last,change:input.sourceChanged?'source':'rebuild',excludeRecipeIds:DAILY_EVENT_RECIPE_IDS},15000);
          }else if(input.organizerId===screenGroup.id){
            const last=prepared.draft.members.at(-1)?.id;
            if(last)this.memoryWork?.observe(input.materialId,this.claimedImageRequirements(input.materialId,last,prepared.draft.artifacts?.some(item=>item.key==='image-original')?['image-original',...(prepared.draft.artifacts?.some(item=>item.key==='image-ocr')?['image-ocr']:[])]:['ocr']),{inputKey:last,change:input.sourceChanged?'source':'rebuild',excludeRecipeIds:DAILY_EVENT_RECIPE_IDS},15000);
          }else if(input.organizerId===captureEvent.id){
            this.memoryWork?.observe(input.materialId,['daily-events'],{inputKey:input.group.captureId,change:input.sourceChanged?'source':'rebuild',recipeIds:DAILY_EVENT_RECIPE_IDS},15000);
          }else if(input.organizerId===activityWindow.id){
            const lastEligible=[...prepared.draft.members].reverse().find(m=>{const rec=capture(store,m.id);return Boolean(rec&&isActivityWindowEligible(rec));})?.id;
            if(lastEligible)this.memoryWork?.observe(input.materialId,['daily-events'],{inputKey:lastEligible,change:input.sourceChanged?'source':'rebuild',recipeIds:DAILY_EVENT_RECIPE_IDS},60000);
          }else if(input.organizerId===authored.id&&prepared.draft.kind==='mote.note'){
            const artifacts=prepared.draft.artifacts??[];
            const required=['authored-record',...artifacts.filter(item=>item.key.startsWith('attachment/')&&(item.key.endsWith('/original-image')||item.key.endsWith('/text')&&(item.state==='pending'||item.state==='ready'&&item.blockIds?.length))).map(item=>item.key)];
            const last=prepared.draft.members[0]?.id;
            if(last)this.memoryWork?.observe(input.materialId,this.claimedImageRequirements(input.materialId,last,required),{inputKey:last,change:input.sourceChanged?'source':'rebuild',excludeRecipeIds:DAILY_EVENT_RECIPE_IDS});
          }
        }else if(!other){
          const prior=materials.get(input.materialId);if(prior)materials.retire(input.materialId,{expectedRevision:prior.revision});
          this.memoryWork?.withdraw(input.materialId);
        }
      }catch(error){this.failures.set(step.id,error);throw error;}},
      classify:error=>error instanceof ExecutionFailure?error:new ExecutionFailure('permanent','organizer_failed'),
    });
    try{
      this.registry=new MaterialOrganizerRegistry(organizer=>{
        const fresh=this.cursor()===0;
        const nowIso=new Date().toISOString();
        const existingBf=store.db.prepare("SELECT revision FROM pipeline_work_queue WHERE id=? AND kind='mo_backfill'").get(`mo_bf:${organizer.id}`) as {revision:string}|undefined;
        if(!existingBf||existingBf.revision!==organizer.version){
          store.db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
            VALUES(?,?,'mo_backfill',?,'0','{}',?,?,?)
            ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text='0',current=excluded.current,updated_at=excluded.updated_at`)
            .run(`mo_bf:${organizer.id}`,organizer.id,organizer.version,fresh?1:0,nowIso,nowIso);
        }
        // Registration and startup only discover work. Terminal failures require
        // explicit retry or a new source/component generation.
      });
      for(const organizer of [sourceItem,codingSession,uiPageObject,screenGroup,captureEvent,activityWindow,mediaIntervals,stateSeries,authored])this.registry.register(organizer);
      for(const organizer of additionalOrganizers)this.registry.register(organizer);
      this.reconcileOperationGenerations();
    }catch(error){
      // A rejected plugin organizer must not leave this activation's handler or
      // owned executor/index bound to an object that never became usable.
      void this.close().catch(()=>{});
      throw error;
    }
  }
  /** Optional late OCR/vision cannot replace the frozen targets of already
   * admitted work or spend a consumed raw-input grant. A new revision or an
   * explicit manual selection can choose the newly ready image outputs. */
  private claimedImageRequirements(materialId:string,inputKey:string,proposed:string[]):string[]{
    if(!this.memoryWork||!proposed.some(key=>key==='image-original'||key.endsWith('/original-image')))return proposed;
    const prior=this.store.db.prepare("SELECT json_extract(metadata_json,'$.source_required_json') AS source_required_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=? AND content_text=? AND json_extract(metadata_json,'$.job_id') IS NOT NULL ORDER BY rowid LIMIT 1").get(materialId,inputKey);
    return prior?JSON.parse(String(prior.source_required_json)):proposed;
  }
  private reconcileOperationGenerations(){
    // Older organizers linked every generation as current. Repair only the
    // read model from the saved current groups; never retry historical work.
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      for(const row of db.prepare("SELECT content_text AS group_key,CAST(json_extract(metadata_json,'$.generation') AS INTEGER) AS generation FROM pipeline_work_queue WHERE kind='mo_group'").all()){
        const key=String(row.group_key),generation=Number(row.generation),id=digest([ORGANIZER_STEP,key,generation]);
        if(!this.executor.get(id))continue;
        const operationId=`material-organizer:${key}`;
        db.prepare("UPDATE jobs SET active=0 WHERE operation_id=? AND slot='' AND active=1").run(operationId);
        linkOperation(this.store,operationId,id,{generation:{slot:'organize',version:String(generation)}});
      }
      if(own)db.exec('COMMIT');
    }catch(error){if(own)db.exec('ROLLBACK');throw error;}
  }
  private cursor(){return Number(this.store.db.prepare("SELECT value FROM runtime_state WHERE key='material-organizer-cursor'").get()?.value??0);}
  /** A fresh activation restores stale work once the change/backfill backlog is
   * empty. Groups fenced by quiesce or a recipe epoch keep their exact inputs;
   * a new generation revalidates them before anything can publish. */
  private readonly repairedGenerations=new Set<string>();
  private lastRepairStaleSignature='';
  private repairStale(){
    const db=this.store.db;
    if((db.prepare('SELECT COUNT(*) n FROM changes WHERE seq>?').get(this.cursor()) as {n:number}).n)return;
    if(db.prepare("SELECT 1 FROM pipeline_work_queue WHERE kind='mo_backfill' AND current=0 LIMIT 1").get())return;
    const staleStat=db.prepare("SELECT COUNT(*) n,COALESCE(MAX(rowid),0) max_rowid FROM jobs WHERE kind=? AND state='superseded'").get(ORGANIZER_STEP) as {n:number;max_rowid:number};
    if(!staleStat.n){this.lastRepairStaleSignature='0:0:';return;}
    const groupLatest=String((db.prepare("SELECT updated_at FROM pipeline_work_queue WHERE kind='mo_group' ORDER BY updated_at DESC LIMIT 1").get() as {updated_at?:string}|undefined)?.updated_at??'');
    const signature=`${staleStat.n}:${staleStat.max_rowid}:${groupLatest}`;
    if(signature===this.lastRepairStaleSignature)return;
    // Drive from indexed stale organizer jobs and seek each group row by its
    // primary key instead of scanning mo_group against a concatenated join key.
    const rows=(db.prepare(`SELECT g.metadata_json FROM jobs e
      JOIN pipeline_work_queue g ON g.id='mo_grp:'||substr(e.operation_id,20)
      WHERE e.kind=? AND e.state='superseded' AND g.kind='mo_group' AND g.current=1
        AND json_extract(e.input,'$.generation')=CAST(json_extract(g.metadata_json,'$.generation') AS INTEGER)
      ORDER BY e.rowid DESC LIMIT 500`).all(ORGANIZER_STEP) as {metadata_json:string}[]).map(r=>JSON.parse(r.metadata_json) as OrganizerGroupRow);
    if(!rows.length){this.lastRepairStaleSignature=signature;return;}
    const candidates=rows.filter(prior=>!this.repairedGenerations.has(`${prior.group_key}:${prior.generation}`));
    if(!candidates.length){this.lastRepairStaleSignature=signature;return;}
    const committedRepairs:string[]=[];
    db.exec('BEGIN IMMEDIATE');
    try{
      const nowIso=new Date().toISOString();
      for(const prior of candidates){
        const attempt=`${prior.group_key}:${prior.generation}`;
        if(this.repairedGenerations.has(attempt))continue;
        const step=this.executor.get(digest([ORGANIZER_STEP,prior.group_key,prior.generation]));
        if(step?.state!=='superseded')continue;
        const organizer=this.registry.get(prior.organizer_id);
        if(!organizer||organizer.version!==prior.version)continue;
        const group=canonicalGroup(JSON.parse(prior.group_json) as Record<string,string>);
        if(organizer.identity(group)!==prior.material_id)continue;
        const mapped=db.prepare("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='mo_input' AND revision=? AND content_text=?").all(prior.organizer_id,prior.group_json) as {capture_id:string}[];
        if(!mapped.some(row=>this.selectedFor(row.capture_id).some(value=>value.organizer.id===prior.organizer_id&&JSON.stringify(value.group)===prior.group_json)))continue;
        let recipe:SourceItemRecipePin|undefined;
        if(prior.organizer_id===sourceItem.id)try{recipe=this.sourceItemRecipes.resolveForSourceId(group.sourceId);}catch{continue;}
        const sourceChanged=Boolean((step.input as OrganizerJobInput).sourceChanged),groupJson=JSON.stringify(group);
        const input:OrganizerJobInput={groupKey:prior.group_key,organizerId:prior.organizer_id,version:prior.version,group,materialId:prior.material_id,
          generation:prior.generation+1,checkpoint:prior.checkpoint,active:true,...(sourceChanged?{sourceChanged:true}:{}),...(recipe?{recipe}:{})};
        const replayDigest=digest([prior.organizer_id,groupJson,prior.material_id,prior.version,true,prior.checkpoint,recipe??null,sourceChanged,
          mapped.map(row=>row.capture_id).sort()]);
        committedRepairs.push(attempt,`${prior.group_key}:${input.generation}`);
        db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.generation',?),updated_at=? WHERE id=? AND kind='mo_group'").run(input.generation,nowIso,`mo_grp:${prior.group_key}`);
        db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'mo_digest',?,?,'{}',1,?,?)
          ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,updated_at=excluded.updated_at`).run(`mo_dig:${prior.group_key}`,prior.group_key,String(input.generation),replayDigest,nowIso,nowIso);
        this.executor.enqueue(`material-organizer:${prior.group_key}`,ORGANIZER_STEP,input,{id:digest([ORGANIZER_STEP,prior.group_key,input.generation]),generation:{slot:'organize',version:String(input.generation)}});
      }
      db.exec('COMMIT');
      for(const marker of committedRepairs)this.repairedGenerations.add(marker);
      if(!committedRepairs.length)this.lastRepairStaleSignature=signature;
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private selectedFor(captureId:string){
    const record=capture(this.store,captureId);
    if(!record||!current(this.store,record.id)||!fileAttachmentAvailable(this.store,record.id))return [];
    return this.registry.select(record).filter(({organizer,group})=>organizer!==sourceItem||!this.materials.isHostDerived(group.sourceId!,group.externalId!)).map(({organizer,group})=>{
      if(organizer===screenGroup)group.groupKey=observationKey(record);
      if(organizer===sourceItem){const parent=fileAttachmentParent(this.store,record.id)?.record.provenance;if(parent)group={sourceId:parent.sourceId,externalId:parent.externalId};}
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
    const snapshot=raw.snapshotForItem(sourceId,externalId);
    if(!snapshot)throw new ExecutionFailure('stale','source_head_unavailable');
    return snapshot.capture;
  }

  private retryReadyRetirements(){
    const ids:string[]=[];
    for(const row of this.store.db.prepare(`SELECT e.id FROM jobs e WHERE e.kind=? AND e.state='blocked' AND e.error='dependency_failed'
      AND NOT EXISTS(SELECT 1 FROM json_each(e.depends_on) d JOIN jobs parent ON parent.id=d.value
        WHERE parent.state!='succeeded')`).all(ORGANIZER_STEP) as {id:string}[]){
      const step=this.executor.get(row.id),input=step?.input as OrganizerJobInput|undefined;
      if(step&&input&&!input.active&&this.valid(step)){this.failures.delete(row.id);this.executor.retry(row.id);ids.push(row.id);}
    }
    return ids;
  }
  private valid(step:ExecutionStep){
    if(!this.accepting)return false;
    const input=step.input as OrganizerJobInput,db=this.store.db;
    if(!input||!input.groupKey||!input.materialId||!Number.isSafeInteger(input.generation)||!Number.isSafeInteger(input.checkpoint))return false;
    const rawGroup=db.prepare("SELECT metadata_json FROM pipeline_work_queue WHERE id=? AND kind='mo_group'").get(`mo_grp:${input.groupKey}`) as {metadata_json:string}|undefined;
    const row=rawGroup?JSON.parse(rawGroup.metadata_json) as OrganizerGroupRow:undefined;
    if(!row||row.organizer_id!==input.organizerId||row.version!==input.version||row.group_json!==JSON.stringify(input.group)||
      row.material_id!==input.materialId||row.generation!==input.generation||row.checkpoint!==input.checkpoint||Boolean(row.active)!==input.active)return false;
    const organizer=this.registry.get(input.organizerId);
    if(input.active&&(!organizer||organizer.version!==input.version||organizer.identity(input.group)!==input.materialId))return false;
    if(input.active&&input.organizerId===sourceItem.id){
      if(!input.group.sourceId||!input.recipe)return false;
      try{
        const pin=this.sourceItemRecipes.resolveForSourceId(input.group.sourceId);
        if(pin.recipeId!==input.recipe.recipeId||pin.version!==input.recipe.version||pin.sourceKind!==input.recipe.sourceKind||
          pin.definitionFingerprint!==input.recipe.definitionFingerprint||pin.configFingerprint!==input.recipe.configFingerprint)return false;
      }catch{return false;}
    }
    const mapped=db.prepare("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='mo_input' AND revision=? AND content_text=?").all(input.organizerId,row.group_json) as {capture_id:string}[];
    let selected=0;
    for(const {capture_id:id} of mapped){
      const matches=this.selectedFor(id).some(value=>value.organizer.id===input.organizerId&&JSON.stringify(value.group)===row.group_json);
      if(matches)selected++;else return false;
    }
    if(Boolean(selected)!==input.active)return false;
    // A new capture, tombstone or file artifact may arrive before discovery.
    // Reject only changes that could alter this group; unrelated writes proceed.
    if(db.prepare(`SELECT 1 FROM changes c JOIN pipeline_work_queue m ON m.item_id=c.id AND m.kind='mo_input'
      WHERE c.seq>? AND m.revision=? AND m.content_text=? LIMIT 1`).get(input.checkpoint,input.organizerId,row.group_json))return false;
    if(input.organizerId===authored.id&&db.prepare(`SELECT 1 FROM changes c JOIN items parent ON parent.id=? AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL
      WHERE c.seq>? AND EXISTS(SELECT 1 FROM json_each(parent.payload_json,'$.metadata.attachments') a WHERE a.value=c.id) LIMIT 1`)
      .get(input.group.captureId,input.checkpoint))return false;
    // The built-in source item has an exact declared identity. Unrelated source
    // backlog cannot join that group; do not run every organizer selector for
    // every later source on every lease check. Attachment children can join the
    // parent's group, so retain their host lineage as a conservative candidate.
    // Plugins retain the general selector path rather than inheriting this rule.
    const pendingIds=organizer===sourceItem
      ?(db.prepare(`SELECT c.id FROM items original JOIN changes c ON c.id=original.id
          WHERE original.fingerprint IS NOT NULL AND original.deleted_at IS NULL AND c.seq>? AND json_extract(original.payload_json,'$.provenance.sourceId')=? AND json_extract(original.payload_json,'$.provenance.externalId')=?
        UNION
        SELECT c.id FROM items parent JOIN evidence_links l ON l.owner_type='file' AND l.owner_id=parent.id AND l.target_type='item' AND l.role='file_evidence' JOIN changes c ON c.id=l.target_id
          WHERE parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL AND c.seq>? AND json_extract(parent.payload_json,'$.provenance.sourceId')=? AND json_extract(parent.payload_json,'$.provenance.externalId')=?`)
        .all(input.checkpoint,input.group.sourceId,input.group.externalId,input.checkpoint,input.group.sourceId,input.group.externalId) as {id:string}[]).map(row=>row.id)
      :[...new Set((db.prepare('SELECT id FROM changes WHERE seq>?').all(input.checkpoint) as {id:string}[]).map(row=>row.id))];
    for(const id of pendingIds){
      if(this.selectedFor(id).some(value=>value.organizer.id===input.organizerId&&JSON.stringify(value.group)===row.group_json))return false;
    }
    return true;
  }
  status(){
    const cursor=this.cursor();
    const pendingChanges=(this.store.db.prepare('SELECT COUNT(*) n FROM changes WHERE seq>?').get(cursor) as {n:number}).n;
    const stepCounts:Record<string,number>={waiting:0,running:0,blocked:0,failed:0,succeeded:0,cancelled:0,stale:0};
    // Membership is the shared authority for current progress. History remains
    // readable, and a shared/parent membership must not multiply a step.
    for(const row of this.store.db.prepare(`SELECT state,count(*) n FROM jobs WHERE kind=? AND active=1 GROUP BY state`).all(ORGANIZER_STEP))stepCounts[String(row.state)]=Number(row.n);
    const pendingSteps=stepCounts.waiting+stepCounts.running;
    const backfills=this.store.db.prepare("SELECT item_id AS id,revision AS version,CAST(content_text AS INTEGER) AS cursorRowid,current AS complete FROM pipeline_work_queue WHERE kind='mo_backfill' ORDER BY item_id").all() as {id:string;version:string;cursorRowid:number;complete:number}[];
    return {cursor,pendingChanges,pendingSteps,blockedSteps:stepCounts.blocked,failedSteps:stepCounts.failed,stepCounts,organizers:this.registry.list(),backfills:backfills.map(row=>({...row,complete:Boolean(row.complete)}))};
  }
  private discover(limit:number){
    const db=this.store.db,batchSize=Math.max(1,Math.min(limit,500)),stepIds:string[]=[];
    const changes=db.prepare('SELECT seq,id FROM changes WHERE seq>? ORDER BY seq LIMIT ?');
    const backfills=db.prepare("SELECT item_id AS id,revision AS version,CAST(content_text AS INTEGER) AS cursorRowid FROM pipeline_work_queue WHERE kind='mo_backfill' AND current=0 ORDER BY item_id");
    const nextBackfill=()=>(backfills.all() as {id:string;version:string;cursorRowid:number}[])
      .find(row=>this.registry.get(row.id)?.version===row.version);
    if(!changes.get(this.cursor(),1)&&!nextBackfill())return {count:0,stepIds};
    db.exec('BEGIN IMMEDIATE');
    try{
      const rows=changes.all(this.cursor(),batchSize) as {seq:number;id:string}[];
      const backfill=nextBackfill();
      const backfillRows=backfill?db.prepare('SELECT rowid,id FROM items WHERE rowid>? AND fingerprint IS NOT NULL AND deleted_at IS NULL ORDER BY rowid LIMIT ?').all(backfill.cursorRowid,batchSize) as {rowid:number;id:string}[]:[];
      let changedIds=[...new Set([...rows.map(row=>row.id),...backfillRows.map(row=>row.id)])];
      // Note attachments keep their own file processing identity. Rebuild each
      // exact referring note on completion, failure or withdrawal of that file.
      if(changedIds.length){
        const noteParents=db.prepare(`SELECT note.id FROM items note
          JOIN json_each(note.payload_json,'$.metadata.attachments') attached
          JOIN json_each(?) changed ON attached.value=changed.value
          WHERE note.fingerprint IS NOT NULL AND note.deleted_at IS NULL AND json_extract(note.payload_json,'$.source')='note' ORDER BY changed.key,note.rowid`).all(JSON.stringify(changedIds));
        changedIds=[...new Set([...changedIds,...noteParents.map(row=>String(row.id))])];
      }
      const changedSourceIds=new Set(rows.map(row=>row.id));
      const touched=new Map<string,{organizerId:string;group:Record<string,string>;priorMaterialId:string|null;sourceChanged:boolean}>();
      const replacements=new Map<string,Set<string>>();
      const touch=(organizerId:string,group:Record<string,string>,priorMaterialId:string|null=null,sourceChanged=false)=>{
        const key=digest([organizerId,group]),prior=touched.get(key);
        touched.set(key,{organizerId,group,priorMaterialId:prior?.priorMaterialId??priorMaterialId,sourceChanged:Boolean(prior?.sourceChanged||sourceChanged)});
      };
      const nowIso=new Date().toISOString();
      for(const captureId of changedIds){
        const previous=db.prepare("SELECT revision AS organizer_id,content_text AS group_json,json_extract(metadata_json,'$.material_id') AS material_id FROM pipeline_work_queue WHERE kind='mo_input' AND item_id=?").all(captureId) as {organizer_id:string;group_json:string;material_id:string|null}[];
        for(const row of previous)touch(row.organizer_id,canonicalGroup(JSON.parse(row.group_json) as Record<string,string>),row.material_id);
        const selections=this.selectedFor(captureId);
        for(const old of previous){
          const oldKey=digest([old.organizer_id,canonicalGroup(JSON.parse(old.group_json) as Record<string,string>)]);
          for(const {organizer,group} of selections){
            const newKey=digest([organizer.id,group]);
            if(newKey===oldKey||!old.material_id||organizer.identity(group)===old.material_id)continue;
            const next=replacements.get(oldKey)??new Set<string>();next.add(newKey);replacements.set(oldKey,next);
          }
        }
        db.prepare("DELETE FROM pipeline_work_queue WHERE kind='mo_input' AND item_id=?").run(captureId);
        for(const {organizer,group} of selections){
          touch(organizer.id,group,null,changedSourceIds.has(captureId));
          db.prepare("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'mo_input',?,?,?,1,?,?)").run(`mo_in:${captureId}:${organizer.id}`,captureId,organizer.id,JSON.stringify(group),JSON.stringify({material_id:organizer.identity(group)??null}),nowIso,nowIso);
        }
      }
      // Pin only the discovered change range. Later rows in this same batch
      // backlog must still invalidate a group before its fenced commit.
      const checkpoint=rows.at(-1)?.seq??this.cursor();
      const prepared:{key:string;input:OrganizerJobInput;id:string}[]=[];
      for(const [key,{organizerId,group,priorMaterialId,sourceChanged}] of touched){
        const rawPrior=db.prepare("SELECT metadata_json FROM pipeline_work_queue WHERE id=? AND kind='mo_group'").get(`mo_grp:${key}`) as {metadata_json:string}|undefined;
        const organizer=this.registry.get(organizerId),prior=rawPrior?JSON.parse(rawPrior.metadata_json) as OrganizerGroupRow:undefined;
        const materialId=organizer?.identity(group)??priorMaterialId??prior?.material_id;
        if(!materialId)continue;
        if(priorMaterialId&&priorMaterialId!==materialId&&prior?.version===organizer?.version)throw Error('Material organizer identity changed without a version change');
        const groupJson=JSON.stringify(group),mapped=db.prepare("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='mo_input' AND revision=? AND content_text=?").all(organizerId,groupJson) as {capture_id:string}[];
        const active=Boolean(organizer&&mapped.some(row=>this.selectedFor(row.capture_id).some(value=>value.organizer.id===organizerId&&JSON.stringify(value.group)===groupJson)));
        const version=organizer?.version??prior?.version??'retired';
        const recipe=active&&organizerId===sourceItem.id?this.sourceItemRecipes.resolveForSourceId(group.sourceId):undefined;
        // A replayed change range or backfill page names the same inputs. Reuse
        // its generation instead of organizing and notifying Memory again; a
        // changed recipe epoch, membership, material identity or activity state
        // produces a new digest and therefore a fresh generation.
        const replayDigest=digest([organizerId,groupJson,materialId,version,active,checkpoint,recipe??null,sourceChanged?true:false,
          mapped.map(row=>row.capture_id).sort()]);
        const priorDigest=db.prepare("SELECT CAST(revision AS INTEGER) AS generation,content_text AS digest FROM pipeline_work_queue WHERE id=? AND kind='mo_digest'").get(`mo_dig:${key}`) as {generation:number;digest:string}|undefined;
        const priorStep=prior?this.executor.get(digest([ORGANIZER_STEP,key,prior.generation])):undefined;
        const replay=Boolean(prior&&priorDigest?.generation===prior.generation&&priorDigest.digest===replayDigest&&
          priorStep&&!['stale','cancelled'].includes(priorStep.state));
        const generation=replay?prior!.generation:(prior?.generation??0)+1;
        const groupRow:OrganizerGroupRow={group_key:key,organizer_id:organizerId,version,group_json:groupJson,material_id:materialId,generation,checkpoint,active:Number(active)};
        db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'mo_group',?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=excluded.current,updated_at=excluded.updated_at`)
          .run(`mo_grp:${key}`,materialId,organizerId,key,JSON.stringify(groupRow),Number(active),nowIso,nowIso);
        db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'mo_digest',?,?,'{}',1,?,?)
          ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,updated_at=excluded.updated_at`).run(`mo_dig:${key}`,key,String(generation),replayDigest,nowIso,nowIso);
        const input:OrganizerJobInput={groupKey:key,organizerId,version,group,materialId,generation,checkpoint,active,sourceChanged,...(recipe?{recipe}:{})};
        prepared.push({key,input,id:digest([ORGANIZER_STEP,key,generation])});
      }
      const ids=new Map(prepared.map(item=>[item.key,item.id]));
      for(const item of prepared.filter(item=>item.input.active))stepIds.push(this.executor.enqueue(`material-organizer:${item.key}`,ORGANIZER_STEP,item.input,{id:item.id,generation:{slot:'organize',version:String(item.input.generation)}}));
      for(const item of prepared.filter(item=>!item.input.active)){
        const dependencies=[...(replacements.get(item.key)??[])].flatMap(key=>ids.has(key)?[ids.get(key)!]:[]);
        stepIds.push(this.executor.enqueue(`material-organizer:${item.key}`,ORGANIZER_STEP,item.input,{id:item.id,dependencies,generation:{slot:'organize',version:String(item.input.generation)}}));
      }
      if(rows.length)db.prepare("INSERT INTO runtime_state(key,value,updated_at) VALUES('material-organizer-cursor',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(String(rows.at(-1)!.seq),new Date().toISOString());
      if(backfill)db.prepare("UPDATE pipeline_work_queue SET content_text=?,current=?,updated_at=? WHERE id=? AND kind='mo_backfill' AND revision=?").run(
        String(backfillRows.at(-1)?.rowid??backfill.cursorRowid),backfillRows.length<batchSize?1:0,nowIso,`mo_bf:${backfill.id}`,backfill.version);
      db.exec('COMMIT');return {count:changedIds.length,stepIds};
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Fence every accepted generation while leaving readers and durable history. */
  quiesce(){this.accepting=false;}
  /** Drain work accepted before quiesce. Every still-running commit rechecks the
   * fence, so a deactivated organizer settles as stale instead of publishing. */
  async drainAccepted(){
    const ids=(this.store.db.prepare("SELECT id FROM jobs WHERE kind=? AND state IN ('waiting','running') ORDER BY rowid").all(ORGANIZER_STEP) as {id:string}[]).map(row=>row.id);
    if(ids.length)await this.executor.drain(ids);
  }
  setAfterTick(callback:(()=>void)|undefined){this.afterTick=callback;}
  async tick(limit=100){
    if(this.closed||this.running||!this.accepting)return 0;this.running=true;
    try{
      this.repairStale();
      const {count,stepIds}=this.discover(limit);
      const waiting=this.store.db.prepare("SELECT id FROM jobs WHERE kind=? AND state='waiting' AND available_at<=?").all(ORGANIZER_STEP,Date.now()) as {id:string}[];
      await this.executor.drain([...new Set([...stepIds,...waiting.map(row=>row.id)])]);
      await this.executor.drain(this.retryReadyRetirements());
      for(const id of stepIds){const failure=this.failures.get(id);if(failure)throw failure;}
      await this.materials.index?.tick();
      return count;
    }finally{this.running=false;if(this.accepting&&!this.closed)this.afterTick?.();}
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

