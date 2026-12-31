import {fileAttachmentAvailable} from './file-attachments.js';
import {measureFileStorage} from './storage-reads.js';
import {forgetRetiredConversationRoots,retiredConversationRoot} from './conversation-retention.js';
import {PgParams,substringPattern,writeChanges} from './pg-evidence.js';
import type {PgTransaction} from './pg-database.js';
import {activeChunks,historicalCaptureSql,visibleCaptureSql} from './file-access.js';
type Authorize=(sourceId:string)=>unknown;
type FileAck={id:string;captureId:string;sourceId:string;externalId:string;revision:string;objectId:string|null;sha256?:string;sizeBytes:number;duplicate:boolean};
type Upload={id:string;source_id:string;scope_version:number;manifest:FileRevision;ack:FileAck|null;parts:UploadPart[]};
const FV_COLS=`v.item_id capture_id,v.metadata_json->>'source_id' source_id,v.metadata_json->>'external_id' external_id,
  v.revision,(v.metadata_json->'manifest')::text manifest,nullif(v.content_text,'') object_hash`;
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {isDeepStrictEqual} from 'node:util';
import {fileRevisionSchema,fileViewSchema,sourceItemSchema,FILE_MAX_BYTES,FILE_PART_BYTES,FILE_PART_RECEIPTS,executionEnvelope,transcriptSchema,type FilePolicy,type FileCoverage,type SourceItem,type Transcript,type FileRevision,type CaptureRecord,type ArchivedFile,type FileProcessingJobView,type ExecutionEnvelope,fileEvidenceSchema} from '@mote/shared';
import {selectFilePolicy} from './file-policy.js';
import {fileChunkTimes,writeFileTranscriptChunks} from './file-transcript-chunks.js';
import type {ContextRecord,ContextRange} from '@mote/agent';

import {EvidenceStore as Store,StoreError,sha256,type Range} from './evidence-store.js';
import {SourceStore,sourceRevisionHash} from './sources.js';
import {privateDirectory,writeContentFile} from './private-storage.js';
import {readFileSpeakerAttributions} from './file-speaker-attribution.js';
import {availableFileAttachmentSql,readableFileSql} from './file-access.js';
import {fileHeadId,fileJobId,fileVersionId,sourceVersionId,sourceHeadId} from './unified-storage.js';
import {IngestPipeline} from './ingest-pipeline.js';

type UploadPart={part:number;hash:string;bytes:number};
type Version={capture_id:string;source_id:string;external_id:string;revision:string;manifest:string;object_hash:string|null};
type Chunk={id:string;capture_id:string;artifact_id:string;start_ms:number|null;end_ms:number|null;text:string;metadata?:string};
const fileListSignature=(args:Range&{query?:string;mimePrefix?:string})=>sha256(JSON.stringify(['sourceId','sourceIds','deviceId','after','before','appId','source','collection','projectKey','repositoryKey','provider','sessionId','query','mimePrefix'].map(key=>args[key as keyof typeof args]??null)));


/** Bounded parts using the configured content write policy. No caller supplies a filesystem path. */
export class FileStore {
  /** Processing owns input authority and the transition after bounded resupply. */
  validateProcessingProfile?:(input:FileRevision)=>void;
  processingReceiptCurrent?:(input:Record<string,unknown>,phase:'pipeline'|'summary')=>boolean|Promise<boolean>;
  snapshotInputResupplied?:(id:string)=>void|Promise<void>;
  /** The retrieval service supplies its currently active model, not a grant. */
  embeddingConfiguration?:()=>{configured:boolean;model:string};
  readonly objects:string;
  readonly uploads:string;
  private readonly admittedRevisions=new Set<Pick<FileRevision,'sourceId'|'item'>>();
  private pending=new Map<string,Promise<unknown>>();
  private readonly closing=new AbortController();
  private closed=false;
  private admitting=true;
  constructor(readonly store:Store,readonly sources:SourceStore){
    const root=join(store.directory,'files');
    this.objects=join(root,'objects');this.uploads=join(root,'uploads');
    privateDirectory(root);privateDirectory(this.objects);privateDirectory(this.uploads);
  }
  capabilities(){return {version:1,manifestBatch:100,modes:['archive','reference','index'],partBytes:FILE_PART_BYTES,maxFileBytes:FILE_MAX_BYTES,initialSync:['all','new_only'],deletionPolicy:'retain_central'};}
  async serialize<T>(key:string,action:()=>Promise<T>):Promise<T>{const prior=this.pending.get(key)??Promise.resolve();const next=prior.catch(()=>{}).then(action);this.pending.set(key,next);try{return await next;}finally{if(this.pending.get(key)===next)this.pending.delete(key);}}
  private assertOpen(){if(this.closed)throw new StoreError('File uploads are closed',503);}
  measureStorage(){return measureFileStorage(this.store.db,this.store.directory,this.objects);}
  private assertAdmitting(){this.assertOpen();if(!this.admitting)throw new StoreError('File admissions closed',503);}
  fenceAdmissions(){this.admitting=false;}
  async close(){this.closed=true;this.admitting=false;this.closing.abort();await Promise.allSettled([...this.pending.values()]);}

  private async allowed(input:FileRevision,authorize:Authorize,version?:number){
    this.assertOpen();
    await authorize(input.sourceId);
    const source=await (this.store.db.inTransaction?this.sources.sourceForUpdate(input.sourceId):this.sources.getSource(input.sourceId));
    if(!source.enabled)throw new StoreError('Source paused',409);
    if(version!==undefined&&(source.syncScopeVersion??0)!==version)throw new StoreError('Source synchronization scope changed',409);
    if(source.retention==='reference'&&input.item.layer!=='reference')throw new StoreError('This source accepts references only',409);
    if(source.retention!=='archive'&&input.item.layer==='original')throw new StoreError('Source must explicitly select original archive retention',409);
    if((await this.syncHead(input.sourceId,input.item.externalId)).forgotten)throw new StoreError('File was forgotten; explicitly allow this file before syncing again',410);
    const existing=await this.store.db.get(`SELECT i.id FROM connector_sync_state v LEFT JOIN items i
      ON i.id=v.content_text AND i.deleted_at IS NULL WHERE v.id=$1`,[sourceVersionId(input.sourceId,input.item.externalId,input.item.revision)]);
    if(existing&&!existing.id)throw new StoreError('Revision was deleted',410);
    if(!existing&&input.processingProfileId&&!input.item.deleted)this.validateProcessingProfile?.(input);
    return source.syncScopeVersion??0;
  }

  async syncHead(sourceId:string,externalId:string){
    const {revision,forgotten}=await this.revisionHead(sourceId,externalId);
    return {revision,forgotten};
  }
  private async revisionHead(sourceId:string,externalId:string){
    const row=await this.store.db.get<{revision:string|null;archived_id:string|null}>(`SELECT v.metadata_json->>'revision' revision,i.id archived_id
      FROM connector_sync_state h JOIN connector_sync_state v ON v.kind='source_version' AND v.content_text=h.content_text
      LEFT JOIN items i ON i.id=h.content_text AND i.deleted_at IS NULL WHERE h.id=$1`,[sourceHeadId(sourceId,externalId)]);
    const forgotten=!!await this.store.db.get("SELECT 1 FROM connector_sync_state WHERE id=$1 AND kind='file_forgotten'",['ffg:'+sourceId+':'+externalId]);
    return {revision:row?.revision??null,archivedId:row?.archived_id,forgotten};
  }
  private async prior(sourceId:string,externalId:string,revision:string){
    return this.store.db.get<Version>(`SELECT ${FV_COLS} FROM file_control_state v WHERE kind='file_version'
      AND v.metadata_json->>'source_id'=$1 AND v.metadata_json->>'external_id'=$2 AND v.revision=$3`,[sourceId,externalId,revision]);
  }
  private ack(input:FileRevision,id:string,duplicate:boolean):FileAck{
    return {id,captureId:id,sourceId:input.sourceId,externalId:input.item.externalId,revision:input.item.revision,
      objectId:input.item.layer==='original'?input.sha256??null:null,sha256:input.sha256,sizeBytes:input.sizeBytes,duplicate};
  }
  private async committed(input:FileRevision,metadataOnly=false){
    const prior=await this.prior(input.sourceId,input.item.externalId,input.item.revision);
    if(!prior)return;
    if(!isDeepStrictEqual(JSON.parse(prior.manifest),JSON.parse(JSON.stringify(input))))throw new StoreError('Revision content conflicts',409);
    if(metadataOnly||!await this.needsSnapshotInput(prior))return this.ack(input,prior.capture_id,true);
  }

  async manifestBatch(raw:unknown,authorize:Authorize,admitUpload?:()=>void){
    this.assertAdmitting();
    const batch=z.object({items:z.array(z.record(z.unknown())).min(1).max(100)}).strict().parse(raw);
    const admitted=batch.items.map(entry=>({sourceId:z.string().parse(entry.sourceId),item:sourceItemSchema.parse(entry.item)}));
    for(const input of admitted)this.admittedRevisions.add(input);
    try{return await this.admitManifestBatch(batch.items,authorize,admitUpload);}
    finally{for(const input of admitted)this.admittedRevisions.delete(input);}
  }
  private async admitManifestBatch(items:Record<string,unknown>[],authorize:Authorize,admitUpload?:()=>void){
    const results=[];
    for(const entry of items){
      const sourceId=z.string().parse(entry.sourceId),{externalId,revision}=z.object({externalId:z.string(),revision:z.string()}).parse(entry.item);
      try{
        await authorize(sourceId);
        const prior=await this.prior(sourceId,externalId,revision);
        const previousRevision=entry.previousRevision===undefined?(prior?JSON.parse(prior.manifest).previousRevision:
          (await this.syncHead(sourceId,externalId)).revision):entry.previousRevision;
        const input=fileRevisionSchema.parse({...entry,previousRevision});
        const upload=input.sha256&&!input.item.deleted?await this.begin(input,authorize,admitUpload):undefined;
        const ack=upload?upload.ack??await this.reuse(upload.uploadId,authorize):await this.revision(input,authorize);
        results.push({externalId,revision,state:!ack?'missing_original':ack.duplicate?'existing':'accepted',...(ack?{ack}:{upload})});
      }catch(error){
        if(!(error instanceof StoreError))throw error;
        results.push({externalId,revision,state:'rejected',status:error.statusCode});
      }
    }
    return {results};
  }

  async begin(raw:unknown,authorize:Authorize,admitUpload?:()=>void){
    this.assertAdmitting();
    const input=fileRevisionSchema.parse(raw);
    if(!input.sha256||!['original','snapshot'].includes(input.item.layer)||input.item.deleted)throw new StoreError('Upload sessions require an original file');
    return this.store.db.transaction(async tx=>{
      const scope=await this.allowed(input,authorize);
      const ack=await this.committed(input);
      if(ack)return {uploadId:ack.id,partBytes:FILE_PART_BYTES,parts:[],nextPart:null,ack};
      const existing=await tx.get<{id:string;state:string}>(`SELECT id,state FROM file_uploads
        WHERE source_id=$1 AND external_id=$2 AND metadata_json->'manifest'=$3::jsonb AND metadata_json->>'scope'=$4
          AND (state='uploading' OR state='committed' AND $5) AND (expires_at IS NULL OR expires_at>now())
        ORDER BY state='uploading' DESC,created_at DESC LIMIT 1 FOR UPDATE`,
        [input.sourceId,input.item.externalId,input,String(scope),input.item.layer==='snapshot']);
      if(existing?.state==='uploading')return this.upload(existing.id,authorize);
      if(input.sizeBytes>FILE_PART_BYTES)await admitUpload?.();
      if(existing){
        // Reopen only this exact manifest and grant. A completed transport
        // has no parts on disk, so its old receipts cannot authorize resupply.
        await tx.run('DELETE FROM file_parts WHERE upload_id=$1',[existing.id]);
        await tx.run(`UPDATE file_uploads SET state='uploading',metadata_json=metadata_json-'ack',updated_at=now() WHERE id=$1`,[existing.id]);
        return this.upload(existing.id,authorize);
      }
      const id=randomUUID();
      await tx.run(`INSERT INTO file_uploads(id,source_id,external_id,mime,bytes,expected_hash,state,metadata_json)
        VALUES($1,$2,$3,$4,$5,$6,'uploading',$7)`,
        [id,input.sourceId,input.item.externalId,input.item.mimeType??'application/octet-stream',input.sizeBytes,input.sha256,{manifest:input,scope}]);
      await authorize(input.sourceId);
      return this.upload(id,authorize);
    });
  }

  async session(id:string,authorize:Authorize):Promise<Upload>{
    const db=this.store.db;
    const row=await db.get<Omit<Upload,'parts'>>(`SELECT id,source_id,metadata_json->'manifest' manifest,
      (metadata_json->>'scope')::int scope_version,metadata_json->'ack' ack FROM file_uploads WHERE id=$1
      AND (expires_at IS NULL OR expires_at>now()) ${db.inTransaction?'FOR UPDATE':''}`,[id]);
    if(!row)throw new StoreError('Upload session expired or missing',404);
    if(!Number.isSafeInteger(row.scope_version))throw new StoreError('Upload authorization is unavailable',409);
    await this.allowed(row.manifest,authorize,row.scope_version);
    const parts=await db.all<UploadPart>('SELECT idx part,hash,bytes FROM file_parts WHERE upload_id=$1 ORDER BY idx',[id]);
    return {...row,parts};
  }
  async upload(id:string,authorize:Authorize,afterPart=-1){
    if(!Number.isSafeInteger(afterPart)||afterPart< -1)throw new StoreError('Invalid upload receipt cursor');
    const row=await this.session(id,authorize);
    const rows=row.parts.filter(r=>r.part>afterPart),parts=rows.slice(0,FILE_PART_RECEIPTS);
    return {uploadId:id,partBytes:FILE_PART_BYTES,parts,nextPart:rows.length>parts.length?parts.at(-1)!.part:null,ack:row.ack};
  }
  async part(id:string,part:number,bytes:Buffer,authorize:Authorize){
    this.assertAdmitting();
    const data=Buffer.from(bytes);
    return this.store.db.transaction(async tx=>{
      const row=await this.session(id,authorize),size=row.manifest.sizeBytes;
      if(row.ack)throw new StoreError('Upload already committed',409);
      if(!Number.isSafeInteger(part)||part<0||part>=Math.ceil(size/FILE_PART_BYTES)||data.length!==Math.min(FILE_PART_BYTES,size-part*FILE_PART_BYTES))
        throw new StoreError('Invalid file part size or offset');
      const hash=sha256(data),prior=row.parts.find(r=>r.part===part);
      if(prior&&prior.hash!==hash)throw new StoreError('Part content conflicts',409);
      if(!prior){
        const dir=join(this.uploads,id);privateDirectory(dir);
        writeContentFile(join(dir,String(part)),data);
        await tx.run('INSERT INTO file_parts(upload_id,idx,bytes,hash) VALUES($1,$2,$3,$4)',[id,part,data.length,hash]);
      }
      await authorize(row.source_id);
      return {part,hash,bytes:data.length};
    });
  }

  async reuse(id:string,authorize:Authorize){
    const row=await this.session(id,authorize),input=row.manifest;
    if(row.ack)return row.ack;
    // Once any part arrived the ordinary commit must verify the complete digest.
    if(row.parts.length||!input.sha256)return;
    const db=this.store.db,source=await this.sources.getSource(input.sourceId);
    const eligible=`SELECT i.source_id,i.id FROM items i
      JOIN file_control_state v ON v.id='fv:'||i.id JOIN file_control_state h ON h.item_id=i.id AND h.kind='file_head' AND h.current
      JOIN assets a ON a.hash=$1 AND a.bytes=$3
      WHERE i.deleted_at IS NULL AND NOT i.privacy_excluded AND ${visibleCaptureSql(db)}
      AND v.metadata_json#>>'{manifest,item,layer}'=$2 AND (v.content_text=$1 OR EXISTS(
        SELECT FROM file_control_state s WHERE s.id='fsi:'||i.id AND s.content_text=$1))`;
    const params=[input.sha256,input.item.layer,input.sizeBytes];
    for(const candidate of await db.all<{source_id:string;id:string}>(eligible,params)){
      try{await authorize(candidate.source_id);}catch(error){
        if(error&&typeof error==='object'&&'statusCode' in error&&[403,404].includes(Number(error.statusCode)))continue;
        throw error;
      }
      const origin=await this.sources.getSource(candidate.source_id);
      if(!origin.enabled||origin.retention!==source.retention)continue;
      // Keep the bytes alive without holding a transaction across the handoff.
      // A pin does not confer authority. Revalidate this exact origin under lock.
      const release=await this.store.assets.hold(input.sha256);
      try{
        return await db.transaction(async tx=>{
          const current=await this.session(id,authorize);
          if(current.ack)return current.ack;
          if(current.parts.length||!isDeepStrictEqual(current.manifest,input))throw new StoreError('Upload changed',409);
          await authorize(candidate.source_id);
          const live=await this.sources.sourceForUpdate(candidate.source_id);
          if(!live.enabled||live.retention!==source.retention||
            !await tx.get(eligible+' AND i.id=$4 AND i.source_id=$5 FOR SHARE OF i,v,h',[...params,candidate.id,candidate.source_id])||
            !await this.store.assets.retained(input.sha256!))throw new StoreError('Reuse candidate changed',409);
          const ack=await this.publish(tx,input,authorize,true);
          await authorize(candidate.source_id);
          return this.finish(tx,id,ack);
        });
      }finally{await release();}
    }
  }
  private async finish(tx:PgTransaction,id:string,ack:FileAck){
    await tx.run(`UPDATE file_uploads SET state='committed',metadata_json=metadata_json||jsonb_build_object('ack',$2::jsonb),
      updated_at=now() WHERE id=$1`,[id,ack]);
    tx.afterCommit(()=>rm(join(this.uploads,id),{recursive:true,force:true}));
    return ack;
  }
  async commit(id:string,authorize:Authorize,signal?:AbortSignal){
    this.assertAdmitting();
    return this.serialize('upload:'+id,async()=>{
      const abort=AbortSignal.any([this.closing.signal,...(signal?[signal]:[])]);
      abort.throwIfAborted();
      const row=await this.session(id,authorize).catch(error=>{abort.throwIfAborted();throw error;});
      abort.throwIfAborted();
      if(row.ack)return row.ack;
      if(row.parts.length!==Math.ceil(row.manifest.sizeBytes/FILE_PART_BYTES))throw new StoreError('Upload is incomplete',409);
      const dir=join(this.uploads,id);privateDirectory(dir);
      const asset=await this.store.assets.putUpload(dir,row.parts,row.manifest.sizeBytes,row.manifest.sha256,abort).catch(async error=>{
        // A late worker error must not disclose the state of a withdrawn upload.
        abort.throwIfAborted();
        await this.allowed(row.manifest,authorize,row.scope_version);
        throw error;
      });
      try{
        return await this.store.db.transaction(async tx=>{
          abort.throwIfAborted();
          tx.assertAtCommit(abort);
          const current=await this.session(id,authorize).catch(async error=>{
            // Forget removes the session as well as the original. Its durable
            // revision fence distinguishes withdrawal from ordinary expiry.
            if(error instanceof StoreError&&error.statusCode===404)await this.allowed(row.manifest,authorize,row.scope_version);
            throw error;
          });
          if(current.ack)return current.ack;
          if(!isDeepStrictEqual(row.parts,current.parts)||!isDeepStrictEqual(row.manifest,current.manifest))throw new StoreError('Upload changed',409);
          const ack=await this.publish(tx,current.manifest,authorize,true);
          abort.throwIfAborted();
          return this.finish(tx,id,ack);
        });
      }finally{await asset.release();}
    });
  }
  async revision(raw:unknown,authorize:Authorize,onCommit?:(id:string)=>unknown){
    this.assertAdmitting();
    const input=fileRevisionSchema.parse(raw);
    this.admittedRevisions.add(input);
    try{
      return await this.serialize('item:'+input.sourceId+':'+input.item.externalId,()=>
        this.store.db.transaction(async tx=>this.publish(tx,input,authorize,!!onCommit,onCommit)));
    }finally{this.admittedRevisions.delete(input);}
  }
  private async publish(tx:PgTransaction,input:FileRevision,authorize:Authorize,verified:boolean,onCommit?:(id:string)=>unknown){
    const scope=await this.allowed(input,authorize);
    const {sourceId,item}=input,{externalId,revision}=item;
    const ack=await this.committed(input,!verified);
    if(ack)return ack;
    if(input.sha256){
      if(!verified)throw new StoreError('Original bytes require an upload commit');
      if(!await tx.get('SELECT hash FROM assets WHERE hash=$1 AND bytes=$2 FOR SHARE',[input.sha256,input.sizeBytes]))
        throw new StoreError('Asset unavailable',409);
    }
    const prior=await this.prior(sourceId,externalId,revision);
    if(prior){
      await this.snapshotInput(tx,prior.capture_id,input.sha256!);
      const resumed=await tx.run(`UPDATE pipeline_work_queue SET revision='waiting',updated_at=now(),
        metadata_json=metadata_json||'{"attempts":0,"available_at":0,"error":null}'
        WHERE id=$1 AND revision='blocked' AND metadata_json->>'error'='snapshot_input_expired'`,[fileJobId(prior.capture_id)]);
      if(resumed.changes)tx.afterCommit(()=>this.snapshotInputResupplied?.(prior.capture_id));
      return this.ack(input,prior.capture_id,false);
    }
    const head=await this.revisionHead(sourceId,externalId);
    if(head.revision!==input.previousRevision&&!(input.previousRevision===null&&!head.archivedId))
      throw new StoreError('Revision predecessor mismatch; upload previous revision first',409);
    if(await tx.get('SELECT 1 FROM connector_sync_state WHERE id=$1',[sourceVersionId(sourceId,externalId,revision)]))
      throw new StoreError('Revision belongs to a different ingestion protocol',409);
    const result=await this.sources.upsert(sourceId,item,()=>authorize(sourceId),async({id})=>{
      const hash=item.deleted||item.layer!=='original'?null:input.sha256??null;
      await tx.run(`INSERT INTO files(id,source_id,external_id,revision,asset_hash,mime,manifest) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [id,sourceId,externalId,revision,hash,item.mimeType??'application/octet-stream',input]);
      await tx.run(`INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json)
        VALUES($1,$2,'file_version',$3,$4,$5)`,[fileVersionId(id),id,revision,hash??'',
          {source_id:sourceId,external_id:externalId,revision,manifest:input,object_hash:hash}]);
      const pointer=fileHeadId(sourceId,externalId);
      // The file predecessor chain is authoritative even across an origin
      // tombstone or a backwards clock. Revoke the retained predecessor if
      // ordinary source-head advancement did not already supersede it.
      if(!item.deleted){
        const prior=await tx.get<{item_id:string}>(`SELECT f.item_id FROM file_control_state f
          JOIN connector_sync_state h ON h.id=$2 WHERE f.id=$1 AND f.kind='file_head'
          AND (NOT f.current OR h.content_text<>$3) FOR UPDATE OF f`,[pointer,sourceHeadId(sourceId,externalId),id]);
        if(prior){
          await this.store.invalidateMemoryEvidence(prior.item_id);
          await writeChanges(tx,[prior.item_id],'supersede');
        }
      }
      await tx.run(`UPDATE connector_sync_state SET content_text=$2,current=$3,updated_at=$4 WHERE id=$1`,
        [sourceHeadId(sourceId,externalId),id,!item.deleted,item.observedAt]);
      if(item.deleted)await tx.run('UPDATE file_control_state SET current=false,updated_at=now() WHERE id=$1',[pointer]);
      else await tx.run(`INSERT INTO file_control_state(id,item_id,kind,revision,content_text)
        VALUES($1,$2,'file_head',$3,$4) ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,current=true,updated_at=now()`,
        [pointer,id,sourceId,externalId]);
      // Pin intake with the accepted file version. A later policy change
      // cannot authorize an old image or replace its processing selection.
      if(!item.deleted&&item.mimeType?.startsWith('image/')){
        const settings=await tx.all<{key:string;value:string}>(`SELECT key,value FROM runtime_state
          WHERE key IN ('perception-effective','image-file-policy-effective') FOR SHARE`);
        const state=new Map(settings.map(row=>[row.key,JSON.parse(row.value)]));
        const saved=state.get('image-file-policy-effective') as {policy:FilePolicy;revision:string}|undefined;
        const policy=saved&&selectFilePolicy(saved.policy,sourceId,item.mimeType,saved.revision,input.processingProfileId);
        await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
          VALUES($1,$2,'image_input',$3,$4,$5)`,['img_in:'+id,id,sourceId,input.sha256??'',{
            capture_id:id,adapter:'mote.file-image',source_id:sourceId,hash:input.sha256??null,mime:item.mimeType,revision,
            override_id:input.processingProfileId??null,app_id:'',platform:'',screen_mode:null,auto_eligible:1,generation:0,
            reuse_allowed:1,understanding_enabled:Number(state.get('perception-effective')?.understandingEnabled!==false),
            semantic_withdrawn:0,policy_json:policy?JSON.stringify(policy):null,created_at:Math.floor(Date.now()/1000)*1000,
          }]);
      }
      if(input.sha256&&!item.deleted){
        if(item.layer==='snapshot')await this.snapshotInput(tx,id,input.sha256);
        await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
          VALUES($1,$2,'file_job','waiting','waiting',$3)`,[fileJobId(id),id,{stage:'transcribe',attempts:0,available_at:0,
            error:null,config_revision:null,policy_json:null,reuse_allowed:1}]);
      }
      await onCommit?.(id);
    });
    await this.sources.assertSyncScope(sourceId,scope);
    await authorize(sourceId);
    return this.ack(input,result.id,result.duplicate);
  }
  private async snapshotInput(tx:PgTransaction,id:string,hash:string){
    await tx.run(`INSERT INTO file_control_state(id,item_id,kind,revision,content_text)
      VALUES($1,$2,'file_snapshot_input','0',$3) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=now()`,['fsi:'+id,id,hash]);
  }
  private async needsSnapshotInput(v:Version){
    const input:FileRevision=JSON.parse(v.manifest);
    if(input.item.layer!=='snapshot'||!input.sha256||(await this.sources.getItem(v.source_id,v.external_id))?.revision!==v.revision)return false;
    return !!await this.store.db.get(`SELECT 1 FROM pipeline_work_queue j WHERE j.id=$1 AND j.revision NOT IN ('succeeded','cancelled')
      AND NOT EXISTS(SELECT FROM file_control_state WHERE id=$2)
      AND (j.metadata_json->>'error'='snapshot_input_expired' OR NOT EXISTS(SELECT FROM pipeline_work_queue s JOIN item_outputs a ON a.id=s.metadata_json->>'artifact_id'
        WHERE s.id=$3 AND s.content_text='succeeded' AND a.content_text=j.metadata_json->>'config_revision'
          AND a.metadata_json->>'snapshot'='true'))`,[fileJobId(v.capture_id),'fsi:'+v.capture_id,'fstp:'+v.capture_id+':extract']);
  }
  async allowsDirectImage(id:string,hash:string){
    let version:Version;
    try{version=await this.version(id);}catch(error){if(error instanceof StoreError&&error.statusCode===404)return false;throw error;}
    if(version.object_hash!==hash||!await this.store.isCurrentEvidence(id)||!await fileAttachmentAvailable(this.store,id))return false;
    return Boolean(await this.store.db.get("SELECT FROM connector_sync_state WHERE kind='source_head' AND id=$1 AND current AND content_text=$2",
      [sourceHeadId(version.source_id,version.external_id),id]));
  }
  async version(id:string){
    const v=await this.store.db.get<Version>(`SELECT ${FV_COLS} FROM file_control_state v WHERE v.id=$1 AND v.kind='file_version'`,[fileVersionId(id)]);
    if(!v)throw new StoreError('File not found',404);
    return v;
  }

  private chunkScope(args:Range,p:PgParams,allowPaused=false){
    const where=allowPaused?`i.deleted_at IS NULL AND NOT i.privacy_excluded AND ${readableFileSql('i.id',true)}
      AND ${availableFileAttachmentSql(this.store.db,'i.id')}`:this.store.captureScope(args,p).where;
    return `FROM item_chunks c JOIN items i ON i.id=c.item_id JOIN files f ON f.id=i.id
      JOIN item_outputs a ON a.id=c.artifact_id AND a.item_id=i.id AND a.kind='file_artifact'
      WHERE ${where} AND ${activeChunks} AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue')`;
  }
  chunkVersionsSql(args:Range,p:PgParams,ids:readonly string[]){
    return `SELECT c.id,concat_ws('/',c.xmin::text,i.xmin::text,f.xmin::text,a.xmin::text) AS version
      ${this.chunkScope(args,p)} AND c.id=ANY(${p.bind(ids)})`;
  }
  private columns(metadataOnly=false){
    return `c.id,c.item_id capture_id,c.artifact_id,c.start_offset start_ms,c.end_offset end_ms,
      ${metadataOnly?"''":'c.content_text'} AS text,coalesce((c.metadata_json->'metadata')::text,'{}') AS metadata`;
  }
  async memoryFileHeads(ids:readonly string[]){
    const rows=await this.store.db.all<{id:string;current:boolean}>(`
      SELECT v.item_id AS id, EXISTS(SELECT 1 FROM file_control_state h
        WHERE h.item_id=v.item_id AND h.kind='file_head') AS current
      FROM file_control_state v WHERE v.kind='file_version' AND v.item_id=ANY($1)`,[ids]);
    const indexed=new Set((await this.store.evidenceMetadata(rows.map(row=>row.id)))
      .filter(row=>row.provenance?.document?.fileIndex?.mode==='index').map(row=>row.id));
    return new Map(rows.filter(row=>!indexed.has(row.id)).map(row=>[row.id,row.current]));
  }
  async currentEvidenceIds(ids:readonly string[],allowPaused=false){
    const rows=await this.store.db.all<{id:string}>(`SELECT c.id ${this.chunkScope({},new PgParams(),allowPaused)} AND c.id=ANY($1)`,[ids],
      allowPaused?'archive_chunk_ids':'current_chunk_ids');
    return new Set(rows.map(r=>r.id));
  }
  async isCurrentEvidence(id:string){return (await this.currentEvidenceIds([id])).has(id);}
  async nonFileEvidenceIds(ids:readonly string[]){
    const rows=await this.store.db.all<{id:string}>(`SELECT wanted.id FROM unnest($1::text[]) wanted(id)
      WHERE NOT EXISTS(SELECT FROM files WHERE id=wanted.id)
      AND NOT EXISTS(SELECT FROM item_chunks WHERE id=wanted.id)
      AND NOT EXISTS(SELECT FROM evidence_links WHERE owner_type='file' AND target_type='item' AND target_id=wanted.id AND role='file_evidence')`,[ids]);
    return new Set(rows.map(r=>r.id));
  }
  async captureForEvidence(id:string){
    return (await this.store.db.get<{id:string}>(`SELECT id FROM files WHERE id=$1
      UNION ALL SELECT c.item_id FROM item_chunks c JOIN files f ON f.id=c.item_id WHERE c.id=$1 LIMIT 1`,[id]))?.id;
  }
  async fileForRead(id:string){
    return await this.captureForEvidence(id)??(await this.store.db.get<{id:string}>(`SELECT f.id FROM evidence_links l JOIN files f ON f.id=l.owner_id
      WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=$1 AND l.role='file_evidence' LIMIT 1`,[id]))?.id;
  }
  readableFile(id:string){return this.currentFile(id,false);}
  retainedMemoryFile(id:string){return this.currentFile(id,true);}
  private async currentFile(id:string,allowPaused:boolean){
    const parent=await this.fileForRead(id);
    if(!parent)return;
    if(id!==parent&&!(await this.currentEvidenceIds([id],allowPaused)).has(id)&&!await this.store.isCurrentEvidence(id))return;
    if((await this.readableParents([parent],allowPaused)).has(parent))return parent;
  }
  private async readableParents(ids:readonly string[],allowPaused:boolean){
    const rows=await this.store.db.all<{id:string}>(`SELECT i.id FROM items i WHERE i.id=ANY($1) AND i.deleted_at IS NULL AND NOT i.privacy_excluded
      AND ${readableFileSql('i.id',allowPaused)} AND ${availableFileAttachmentSql(this.store.db,'i.id')}`,[ids]);
    return new Set(rows.map(row=>row.id));
  }
  /** Same precedence as fileForRead. Absent keys are not files. An undefined
   * value means the file exists but this particular evidence ID cannot read it. */
  async fileAccessForEvidence(ids:readonly string[]){
    const access=new Map<string,string|undefined>();
    if(!ids.length)return access;
    const parents=await this.store.db.all<{id:string;parent:string|null}>(`SELECT w.id,coalesce(
      (SELECT id FROM files WHERE id=w.id),
      (SELECT c.item_id FROM item_chunks c JOIN files f ON f.id=c.item_id WHERE c.id=w.id),
      (SELECT f.id FROM evidence_links l JOIN files f ON f.id=l.owner_id
        WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=w.id AND l.role='file_evidence' LIMIT 1)
      ) AS parent FROM unnest($1::text[]) w(id)`,[ids]);
    const rows=parents.filter((row):row is {id:string;parent:string}=>row.parent!==null);
    if(!rows.length)return access;
    const indirect=rows.filter(row=>row.id!==row.parent).map(row=>row.id);
    const chunks=indirect.length?await this.currentEvidenceIds(indirect):undefined;
    const captures=await this.store.currentEvidenceIds(indirect.filter(id=>!chunks?.has(id)));
    const readable=await this.readableParents([...new Set(rows.map(row=>row.parent))],false);
    for(const {id,parent} of rows){
      const current=id===parent||chunks?.has(id)||captures.has(id);
      access.set(id,current&&readable.has(parent)?parent:undefined);
    }
    return access;
  }
  async readableHistoricalFile(id:string){
    return !!await this.store.db.get(`SELECT 1 FROM files f JOIN items i ON i.id=f.id
      JOIN sources s ON s.id=f.source_id AND s.enabled AND NOT s.excluded
      JOIN file_control_state h ON h.kind='file_head' AND h.revision=f.source_id AND h.content_text=f.external_id
      JOIN connector_sync_state sh ON sh.kind='source_head' AND sh.item_id=f.source_id AND sh.revision=f.external_id
      WHERE f.id=$1 AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND ${availableFileAttachmentSql(this.store.db,'i.id')}
      AND (s.config_json->>'retention'<>'reference' OR f.manifest#>>'{item,layer}'='reference')
      AND (sh.current OR NOT h.current AND EXISTS(SELECT FROM files missing WHERE missing.id=sh.content_text
        AND missing.source_id=f.source_id AND missing.external_id=f.external_id))`,[id]);
  }
  speakerAttributions(captureId:string,artifactId:string){
    return readFileSpeakerAttributions(this.store,captureId,artifactId);
  }
  private async chunkRecords(rows:Chunk[],ownerArchive=false){
    if(!rows.length)return [];
    const ids=[...new Set(rows.map(c=>c.capture_id))];
    const parents=new Map((await (ownerArchive?this.store.ownerArchiveEvidence(ids,true):this.store.evidenceMetadata(ids))).map(r=>[r.id,r]));
    const versions=new Map((await this.store.db.all<Version>(`SELECT ${FV_COLS} FROM file_control_state v
      WHERE v.kind='file_version' AND v.item_id=ANY($1)`,[ids])).map(v=>[v.capture_id,v]));
    const names=new Map<string,Awaited<ReturnType<typeof readFileSpeakerAttributions>>>();
    for(const c of rows)if(!names.has(c.artifact_id))names.set(c.artifact_id,await this.speakerAttributions(c.capture_id,c.artifact_id));
    const current=await this.currentEvidenceIds(rows.map(c=>c.id),ownerArchive);
    return rows.flatMap(c=>{
      const parent=parents.get(c.capture_id),version=versions.get(c.capture_id);
      return parent&&version&&current.has(c.id)?[this.chunkRecord(c,names.get(c.artifact_id)!,parent,version)]:[];
    });
  }
  private chunkRecord(c:Chunk,attributions:Awaited<ReturnType<typeof readFileSpeakerAttributions>>,record:CaptureRecord,v:Version):CaptureRecord & ContextRecord{
    const metadata=JSON.parse(c.metadata??'{}'),attribution=metadata.speaker?attributions[metadata.speaker]:undefined;
    return {...record,id:c.id,capturedAt:record.capturedAt,deviceId:record.deviceId,appName:record.appName,windowTitle:record.windowTitle,sourceType:'file',ocrText:(metadata.speaker?`[${metadata.speaker}] `:'')+c.text,durationMs:0,provenance:{...record.provenance!,layer:'derived'},fileEvidence:fileEvidenceSchema.parse({captureId:c.capture_id,revision:v.revision,artifactId:c.artifact_id,chunkId:c.id,...metadata,...(attribution?{speakerAttribution:attribution}:{}),...(c.start_ms===null?{}:fileChunkTimes(c,metadata))})};
  }
  async evidence(ids:readonly string[],metadataOnly=false,ownerArchive=false){
    const rows=await this.store.db.all<Chunk>(`SELECT ${this.columns(metadataOnly)} ${this.chunkScope({},new PgParams(),ownerArchive)} AND c.id=ANY($1)`,[ids],
      `file_evidence_${metadataOnly?'meta':'body'}_${ownerArchive?'archive':'current'}`);
    const byId=new Map(rows.map(r=>[r.id,r]));
    return this.chunkRecords(ids.flatMap(id=>byId.get(id)??[]),ownerArchive);
  }
  chunks(id:string,offset=0,limit=100){return this.preferredChunks(id,offset,Math.min(limit,200));}
  // Only an authorized comparison can follow an explicit manifest link.
  // Keep older chunks out of search, current evidence and general body reads.
  async predecessorChunks(id:string,successor:string,offset:number){
    const rows=await this.store.db.all<Chunk>(`SELECT ${this.columns()}
      FROM item_chunks c JOIN items i ON i.id=c.item_id JOIN files f ON f.id=i.id
      JOIN files next ON next.source_id=f.source_id AND next.external_id=f.external_id
        AND next.manifest->>'previousRevision'=f.revision
      JOIN connector_sync_state head ON head.kind='source_head' AND head.current AND head.content_text=next.id
      JOIN item_outputs a ON a.id=c.artifact_id AND a.item_id=i.id AND a.kind='file_artifact'
      WHERE i.id=$1 AND next.id=$2 AND ${historicalCaptureSql(this.store.db)} AND ${activeChunks}
        AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue')
      ORDER BY c.start_offset NULLS FIRST,c.seq,c.id LIMIT 200 OFFSET $3`,[id,successor,offset]);
    if(!rows.length)return [];
    const version=await this.version(id),parent=(await this.store.historicalEvidence([id],true))[0];
    if(!parent||!await this.readableFile(successor)||!await this.readableHistoricalFile(id))return [];
    return rows.map(row=>this.chunkRecord(row,{},parent,version));
  }
  async preferredChunks(id:string,offset=0,limit=-1){
    const rows=await this.store.db.all<Chunk>(`SELECT ${this.columns()} ${this.chunkScope({},new PgParams())}
      AND i.id=$1 ORDER BY c.start_offset NULLS FIRST,c.seq,c.id LIMIT $2 OFFSET $3`,[id,limit<0?null:limit,offset]);
    return this.chunkRecords(rows);
  }
  async search(args:ContextRange&{query?:string}){return (await this.searchPage(args)).items;}
  async searchPage(args:Range&{query?:string}){
    if(!args.query?.trim()||args.source&&args.source!=='file'||args.collection==='activity')return {items:[] as (CaptureRecord & ContextRecord)[],nextCursor:null};
    const p=new PgParams(),scope=this.chunkScope(args,p),limit=Math.min(200,Math.max(1,args.limit??30));
    const clauses=args.query.trim().slice(0,1000).split(/\s+/u).slice(0,12).map(t=>'c.content_text ILIKE '+p.bind(substringPattern(t)));
    if(args.cursor){
      try{
        const cursor=z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));
        clauses.push(`(i.context_at,c.id)<(${p.bind(cursor.t)},${p.bind(cursor.id)})`);
      }catch{throw new StoreError('Invalid file search cursor');}
    }
    const rows=await this.store.db.all<Chunk&{context_at:Date}>(`SELECT ${this.columns()},i.context_at ${scope}
      AND ${clauses.join(' AND ')} ORDER BY i.context_at DESC,c.id DESC LIMIT ${p.bind(limit+1)}`,p.values);
    const selected=rows.slice(0,limit),last=selected.at(-1);
    return {items:await this.chunkRecords(selected),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({t:last.context_at,id:last.id})).toString('base64url'):null};
  }
  vectorQuery(model:string,args:Range){
    const p=new PgParams();
    return {sql:`SELECT c.id,c.embedding ${this.chunkScope(args,p)}
      AND c.embedding IS NOT NULL AND c.embedding_model=${p.bind(model)}`,values:p.values};
  }
  async pendingIndex(model:string,ids?:readonly string[]){
    return this.store.db.all<{id:string;text:string}>(`SELECT c.id,c.content_text AS text ${this.chunkScope({},new PgParams())}
      AND ($1::text[] IS NULL OR c.id=ANY($1)) AND c.index_error IS NULL AND NOT coalesce((c.metadata_json->>'index_skipped')::boolean,false)
      AND (c.embedding IS NULL OR c.embedding_model IS DISTINCT FROM $2) ORDER BY c.created_at,c.id LIMIT 8`,[ids??null,model]);
  }
  private async updateIndex(id:string,patch:object,vector?:number[]){
    return this.store.db.transaction(async tx=>{
      if(!await tx.get(`SELECT c.id ${this.chunkScope({},new PgParams())} AND c.id=$1 FOR SHARE OF i,a FOR UPDATE OF c`,[id]))return false;
      return !!(await tx.run(`UPDATE item_chunks SET embedding=coalesce($2,embedding),
        metadata_json=metadata_json||$3::jsonb WHERE id=$1`,[id,vector?(this.store.hasPgVector?JSON.stringify(vector):vector):null,patch])).changes;
    });
  }
  indexed(id:string,vector:number[],model:string){return this.updateIndex(id,{embedding_model:model,index_error:null},vector);}
  skipIndex(id:string){return this.updateIndex(id,{index_skipped:true});}
  indexFailed(id:string,error='provider_failed'){return this.updateIndex(id,{index_error:error});}
  async allowAgain(sourceId:string,externalId:string){
    await this.store.db.run("DELETE FROM connector_sync_state WHERE id=$1 AND kind='file_forgotten'",['ffg:'+sourceId+':'+externalId]);
    return {allowed:true};
  }
  remove(id:string){return this.removeOriginal(id,true,false,true);}
  deleteArchive(id:string){return this.removeOriginal(id,false,false,true);}
  forget(id:string){return this.removeOriginal(id,false,true,false);}
  private async removeOriginal(id:string,preserveDialogue:boolean,forgetFuture:boolean,retainPublishedMemory:boolean){
    return this.store.db.transaction(async tx=>{
      // A capture release can remove the file before the owner erases its
      // retained dialogue. The private receipt still identifies that file.
      const retired=!preserveDialogue&&(await retiredConversationRoot(this.store,id))?.file;
      const v=retired?{source_id:retired.sourceId,external_id:retired.externalId}:
        await tx.get<{source_id:string;external_id:string}>(`SELECT source_id,external_id FROM files WHERE id=$1
        UNION ALL SELECT v.item_id,v.revision FROM connector_sync_state v WHERE $2 AND v.kind='source_version' AND v.content_text=$1
        AND NOT EXISTS(SELECT FROM connector_sync_state f WHERE f.kind='file_forgotten' AND f.item_id=v.item_id AND f.revision=v.revision)
        LIMIT 1`,[id,forgetFuture]);
      if(!v)throw new StoreError('File not found',404);
      const sourceId=v.source_id,externalId=v.external_id;
      await this.sources.sourceForUpdate(sourceId);
      if(!preserveDialogue)await forgetRetiredConversationRoots(this.store,{file:{sourceId,externalId}},retainPublishedMemory);
      if(!retainPublishedMemory)await this.store.revokeReleasedMemory({file:{sourceId,externalId}});
      if(forgetFuture)await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision)
        VALUES($1,$2,'file_forgotten',$3) ON CONFLICT DO NOTHING`,['ffg:'+sourceId+':'+externalId,sourceId,externalId]);
      const uploads=await tx.all<{id:string;manifest:FileRevision}>(`DELETE FROM file_uploads WHERE source_id=$1 AND external_id=$2
        RETURNING id,metadata_json->'manifest' AS manifest`,[sourceId,externalId]);
      // A revision admitted before deletion must stay withdrawn through a
      // restart, even if its writer has not acquired the source lock yet.
      // Retain only the normal version identity and semantic fingerprint.
      for(const input of [...this.admittedRevisions,...uploads.map(row=>row.manifest)]){
        if(input.sourceId!==sourceId||input.item.externalId!==externalId)continue;
        const {revision}=input.item;
        await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current)
          VALUES($1,$2,'source_version',$3,$4,$5,false) ON CONFLICT DO NOTHING`,
          [sourceVersionId(sourceId,externalId,revision),sourceId,externalId,randomUUID(),{revision,hash:sourceRevisionHash(input.item)}]);
      }
      const ids=await tx.all<{id:string}>('SELECT id FROM files WHERE source_id=$1 AND external_id=$2 ORDER BY id',[sourceId,externalId]);
      for(const row of ids)await this.store.deleteInTransaction(row.id,preserveDialogue,retainPublishedMemory);
      await tx.run("DELETE FROM file_control_state WHERE id=$1 AND kind='file_head'",[fileHeadId(sourceId,externalId)]);
      tx.afterCommit(async()=>{
        for(const row of uploads)await rm(join(this.uploads,row.id),{recursive:true,force:true});
        await this.sweep();
      });
      return {deleted:ids.length};
    });
  }
  async sweep(){
    await this.store.db.transaction(async tx=>{
      for(const [table,kind] of [['file_control_state','file_snapshot_input'],['item_outputs','file_snapshot_text']])
        await tx.run(`DELETE FROM ${table} t USING files f,sources s WHERE t.kind=$1 AND t.item_id=f.id
          AND f.source_id=s.id AND s.config_json->>'retention'='reference'`,[kind]);
      // The durable file version supplies subsequent acknowledgements.
      // Reclaim committed transport receipts and parts, never age out
      // a resumable upload solely because it was created long ago.
      const expired=await tx.all<{id:string}>("DELETE FROM file_uploads WHERE state='committed' OR expires_at<=now() RETURNING id");
      for(const row of expired)tx.afterCommit(()=>rm(join(this.uploads,row.id),{recursive:true,force:true}));
    });
    await this.store.collectDeletedEvidence();
  }
  private async filePage(args:Range&{query?:string;mimePrefix?:string}){
    const p=new PgParams(),clauses=[this.store.captureScope(args,p).where],signature=fileListSignature(args);
    for(const term of (args.query?.trim().slice(0,1000).split(/\s+/u).filter(Boolean)??[]).slice(0,12)){
      const pattern=p.bind(substringPattern(term));
      clauses.push(`(i.payload_json->>'windowTitle' ILIKE ${pattern} OR f.manifest->>'relativePath' ILIKE ${pattern}
        OR i.payload_json#>>'{provenance,uri}' ILIKE ${pattern} OR i.payload_json#>>'{provenance,document,path}' ILIKE ${pattern})`);
    }
    if(args.mimePrefix)clauses.push(`starts_with(f.mime,${p.bind(args.mimePrefix)})`);
    if(args.cursor){
      try{
        const c=z.object({signature:z.literal(signature),at:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));
        clauses.push(`(i.context_at,i.id)<(${p.bind(c.at)},${p.bind(c.id)})`);
      }catch{throw new StoreError('Invalid file cursor');}
    }
    const limit=Math.min(200,Math.max(1,args.limit??50));
    const rows=await this.store.db.all<{id:string;at:Date}>(`SELECT i.id,i.context_at at FROM items i JOIN files f ON f.id=i.id
      WHERE ${clauses.join(' AND ')} ORDER BY i.context_at DESC,i.id DESC LIMIT ${p.bind(limit+1)}`,p.values);
    const page=rows.slice(0,limit),last=page.at(-1);
    return {page,nextCursor:rows.length>limit&&last?
      Buffer.from(JSON.stringify({signature,at:last.at,id:last.id})).toString('base64url'):null};
  }
  /** Ordered candidates for callers that check evidence access before opening a FileView. */
  async listCandidateIds(args:Range){
    const {page}=await this.filePage(args);
    if(!page.length)return [];
    const ids=page.map(row=>row.id);
    // Like list(), skip missing versions within the original page and recheck current captures.
    const versions=await this.store.db.all<{id:string}>(`SELECT item_id AS id FROM file_control_state
      WHERE kind='file_version' AND item_id=ANY($1) AND id='fv:'||item_id`,[ids]);
    const current=await this.store.currentEvidenceIds(versions.map(row=>row.id));
    return ids.filter(id=>current.has(id));
  }
  async list(args:Range&{query?:string;mimePrefix?:string}={}){
    const {page,nextCursor}=await this.filePage(args),items=[];
    for(const row of page){
      try{items.push(await this.detail(row.id,false));}
      catch(error){if(!(error instanceof StoreError&&error.statusCode===404))throw error;}
    }
    const current=await this.store.currentEvidenceIds(page.map(r=>r.id));
    return {items:items.filter(i=>current.has(i.captureId)),nextCursor};
  }
  async searchMetadata(args:Range&{query?:string}){return (await this.searchMetadataPage(args)).items;}
  async searchMetadataPage(args:Range&{query?:string}){
    if(!args.query?.trim()||args.source&&args.source!=='file'||args.collection==='activity')return {items:[] as CaptureRecord[],nextCursor:null};
    let cursor:string|undefined;
    if(args.cursor){
      try{
        const pos=z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));
        cursor=Buffer.from(JSON.stringify({signature:fileListSignature(args),at:pos.t,id:pos.id})).toString('base64url');
      }catch{throw new StoreError('Invalid file search cursor');}
    }
    const page=await this.filePage({...args,cursor});
    const position=page.nextCursor?JSON.parse(Buffer.from(page.nextCursor,'base64url').toString()) as {at:string;id:string}:undefined;
    // Search needs current originals, not per-file management details.
    const ids=page.page.map(row=>row.id);
    const versions=ids.length?await this.store.db.all<{id:string}>(`SELECT item_id id FROM file_control_state
      WHERE kind='file_version' AND item_id=ANY($1) AND id='fv:'||item_id`,[ids]):[];
    const present=new Set(versions.map(v=>v.id));
    return {items:await this.store.evidence(ids.filter(id=>present.has(id))),nextCursor:position?Buffer.from(JSON.stringify({t:position.at,id:position.id})).toString('base64url'):null};
  }
  async detail(id:string,includeArtifacts=true){
    const v=await this.version(id),db=this.store.db;
    const head=await db.get<{origin_missing:boolean}>("SELECT NOT current AS origin_missing FROM file_control_state WHERE item_id=$1 AND kind='file_head'",[id]);
    const artifacts=includeArtifacts?(await db.all<{id:string;kind:string;created_at:Date;json:string}>(`SELECT id,revision AS kind,created_at,metadata_json::text AS json
      FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND current ORDER BY created_at,id`,[id])).map(a=>{
      const {transcript,segments,output,reuse,...data}=JSON.parse(a.json);
      // A computation receipt never grants disclosure of another file origin.
      const receipt=reuse?{kind:reuse.kind,processor:reuse.processor,version:reuse.version,fingerprint:reuse.fingerprint}:undefined;
      return {id:a.id,kind:a.kind,createdAt:a.created_at.toISOString(),...data,...(receipt?{reuse:receipt}:{}),...(output?{output:{type:output.type}}:{}),...(transcript?{durationMs:transcript.durationMs,segments:transcript.segments.length,warnings:transcript.warnings}:segments?{segments:Array.isArray(segments)?segments.length:segments}:{})};
    }):[];
    type Job={state:string;stage:string;attempts:number;error:string|null;summary_state:string;availableAt:number;inputVersion:string|null};
    type Step={step:string;processor:string;version:string;fingerprint:string;state:string;attempts:number;error:string|null;updatedAt:string};
    let rawJob=await db.get<Job>(`SELECT revision state,metadata_json->>'stage' stage,coalesce((metadata_json->>'attempts')::int,0) attempts,
      metadata_json->>'error' error,content_text summary_state,coalesce((metadata_json->>'available_at')::bigint,0) "availableAt",
      metadata_json->>'config_revision' "inputVersion" FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'`,[fileJobId(id)]);
    const rawSteps=includeArtifacts?(await db.all<Omit<Step,'updatedAt'>&{updated_at:Date}>(`SELECT revision step,
        metadata_json->>'processor' processor,metadata_json->>'version' AS version,metadata_json->>'fingerprint' fingerprint,
        content_text state,(metadata_json->>'attempts')::int attempts,metadata_json->>'error' error,updated_at
        FROM pipeline_work_queue WHERE kind='file_step' AND item_id=$1 ORDER BY created_at,id`,[id]))
        .map(({updated_at,...s})=>({...s,updatedAt:updated_at.toISOString()})):[];
    let summaryExecution:ExecutionEnvelope|undefined,summaryAvailableAt:number|undefined;
    type Receipt={state:string;attempts:number;error:string|null;available_at:number;updated_at:number;input:Record<string,unknown>;optional:boolean;kind:string;slot:string};
    const receipts=rawJob||rawSteps.length?await db.all<Receipt>(`SELECT state,attempts,error,available_at,updated_at,input,optional,kind,slot
      FROM jobs WHERE operation_id=$1 AND active ORDER BY updated_at DESC,id`,['file:'+id]):[];
    const stepReceipts=receipts.filter(r=>r.slot==='file-pipeline'&&r.kind.startsWith('file-step.'));
    if(rawJob){
      const parent=receipts.find(r=>r.kind==='files.pipeline');
      if(parent&&(!this.processingReceiptCurrent||await this.processingReceiptCurrent(parent.input,'pipeline')))rawJob={...rawJob,
        state:parent.optional&&parent.state==='blocked'&&parent.error==='archive_only'?'skipped':parent.state,
        attempts:parent.attempts,error:parent.error,availableAt:parent.available_at};
      const failed=stepReceipts.find(r=>r.state==='failed');
      if(failed&&rawJob.state==='blocked')rawJob={...rawJob,state:'failed',stage:String(failed.input.name),error:failed.error};
      const summary=receipts.find(r=>r.kind==='files.summary');
      if(summary&&(!this.processingReceiptCurrent||await this.processingReceiptCurrent(summary.input,'summary'))){
        const state=summary.optional&&summary.state==='blocked'&&['archive_only','summary_disabled'].includes(String(summary.error))?'skipped':summary.state;
        summaryAvailableAt=summary.available_at;
        summaryExecution=executionEnvelope({state:state==='waiting'&&summary.error&&summaryAvailableAt>Date.now()?'retry_wait':state,
          attempts:summary.attempts,errorCode:summary.error??undefined,availableAt:summaryAvailableAt,updatedAt:new Date(summary.updated_at).toISOString()});
        rawJob={...rawJob,summary_state:state};
      }
    }
    for(const step of rawSteps){
      const receipt=stepReceipts.find(r=>r.input.name===step.step&&r.input.fingerprint===step.fingerprint);
      if(receipt){step.state=receipt.state;step.attempts=receipt.attempts;step.error=receipt.error;step.updatedAt=new Date(receipt.updated_at).toISOString();}
    }
    const job=rawJob?({...rawJob,execution:executionEnvelope({state:rawJob.state==='waiting'&&rawJob.error&&rawJob.availableAt>Date.now()?'retry_wait':rawJob.state,attempts:rawJob.attempts,errorCode:rawJob.error??undefined,availableAt:rawJob.availableAt,inputVersion:rawJob.inputVersion??undefined}),...(summaryExecution?{summaryExecution,summaryAvailableAt}:{})} satisfies FileProcessingJobView):null;
    const steps=rawSteps.map(({fingerprint,...step})=>({...step,execution:executionEnvelope({state:step.state,attempts:step.attempts,errorCode:step.error??undefined,definitionVersion:step.version,updatedAt:step.updatedAt})}));
    const manifest=JSON.parse(v.manifest) as FileRevision,index=(await this.store.evidence([id]))[0]?.provenance?.document?.fileIndex;if(index&&manifest.item.layer==='snapshot')manifest.item.document={...manifest.item.document,fileIndex:index};
    return {captureId:id,...manifest,hasOriginal:!!v.object_hash,originMissing:!!head?.origin_missing,job,artifacts,steps};
  }
  async fileView(id:string){
    const db=this.store.db,version=await this.version(id),source=await this.sources.getSource(version.source_id),detail=await this.detail(id,false),reference=source.retention==='reference'||detail.item.layer==='reference';
    const document=detail.item.document?{...detail.item.document}:undefined;
    if(reference&&document)delete document.fileIndex;
    const item=sourceItemSchema.parse({...detail.item,...(reference?{layer:'reference',text:''}:{}),...(document?{document}:{})});
    const artifact=await db.get<{json:string}>(`SELECT a.metadata_json::text AS json FROM item_outputs a WHERE a.item_id=$1 AND a.kind='file_artifact' AND ${activeChunks} AND a.revision IN ('text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue') ORDER BY a.created_at DESC,a.id LIMIT 1`,[id]);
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
    const configuration=this.embeddingConfiguration?.(),counts=(await db.get<{total:number;completed:number;failed:number}>(`SELECT
      count(*) total,count(*) FILTER(WHERE c.embedding IS NOT NULL AND c.embedding_model=$1) completed,
      count(*) FILTER(WHERE c.index_error IS NOT NULL) failed FROM item_chunks c JOIN item_outputs a ON a.id=c.artifact_id
      AND a.item_id=c.item_id AND a.kind='file_artifact' WHERE c.item_id=$2 AND ${activeChunks}`,[configuration?.model??'',id]))!;
    const total=Number(counts.total),completed=Number(counts.completed),failed=Number(counts.failed);let embedding:FileCoverage;
    if(reference)embedding={status:'unsupported',reason:'Reference retention does not collect the file body.'};
    else if(!configuration?.configured)embedding={status:'unsupported',...(total?{completed:0,total}:{}),reason:'Embedding is not configured; lexical search remains available for extracted text.'};
    else if(!total)embedding={status:extraction.status==='pending'?'pending':'unsupported',reason:'No extracted chunks are available for embedding.'};
    else if(extraction.status!=='ready'&&completed===total)embedding={status:'partial',reason:'Only the available extracted chunks have embeddings; extraction is incomplete.'};
    else if(completed===total)embedding={status:'ready',completed,total};
    else if(completed)embedding={status:'partial',completed,total,reason:failed?'Some extracted chunks could not be embedded.':'Some extracted chunks are awaiting embedding.'};
    else embedding={status:failed===total?'failed':'pending',completed,total,...(failed?{reason:'Embedding failed for some extracted chunks; lexical search remains available.'}:{})};
    const hasOriginal=!reference&&detail.hasOriginal;
    let retained=false;if(hasOriginal&&version.object_hash)try{retained=await this.store.assets.retained(version.object_hash);}catch{/* Missing storage is unavailable, not proof of an openable original. */}
    return fileViewSchema.parse({captureId:id,sourceId:version.source_id,item,retention:source.retention,hasOriginal,originMissing:detail.originMissing,canOpenOriginal:retained&&source.enabled,coverage:{extraction,semantic,embedding}});
  }
  bytes(id:string,start=0,end?:number){return this.bytesAsync(id,start,end);}
  async *bytesAsync(id:string,start=0,end?:number):AsyncGenerator<Buffer>{
    const v=await this.version(id);
    if(!v.object_hash||!await this.readableHistoricalFile(id))throw new StoreError('Original is not archived',404);
    for await(const bytes of this.store.assets.bytesAsync(v.object_hash,start,end)){
      if(!await this.readableHistoricalFile(id)||(await this.version(id)).object_hash!==v.object_hash)throw new StoreError('Original unavailable',404);
      yield bytes;
    }
  }
  stream(id:string,start=0,end?:number){return Readable.from(this.bytesAsync(id,start,end));}
  async *processingBytes(id:string){
    const v=await this.version(id);
    const hash=v.object_hash??(await this.store.db.get<{hash:string}>("SELECT content_text hash FROM file_control_state WHERE id=$1 AND kind='file_snapshot_input'",['fsi:'+id]))?.hash;
    if(!hash)throw new StoreError('Snapshot processing input unavailable',410);
    for await(const bytes of this.store.assets.bytes(hash)){
      if(!await this.readableFile(id)||!await this.store.db.get(`SELECT 1 FROM file_control_state WHERE item_id=$1
        AND kind IN ('file_version','file_snapshot_input') AND content_text=$2`,[id,hash]))throw new StoreError('Source or version changed',409);
      yield bytes;
    }
  }
  async snapshotRecovery(sourceId:string){
    const source=await this.sources.getSource(sourceId);
    if(!source.enabled||source.retention!=='snapshot')return {items:[]};
    const rows=await this.store.db.all<Version>(`SELECT ${FV_COLS} FROM file_control_state v JOIN items i ON i.id=v.item_id
      JOIN pipeline_work_queue j ON j.id='fj:'||i.id AND j.kind='file_job' WHERE v.kind='file_version' AND i.source_id=$1
      AND ${this.store.captureScope({},new PgParams()).where} AND v.metadata_json#>>'{manifest,item,layer}'='snapshot'
      AND NOT EXISTS(SELECT FROM file_control_state WHERE id='fsi:'||i.id)
      AND (j.revision='waiting' OR j.revision='blocked' AND j.metadata_json->>'error'='snapshot_input_expired')
      ORDER BY v.created_at,v.id LIMIT 200`,[sourceId]);
    const items=[];
    for(const v of rows)if(await this.needsSnapshotInput(v)){
      const m=JSON.parse(v.manifest) as FileRevision;
      items.push({captureId:v.capture_id,externalId:v.external_id,revision:v.revision,sha256:m.sha256!,sizeBytes:m.sizeBytes,observedAt:m.item.observedAt});
    }
    return {items};
  }
  async beginSnapshotRecovery(id:string,authorize:Authorize,admitUpload?:()=>void){
    return this.store.db.transaction(async()=>{
      const v=await this.version(id),manifest=JSON.parse(v.manifest) as FileRevision;
      await authorize(v.source_id);
      // A worker can complete or cancel between discovery and this request.
      // Only the live snapshot head may return its existing admission receipt.
      const source=await this.sources.sourceForUpdate(v.source_id);
      if(!source.enabled||source.retention!=='snapshot'||manifest.item.layer!=='snapshot'||
        (await this.sources.getItem(v.source_id,v.external_id))?.captureId!==id)
        throw new StoreError('Snapshot input recovery is not current or authorized',409);
      return this.begin(manifest,authorize,admitUpload);
    });
  }
  async releaseSnapshotInput(id:string){
    await this.store.db.transaction(async tx=>{
      if((await tx.run("DELETE FROM file_control_state WHERE id=$1 AND kind='file_snapshot_input'",['fsi:'+id])).changes)
        tx.afterCommit(async()=>{await this.store.assets.sweep();});
    });
  }
  private async guardWrite(tx:PgTransaction,id:string){
    const v=await this.version(id);
    await this.sources.sourceForUpdate(v.source_id);
    if(!await tx.get(`SELECT i.id FROM items i WHERE i.id=$1 AND ${this.store.captureScope({},new PgParams()).where} FOR UPDATE`,[id]))
      throw new StoreError('File is no longer current',409);
    return JSON.parse(v.manifest) as FileRevision;
  }
  async publishSnapshotIndex(id:string,total:number,length:number,parser:string,partial=false,warnings:string[]=[]){
    await this.store.db.transaction(async tx=>{
      const base=(await this.guardWrite(tx,id)).item.document?.fileIndex;
      if(!base)return;
      const index={...base,status:'ready',parser,totalCharacters:total,length,coverage:total>length||partial?'lightweight':total?'full':'none',
        ...(warnings.length?{warnings}:{})};
      await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,metadata_json) VALUES($1,$2,'file_snapshot_index','1',$3)
        ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=now()`,['fsx:'+id,id,index]);
      await writeChanges(tx,[id],'supersede');
    });
  }
  async saveSnapshotText(id:string,text:string){
    const asset=await this.store.assets.put(Buffer.from(text));
    try{
      await this.store.db.transaction(async tx=>{
        if(!(await this.guardWrite(tx,id)).item.document?.fileIndex?.allowRead)return;
        await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text) VALUES($1,$2,'file_snapshot_text','1',$3)
          ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=now()`,['fst:'+id,id,asset.hash]);
      });
    }finally{await asset.release();}
  }
  async saveAsset(artifactId:string,name:string,mime:string,bytes:Buffer){
    if(!/^speaker_samples\/SPEAKER_[0-9]{1,5}\.wav$/.test(name)||bytes.length>768*1024)throw new StoreError('Invalid artifact asset');
    const asset=await this.store.assets.put(bytes);
    try{
      await this.store.db.transaction(async tx=>{
        const a=await tx.get<{id:string}>("SELECT item_id id FROM item_outputs WHERE id=$1 AND kind='file_artifact' AND current",[artifactId]);
        if(!a)throw new StoreError('Artifact unavailable',404);
        await this.guardWrite(tx,a.id);
        if(!await tx.get("SELECT FROM item_outputs WHERE id=$1 AND item_id=$2 AND current FOR SHARE",[artifactId,a.id]))
          throw new StoreError('Artifact changed',409);
        await tx.run(`INSERT INTO file_control_state(id,item_id,kind,content_text,metadata_json) VALUES($1,$2,'file_asset',$3,$4)
          ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=now()`,
          ['file-asset:'+artifactId+':'+name,artifactId,name,{name,mime,objectHash:asset.hash}]);
      });
    }finally{await asset.release();}
  }
  async asset(captureId:string,artifactId:string,name:string){
    const current=()=>this.store.db.get<{hash:string;mime:string}>(`SELECT ia.metadata_json->>'objectHash' hash,ia.metadata_json->>'mime' mime
      FROM file_control_state ia JOIN item_outputs a ON a.id=ia.item_id AND a.kind='file_artifact' AND a.current
      JOIN items i ON i.id=a.item_id WHERE i.id=$1 AND a.id=$2 AND ia.kind='file_asset' AND ia.content_text=$3
      AND ${this.store.captureScope({},new PgParams()).where}`,[captureId,artifactId,name]);
    const row=await current();
    if(!row)throw new StoreError('Asset not found',404);
    const bytes=await this.store.assets.read(row.hash);
    if((await current())?.hash!==row.hash)throw new StoreError('Asset not found',404);
    return {mime:row.mime,bytes};
  }
  async archivedRevision(file:ArchivedFile,sourceId:string,mimeType:string,observedAt:string,authorize:()=>void,onCommit?:(id:string)=>void,processingProfileId?:string){
    this.assertAdmitting();
    const externalId='file:'+file.relativePath,revision=sha256(JSON.stringify([file.hash,mimeType])),head=(await this.syncHead(sourceId,externalId)).revision;
    let input:FileRevision={sourceId,relativePath:file.relativePath,...(processingProfileId?{processingProfileId}:{}),previousRevision:head===revision?null:head,
      item:{externalId,revision,kind:'file',layer:'original',title:file.name,text:'',mimeType,observedAt,deleted:false,
        document:{fileId:file.id,path:file.relativePath,contentRole:'other',timeBasis:'unknown'}},sha256:file.hash,sizeBytes:file.sizeBytes};
    const prior=await this.prior(sourceId,externalId,revision);
    if(prior)input=JSON.parse(prior.manifest);
    const release=await this.store.assets.hold(file.hash);
    try{
      if((await this.store.assets.get(file.hash)).bytes!==file.sizeBytes)throw new StoreError('Archived media byte size changed',409);
      return await this.store.db.transaction(tx=>this.publish(tx,fileRevisionSchema.parse(input),authorize,true,onCommit));
    }finally{await release();}
  }
  async transcriptRevision(sourceId:string,item:Omit<SourceItem,'revision'|'text'|'layer'>,rawText:string,rawTranscript:Transcript,authorize:()=>void){
    this.assertAdmitting();
    return this.serialize('transcript:'+sourceId+':'+item.externalId,async()=>{
    const transcript=transcriptSchema.parse(rawTranscript);
    if(!transcript.segments.length||transcript.coverage!=='full')throw new StoreError('Provider transcript is incomplete',409);
    const bytes=Buffer.from(JSON.stringify({version:1,rawText,transcript}));
    if(bytes.length>16*1024*1024)throw new StoreError('Provider transcript exceeds limit',413);
    const hash=sha256(bytes),head=await this.sources.getItem(sourceId,item.externalId);
    const prior=head&&await this.prior(sourceId,item.externalId,head.revision);
    if(head&&!head.deleted&&await this.store.isCurrentEvidence(head.captureId)&&prior?.object_hash===hash&&
      head.title===item.title&&head.uri===item.uri&&head.document?.recordedAt===item.document?.recordedAt&&
      head.document?.timeBasis===item.document?.timeBasis&&head.document?.contentRole===item.document?.contentRole&&
      isDeepStrictEqual(head.document?.originalMetadata,item.document?.originalMetadata)){
      await authorize();return {id:head.captureId,duplicate:true};
    }
    const revision=sha256(JSON.stringify([hash,item.title,item.uri,item.document,head?.revision??null]));
    const asset=await this.store.assets.putParts([bytes],bytes.length,undefined,authorize);
    try{
      return await this.store.db.transaction(async tx=>this.publish(tx,fileRevisionSchema.parse({sourceId,
        relativePath:`recordings/${sha256(item.externalId)}.json`,previousRevision:head?.revision??null,
        item:{...item,revision,text:'',layer:'original',mimeType:'application/json'},sha256:hash,sizeBytes:bytes.length}),authorize,true,async captureId=>{
        const artifactId=randomUUID(),configRev=`provider:${transcript.engine??'unknown'}`;
        await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json)
          VALUES($1,$2,'file_artifact','transcript',$3,$4)`,[artifactId,captureId,configRev,{transcript,complete:true,coverage:'full',providerSupplied:true}]);
        await writeFileTranscriptChunks(this.store,captureId,artifactId,transcript,{kind:'transcript'});
        const fused=transcript.segments.map(s=>s.text).filter(Boolean).join('\n');
        if(fused)await new IngestPipeline(this.store.db).recordOutput({itemId:captureId,kind:'transcript',revision:configRev,
          contentText:fused,metadata:{sourceArtifactKind:'transcript',artifactId}});
        await tx.run(`UPDATE pipeline_work_queue SET revision='succeeded',metadata_json=metadata_json||'{"stage":"complete"}',
          updated_at=now() WHERE id=$1 AND kind='file_job'`,[fileJobId(captureId)]);
      }));
    }finally{await asset.release();}
    });
  }
}
