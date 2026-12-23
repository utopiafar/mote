import {forgetRetiredConversationRoots,retiredConversationRoot} from './conversation-retention.js';
import {z} from 'zod';
import {textSearch} from './text-search.js';
import {encodeVector} from './vector-codec.js';
import {randomUUID} from 'node:crypto';
import {existsSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {isDeepStrictEqual} from 'node:util';
import type {StatementSync} from 'node:sqlite';
import {fileRevisionSchema,fileViewSchema,sourceItemSchema,FILE_MAX_BYTES,FILE_PART_BYTES,FILE_PART_RECEIPTS,executionEnvelope,transcriptSchema,type FileCoverage,type SourceItem,type Transcript,type FileRevision,type CaptureRecord,type ArchivedFile,type FileProcessingJobView,type ExecutionEnvelope,fileEvidenceSchema} from '@mote/shared';
import {writeFileTranscriptChunks} from './file-transcript-chunks.js';
import type {ContextRecord,ContextRange} from '@mote/agent';
import {isQueryOnly} from './schema-installation.js';
import {EvidenceStore as Store,StoreError,sha256,type Range} from './evidence-store.js';
import {SourceStore} from './sources.js';
import {privateDirectory,writeContentFile} from './private-storage.js';
import {readFileSpeakerAttributions} from './file-speaker-attribution.js';
import {fileAttachmentAvailable,fileAttachmentParent} from './file-attachments.js';
import {availableFileAttachmentSql,readableFileSql} from './file-access.js';
import {onFileVersionInserted,onSourceHeadMarkedDeleted,recordSupersedeChange,recordUpsertChange} from './retirement-hooks.js';
import {fileHeadId,fileJobId,fileVersionId,insertFileJob,insertFileVersion,sourceRegisteredSql,sourceVersionId} from './unified-storage.js';
import {IngestPipeline} from './ingest-pipeline.js';

type UploadPart={part:number;hash:string;bytes:number};
type Upload={id:string;source_id:string;manifest:string;fingerprint:string;created_at:string;ack:string|null;scope_version:number;parts:Record<string,UploadPart>};
type Version={capture_id:string;source_id:string;external_id:string;revision:string;manifest:string;object_hash:string|null};
type Chunk={id:string;capture_id:string;artifact_id:string;start_ms:number|null;end_ms:number|null;text:string;metadata?:string};
const FV_COLS="v.item_id AS capture_id,json_extract(v.metadata_json,'$.source_id') AS source_id,json_extract(v.metadata_json,'$.external_id') AS external_id,v.revision,json_extract(v.metadata_json,'$.manifest') AS manifest,NULLIF(v.content_text,'') AS object_hash";
const FC_COLS="c.id,c.item_id AS capture_id,json_extract(c.metadata_json,'$.artifact_id') AS artifact_id,c.start_offset AS start_ms,c.end_offset AS end_ms,c.text,COALESCE(json_extract(c.metadata_json,'$.metadata'),'{}') AS metadata";
const activeChunks="a.current=1 AND NOT EXISTS (SELECT 1 FROM item_outputs preferred WHERE preferred.item_id=a.item_id AND preferred.kind='file_artifact' AND preferred.current=1 AND ((preferred.revision='corrected-dialogue' AND a.revision!='corrected-dialogue') OR (preferred.revision='refined-dialogue' AND a.revision NOT IN ('corrected-dialogue','refined-dialogue')) OR (preferred.revision='dialogue' AND a.revision IN ('transcript','text','image-text'))))";
const timestamp=()=>new Date().toISOString();
const fileListSignature=(args:Range&{query?:string;mimePrefix?:string})=>sha256(JSON.stringify(['sourceId','sourceIds','deviceId','after','before','appId','source','collection','projectKey','repositoryKey','provider','sessionId','query','mimePrefix'].map(key=>args[key as keyof typeof args]??null)));


/** Bounded parts using the configured content write policy. No caller supplies a filesystem path. */
export class FileStore {
  private currentEvidenceStatement?:StatementSync;
  private currentEvidenceBatchStatement?:StatementSync;
  private readableFileStatement?:StatementSync;
  /** Processing owns input authority and the transition after bounded resupply. */
  validateProcessingProfile?:(input:FileRevision)=>void;
  processingReceiptCurrent?:(input:Record<string,unknown>,phase:'pipeline'|'summary')=>boolean;
  snapshotInputResupplied?:(id:string)=>void;
  /** The retrieval service supplies its currently active model, not a grant. */
  embeddingConfiguration?:()=>{configured:boolean;model:string};
  readonly objects:string;
  readonly uploads:string;
  private pending=new Map<string,Promise<unknown>>();
  private admittedRevisions=new Set<FileRevision>();
  private readonly closing=new AbortController();
  private closed=false;
  private admitting=true;
  constructor(readonly store:Store,readonly sources:SourceStore){
    const root=join(store.directory,'files');
    this.objects=join(root,'objects');this.uploads=join(root,'uploads');
    if(!isQueryOnly(store.db)){privateDirectory(root);privateDirectory(this.objects);privateDirectory(this.uploads);}
  }
  capabilities(){return {version:1,manifestBatch:100,modes:['archive','reference','index'],partBytes:FILE_PART_BYTES,maxFileBytes:FILE_MAX_BYTES,initialSync:['all','new_only'],deletionPolicy:'retain_central'};}
  async serialize<T>(key:string,action:()=>Promise<T>):Promise<T>{const prior=this.pending.get(key)??Promise.resolve();const next=prior.catch(()=>{}).then(action);this.pending.set(key,next);try{return await next;}finally{if(this.pending.get(key)===next)this.pending.delete(key);}}
  /** A removed capture still has an immutable synchronization predecessor.
   * This pointer grants no read access to the deleted evidence. */
  private syncPointer(sourceId:string,externalId:string){
    return this.store.db.prepare("SELECT json_extract(v.metadata_json,'$.revision') AS revision,v.content_text AS capture_id,c.id AS archived_id FROM connector_sync_state h JOIN connector_sync_state v ON v.kind='source_version' AND v.item_id=h.item_id AND v.revision=h.revision AND v.content_text=h.content_text LEFT JOIN items c ON c.id=v.content_text AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE h.kind='source_head' AND h.item_id=? AND h.revision=?").get(sourceId,externalId) as {revision:string;capture_id:string;archived_id:string|null}|undefined;
  }
  private syncRevision(sourceId:string,externalId:string):string|null {return this.syncPointer(sourceId,externalId)?.revision??null;}
  /** A producer with no readable prior file may start after deleted history.
   * Its null manifest stays immutable; the actual predecessor is still fenced. */
  private predecessor(input:FileRevision){
    const selected=this.syncPointer(input.sourceId,input.item.externalId);
    if((selected?.revision??null)!==input.previousRevision&&!(input.previousRevision===null&&selected&&!selected.archived_id))throw new StoreError('Revision predecessor mismatch; upload previous revision first',409);
    return ()=>{const current=this.syncPointer(input.sourceId,input.item.externalId);if(current?.capture_id!==selected?.capture_id||(current?.archived_id??null)!==(selected?.archived_id??null))throw new StoreError('Revision predecessor changed',409);};
  }
  private allowed(input:FileRevision){
    const source=this.sources.getSource(input.sourceId);
    if(source.retention==='reference'&&input.item.layer!=='reference')throw new StoreError('This source accepts references only',409);
    if(!source.enabled)throw new StoreError('Source paused',409);
    if(source.retention!=='archive'&&input.item.layer==='original')throw new StoreError('Source must explicitly select original archive retention',409);
    if(this.store.db.prepare("SELECT 1 FROM connector_sync_state WHERE id=? AND kind='file_forgotten'").get(`ffg:${input.sourceId}:${input.item.externalId}`))throw new StoreError('File was forgotten; explicitly allow this file before syncing again',410);
    const version=this.store.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=? AND json_extract(metadata_json,'$.revision')=?").get(input.sourceId,input.item.externalId,input.item.revision) as {capture_id:string}|undefined;
    if(!version&&input.processingProfileId&&!input.item.deleted)this.validateProcessingProfile?.(input);
    if(version&&!this.store.evidence([version.capture_id]).length)throw new StoreError('Revision was deleted',410);
  }
  async manifestBatch(raw:unknown,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    this.assertAdmitting();
    // Predecessor discovery is part of this protocol; retries reuse the persisted immutable manifest.
    const batch=z.object({items:z.array(z.record(z.unknown())).min(1).max(100)}).strict().parse(raw);
    const normalized=batch.items.map(entry=>{
      const sourceId=z.string().parse(entry.sourceId),item=z.object({externalId:z.string(),revision:z.string()}).passthrough().parse(entry.item);
      authorize(sourceId);
      const prior=this.store.db.prepare("SELECT json_extract(metadata_json,'$.manifest') AS manifest FROM file_control_state WHERE kind='file_version' AND json_extract(metadata_json,'$.source_id')=? AND json_extract(metadata_json,'$.external_id')=? AND revision=?").get(sourceId,item.externalId,item.revision);
      const previousRevision=entry.previousRevision===undefined?(prior?JSON.parse(String(prior.manifest)).previousRevision:this.syncRevision(sourceId,item.externalId)):entry.previousRevision;
      return fileRevisionSchema.parse({...entry,previousRevision});
    });
    const scopes=new Map(normalized.map(input=>{try{return [input.sourceId,this.sources.getSource(input.sourceId).syncScopeVersion??0] as const;}catch(error){if(error instanceof StoreError&&error.statusCode===404)return [input.sourceId,undefined] as const;throw error;}}));
    const current=(sourceId:string)=>{authorize(sourceId);const expected=scopes.get(sourceId);if(expected===undefined)throw new StoreError('Source not found',404);this.sources.assertSyncScope(sourceId,expected);};
    for(const input of normalized)this.admittedRevisions.add(input);
    try{
    // The common metadata path is one durable transaction for the whole batch.
    // Sorted item locks serialize with legacy single-file writers without a lock cycle.
    const keys=normalized.map(input=>'item:'+input.sourceId+':'+input.item.externalId);
    if(normalized.every(input=>input.sourceId===normalized[0].sourceId&&input.item.layer!=='original'&&!input.sha256)&&new Set(keys).size===keys.length){
      const locked=async(index:number):Promise<any>=>index<keys.length?this.serialize([...keys].sort()[index],()=>locked(index+1)):commit();
      const commit=async()=>{
        const fresh=normalized.every(input=>!this.store.db.prepare("SELECT 1 FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=? AND json_extract(metadata_json,'$.revision')=?").get(input.sourceId,input.item.externalId,input.item.revision));
        if(!fresh)return null;
        try{
          const predecessors=normalized.map(input=>{current(input.sourceId);this.allowed(input);return this.predecessor(input);});
          const validate=()=>{for(const [index,input] of normalized.entries()){current(input.sourceId);this.allowed(input);predecessors[index]();}};
          validate();
          const result=await this.sources.upsertBatch(normalized[0].sourceId,normalized.map(input=>input.item),validate,(ack,index)=>this.commitMetadata(normalized[index],ack.id));
          return {results:result.receipts.map(ack=>({externalId:ack.externalId,revision:ack.revision,state:'accepted',ack}))};
        }catch(error){if(error instanceof StoreError)return null;throw error;}
      };
      const committed=await locked(0);if(committed)return committed;
    }
    const results=[];
    for(const input of normalized){
      try{
        let ack=input.sha256&&!input.item.deleted?this.beginAdmitted(input,current,admitUpload):await this.revisionAdmitted(input,current);
        if('uploadId' in ack&&!ack.ack)ack=await this.reuse(ack.uploadId,current)??ack;
        results.push({externalId:input.item.externalId,revision:input.item.revision,state:'uploadId' in ack?'missing_original':ack.duplicate?'existing':'accepted',...('uploadId' in ack?{upload:ack}:{ack})});
      }
      catch(error){if(!(error instanceof StoreError))throw error;results.push({externalId:input.item.externalId,revision:input.item.revision,state:'rejected',status:error.statusCode});}
    }
    return {results};
    }finally{for(const input of normalized)this.admittedRevisions.delete(input);}
  }
  /** The owning factory stops new sessions before draining in-flight commits. */
  private assertOpen(){if(this.closed)throw new StoreError('File uploads are closed',503);}
  /** Quiesce stops new sessions/revisions while admitted sessions may still finish. */
  private assertAdmitting(){if(this.closed)throw new StoreError('File uploads are closed',503);if(!this.admitting)throw new StoreError('File writes are quiescing',503);}
  /** Owner-scope quiesce boundary; close() also stops admissions. */
  fenceAdmissions(){this.admitting=false;}
  begin(raw:unknown,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    this.assertAdmitting();
    return this.beginAdmitted(raw,authorize,admitUpload);
  }
  /** Continue an already admitted batch/recovery under its original grant. */
  private uploadSessionPath(id:string){return join(this.uploads,`${id}.session.json`);}
  private readUpload(id:string):Upload|undefined{const p=this.uploadSessionPath(id);if(!existsSync(p))return undefined;try{return JSON.parse(readFileSync(p,'utf8')) as Upload;}catch{return undefined;}}
  private writeUpload(u:Upload){privateDirectory(this.uploads);writeFileSync(this.uploadSessionPath(u.id),JSON.stringify(u),{mode:0o600});}
  private listUploads():Upload[]{
    if(!existsSync(this.uploads))return [];
    const out:Upload[]=[];
    for(const name of readdirSync(this.uploads))if(name.endsWith('.session.json')){try{out.push(JSON.parse(readFileSync(join(this.uploads,name),'utf8')) as Upload);}catch{}}
    return out;
  }
  private deleteUpload(id:string){rmSync(this.uploadSessionPath(id),{force:true});rmSync(join(this.uploads,id),{recursive:true,force:true});}
  private beginAdmitted(raw:unknown,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    this.assertOpen();
    const input=fileRevisionSchema.parse(raw);authorize(input.sourceId);this.allowed(input);
    if(!input.sha256||!['original','snapshot'].includes(input.item.layer)||input.item.deleted)throw new StoreError('Upload sessions require an original file');
    const scopeVersion=this.sources.getSource(input.sourceId).syncScopeVersion??0;
    const manifest=JSON.stringify(input),fingerprint=sha256(JSON.stringify([manifest,scopeVersion]));
    const committed=this.store.db.prepare(`SELECT ${FV_COLS} FROM file_control_state v WHERE v.kind='file_version' AND json_extract(v.metadata_json,'$.source_id')=? AND json_extract(v.metadata_json,'$.external_id')=? AND v.revision=?`).get(input.sourceId,input.item.externalId,input.item.revision) as Version|undefined;
    if(committed){if(committed.manifest!==manifest)throw new StoreError('Revision content conflicts',409);if(!this.needsSnapshotInput(committed))return {uploadId:committed.capture_id,partBytes:FILE_PART_BYTES,parts:[],ack:{id:committed.capture_id,captureId:committed.capture_id,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,objectId:committed.object_hash,sha256:input.sha256,sizeBytes:input.sizeBytes,duplicate:true}};}
    const old=this.listUploads().find(u=>u.fingerprint===fingerprint);
    if(old){
      if(old.ack&&committed&&this.needsSnapshotInput(committed)){
        old.parts={};old.ack=null;old.created_at=timestamp();
        this.writeUpload(old);
        rmSync(join(this.uploads,old.id),{recursive:true,force:true});privateDirectory(join(this.uploads,old.id));
      }
      return this.upload(old.id,authorize);
    }
    if(input.sizeBytes>FILE_PART_BYTES)admitUpload?.();
    const id=randomUUID();privateDirectory(join(this.uploads,id));
    try{
      authorize(input.sourceId);this.allowed(input);this.sources.assertSyncScope(input.sourceId,scopeVersion);
      this.writeUpload({id,source_id:input.sourceId,manifest,fingerprint,created_at:timestamp(),ack:null,scope_version:scopeVersion,parts:{}});
    }catch(error){this.deleteUpload(id);throw error;}
    return this.upload(id,authorize);
  }
  session(id:string,authorize:(sourceId:string)=>void):Upload{
    const row=this.readUpload(id);
    if(!row)throw new StoreError('Upload session expired or missing',404);authorize(row.source_id);this.allowed(JSON.parse(row.manifest));
    if(!Number.isSafeInteger(row.scope_version))throw new StoreError('Upload authorization is unavailable; begin a new admission under the current source scope',409);
    this.sources.assertSyncScope(row.source_id,Number(row.scope_version));return row;
  }
  upload(id:string,authorize:(sourceId:string)=>void,afterPart=-1){
    const row=this.session(id,authorize);if(!Number.isSafeInteger(afterPart)||afterPart< -1)throw new StoreError('Invalid upload receipt cursor');
    const rows=Object.values(row.parts).filter(p=>p.part>afterPart).sort((a,b)=>a.part-b.part),parts=rows.slice(0,FILE_PART_RECEIPTS);
    return {uploadId:id,partBytes:FILE_PART_BYTES,parts,nextPart:rows.length>FILE_PART_RECEIPTS?Number(parts.at(-1)!.part):null,ack:row.ack?JSON.parse(row.ack):null};
  }
  /** Only a currently authorized file origin can grant reuse. Asset hashes on
   * their own, including hashes retained by unrelated domains, grant nothing. */
  private reusable(input:FileRevision,authorize:(sourceId:string)=>void,captureId?:string){
    const db=this.store.db,source=this.sources.getSource(input.sourceId),hash=input.sha256!;
    const rows=db.prepare(`WITH candidates AS (
      SELECT item_id AS id FROM file_control_state WHERE kind='file_version' AND content_text=?
      UNION SELECT item_id AS id FROM file_control_state WHERE kind='file_snapshot_input' AND content_text=?
    ) SELECT v.item_id AS capture_id,json_extract(v.metadata_json,'$.source_id') AS source_id FROM candidates r
      JOIN file_control_state v ON v.id='fv:'||r.id AND v.kind='file_version'
      JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND ${sourceRegisteredSql('s')}
      JOIN file_control_state f ON f.item_id=v.item_id AND f.kind='file_head' AND f.current=1
      JOIN connector_sync_state h ON h.kind='source_head' AND h.content_text=v.item_id AND h.current=1
      JOIN items c ON c.id=v.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      WHERE (? IS NULL OR v.item_id=?) AND json_extract(c.payload_json,'$.privacy.excluded')=0
        AND json_extract(v.metadata_json,'$.manifest.sha256')=? AND json_extract(v.metadata_json,'$.manifest.sizeBytes')=?
        AND json_extract(v.metadata_json,'$.manifest.item.layer')=?
        AND (v.content_text=? OR EXISTS(SELECT 1 FROM file_control_state s WHERE s.id='fsi:'||v.item_id AND s.kind='file_snapshot_input' AND s.content_text=?))`)
      .iterate(hash,hash,captureId??null,captureId??null,hash,input.sizeBytes,input.item.layer,hash,hash);
    for(const row of rows){
      const candidate=String(row.capture_id),sourceId=String(row.source_id);
      try{authorize(sourceId);}catch(error){if(error&&typeof error==='object'&&'statusCode' in error&&(error.statusCode===403||error.statusCode===404))continue;throw error;}
      const origin=this.sources.getSource(sourceId);
      if(!origin.enabled||origin.retention!==source.retention||!fileAttachmentAvailable(this.store,candidate,true)||fileAttachmentParent(this.store,candidate,true)?.record.privacy.excluded)continue;
      const asset=db.prepare('SELECT bytes FROM assets WHERE hash=?').get(hash);
      if(!asset||asset.bytes!==input.sizeBytes||!this.store.assets.retained(hash))continue;
      return candidate;
    }
  }
  async reuse(id:string,authorize:(sourceId:string)=>void){
    this.assertOpen();
    return this.serialize('upload:'+id,async()=>{
      const db=this.store.db;db.exec('BEGIN IMMEDIATE');
      let input:FileRevision,candidate:string|undefined,release:(()=>void)|undefined;
      try{
        const row=this.session(id,authorize);if(row.ack){db.exec('COMMIT');return JSON.parse(row.ack);}
        if(Object.keys(row.parts).length){db.exec('COMMIT');return;}
        input=JSON.parse(row.manifest) as FileRevision;candidate=this.reusable(input,authorize);
        if(candidate)release=this.store.assets.hold(input.sha256!);
        db.exec('COMMIT');
      }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
      if(!candidate||!release)return;
      const hash=input.sha256!;let published=false;
      try{
        const check=()=>{
          this.closing.signal.throwIfAborted();const current=this.session(id,authorize);
          if(Object.keys(current.parts).length)throw new StoreError('Upload changed; retry commit',409);
          if(!this.reusable(input,authorize,candidate))throw new StoreError('Reusable file is no longer available',409);
        };
        const ack=await this.revisionAdmitted(input,check,captureId=>{
          const value={id:captureId,captureId,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,objectId:hash,sha256:hash,sizeBytes:input.sizeBytes,duplicate:false};
          const u=this.readUpload(id);if(u){u.ack=JSON.stringify(value);this.writeUpload(u);}return value;
        });
        const u=this.readUpload(id);if(u){u.ack=JSON.stringify(ack);this.writeUpload(u);}published=true;
        await rm(join(this.uploads,id),{recursive:true,force:true});return ack;
      }finally{release();if(!published)this.store.assets.sweep();}
    });
  }
  part(id:string,part:number,bytes:Buffer,authorize:(sourceId:string)=>void){
    this.assertAdmitting();
    const row=this.session(id,authorize);if(row.ack)throw new StoreError('Upload already committed',409);
    const input=JSON.parse(row.manifest) as FileRevision,n=Math.ceil(input.sizeBytes/FILE_PART_BYTES);
    if(!Number.isSafeInteger(part)||part<0||part>=n||!Number.isSafeInteger(part*FILE_PART_BYTES)||bytes.length!==Math.min(FILE_PART_BYTES,input.sizeBytes-part*FILE_PART_BYTES))throw new StoreError('Invalid file part size or offset');
    const hash=sha256(bytes),prior=row.parts[String(part)];
    if(prior){if(prior.hash!==hash)throw new StoreError('Part content conflicts',409);return {part,hash,bytes:bytes.length};}
    const dir=join(this.uploads,id);privateDirectory(dir);
    writeContentFile(join(dir,String(part)),bytes);
    row.parts[String(part)]={part,hash,bytes:bytes.length};this.writeUpload(row);
    return {part,hash,bytes:bytes.length};
  }
  async close(){this.closed=true;this.admitting=false;this.closing.abort();await Promise.allSettled([...this.pending.values()]);}
  /** Trusted provider intake: retain the original export and publish existing
   * transcript segments atomically, without scheduling ASR or model work here. */
  async transcriptRevision(sourceId:string,item:Omit<SourceItem,'revision'|'text'|'layer'>,rawText:string,rawTranscript:Transcript,authorize:()=>void){
    this.assertAdmitting();
    return this.serialize('transcript:'+sourceId+':'+item.externalId,async()=>{
    const transcript=transcriptSchema.parse(rawTranscript);
    if(!transcript.segments.length||transcript.coverage!=='full')throw new StoreError('Provider transcript is incomplete',409);
    const bytes=Buffer.from(JSON.stringify({version:1,rawText,transcript}));
    if(bytes.length>16*1024*1024)throw new StoreError('Provider transcript exceeds limit',413);
    const hash=sha256(bytes),head=this.sources.getItem(sourceId,item.externalId);
    const prior=head&&this.store.db.prepare("SELECT json_extract(metadata_json,'$.manifest') AS manifest,NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(head.captureId));
    if(head&&!head.deleted&&this.store.isCurrentEvidence(head.captureId)&&prior?.object_hash===hash&&
      head.title===item.title&&head.uri===item.uri&&head.document?.recordedAt===item.document?.recordedAt&&
      head.document?.timeBasis===item.document?.timeBasis&&head.document?.contentRole===item.document?.contentRole&&
      isDeepStrictEqual(head.document?.originalMetadata,item.document?.originalMetadata)){
      authorize();return {id:head.captureId,duplicate:true};
    }
    const revision=sha256(JSON.stringify([hash,item.title,item.uri,item.document,head?.revision??null]));
    const asset=this.store.assets.put(bytes);
    try{return await this.revisionAdmitted({sourceId,relativePath:`recordings/${sha256(item.externalId)}.json`,previousRevision:head?.revision??null,
      item:{...item,revision,text:'',layer:'original',mimeType:'application/json'},sha256:hash,sizeBytes:bytes.length},()=>authorize(),captureId=>{
      const artifactId=randomUUID(),nowIso=timestamp(),configRev=`provider:${transcript.engine??'unknown'}`;
      this.store.db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_artifact','transcript',?,?,1,?,?)")
        .run(artifactId,captureId,configRev,JSON.stringify({transcript,complete:true,coverage:'full',providerSupplied:true}),nowIso,nowIso);
      writeFileTranscriptChunks(this.store,captureId,artifactId,transcript,{kind:'transcript'});
      if(this.store.db.prepare('SELECT 1 FROM items WHERE id=?').get(captureId)){
        const fused=transcript.segments.map(s=>s.text).filter(Boolean).join('\n');
        if(fused){try{new IngestPipeline(this.store.db,{skipOverlay:true}).recordOutput({itemId:captureId,kind:'transcript',revision:configRev,contentText:fused,metadata:{sourceArtifactKind:'transcript',artifactId}});}catch{}}
      }
      recordUpsertChange(this.store.db,captureId);
      this.store.db.prepare("UPDATE pipeline_work_queue SET revision='succeeded',metadata_json=json_set(metadata_json,'$.stage','complete'),updated_at=? WHERE id=? AND kind='file_job'").run(nowIso,fileJobId(captureId));
      return {id:captureId,duplicate:false};
    });}finally{asset.release();}
  });}
  async commit(id:string,authorize:(sourceId:string)=>void,signal?:AbortSignal){
    // A final already in flight drains or aborts through the signal; a new
    // final after quiesce/close is refused before it can read or publish the session.
    this.assertAdmitting();
    return this.serialize('upload:'+id,async()=>{
    const cancellation=AbortSignal.any([this.closing.signal,...(signal?[signal]:[])]);cancellation.throwIfAborted();
    const row=this.session(id,authorize);if(row.ack)return JSON.parse(row.ack);
    const input=JSON.parse(row.manifest) as FileRevision,parts=Object.values(row.parts).sort((a,b)=>a.part-b.part);
    if(parts.length!==Math.ceil(input.sizeBytes/FILE_PART_BYTES))throw new StoreError('Upload is incomplete',409);
    const scopeVersion=this.sources.getSource(input.sourceId).syncScopeVersion??0;
    const validate=()=>{cancellation.throwIfAborted();authorize(input.sourceId);this.sources.assertSyncScope(input.sourceId,scopeVersion);this.allowed(input);this.session(id,authorize);};
    const hash=input.sha256!;
    const {release}=await this.store.assets.putUpload(join(this.uploads,id),parts,input.sizeBytes,hash,cancellation).catch(error=>{validate();throw error;});
    try{
    validate();
    const ack=await this.revisionAdmitted(input,sourceId=>{cancellation.throwIfAborted();authorize(sourceId);},(captureId)=>{
      const value={id:captureId,captureId,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,objectId:hash,sha256:hash,sizeBytes:input.sizeBytes,duplicate:false};
      const u=this.readUpload(id);if(u){u.ack=JSON.stringify(value);this.writeUpload(u);}return value;
    });
    const u=this.readUpload(id);if(u){u.ack=JSON.stringify(ack);this.writeUpload(u);}await rm(join(this.uploads,id),{recursive:true,force:true});return ack;
    }finally{release();}
  });}
  async revision(raw:unknown,authorize:(sourceId:string)=>void,onCommit?:(id:string)=>unknown):Promise<any>{
    this.assertAdmitting();
    return this.revisionAdmitted(raw,authorize,onCommit);
  }
  /** Continue an already admitted upload/batch/revision under its original grant. */
  private async revisionAdmitted(raw:unknown,authorize:(sourceId:string)=>void,onCommit?:(id:string)=>unknown):Promise<any>{
    this.assertOpen();
    const input=fileRevisionSchema.parse(raw),scopeVersion=this.sources.getSource(input.sourceId).syncScopeVersion??0;
    this.admittedRevisions.add(input);
    try{return await this.serialize('item:'+input.sourceId+':'+input.item.externalId,async()=>{
      const validate=()=>{authorize(input.sourceId);this.sources.assertSyncScope(input.sourceId,scopeVersion);this.allowed(input);};validate();
      const prior=this.store.db.prepare(`SELECT ${FV_COLS} FROM file_control_state v WHERE v.kind='file_version' AND json_extract(v.metadata_json,'$.source_id')=? AND json_extract(v.metadata_json,'$.external_id')=? AND v.revision=?`).get(input.sourceId,input.item.externalId,input.item.revision) as Version|undefined;
      if(prior){
        if(prior.manifest!==JSON.stringify(input))throw new StoreError('Revision content conflicts',409);
        if(onCommit&&this.needsSnapshotInput(prior)){
          const own=!this.store.db.isTransaction;if(own)this.store.db.exec('BEGIN IMMEDIATE');
          try{
            const nowIso=new Date().toISOString();
            this.store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_snapshot_input','0',?,'{}',1,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,revision='0',updated_at=excluded.updated_at").run(`fsi:${prior.capture_id}`,prior.capture_id,input.sha256!,nowIso,nowIso);
            // Resupply never undoes an explicit cancellation. A retry clears that state separately.
            const resumed=this.store.db.prepare("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=json_set(metadata_json,'$.attempts',0,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job' AND json_extract(metadata_json,'$.error')='snapshot_input_expired' AND revision='blocked'").run(nowIso,fileJobId(prior.capture_id));
            if(resumed.changes){recordUpsertChange(this.store.db,prior.capture_id,nowIso);this.snapshotInputResupplied?.(prior.capture_id);}
            const ack=onCommit(prior.capture_id);if(own)this.store.db.exec('COMMIT');return ack;
          }catch(error){if(own){if(this.store.db.isTransaction){this.store.db.exec('ROLLBACK');}}throw error;}
        }
        return {id:prior.capture_id,captureId:prior.capture_id,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,objectId:prior.object_hash,sha256:input.sha256,sizeBytes:input.sizeBytes,duplicate:true};
      }
      if(this.store.db.prepare("SELECT 1 FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=? AND json_extract(metadata_json,'$.revision')=?").get(input.sourceId,input.item.externalId,input.item.revision))throw new StoreError('Revision belongs to a different ingestion protocol',409);
      const predecessor=this.predecessor(input);
      if(input.sha256&&!onCommit)throw new StoreError('Original bytes require an upload commit');
      let ack:unknown;
      await this.sources.upsert(input.sourceId,input.item,()=>{validate();predecessor();},({id:captureId})=>{
        this.commitMetadata(input,captureId);
        ack=onCommit?.(captureId)??{id:captureId,captureId,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,duplicate:false};
      });return ack;
    });}finally{this.admittedRevisions.delete(input);}
  }
  /** Owner intake reuses retained bytes and the same file revision transaction as
   * collector uploads. No transcription or semantic attribution happens here. */
  async archivedRevision(file:ArchivedFile,sourceId:string,mimeType:string,observedAt:string,authorize:()=>void,onCommit?:(id:string)=>void,processingProfileId?:string){
    this.assertAdmitting();
    const externalId='file:'+file.relativePath,revision=sha256(JSON.stringify([file.hash,mimeType])),head=this.syncRevision(sourceId,externalId);
    let input:FileRevision={sourceId,relativePath:file.relativePath,...(processingProfileId?{processingProfileId}:{}),previousRevision:head===revision?null:head,
      item:{externalId,revision,kind:'file',layer:'original',title:file.name,text:'',mimeType,observedAt,deleted:false,
        document:{fileId:file.id,path:file.relativePath,contentRole:'other',timeBasis:'unknown'}},sha256:file.hash,sizeBytes:file.sizeBytes};
    const prior=this.store.db.prepare("SELECT json_extract(metadata_json,'$.manifest') AS manifest FROM file_control_state WHERE kind='file_version' AND json_extract(metadata_json,'$.source_id')=? AND json_extract(metadata_json,'$.external_id')=? AND revision=?").get(sourceId,externalId,revision);
    if(prior)input=JSON.parse(String(prior.manifest));
    const release=this.store.assets.hold(file.hash);
    try{
      if(this.store.assets.get(file.hash).bytes!==file.sizeBytes)throw new StoreError('Archived media byte size changed',409);
      return await this.revisionAdmitted(input,authorize,id=>{onCommit?.(id);return {id,captureId:id,sourceId,externalId,revision,duplicate:false};});
    }finally{release();}
  }
  private commitMetadata(input:FileRevision,captureId:string){
        const previousFile=this.store.db.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE id=? AND kind='file_head'").get(fileHeadId(input.sourceId,input.item.externalId)) as {capture_id:string}|undefined;
        if(!input.item.deleted&&previousFile&&previousFile.capture_id!==captureId)this.store.invalidateMemoryEvidence(previousFile.capture_id);
        const hash=input.item.deleted||input.item.layer!=='original'?null:input.sha256??null;
        const priorHead=this.store.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(input.sourceId,input.item.externalId) as {capture_id:string}|undefined;
        const nowIso=new Date().toISOString();
        insertFileVersion(this.store.db,captureId,input.sourceId,input.item.externalId,input.item.revision,input,hash,nowIso);
        onFileVersionInserted(this.store.db,captureId);
        // File predecessors establish order even when a device clock moves backwards.
        const observedIso=new Date(input.item.observedAt).toISOString();
        this.store.db.prepare("UPDATE connector_sync_state SET content_text=?,created_at=?,updated_at=?,current=? WHERE kind='source_head' AND item_id=? AND revision=?").run(captureId,observedIso,observedIso,input.item.deleted?0:1,input.sourceId,input.item.externalId);
        if(input.item.deleted)onSourceHeadMarkedDeleted(this.store.db,[priorHead?.capture_id,captureId]);
        if(input.item.deleted)this.store.db.prepare("UPDATE file_control_state SET current=0,updated_at=? WHERE id=? AND kind='file_head'").run(nowIso,fileHeadId(input.sourceId,input.item.externalId));
        else this.store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_head',?,?,'{}',1,?,?) ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,current=1,updated_at=excluded.updated_at").run(fileHeadId(input.sourceId,input.item.externalId),captureId,input.sourceId,input.item.externalId,nowIso,nowIso);
        if(input.sha256&&!input.item.deleted&&input.item.layer==='snapshot'){this.store.db.prepare("INSERT OR REPLACE INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_snapshot_input','0',?,'{}',1,?,?)").run(`fsi:${captureId}`,captureId,input.sha256,nowIso,nowIso);}
        if(input.sha256&&!input.item.deleted)insertFileJob(this.store.db,captureId,nowIso);
  }
  private needsSnapshotInput(v:Version){
    const input=JSON.parse(v.manifest) as FileRevision;
    if(input.item.layer!=='snapshot'||!input.sha256||this.sources.getItem(v.source_id,v.external_id)?.revision!==v.revision)return false;
    const job=this.store.db.prepare("SELECT revision AS state,json_extract(metadata_json,'$.error') AS error,json_extract(metadata_json,'$.config_revision') AS config_revision FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(v.capture_id));
    if(!job||['succeeded','cancelled'].includes(String(job.state)))return false;
    if(this.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_snapshot_input'").get(`fsi:${v.capture_id}`))return false;
    if(job.state==='blocked'&&job.error==='snapshot_input_expired')return true;
    // A crash after extraction publication can finish the pipeline using its durable artifact.
    return !this.store.db.prepare("SELECT 1 FROM pipeline_work_queue s JOIN item_outputs a ON a.id=json_extract(s.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE s.id=? AND s.kind='file_step' AND s.content_text='succeeded' AND a.content_text=? AND json_extract(a.metadata_json,'$.snapshot')=1").get(`fstp:${v.capture_id}:extract`,job.config_revision);
  }
  /** Deterministic transport requests only; clients reapply their current source/privacy grants. */
  snapshotRecovery(sourceId:string){
    const source=this.sources.getSource(sourceId);if(!source.enabled||source.retention!=='snapshot')return {items:[]};
    const rows=this.store.db.prepare(`SELECT ${FV_COLS} FROM file_control_state v JOIN file_control_state h ON h.item_id=v.item_id AND h.kind='file_head' JOIN pipeline_work_queue j ON j.id='fj:'||v.item_id AND j.kind='file_job' WHERE v.kind='file_version' AND json_extract(v.metadata_json,'$.source_id')=? AND h.current=1 AND json_extract(v.metadata_json,'$.manifest.item.layer')='snapshot' AND json_extract(v.metadata_json,'$.manifest.sha256') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM file_control_state i WHERE i.id='fsi:'||v.item_id AND i.kind='file_snapshot_input') AND (j.revision='waiting' OR j.revision='blocked' AND json_extract(j.metadata_json,'$.error')='snapshot_input_expired') ORDER BY v.rowid LIMIT 200`).all(sourceId) as Version[];
    return {items:rows.filter(v=>this.needsSnapshotInput(v)).map(v=>{const m=JSON.parse(v.manifest) as FileRevision;return {captureId:v.capture_id,externalId:v.external_id,revision:v.revision,sha256:m.sha256!,sizeBytes:m.sizeBytes,observedAt:m.item.observedAt};})};
  }
  beginSnapshotRecovery(id:string,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    this.assertAdmitting();
    const v=this.version(id);authorize(v.source_id);const manifest=JSON.parse(v.manifest) as FileRevision;this.allowed(manifest);
    const source=this.sources.getSource(v.source_id);
    if(source.retention!=='snapshot'||manifest.item.layer!=='snapshot'||!manifest.sha256||this.sources.getItem(v.source_id,v.external_id)?.revision!==v.revision)throw new StoreError('Snapshot input recovery is not current or authorized',409);
    return this.beginAdmitted(manifest,authorize,admitUpload);
  }
  version(id:string){const v=this.store.db.prepare(`SELECT ${FV_COLS} FROM file_control_state v WHERE v.id=? AND v.kind='file_version'`).get(fileVersionId(id)) as Version|undefined;if(!v)throw new StoreError('File not found',404);return v;}
  detail(id:string,includeArtifacts=true){
    const v=this.version(id),db=this.store.db,head=db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS origin_missing FROM file_control_state WHERE item_id=? AND kind='file_head'").get(id) as {origin_missing:number}|undefined;
    const artifacts=includeArtifacts?(db.prepare("SELECT id,revision AS kind,created_at,metadata_json AS json FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND current=1 ORDER BY created_at").all(id) as {id:string;kind:string;created_at:string;json:string}[]).map(a=>{
      const {transcript,segments,output,reuse,...data}=JSON.parse(a.json);
      // A computation receipt never grants disclosure of another file origin.
      const receipt=reuse?{kind:reuse.kind,processor:reuse.processor,version:reuse.version,fingerprint:reuse.fingerprint}:undefined;
      return {id:a.id,kind:a.kind,createdAt:a.created_at,...data,...(receipt?{reuse:receipt}:{}),...(output?{output:{type:output.type}}:{}),...(transcript?{durationMs:transcript.durationMs,segments:transcript.segments.length,warnings:transcript.warnings}:segments?{segments:Array.isArray(segments)?segments.length:segments}:{})};
    }):[];
    let rawJob=db.prepare("SELECT revision AS state,json_extract(metadata_json,'$.stage') AS stage,CAST(COALESCE(json_extract(metadata_json,'$.attempts'),0) AS INTEGER) AS attempts,json_extract(metadata_json,'$.error') AS error,content_text AS summary_state,CAST(COALESCE(json_extract(metadata_json,'$.available_at'),0) AS INTEGER) AS availableAt,json_extract(metadata_json,'$.config_revision') AS inputVersion FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id)) as ({state:string;stage:string;attempts:number;error:string|null;summary_state:string;availableAt:number;inputVersion:string|null}|undefined);
    const rawSteps=includeArtifacts?db.prepare("SELECT revision AS step,json_extract(metadata_json,'$.processor') AS processor,json_extract(metadata_json,'$.version') AS version,json_extract(metadata_json,'$.fingerprint') AS fingerprint,content_text AS state,CAST(json_extract(metadata_json,'$.attempts') AS INTEGER) AS attempts,json_extract(metadata_json,'$.error') AS error,updated_at AS updatedAt FROM pipeline_work_queue WHERE kind='file_step' AND item_id=? ORDER BY rowid").all(id) as {step:string;processor:string;version:string;fingerprint:string;state:string;attempts:number;error:string|null;updatedAt:string}[]:[];
    // The execution receipt is authoritative even when a program handler was
    // not registered during restart/recovery. Read mirrors are never replayed.
    let summaryExecution:ExecutionEnvelope|undefined,summaryAvailableAt:number|undefined;
    const hasExecution=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get());
    if(hasExecution&&rawJob){
      const parent=db.prepare("SELECT state,attempts,error,available_at,input,optional FROM jobs WHERE operation_id=? AND active=1 AND kind='files.pipeline' ORDER BY updated_at DESC LIMIT 1").get('file:'+id);
      if(parent&&(!this.processingReceiptCurrent||this.processingReceiptCurrent(JSON.parse(String(parent.input)),'pipeline')))rawJob={...rawJob,state:parent.optional&&parent.state==='blocked'&&parent.error==='archive_only'?'skipped':String(parent.state),attempts:Number(parent.attempts),error:parent.error===null?null:String(parent.error),availableAt:Number(parent.available_at)};
      const failed=db.prepare("SELECT error,json_extract(input,'$.name') AS stage FROM jobs WHERE operation_id=? AND active=1 AND slot='file-pipeline' AND kind LIKE 'file-step.%' AND state='failed' ORDER BY updated_at DESC LIMIT 1").get('file:'+id);
      if(failed&&rawJob.state==='blocked')rawJob={...rawJob,state:'failed',stage:String(failed.stage),error:String(failed.error)};
      const summary=db.prepare("SELECT state,attempts,error,available_at,updated_at,input,optional FROM jobs WHERE operation_id=? AND active=1 AND kind='files.summary' ORDER BY updated_at DESC LIMIT 1").get('file:'+id);
      if(summary&&(!this.processingReceiptCurrent||this.processingReceiptCurrent(JSON.parse(String(summary.input)),'summary'))){
        const state=summary.optional&&summary.state==='blocked'&&['archive_only','summary_disabled'].includes(String(summary.error))?'skipped':String(summary.state);
        summaryAvailableAt=Number(summary.available_at);summaryExecution=executionEnvelope({state:state==='waiting'&&summary.error&&summaryAvailableAt>Date.now()?'retry_wait':state,attempts:Number(summary.attempts),errorCode:summary.error,availableAt:summaryAvailableAt,updatedAt:new Date(Number(summary.updated_at)).toISOString()});
        rawJob={...rawJob,summary_state:state};
      }
    }
    if(hasExecution)for(const step of rawSteps){
      const receipt=db.prepare(`SELECT state,attempts,error,updated_at FROM jobs
        WHERE operation_id=? AND slot='file-pipeline' AND active=1 AND kind LIKE 'file-step.%'
          AND json_extract(input,'$.name')=? AND json_extract(input,'$.fingerprint')=?
        ORDER BY updated_at DESC LIMIT 1`).get('file:'+id,step.step,step.fingerprint);
      if(receipt){step.state=String(receipt.state);step.attempts=Number(receipt.attempts);step.error=receipt.error===null?null:String(receipt.error);step.updatedAt=new Date(Number(receipt.updated_at)).toISOString();}
    }
    const job=rawJob?({...rawJob,execution:executionEnvelope({state:rawJob.state==='waiting'&&rawJob.error&&rawJob.availableAt>Date.now()?'retry_wait':rawJob.state,attempts:rawJob.attempts,errorCode:rawJob.error??undefined,availableAt:rawJob.availableAt,inputVersion:rawJob.inputVersion??undefined}),...(summaryExecution?{summaryExecution,summaryAvailableAt}:{})} satisfies FileProcessingJobView):null;
    const steps=rawSteps.map(({fingerprint,...step})=>({...step,execution:executionEnvelope({state:step.state,attempts:step.attempts,errorCode:step.error??undefined,definitionVersion:step.version,updatedAt:step.updatedAt})}));
    const manifest=JSON.parse(v.manifest),index=this.store.evidence([id])[0]?.provenance?.document?.fileIndex;if(index&&manifest.item.layer==='snapshot')manifest.item.document={...manifest.item.document,fileIndex:index};
    return {captureId:id,...manifest,hasOriginal:!!v.object_hash,originMissing:!!head?.origin_missing,job,artifacts,steps};
  }
  fileView(id:string){
    const db=this.store.db,version=this.version(id),source=this.sources.getSource(version.source_id),detail=this.detail(id,false),reference=source.retention==='reference'||detail.item.layer==='reference';
    const document=detail.item.document?{...detail.item.document}:undefined;
    if(reference&&document)delete document.fileIndex;
    const item=sourceItemSchema.parse({...detail.item,...(reference?{layer:'reference',text:''}:{}),...(document?{document}:{})});
    const artifact=db.prepare(`SELECT a.metadata_json AS json FROM item_outputs a WHERE a.item_id=? AND a.kind='file_artifact' AND ${activeChunks} AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue') ORDER BY a.rowid DESC LIMIT 1`).get(id);
    const payload=artifact?JSON.parse(String(artifact.json)):undefined,transcript=payload?.transcript?transcriptSchema.parse(payload.transcript):undefined,job=detail.job;
    let extraction:FileCoverage;
    if(reference)extraction={status:'unsupported',reason:'Reference retention does not collect the file body.'};
    else if(transcript?.extraction)extraction=transcript.extraction;
    else if(transcript)extraction={status:transcript.coverage==='partial'?'partial':transcript.coverage==='none'?'unsupported':'ready',...(transcript.warnings?.length?{reason:transcript.warnings.join(' ').slice(0,1000)}:{})};
    else if(job&&job.state==='superseded')extraction={status:'unsupported',reason:job.error??'Superseded by a newer revision.'};
    else if(job&&['failed','cancelled'].includes(job.state))extraction={status:job.error==='unsupported_format'?'unsupported':'failed',reason:job.error??'File extraction failed.'};
    else if(job&&['blocked','skipped'].includes(job.state)&&['unsupported_format','archive_only'].includes(job.error??''))extraction={status:'unsupported',reason:job.error??'File extraction is unavailable.'};
    else if(job?.state==='succeeded')extraction={status:'failed',reason:'Processing completed without an extracted body.'};
    else extraction={status:'pending',...(job?.error?{reason:job.error}:{})};
    let semantic:FileCoverage;
    if(reference)semantic={status:'unsupported',reason:'Reference retention does not collect the file body.'};
    else if(extraction.status==='unsupported'||extraction.status==='failed')semantic={status:extraction.status,reason:'Semantic processing requires an extracted body.'};
    else if(job?.summary_state==='succeeded')semantic={status:'partial',reason:'A summary was generated; complete semantic understanding is not established.'};
    else if(job&&['blocked','skipped','superseded'].includes(job.summary_state))semantic={status:'unsupported',reason:job.error??'File summary processing is unavailable.'};
    else if(job&&['failed','cancelled'].includes(job.summary_state))semantic={status:'failed',reason:job.error??'Semantic processing did not complete.'};
    else semantic={status:'pending',reason:'Extraction does not establish semantic understanding.'};
    const configuration=this.embeddingConfiguration?.(),counts=db.prepare(`SELECT count(*) total,COALESCE(sum(CASE WHEN c.embedding IS NOT NULL AND json_extract(c.metadata_json,'$.embedding_model')=? THEN 1 ELSE 0 END),0) completed,COALESCE(sum(CASE WHEN json_extract(c.metadata_json,'$.index_error') IS NOT NULL THEN 1 ELSE 0 END),0) failed FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE c.item_id=? AND ${activeChunks}`).get(configuration?.model??'',id)!;
    const total=Number(counts.total),completed=Number(counts.completed),failed=Number(counts.failed);let embedding:FileCoverage;
    if(reference)embedding={status:'unsupported',reason:'Reference retention does not collect the file body.'};
    else if(!configuration?.configured)embedding={status:'unsupported',...(total?{completed:0,total}:{}),reason:'Embedding is not configured; lexical search remains available for extracted text.'};
    else if(!total)embedding={status:extraction.status==='pending'?'pending':'unsupported',reason:'No extracted chunks are available for embedding.'};
    else if(extraction.status!=='ready'&&completed===total)embedding={status:'partial',reason:'Only the available extracted chunks have embeddings; extraction is incomplete.'};
    else if(completed===total)embedding={status:'ready',completed,total};
    else if(completed)embedding={status:'partial',completed,total,reason:failed?'Some extracted chunks could not be embedded.':'Some extracted chunks are awaiting embedding.'};
    else embedding={status:failed===total?'failed':'pending',completed,total,...(failed?{reason:'Embedding failed for some extracted chunks; lexical search remains available.'}:{})};
    const hasOriginal=!reference&&detail.hasOriginal;
    let retained=false;if(hasOriginal&&version.object_hash)try{retained=this.store.assets.retained(version.object_hash);}catch{/* Missing storage is unavailable, not proof of an openable original. */}
    return fileViewSchema.parse({captureId:id,sourceId:version.source_id,item,retention:source.retention,hasOriginal,originMissing:detail.originMissing,canOpenOriginal:retained&&source.enabled,coverage:{extraction,semantic,embedding}});
  }
  saveAsset(artifactId:string,name:string,mime:string,bytes:Buffer){
    if(!/^speaker_samples\/SPEAKER_[0-9]{1,5}\.wav$/.test(name)||bytes.length>768*1024)throw new StoreError('Invalid artifact asset');
    const asset=this.store.assets.put(bytes),hash=asset.hash,now=timestamp();
    try{
    this.store.db.prepare("INSERT OR REPLACE INTO file_control_state(id,item_id,kind,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_asset',?,?,1,?,?)")
      .run(`file-asset:${artifactId}:${name}`,artifactId,name,JSON.stringify({name,mime,objectHash:hash}),now,now);
    }finally{asset.release();}
  }
  asset(captureId:string,artifactId:string,name:string){
    this.version(captureId);
    const row=this.store.db.prepare("SELECT json_extract(ia.metadata_json,'$.objectHash') AS object_hash,json_extract(ia.metadata_json,'$.mime') AS mime FROM file_control_state ia JOIN item_outputs a ON a.id=ia.item_id AND a.kind='file_artifact' WHERE a.item_id=? AND a.id=? AND ia.kind='file_asset' AND ia.content_text=?").get(captureId,artifactId,name) as {object_hash:string;mime:string}|undefined;
    if(!row||!/^[a-f0-9]{64}$/.test(row.object_hash))throw new StoreError('Asset not found',404);
    return {mime:row.mime,bytes:this.store.assets.read(row.object_hash)};
  }

  list(args:Range&{query?:string;mimePrefix?:string}={}){
    const clauses=["v.kind='file_version'","h.kind='file_head'",'h.item_id=v.item_id','c.id=v.item_id','c.fingerprint IS NOT NULL','c.deleted_at IS NULL',readableFileSql('v.item_id'),availableFileAttachmentSql(this.store.db,'v.item_id')],values:(string|number)[]=[];
    if(args.sourceIds!==undefined){clauses.push("json_extract(v.metadata_json,'$.source_id') IN (SELECT value FROM json_each(?))");values.push(JSON.stringify(args.sourceIds));}
    for(const [key,column] of [['sourceId',"json_extract(v.metadata_json,'$.source_id')"],['deviceId','c.device_id'],['after','c.context_at'],['before','c.context_at'],['appId',"json_extract(c.payload_json,'$.appId')"],['source','c.capture_source'],['projectKey',"json_extract(c.payload_json,'$.provenance.document.coding.projectKey')"],['repositoryKey',"json_extract(c.payload_json,'$.provenance.document.coding.repositoryKey')"],['provider',"json_extract(c.payload_json,'$.provenance.document.coding.provider')"],['sessionId',"json_extract(c.payload_json,'$.provenance.document.coding.sessionId')"]] as const){if(args[key]){clauses.push(`${column} ${key==='after'?'>=':key==='before'?'<':'='} ?`);values.push(key==='after'||key==='before'?new Date(args[key]!).toISOString():args[key]!);}}
    if(args.collection==='activity')clauses.push("c.privacy_collection='activity'");
    if(args.collection==='content')clauses.push("COALESCE(c.privacy_collection,'content')='content'");
    for(const term of (args.query?.trim().slice(0,1000).split(/\s+/u).filter(Boolean)??[]).slice(0,12)){
      clauses.push("(instr(lower(json_extract(c.payload_json,'$.windowTitle')),lower(?))>0 OR instr(lower(COALESCE(json_extract(v.metadata_json,'$.manifest.relativePath'),'')),lower(?))>0 OR instr(lower(COALESCE(json_extract(c.payload_json,'$.provenance.uri'),'')),lower(?))>0 OR instr(lower(COALESCE(json_extract(c.payload_json,'$.provenance.document.path'),'')),lower(?))>0)");values.push(term,term,term,term);
    }
    if(args.mimePrefix){clauses.push("instr(json_extract(v.metadata_json,'$.manifest.item.mimeType'),?)=1");values.push(args.mimePrefix);}
    const signature=fileListSignature(args);
    if(args.cursor){let cursor:{signature:string;at:string;id:string};try{cursor=z.object({signature:z.literal(signature),at:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid file cursor');}clauses.push('(c.context_at<? OR (c.context_at=? AND c.id<?))');values.push(cursor.at,cursor.at,cursor.id);}
    const limit=Math.min(200,Math.max(1,args.limit??50)),selected:{id:string;at:string}[]=[];
    for(const row of this.store.db.prepare(`SELECT v.item_id AS capture_id,c.context_at FROM file_control_state v,file_control_state h,items c WHERE ${clauses.join(' AND ')} ORDER BY c.context_at DESC,c.id DESC`).iterate(...values)){
      const id=String(row.capture_id);if(!fileAttachmentAvailable(this.store,id))continue;
      selected.push({id,at:String(row.context_at)});if(selected.length>limit)break;
    }
    const page=selected.slice(0,limit),last=page.at(-1);
    return {items:page.map(row=>this.detail(row.id,false)),nextCursor:selected.length>limit&&last?Buffer.from(JSON.stringify({signature,at:last.at,id:last.id})).toString('base64url'):null};
  }
  *bytes(id:string,start=0,end?:number):Generator<Buffer>{const v=this.version(id);if(!v.object_hash)throw new StoreError('Original is not archived',404);
    for(const bytes of this.store.assets.bytes(v.object_hash,start,end)){this.version(id);yield bytes;}
  }
  async *bytesAsync(id:string,start=0,end?:number):AsyncGenerator<Buffer>{const v=this.version(id);if(!v.object_hash)throw new StoreError('Original is not archived',404);
    for await(const bytes of this.store.assets.bytesAsync(v.object_hash,start,end)){this.version(id);yield bytes;}
  }
  /** Host-only temporary input; query original tools continue to use bytes(). */
  *processingBytes(id:string){const v=this.version(id);if(v.object_hash){yield* this.bytes(id);return;}const input=this.store.db.prepare("SELECT content_text AS object_hash FROM file_control_state WHERE id=? AND kind='file_snapshot_input'").get(`fsi:${id}`);if(!input)throw new StoreError('Snapshot processing input unavailable',410);for(const bytes of this.store.assets.bytes(String(input.object_hash))){if((!this.sources.getSource(v.source_id).enabled||this.sources.getSource(v.source_id).retention==='reference')||this.sources.getItem(v.source_id,v.external_id)?.revision!==v.revision)throw new StoreError('Snapshot source or version changed',409);yield bytes;}}
  releaseSnapshotInput(id:string){if(this.store.db.prepare("DELETE FROM file_control_state WHERE id=? AND kind='file_snapshot_input'").run(`fsi:${id}`).changes)this.store.assets.sweep();}
  publishSnapshotIndex(id:string,total:number,length:number,parser:string,partial=false,warnings:string[]=[]){const capture=this.store.evidence([id])[0];if(!capture?.provenance?.document?.fileIndex)return;const index={...capture.provenance.document.fileIndex,status:'ready',parser,totalCharacters:total,length,coverage:total>length||partial?'lightweight':total?'full':'none',...(warnings.length?{warnings}:{} )};const nowIso=new Date().toISOString();this.store.db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_snapshot_index','1','',?,1,?,?) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at").run(`fsx:${id}`,id,JSON.stringify(index),nowIso,nowIso);recordSupersedeChange(this.store.db,id,nowIso);}
  saveSnapshotText(id:string,text:string){const index=JSON.parse(this.version(id).manifest).item.document?.fileIndex;if(!index?.allowRead)return;const asset=this.store.assets.put(Buffer.from(text));try{const nowIso=new Date().toISOString();this.store.db.prepare("INSERT OR REPLACE INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_snapshot_text','1',?,'{}',1,?,?)").run(`fst:${id}`,id,asset.hash,nowIso,nowIso);}finally{asset.release();}}
  stream(id:string,start=0,end?:number){return Readable.from(this.bytesAsync(id,start,end));}
  chunks(id:string,offset=0,limit=100){return [...this.preferredChunks(id,offset,Math.min(limit,200))];}
  /** Internal full transcript passes walk the preferred chunks in one order. */
  preferredChunks(id:string,offset=0,limit=-1){
    this.version(id);
    const rows=this.store.db.prepare(`SELECT ${FC_COLS} FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE c.item_id=? AND ${activeChunks} ORDER BY c.start_offset,c.seq,c.rowid LIMIT ? OFFSET ?`).iterate(id,limit,offset) as unknown as Iterable<Chunk>;
    return this.projectChunkRecords(rows);
  }
  speakerAttributions(captureId:string,artifactId:string){
    return readFileSpeakerAttributions(this.store,captureId,artifactId);
  }
  private chunkRecords(rows:Chunk[]){
    return [...this.projectChunkRecords(rows)];
  }
  private *projectChunkRecords(rows:Iterable<Chunk>){
    const attributions=new Map<string,ReturnType<typeof readFileSpeakerAttributions>>(),originals=new Map<string,{record:CaptureRecord;version:Version}>();
    for(const c of rows){
      // A transcript's parent body and manifest can be large. Share them only
      // within this synchronous projection; the next read resolves them anew.
      let original=originals.get(c.capture_id);
      if(!original){original={record:this.store.evidence([c.capture_id])[0],version:this.version(c.capture_id)};originals.set(c.capture_id,original);}
      let names=attributions.get(c.artifact_id);if(!names){names=this.speakerAttributions(c.capture_id,c.artifact_id);attributions.set(c.artifact_id,names);}
      yield this.chunkRecord(c,names,original.record,original.version);
    }
  }
  private chunkRecord(c:Chunk,attributions:ReturnType<typeof readFileSpeakerAttributions>,record:CaptureRecord,v:Version):CaptureRecord & ContextRecord{
    const metadata=JSON.parse(c.metadata??'{}'),attribution=metadata.speaker?attributions[metadata.speaker]:undefined;
    return {...record,id:c.id,capturedAt:record.capturedAt,deviceId:record.deviceId,appName:record.appName,windowTitle:record.windowTitle,sourceType:'file',ocrText:(metadata.speaker?`[${metadata.speaker}] `:'')+c.text,durationMs:0,provenance:{...record.provenance!,layer:'derived'},fileEvidence:fileEvidenceSchema.parse({captureId:c.capture_id,revision:v.revision,artifactId:c.artifact_id,chunkId:c.id,...metadata,...(attribution?{speakerAttribution:attribution}:{}),...(c.start_ms===null?{}:{startMs:c.start_ms,endMs:c.end_ms})})};
  }
  /** Only the preferred transcript/text of the retained current file revision is independent evidence.
   * Identity/permission checks need attachment lineage metadata, never parent bodies. */
  isCurrentEvidence(id:string):boolean {return this.currentFileEvidence(id,false);}
  private currentFileEvidence(id:string,allowPausedSource:boolean):boolean {
    if(!fileAttachmentAvailable(this.store,id,true))return false;
    const prepare=()=>this.store.db.prepare(`SELECT c.id FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' JOIN file_control_state h ON h.item_id=c.item_id AND h.kind='file_head' JOIN file_control_state v ON v.id='fv:'||c.item_id AND v.kind='file_version' WHERE c.id=? AND ${readableFileSql('c.item_id',allowPausedSource)} AND ${activeChunks} AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue')`);
    return Boolean((allowPausedSource?prepare():this.currentEvidenceStatement??=prepare()).get(id));
  }
  currentEvidenceIds(ids:readonly string[]):Set<string> {
    if(!ids.length)return new Set();
    const rows=(this.currentEvidenceBatchStatement??=this.store.db.prepare(`SELECT c.id,c.item_id AS capture_id,json_extract(c.metadata_json,'$.artifact_id') AS artifact_id,
      EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||c.id AND v.kind='file_version') AS file_id_collision FROM item_chunks c
      WHERE c.id IN (SELECT value FROM json_each(?))`)).all(JSON.stringify(ids));
    const attachments=new Map<string,boolean>(),artifacts=new Map<string,boolean>(),current=new Set<string>();
    for(const row of rows){
      const id=String(row.id),captureId=String(row.capture_id),key=JSON.stringify([captureId,row.artifact_id]);
      // A chunk sharing a file's ID still resolves its own attachment lineage.
      // Other chunks of the same capture look up the same parent version.
      if(row.file_id_collision){if(!fileAttachmentAvailable(this.store,id,true))continue;}
      else{
        if(!attachments.has(captureId))attachments.set(captureId,fileAttachmentAvailable(this.store,id,true));
        if(!attachments.get(captureId))continue;
      }
      if(!artifacts.has(key))artifacts.set(key,this.isCurrentEvidence(id));
      if(artifacts.get(key))current.add(id);
    }
    return current;
  }
  /** Resolve a currently permitted file or chunk; an identity is never a path grant. */
  readableFile(id:string):string|undefined {return this.currentFile(id,false);}
  /** Current lineage proof for a retained Memory. Callers that open files or
   * chunks still use readableFile to enforce the source's body grant. */
  retainedMemoryFile(id:string):string|undefined {return this.currentFile(id,true);}
  private currentFile(id:string,allowPausedSource:boolean):string|undefined {
    const captureId=this.fileForRead(id);if(!captureId||!fileAttachmentAvailable(this.store,captureId,true))return;
    const prepare=()=>this.store.db.prepare(`SELECT 1 WHERE ${readableFileSql('?',allowPausedSource)}`);
    if(!(allowPausedSource?prepare():this.readableFileStatement??=prepare()).get(captureId))return;
    if(id!==captureId&&!this.currentFileEvidence(id,allowPausedSource)&&!this.store.isCurrentEvidence(id))return;
    return captureId;
  }
  /** An owner may explicitly open a retained historical version while the
   * logical source is still authorized. It is never a current search hit. */
  readableHistoricalFile(id:string):boolean {
    if(!fileAttachmentAvailable(this.store,id,true))return false;
    return Boolean(this.store.db.prepare(`SELECT 1 FROM file_control_state v
      JOIN file_control_state h ON h.kind='file_head' AND h.revision=json_extract(v.metadata_json,'$.source_id') AND h.content_text=json_extract(v.metadata_json,'$.external_id')
      JOIN connector_sync_state sh ON sh.kind='source_head' AND sh.item_id=json_extract(v.metadata_json,'$.source_id') AND sh.revision=json_extract(v.metadata_json,'$.external_id')
      JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND ${sourceRegisteredSql('s')} WHERE v.id=? AND v.kind='file_version' AND json_extract(s.config_json,'$.enabled')=1
        AND (json_extract(s.config_json,'$.retention')!='reference' OR json_extract(v.metadata_json,'$.manifest.item.layer')='reference')
        AND (sh.current=1 OR h.current=0 AND sh.current=0 AND EXISTS(SELECT 1 FROM file_control_state missing WHERE missing.id='fv:'||sh.content_text AND missing.kind='file_version' AND json_extract(missing.metadata_json,'$.source_id')=json_extract(v.metadata_json,'$.source_id') AND json_extract(missing.metadata_json,'$.external_id')=json_extract(v.metadata_json,'$.external_id')))`).get(fileVersionId(id)));
  }
  evidence(ids:string[],metadataOnly=false){
    if(!ids.length)return [];
    if(metadataOnly){
      const rows=this.store.db.prepare("SELECT c.id,c.item_id AS capture_id,json_extract(c.metadata_json,'$.artifact_id') AS artifact_id,c.start_offset AS start_ms,c.end_offset AS end_ms,'' AS text,COALESCE(json_extract(c.metadata_json,'$.metadata'),'{}') AS metadata FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE c.id IN (SELECT value FROM json_each(?)) AND a.current=1")
        .all(JSON.stringify([...new Set(ids)])) as Chunk[];
      const byId=new Map(rows.map(row=>[row.id,row]));
      const ordered=ids.flatMap(id=>{const row=byId.get(id);return row?[row]:[];});
      if(!ordered.length)return [];
      const parentIds=[...new Set(ordered.map(c=>c.capture_id))];
      // Scope checks on chunks also need the parent's complete document dates,
      // filename and provenance. Leave the parent body out of the projection.
      const parents=new Map(this.store.evidenceMetadata(parentIds).map(record=>[record.id,record]));
      const versions=new Map<string,Version>();
      return ordered.flatMap(c=>{
        const record=parents.get(c.capture_id);
        if(!record)return [];
        let version=versions.get(c.capture_id);
        if(!version){version=this.version(c.capture_id);versions.set(c.capture_id,version);}
        return [this.chunkRecord(c,{},record,version)];
      });
    }
    const rows=this.store.db.prepare(`SELECT ${FC_COLS} FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE c.id IN (SELECT value FROM json_each(?)) AND a.current=1`)
      .all(JSON.stringify([...new Set(ids)])) as Chunk[];
    const byId=new Map(rows.map(row=>[row.id,row]));
    return this.chunkRecords(ids.flatMap(id=>{const row=byId.get(id);return row?[row]:[];}));
  }
  search(args:ContextRange&{query?:string}){return this.searchPage(args).items;}
  /** Directory metadata is a separate lexical channel from extracted chunks. */
  searchMetadata(args:Range&{query?:string}){
    return this.searchMetadataPage({...args,cursor:undefined}).items;
  }
  searchMetadataPage(args:Range&{query?:string}){
    if(!args.query?.trim()||args.source&&args.source!=='file'||args.collection==='activity')return {items:[] as CaptureRecord[],nextCursor:null};
    let cursor:string|undefined;
    if(args.cursor){let position:{t:string;id:string};try{position=z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid file search cursor');}cursor=Buffer.from(JSON.stringify({signature:fileListSignature(args),at:position.t,id:position.id})).toString('base64url');}
    const page=this.list({...args,cursor,limit:Math.min(args.limit??50,200)});
    const position=page.nextCursor?JSON.parse(Buffer.from(page.nextCursor,'base64url').toString()) as {at:string;id:string}:undefined;
    return {items:this.store.evidence(page.items.map(item=>item.captureId)),nextCursor:position?Buffer.from(JSON.stringify({t:position.at,id:position.id})).toString('base64url'):null};
  }
  searchPage(args:Range&{query?:string}){
    const empty={items:[] as (CaptureRecord & ContextRecord)[],nextCursor:null as string|null};
    if(args.source&&args.source!=='file'||args.collection==='activity'||!args.query?.trim())return empty;
    const clauses=["h.kind='file_head'",'h.item_id=c.item_id',"a.kind='file_artifact'","a.id=json_extract(c.metadata_json,'$.artifact_id')",activeChunks,'r.id=c.item_id','r.fingerprint IS NOT NULL','r.deleted_at IS NULL',readableFileSql('c.item_id'),availableFileAttachmentSql(this.store.db,'c.item_id')],values:(string|number)[]=[];
    if(args.sourceIds!==undefined){clauses.push("json_extract(r.payload_json,'$.provenance.sourceId') IN (SELECT value FROM json_each(?))");values.push(JSON.stringify(args.sourceIds));}
    for(const [key,column] of [['appId',"json_extract(r.payload_json,'$.appId')"],['deviceId','r.device_id'],['after','r.context_at'],['before','r.context_at'],['sourceId',"json_extract(r.payload_json,'$.provenance.sourceId')"],['projectKey',"json_extract(r.payload_json,'$.provenance.document.coding.projectKey')"],['repositoryKey',"json_extract(r.payload_json,'$.provenance.document.coding.repositoryKey')"],['provider',"json_extract(r.payload_json,'$.provenance.document.coding.provider')"],['sessionId',"json_extract(r.payload_json,'$.provenance.document.coding.sessionId')"]] as const)if(args[key]){clauses.push(`${column} ${key==='after'?'>=':key==='before'?'<':'='} ?`);values.push(key==='after'||key==='before'?new Date(args[key]!).toISOString():args[key]!);}
    if(args.cursor){let p:{t:string;id:string};try{p=z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid file search cursor');}clauses.push('(r.context_at<? OR (r.context_at=? AND c.id<?))');values.push(p.t,p.t,p.id);}
    const lexical=textSearch(args.query!,{id:'c.id',text:'c.text',trigrams:'items_fts',kind:'file_chunk'}),limit=Math.max(1,Math.min(args.limit??30,200));
    const rows:(Chunk & {context_at:string})[]=[];
    for(const value of this.store.db.prepare(`SELECT ${FC_COLS},r.context_at AS context_at FROM item_chunks c,item_outputs a,file_control_state h,items r WHERE ${clauses.join(' AND ')} AND ${lexical.sql} ORDER BY r.context_at DESC,c.id DESC`).iterate(...values,...lexical.values)){
      const row=value as unknown as Chunk & {context_at:string};if(!fileAttachmentAvailable(this.store,row.capture_id))continue;rows.push(row);if(rows.length>limit)break;
    }
    const selected=rows.slice(0,limit),last=selected.at(-1);
    return {items:this.chunkRecords(selected),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({t:last.context_at,id:last.id})).toString('base64url'):null};
  }
  pendingIndex(model:string,ids?:readonly string[]){
    if(ids&&!ids.length)return [];
    const scope=ids?'c.id IN (SELECT value FROM json_each(?)) AND ':'';
    const values=ids?[JSON.stringify(ids)]:[];
    const unembedded=this.store.db.prepare(`SELECT c.rowid,c.id,c.text FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' JOIN pipeline_work_queue j ON j.id='fj:'||c.item_id AND j.kind='file_job' WHERE ${scope}${activeChunks} AND json_extract(c.metadata_json,'$.index_error') IS NULL AND COALESCE(json_extract(c.metadata_json,'$.index_skipped'),0)=0 AND c.embedding IS NULL ORDER BY c.rowid LIMIT 8`).all(...values) as {rowid:number;id:string;text:string}[];
    const staleModel=this.store.db.prepare(`SELECT c.rowid,c.id,c.text FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' JOIN pipeline_work_queue j ON j.id='fj:'||c.item_id AND j.kind='file_job' WHERE ${scope}${activeChunks} AND json_extract(c.metadata_json,'$.index_error') IS NULL AND COALESCE(json_extract(c.metadata_json,'$.index_skipped'),0)=0 AND c.embedding IS NOT NULL AND (json_extract(c.metadata_json,'$.embedding_model')<? OR json_extract(c.metadata_json,'$.embedding_model')>?) ORDER BY c.rowid LIMIT 8`).all(...values,model,model) as {rowid:number;id:string;text:string}[];
    return [...unembedded,...staleModel].sort((a,b)=>a.rowid-b.rowid).slice(0,8).map(({id,text})=>({id,text}));
  }
  indexed(id:string,vector:number[],model:string){this.store.db.prepare("UPDATE item_chunks SET embedding=?,metadata_json=json_set(metadata_json,'$.embedding_model',?,'$.index_error',null) WHERE id=? AND json_extract(metadata_json,'$.artifact_id') IN (SELECT id FROM item_outputs WHERE kind='file_artifact' AND current=1)").run(encodeVector(vector),model,id);}
  /** A low-signal excerpt leaves the vector queue instead of starving it. */
  skipIndex(id:string){this.store.db.prepare("UPDATE item_chunks SET metadata_json=json_set(metadata_json,'$.index_skipped',1) WHERE id=?").run(id);}
  indexFailed(id:string){this.store.db.prepare("UPDATE item_chunks SET metadata_json=json_set(metadata_json,'$.index_error','provider_failed') WHERE id=?").run(id);}
  vectorQuery(model:string,args:Range){
    if(args.source&&args.source!=='file'||args.collection==='activity')return;
    const clauses=["h.kind='file_head'",'h.item_id=c.item_id',"a.kind='file_artifact'","a.id=json_extract(c.metadata_json,'$.artifact_id')",activeChunks,'r.id=c.item_id','r.fingerprint IS NOT NULL','r.deleted_at IS NULL',readableFileSql('c.item_id'),availableFileAttachmentSql(this.store.db,'c.item_id'),"json_extract(c.metadata_json,'$.embedding_model')=?",'c.embedding IS NOT NULL'],values:(string|number)[]=[model];
    if(args.sourceIds!==undefined){clauses.push("json_extract(r.payload_json,'$.provenance.sourceId') IN (SELECT value FROM json_each(?))");values.push(JSON.stringify(args.sourceIds));}
    for(const [key,column] of [['appId',"json_extract(r.payload_json,'$.appId')"],['deviceId','r.device_id'],['after','r.context_end'],['before','r.context_at'],['sourceId',"json_extract(r.payload_json,'$.provenance.sourceId')"],['projectKey',"json_extract(r.payload_json,'$.provenance.document.coding.projectKey')"],['repositoryKey',"json_extract(r.payload_json,'$.provenance.document.coding.repositoryKey')"],['provider',"json_extract(r.payload_json,'$.provenance.document.coding.provider')"],['sessionId',"json_extract(r.payload_json,'$.provenance.document.coding.sessionId')"]] as const)if(args[key]){clauses.push(`${column} ${key==='after'?'>=':key==='before'?'<':'='} ?`);values.push(key==='after'||key==='before'?new Date(args[key]!).toISOString():args[key]!);}
    return {sql:`SELECT c.id,c.embedding FROM item_chunks c,item_outputs a,file_control_state h,items r WHERE ${clauses.join(' AND ')}`,values};
  }

  /** Negative prefilter for a synchronous lineage pass. All possible versions,
   * chunks and excerpts still go through fileForRead and attachment checks. */
  nonFileEvidenceIds(ids:readonly string[]):Set<string>{
    const rows=this.store.db.prepare(`SELECT wanted.value AS id FROM json_each(?) wanted WHERE
      NOT EXISTS(SELECT 1 FROM file_control_state WHERE id='fv:'||wanted.value AND kind='file_version')
      AND NOT EXISTS(SELECT 1 FROM item_chunks WHERE id=wanted.value)
      AND NOT EXISTS(SELECT 1 FROM evidence_links WHERE owner_type='file' AND target_type='item' AND target_id=wanted.value AND role='file_evidence')`)
      .all(JSON.stringify(ids));
    return new Set(rows.map(row=>String(row.id)));
  }
  /** Resolve only file-owned evidence identities; ordinary capture IDs stay with their owner. */
  captureForEvidence(id:string):string|undefined {
    const row=this.store.db.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE id=? AND kind='file_version' UNION SELECT item_id AS capture_id FROM item_chunks WHERE id=? LIMIT 1").get(fileVersionId(id),id);
    return row?String(row.capture_id):undefined;
  }
  /** Excerpt identities inherit read authority from their original file, while
   * retaining their existing independent deletion semantics. */
  fileForRead(id:string):string|undefined {
    return this.captureForEvidence(id)??(this.store.db.prepare("SELECT l.owner_id AS parent_id FROM evidence_links l JOIN file_control_state v ON v.id='fv:'||l.owner_id AND v.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=? AND l.role='file_evidence' LIMIT 1").get(id)?.parent_id as string|undefined);
  }
  syncHead(sourceId:string,externalId:string){
    return {revision:this.syncRevision(sourceId,externalId),forgotten:!!this.store.db.prepare("SELECT 1 FROM connector_sync_state WHERE id=? AND kind='file_forgotten'").get(`ffg:${sourceId}:${externalId}`)};
  }
  allowAgain(sourceId:string,externalId:string){
    this.store.db.prepare("DELETE FROM connector_sync_state WHERE id=? AND kind='file_forgotten'").run(`ffg:${sourceId}:${externalId}`);return {allowed:true};
  }
  remove(id:string){return this.removeOriginal(id,true,false,true);}
  /** Owner history deletion keeps future revisions under their existing grant. */
  deleteArchive(id:string){return this.removeOriginal(id,false,false,true);}
  /** Explicit forgetting additionally suppresses future versions until allowAgain. */
  forget(id:string){return this.removeOriginal(id,false,true,false);}
  private removeOriginal(id:string,preserveDialogue:boolean,forgetFuture:boolean,retainPublishedMemory:boolean){
    const db=this.store.db;db.exec('BEGIN IMMEDIATE');
    let ids:{capture_id:string}[],uploads:{id:string;manifest:string}[],removedSourceId:string|undefined;
    try{
      const retired=!preserveDialogue&&retiredConversationRoot(this.store,id)?.file;
      const released=forgetFuture?db.prepare("SELECT v.item_id AS source_id,v.revision AS external_id FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=? AND EXISTS(SELECT 1 FROM memory_provider_evidence_revocations r WHERE json_extract(r.json,'$.releasedOriginal.file.sourceId')=v.item_id AND json_extract(r.json,'$.releasedOriginal.file.externalId')=v.revision)").get(id):undefined;
      const version=retired?{source_id:retired.sourceId,external_id:retired.externalId}:released?{source_id:String(released.source_id),external_id:String(released.external_id)}:this.version(id);
      removedSourceId=version.source_id;
      if(!preserveDialogue)forgetRetiredConversationRoots(this.store,{file:{sourceId:version.source_id,externalId:version.external_id}},retainPublishedMemory);
      if(!retainPublishedMemory)this.store.revokeReleasedMemory({file:{sourceId:version.source_id,externalId:version.external_id}});
      if(forgetFuture){const nowIso=new Date().toISOString();db.prepare("INSERT OR IGNORE INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_forgotten',?,'','{}',1,?,?)").run(`ffg:${version.source_id}:${version.external_id}`,version.source_id,version.external_id,nowIso,nowIso);}
      uploads=this.listUploads().filter(u=>u.source_id===version.source_id&&(JSON.parse(u.manifest) as FileRevision).item.externalId===version.external_id);
      const staged=[...uploads.map(row=>JSON.parse(row.manifest) as FileRevision),...this.admittedRevisions].filter(input=>input.sourceId===version.source_id&&input.item.externalId===version.external_id);
      const nowIsoSv=new Date().toISOString();
      for(const input of staged){const {observedAt,...semantic}=input.item;db.prepare("INSERT OR IGNORE INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_version',?,?,?,1,?,?)").run(sourceVersionId(input.sourceId,input.item.externalId,input.item.revision),input.sourceId,input.item.externalId,randomUUID(),JSON.stringify({revision:input.item.revision,hash:sha256(JSON.stringify(semantic))}),nowIsoSv,nowIsoSv);}
      ids=db.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE kind='file_version' AND json_extract(metadata_json,'$.source_id')=? AND json_extract(metadata_json,'$.external_id')=?").all(version.source_id,version.external_id) as {capture_id:string}[];
      for(const row of ids)this.store.deleteInTransaction(row.capture_id,preserveDialogue,retainPublishedMemory);
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    if(ids.length||forgetFuture){
      const captureIds=ids.map(row=>row.capture_id);
      if(forgetFuture)this.store.invalidation.onItemsForgotten({captureIds,sourceId:removedSourceId});
      else this.store.invalidation.onItemsDeleted({captureIds,sourceId:removedSourceId});
    }
    for(const row of uploads)this.deleteUpload(row.id);
    this.store.collectDeletedEvidence();this.sweep();return {deleted:ids.length};
  }
  sweep(){
    this.store.db.exec(`DELETE FROM file_control_state WHERE kind='file_snapshot_input' AND item_id IN (SELECT v.item_id FROM file_control_state v JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND ${sourceRegisteredSql('s')} WHERE v.kind='file_version' AND json_extract(s.config_json,'$.retention')='reference')`);
    this.store.db.exec(`DELETE FROM item_outputs WHERE kind='file_snapshot_text' AND item_id IN (SELECT v.item_id FROM file_control_state v JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND ${sourceRegisteredSql('s')} WHERE v.kind='file_version' AND json_extract(s.config_json,'$.retention')='reference')`);
    for(const u of this.listUploads())if(u.ack)this.deleteUpload(u.id);
    this.store.assets.sweep();
  }
}
