import {sourceRevisionHash} from './sources.js';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {sourceConnectionSchema,sourceItemSchema,type ArchivedFile,type CaptureInput,type CaptureRecord} from '@mote/shared';
import {type EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {hydrateRawUiTree} from './cold-payloads.js';
import {ArchivedFileStore} from './archived-files.js';
import {type PgTransaction} from './pg-database.js';
import {lockEvidence,removeArtifacts,writeChanges} from './pg-evidence.js';
import {bumpProjectionRevision} from './projection-revisions.js';
import {SOURCE_REGISTERED_SQL,sourceVersionId,sourceHeadId} from './unified-storage.js';
import {exportPortableMaterials,preparePortableMaterials,restorePortableMaterials,portableMaterialEstimate} from './material-portable.js';
import {memorySchema} from './memory-schema.js';
import {insertRestoredMemories} from './memory-storage-schema.js';
import {memoryWithOriginalAvailability,type ReleasedMemoryOriginal,releasedMemoryOriginalsSchema} from './memory-original-retention.js';
import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {exportMemoryDeletions,restoreMemoryDeletions} from './plugins/memory-deletions.js';
import {archivedTodoSchema} from './todos.js';
import {asyncMap} from './async-collections.js';

const retained="fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded";
type SourceVersion={source_id:string;external_id:string;revision:string;capture_id:string;hash:string};
type SourceHead={source_id:string;external_id:string;capture_id:string;observed_at:string;deleted:number};
type CaptureRow={id:string;payload_json:CaptureInput;asset_hash:string|null;mime:string;created_at:Date};
const evidenceTables=['items','sources','connector_sync_state','material_state','context_annotations','evidence_links',
  'memories','memory_deletions','memory_provider_evidence_revocations','file_control_state','item_outputs','todos'];

// The SQL snapshot keeps linked sections consistent. A second, live read
// catches withdrawal or replacement while original bytes were in flight.
// Only include row versions here. Never retain the private payload in a token.
export async function guardedExport<T>(store:Store,build:()=>Promise<T>,bundle=false){
  const tables=bundle?[...evidenceTables,'conversations','insights','devices']:evidenceTables;
  const versions=()=>store.db.all<{version:string}>(tables.map(table=>
    `SELECT md5(string_agg(ctid::text||':'||xmin::text,',' ORDER BY ctid)) AS version FROM ${table}`).join(' UNION ALL '));
  const {before,result}=await store.db.transaction(async tx=>{
    const before=await versions();
    if(await tx.get(`SELECT FROM items i JOIN sources s ON s.id=i.source_id WHERE i.fingerprint IS NOT NULL
      AND i.deleted_at IS NULL AND (s.excluded OR NOT s.enabled OR
        (s.config_json->>'retention'='reference' AND i.payload_json#>>'{provenance,layer}' IS DISTINCT FROM 'reference')) LIMIT 1`))
      throw new StoreError('Archive contains restricted evidence',409);
    return {before,result:await build()};
  },{isolation:'repeatable read',maxRetries:0});
  if(!isDeepStrictEqual(before,await versions()))throw new StoreError('Archive changed during export',409);
  return result;
}

export function exportArchive(store:Store,maxBytes:number){
  return guardedExport(store,async()=>{
    const db=store.db,archivedFiles=new ArchivedFileStore(store);
    const estimate=await db.get<{n:number;bytes:number}>(`SELECT count(*) n,coalesce(sum(octet_length(c.payload_json::text)+coalesce(t.raw_bytes,0)
        +4*((coalesce(b.bytes,0)+2)/3)+240),0)::bigint AS bytes
      FROM items c LEFT JOIN assets b ON b.hash=c.asset_hash
      LEFT JOIN item_cold_payloads t ON t.item_id=c.id AND t.kind='raw_ui_tree' WHERE ${retained}`);
    if(!estimate||estimate.n>20000||estimate.bytes+await archivedFiles.portableEstimate()+await portableMaterialEstimate(store)+200>maxBytes)
      throw new StoreError('Archive too large for HTTP export; use npm run backup for a consistent database backup',413);
    const files=await archivedFiles.exportPortable();
    const rows=await db.all<CaptureRow>(`SELECT id,payload_json,asset_hash,mime,created_at FROM items WHERE ${retained} ORDER BY occurred_at,id`);
    const captures=await asyncMap(rows,async row=>({
      ...await hydrateRawUiTree(db,row.payload_json),receivedAt:row.created_at.toISOString(),blobHash:row.asset_hash,
      ...(row.asset_hash?{imageMime:row.mime,imageBase64:(await store.assets.read(row.asset_hash)).toString('base64')}:{})
    }));
    const versions=await db.all<SourceVersion>(`SELECT item_id AS source_id,revision AS external_id,metadata_json->>'revision' AS revision,
      content_text AS capture_id,metadata_json->>'hash' AS hash FROM connector_sync_state
      WHERE kind='source_version' AND content_text IN (SELECT id FROM items WHERE ${retained}) ORDER BY id`);
    const heads=await db.all<SourceHead>(`SELECT item_id AS source_id,revision AS external_id,content_text AS capture_id,
      to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at,(NOT current)::int AS deleted
      FROM connector_sync_state WHERE kind='source_head' AND content_text IN (SELECT id FROM items WHERE ${retained}) ORDER BY id`);
    const availability=new Map<string,{hidden:boolean;release?:ReleasedMemoryOriginal}>();
    const memories=await asyncMap(await db.all('SELECT json FROM memories ORDER BY id'),async row=>
      memoryWithOriginalAvailability(store,memorySchema.parse(row.json),availability));
    const archive={version:2,exportedAt:new Date().toISOString(),captures,
      sources:(await db.all(`SELECT config_json FROM sources WHERE ${SOURCE_REGISTERED_SQL} ORDER BY id`)).map(row=>row.config_json),
      sourceVersions:versions,sourceHeads:heads,memories,files,
      materials:await exportPortableMaterials(store),
      memoryDeletions:await exportMemoryDeletions(store,{read:ids=>store.evidence(ids)}),
      memoryOriginalReleases:releasedMemoryOriginalsSchema.parse(await db.all(`SELECT id,json->'releasedOriginal' AS release
        FROM memory_provider_evidence_revocations WHERE jsonb_typeof(json->'releasedOriginal')='object' ORDER BY id`)),
      todos:(await db.all("SELECT json||jsonb_build_object('requestHash',request_hash) AS task FROM todos ORDER BY id")).map(row=>archivedTodoSchema.parse(row.task)),
      perceptionResults:await db.all(`SELECT item_id AS capture_id,revision AS kind,metadata_json::text AS json,current::int AS current FROM item_outputs
        WHERE kind='perception_result' AND revision='ocr' AND item_id IN (SELECT id FROM items WHERE ${retained}) ORDER BY id`),
      captureFiles:await db.all(`SELECT item_id AS "captureId",content_text AS "fileId" FROM file_control_state WHERE kind='capture_file' ORDER BY item_id,content_text`)};
    if(Buffer.byteLength(JSON.stringify(archive))>maxBytes)throw new StoreError('Expanded archive exceeds the export limit; use npm run backup',413);
    return archive;
  });
}

const timestamp=z.string().datetime({offset:true});
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const versionSchema=z.object({source_id:z.string(),external_id:z.string(),capture_id:z.string().uuid(),revision:z.string(),hash});
const headSchema=versionSchema.omit({hash:true,revision:true}).extend({observed_at:timestamp,deleted:z.union([z.literal(0),z.literal(1)])});
const sourceSchema=sourceConnectionSchema.extend({createdAt:timestamp,updatedAt:timestamp,status:z.unknown().optional()});
const perceptionSchema=z.object({capture_id:z.string().uuid(),kind:z.literal('ocr'),json:z.string().max(2000000),current:z.number().int().min(0).max(1)});
const transferSchema=z.object({
  version:z.literal(2),captures:z.array(z.unknown()).max(20000),sources:z.array(sourceSchema),sourceHeads:z.array(headSchema),
  sourceVersions:z.array(versionSchema),memories:z.array(memorySchema),memoryDeletions:z.array(z.unknown()),
  memoryOriginalReleases:releasedMemoryOriginalsSchema,files:z.array(z.unknown()),
  captureFiles:z.array(z.object({captureId:z.string().uuid(),fileId:z.string().uuid()}).strict()).max(100000),
  perceptionResults:z.array(perceptionSchema).max(100000),todos:z.array(archivedTodoSchema).max(100000),materials:z.unknown().optional(),
});
type Archive=z.infer<typeof transferSchema>;
type Prepared=Awaited<ReturnType<Store['prepare']>>;
type RestoreCapture=(tx:PgTransaction,prepared:Prepared)=>Promise<{duplicate:boolean;id:string}>;

async function restoreSources(store:Store,tx:PgTransaction,archive:Archive,inputs:Map<string,CaptureInput>){
  for(const {status:_,...source} of archive.sources){
    const prior=await tx.get(`SELECT device_id,kind,platform FROM sources WHERE id=$1 AND ${SOURCE_REGISTERED_SQL} FOR UPDATE`,[source.id]);
    if(prior){
      if(prior.device_id!==source.deviceId||prior.kind!==source.kind||prior.platform!==source.platform)throw new StoreError('Source identity conflict',409);
      continue;
    }
    await tx.run(`INSERT INTO sources(id,kind,name,device_id,platform,enabled,owner_account_json,config_json,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,false,$6,$7,$8,$9) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,name=excluded.name,
        device_id=excluded.device_id,platform=excluded.platform,enabled=false,owner_account_json=excluded.owner_account_json,
        config_json=excluded.config_json,updated_at=excluded.updated_at`,
      [source.id,source.kind,source.name,source.deviceId,source.platform,source.ownerAccount,{...source,enabled:false},source.createdAt,source.updatedAt]);
    await bumpProjectionRevision(store.db,'connections','ideas-base','library');
  }
  for(const v of archive.sourceVersions){
    const e=inputs.get(v.capture_id)??(await store.evidence([v.capture_id]))[0],p=e?.provenance;
    if(!p||p.sourceId!==v.source_id||p.externalId!==v.external_id||p.revision!==v.revision||
      !await tx.get(`SELECT FROM sources WHERE id=$1 AND ${SOURCE_REGISTERED_SQL}`,[v.source_id]))throw new StoreError('Source revision evidence mismatch');
    const sourceItem=sourceItemSchema.parse({externalId:p.externalId,revision:p.revision,observedAt:e.capturedAt,
      modifiedAt:p.modifiedAt,title:e.windowTitle,text:p.deleted||p.layer==='reference'?'':e.ocrText,uri:p.uri,kind:e.source,layer:p.layer,
      mimeType:p.mimeType,calendar:p.calendar,deleted:p.deleted,metadata:p.metadata,document:p.document});
    // Earlier V2 exports used the schema's insertion order. Verify that wire
    // checksum on import only. All new receipts use the same canonical digest.
    const {observedAt,...semantic}=sourceItem,revisionHash=sourceRevisionHash(sourceItem);
    if(revisionHash!==v.hash&&sha256(JSON.stringify(semantic))!==v.hash)throw new StoreError('Source revision checksum mismatch');
    const id=sourceVersionId(v.source_id,v.external_id,v.revision);
    const inserted=await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
      VALUES($1,$2,'source_version',$3,$4,$5,$6,$6) ON CONFLICT DO NOTHING`,
      [id,v.source_id,v.external_id,v.capture_id,{hash:revisionHash,revision:v.revision},observedAt]);
    if(!inserted.changes&&!await tx.get("SELECT FROM connector_sync_state WHERE id=$1 AND content_text=$2 AND metadata_json->>'hash'=$3",[id,v.capture_id,revisionHash]))
      throw new StoreError('Source revision conflict',409);
  }
  for(const h of archive.sourceHeads){
    if(!await tx.get(`SELECT FROM connector_sync_state WHERE kind='source_version' AND item_id=$1 AND revision=$2 AND content_text=$3`,
      [h.source_id,h.external_id,h.capture_id]))throw new StoreError('Source pointer has no revision');
    const capture=inputs.get(h.capture_id)??(await store.evidence([h.capture_id]))[0];
    if(!capture||Date.parse(h.observed_at)!==Date.parse(capture.capturedAt)||Boolean(h.deleted)!==Boolean(capture.provenance?.deleted))
      throw new StoreError('Source pointer metadata mismatch');
    const id=sourceHeadId(h.source_id,h.external_id);
    const prior=await tx.get<{id:string;at:Date}>("SELECT content_text id,updated_at AS at FROM connector_sync_state WHERE id=$1 FOR UPDATE",[id]);
    if(prior?.at.getTime()===Date.parse(h.observed_at)&&prior.id!==h.capture_id)throw new StoreError('Equal observation times contain conflicting source heads',409);
    if(prior&&prior.at.getTime()>=Date.parse(h.observed_at))continue;
    await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,current,created_at,updated_at)
      VALUES($1,$2,'source_head',$3,$4,$5,$6,$6) ON CONFLICT(id) DO UPDATE SET
      content_text=excluded.content_text,current=excluded.current,updated_at=excluded.updated_at`,
      [id,h.source_id,h.external_id,h.capture_id,!h.deleted,h.observed_at]);
    if(prior&&prior.id!==h.capture_id){
      await store.invalidateMemoryEvidence(prior.id);
      await revokeMemoryEvidence(store.db,await removeArtifacts(tx,[],[prior.id]),false);
      if(h.deleted){
        const rows=await tx.all<{id:string}>("SELECT content_text id FROM connector_sync_state WHERE kind='source_version' AND item_id=$1 AND revision=$2",[h.source_id,h.external_id]);
        await store.invalidateConversationAnswers(rows.map(r=>r.id),'retired');
      }
      await writeChanges(tx,[prior.id],'supersede');
    }
    await bumpProjectionRevision(store.db,'ideas-base','library');
  }
}

async function restorePerception(store:Store,tx:PgTransaction,rows:Archive['perceptionResults']){
  for(const row of rows){
    const result=z.object({id:z.string().uuid(),fingerprint:hash,text:z.string().max(100000),inputHash:z.string(),engine:z.string().max(100),
      engineVersion:z.string().max(100),configRevision:z.string().max(128),generatedAt:z.string().datetime(),transcript:z.unknown()}).parse(JSON.parse(row.json));
    if((await store.imageReference(row.capture_id))?.blobHash!==result.inputHash)throw new StoreError('Perception input mismatch');
    const existing=await tx.get("SELECT metadata_json,item_id FROM item_outputs WHERE id=$1 AND kind='perception_result'",[result.id]);
    if(existing){
      if(existing.item_id!==row.capture_id||!isDeepStrictEqual(existing.metadata_json,result))throw new StoreError('Perception version conflict',409);
      continue;
    }
    if(row.current&&!await tx.get("SELECT FROM item_outputs WHERE item_id=$1 AND kind='perception_result' AND revision=$2 AND current",[row.capture_id,row.kind]))
      await store.savePerception(row.capture_id,row.kind,result);
    else await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current)
        VALUES($1,$2,'perception_result',$3,$4,$5,false)`,[result.id,row.capture_id,row.kind,result.fingerprint,result]);
  }
}

async function restoreProducts(store:Store,tx:PgTransaction,archive:Archive,materials:Awaited<ReturnType<typeof restorePortableMaterials>>,
  originals:Map<string,CaptureRecord>){
  // Validation may compare an incoming quote with its own imported body.
  // This private map is scoped to this transaction and grants no subsequent reads.
  const read=async(ids:readonly string[])=>{
    const records=await store.evidence(ids);
    const available=new Set(records.map(record=>record.id));
    for(const id of ids){
      const original=originals.get(id);
      if(original&&!available.has(id))records.push(original);
    }
    return [...records,...(await materials?.evidence([...ids],true)??[])];
  };
  const fingerprints=new Map(archive.memories.map(m=>[m.id,m.fingerprint]));
  for(const {id,release} of archive.memoryOriginalReleases){
    if((await store.existingCaptureIds([id])).length||(await materials?.evidence([id],true))?.length)
      throw new StoreError('Released original archive conflicts with retained original evidence',409);
    for(const [memoryId,fingerprint] of Object.entries(release.memoryFingerprints))
      if(fingerprints.get(memoryId)!==fingerprint)throw new StoreError('Released original archive is missing its published Memory');
    const receipt={evidenceId:id,deleted:true,memoryIds:[],releasedOriginal:{...release,restoredArchive:true}};
    await tx.run(`INSERT INTO memory_provider_evidence_revocations(id,generation,json,state) VALUES($1,1,$2,'acknowledged') ON CONFLICT DO NOTHING`,[id,receipt]);
  }
  await lockEvidence(tx,['memory:ledger']);
  // Validate the same quotes and identity proofs for every version, sharing
  // evidence only within this restore transaction. Bound each SQL payload.
  type Version=Archive['memories'][number];
  const proof=({status:_,staleReason:__,updatedAt:___,...body}:Version)=>body;
  for(let offset=0;offset<archive.memories.length;offset+=256){
    const batch=archive.memories.slice(offset,offset+256);
    const ids=[...new Set(batch.flatMap(m=>m.evidenceIds))];
    const evidence=new Map((await read(ids)).map(record=>[record.id,record]));
    const releases=new Map((await tx.all<{id:string;receipt:ReleasedMemoryOriginal}>(`
      SELECT id,json->'releasedOriginal' receipt FROM memory_provider_evidence_revocations
      WHERE id=ANY($1) AND json ? 'releasedOriginal'`,[ids])).map(r=>[r.id,r.receipt]));
    const known=new Map((await tx.all<{id:string;json:unknown}>(
      'SELECT id,json FROM memories WHERE id=ANY($1) ORDER BY id FOR UPDATE',[batch.map(m=>m.id)]))
      .map(row=>[row.id,memorySchema.parse(row.json)]));
    const fresh:Version[]=[],links:{owner:string;target:string;created:string}[]=[];
    for(const m of batch){
      const deps=new Set(m.evidenceIds);
      for(const id of m.evidenceIds){
        const release=releases.get(id);
        if(!evidence.has(id)&&release?.memoryFingerprints[m.id]!==m.fingerprint)throw new StoreError('Memory archive is missing supporting evidence');
        for(const origin of release?.identity.origins??[])deps.add(origin);
      }
      for(const e of m.evidence){
        const record=evidence.get(e.id);
        if(!m.evidenceIds.includes(e.id)||record&&e.quote!==undefined&&(e.offset===undefined||e.length!==e.quote.length||
          record.ocrText.slice(e.offset,e.offset+e.length)!==e.quote))throw new StoreError('Memory archive evidence quote mismatch');
      }
      const prior=known.get(m.id);
      if(prior){
        if(!isDeepStrictEqual(proof(prior),proof(m)))throw new StoreError('Memory archive conflicts with an existing version',409);
      }else{fresh.push(m);known.set(m.id,m);}
      for(const target of deps)links.push({owner:m.id,target,created:m.createdAt});
    }
    await insertRestoredMemories(store.db,fresh);
    if(links.length)await tx.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,created_at)
      SELECT 'memory',owner,'item',target,'evidence',created FROM jsonb_to_recordset($1) AS link(owner text,target text,created timestamptz)
      ON CONFLICT DO NOTHING`,[JSON.stringify(links)]);
  }
  await restoreMemoryDeletions(store,{read},archive.memoryDeletions);
  for(const {requestHash,...todo} of archive.todos){
    const inserted=await tx.run(`INSERT INTO todos(id,created_at,status,version,request_hash,json) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT DO NOTHING`,[todo.id,todo.createdAt,todo.status,todo.version,requestHash,todo]);
    if(!inserted.changes&&!await tx.get('SELECT FROM todos WHERE id=$1 AND request_hash=$2 AND json=$3::jsonb',[todo.id,requestHash,todo]))
      throw new StoreError('Archived task conflicts with an existing task',409);
  }
}

export async function importArchive(store:Store,raw:unknown,restore:RestoreCapture){
  const archive=transferSchema.parse(raw);
  const releases=archive.memoryOriginalReleases;
  if(new Set(releases.map(r=>r.id)).size!==releases.length||releases.some(r=>r.id!==r.release.record.id))
    throw new StoreError('Invalid released original identity');
  const portable=preparePortableMaterials(archive.materials);
  const files=new ArchivedFileStore(store),preparedFiles=files.preparePortable(archive.files);
  const prepared:Prepared[]=[],links=archive.captureFiles;
  for(const entry of archive.captures){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new StoreError('Archive entries must be capture objects');
    const {blobHash,receivedAt,...capture}=entry as Record<string,unknown>;
    const p=await store.prepare(capture);
    if(receivedAt!==undefined)p.receivedAt=new Date(timestamp.parse(receivedAt)).toISOString();
    if(blobHash!==undefined&&blobHash!==(p.verifiedBlob?.hash??null))throw new StoreError('Archive image checksum mismatch');
    const document=p.input.provenance?.document;
    for(const fileId of [document?.fileId,...(document?.attachments??[]).map(a=>a.id)])if(fileId)links.push({captureId:p.input.id,fileId});
    prepared.push(p);
  }
  return store.db.transaction(async tx=>{
    const inputs=new Map(prepared.map(p=>[p.input.id,p.input]));
    await lockEvidence(tx,[...inputs.keys(),...archive.sources.map(source=>'source:'+source.id)]);
    await files.restorePortable(preparedFiles);
    const restored:string[]=[],originals=new Map<string,CaptureRecord>();
    for(const p of prepared){
      const receipt=await restore(tx,p);
      if(receipt.id!==p.input.id)throw new StoreError('Archive capture identity conflict',409);
      if(!receipt.duplicate)restored.push(receipt.id);
      const row=await tx.get<{created_at:Date;index_status:CaptureRecord['indexingStatus']}>(`SELECT created_at,index_status FROM items WHERE id=$1 AND ${retained}`,[receipt.id]);
      if(!row)throw new StoreError('Archive evidence is unavailable',409);
      originals.set(receipt.id,{...p.input,receivedAt:row.created_at.toISOString(),indexingStatus:row.index_status,
        blobHash:p.verifiedBlob?.hash??null,imageMime:p.input.imageMime??null});
    }
    for(const {captureId,fileId} of links){
      if(await tx.get("SELECT FROM file_control_state WHERE kind='capture_file' AND item_id=$1 AND content_text=$2",[captureId,fileId]))continue;
      await files.attach(captureId,[fileId]);
    }
    await tx.run(`UPDATE pipeline_work_queue SET current=false,metadata_json=metadata_json||'{"auto_eligible":0}'
      WHERE kind IN ('image_input','perception_job') AND item_id=ANY($1)`,[restored]);
    await tx.run("UPDATE pipeline_work_queue SET content_text='cancelled' WHERE kind='image_attachment_intent' AND item_id=ANY($1)",[restored]);
    await restorePerception(store,tx,archive.perceptionResults);
    await restoreSources(store,tx,archive,inputs);
    const materials=await restorePortableMaterials(store,portable,archive.sources,new Set(inputs.keys()));
    await restoreProducts(store,tx,archive,materials,originals);
    return {imported:restored.length,duplicates:prepared.length-restored.length};
  },{maxRetries:0}).catch(async error=>{
    if(!store.db.inTransaction)await store.assets.discardUnregistered([
      ...(portable?.assets??[]).map(asset=>asset.hash),
      ...preparedFiles.map(({file})=>file.hash),...prepared.flatMap(item=>item.verifiedBlob?[item.verifiedBlob.hash]:[])
    ]);
    throw error;
  });
}

/** Materialize the metadata in guardedExport's pinned read snapshot. */
export async function archiveBundle(store:Store,maxBytes:number,includeArtifacts:boolean){
      const db=store.db,jsonTables=['devices','memories','insights','conversations','todos'] as const;
      const attachment="kind='archived_file' AND deleted_at IS NULL AND NOT privacy_excluded AND asset_hash IS NOT NULL";
      const sizes=[...jsonTables.map(table=>`SELECT octet_length(json::text) bytes FROM ${table}`),
        `SELECT octet_length(payload_json::text) FROM items WHERE ${retained}`,
        `SELECT octet_length(config_json::text) FROM sources WHERE ${SOURCE_REGISTERED_SQL}`,
        `SELECT octet_length(metadata_json::text) FROM items WHERE ${attachment}`];
      const estimate=await db.get(`SELECT coalesce(sum(bytes),0) n FROM (${sizes.join(' UNION ALL ')}) sizes`);
      if(Number(estimate?.n)>maxBytes)throw new StoreError('Metadata exceeds HTTP export limit; use offline backup',413);
      const captures=(await db.all<{payload_json:CaptureInput;asset_hash:string|null}>(`SELECT payload_json,asset_hash FROM items
        WHERE ${retained} ORDER BY occurred_at,id`)).map(row=>({...row.payload_json,blobHash:row.asset_hash}));
      const versions=await db.all<{capture_id:string;manifest:Record<string,unknown>}>(`SELECT item_id AS capture_id,metadata_json->'manifest' AS manifest
        FROM file_control_state WHERE kind='file_version' ORDER BY item_id`);
      const sources=(await db.all(`SELECT config_json FROM sources WHERE ${SOURCE_REGISTERED_SQL} ORDER BY id`)).map(r=>r.config_json);
      const imported=(await db.all<{metadata_json:ArchivedFile}>(`SELECT metadata_json FROM items WHERE ${attachment} ORDER BY id`)).map(r=>r.metadata_json);
      const attachments=await db.all(`SELECT item_id AS capture_id,content_text AS file_id FROM file_control_state
        WHERE kind='capture_file' AND item_id IN (SELECT id FROM items WHERE ${retained}) ORDER BY item_id,content_text`);
      const derived:Record<string,unknown[]>={};
      for(const table of jsonTables)derived[table]=(await db.all(`SELECT json FROM ${table} ORDER BY id`)).map(row=>row.json);
        const artifacts=includeArtifacts?await db.all(`SELECT id,item_id AS capture_id,revision AS kind,(metadata_json-'reuse')::text AS json
          FROM item_outputs WHERE kind='file_artifact' ORDER BY id`):[];
      return {captures,sources,derived,imported,attachments,versions:versions.map(row=>({captureId:row.capture_id,manifest:row.manifest})),artifacts};
}
