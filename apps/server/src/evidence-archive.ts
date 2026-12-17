import {installSchemaPlan} from './schema-installation.js';
import {evidenceMaterialLineageSchemaInstallation} from './asset-evidence-schema.js';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {CaptureRecord} from '@mote/shared';
import type {EvidenceStore as Store,Range} from './evidence-store.js';
import {installUnifiedStorageSchema} from './unified-storage.js';
import {onContextArtifactsDeleted} from './retirement-hooks.js';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const ARTIFACT_OUTPUT_TEXT_MAX_CHARS=12000;
export const artifactOutput=z.object({kind:z.string().min(1).max(80),text:z.string().max(ARTIFACT_OUTPUT_TEXT_MAX_CHARS),metadata:z.record(z.unknown()).default({})}).strict();
export type ArtifactOutput=z.infer<typeof artifactOutput>;
export type ArtifactMaterialInput={ref:string;offset:number;length:number};
export type Artifact={id:string;revision:string;kind:string;processor:string;processorVersion:string;configFingerprint:string;generatedAt:string;firstAt:string;lastAt:string;deviceId:string;appId:string;source:string;members:string[];representatives:string[];contentHash:string;metadata:Record<string,unknown>;parents?:{id:string;revision:string}[];materialInputs?:ArtifactMaterialInput[]};
type StoredArtifactPayload=Artifact&{_inputs?:{id:string;fingerprint:string}[];_materialDeps?:{materialId:string;revision:string}[]};
function stripArtifactInternal(raw:StoredArtifactPayload):Artifact{
  const {_inputs:_,_materialDeps:__,...clean}=raw;
  return clean;
}
export function observationKey(record:{id:string;deviceId:string;capturedAt:string;source:string;appId?:string;windowTitle?:string;provenance?:CaptureRecord['provenance']}){
  // Mechanical boundaries, not an assertion that an app/window is one human task.
  // Only screen/UI samples can coalesce. Authored records keep their own identity.
  return hash([record.deviceId,record.source,record.appId,record.windowTitle,record.provenance?.sourceId,
    record.source==='screen'||record.source==='ui_page'?Math.floor(Date.parse(record.capturedAt)/300000):record.id]);
}
export class EvidenceArchive {
  constructor(readonly store:Store){
    const db=store.db;
    installUnifiedStorageSchema(db);
    db.function('mote_observation_key',{deterministic:true},json=>observationKey(JSON.parse(String(json))));
    db.exec('PRAGMA recursive_triggers=ON');
    const upsertDirty=(keyExpr:string)=>`INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES('ctx_dirty:'||${keyExpr},${keyExpr},'ctx_dirty','1','','{}',1,CAST(CAST(unixepoch('subsec')*1000 AS INTEGER) AS TEXT),CAST(CAST(unixepoch('subsec')*1000 AS INTEGER) AS TEXT))
      ON CONFLICT(id) DO UPDATE SET revision=CAST(CAST(revision AS INTEGER)+1 AS TEXT),content_text='',updated_at=excluded.updated_at;`;
    const own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const captureCols=db.prepare('PRAGMA table_info(captures)').all() as {name:string}[];
      if(!captureCols.some(col=>col.name==='observation_key'))db.exec('ALTER TABLE captures ADD COLUMN observation_key TEXT');
      const existingInsert=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='context_observation_insert'").get() as {sql?:string}|undefined;
      const existingDelete=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='context_observation_delete'").get() as {sql?:string}|undefined;
      const existingDescendants=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='artifact_invalidate_descendants'").get() as {sql?:string}|undefined;
      const existingArtifactFts=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='artifacts_fts_unified_delete'").get() as {sql?:string}|undefined;
      if(existingArtifactFts?.sql&&!existingArtifactFts.sql.includes('items_fts_keys')){
        db.exec('DROP TRIGGER IF EXISTS artifacts_fts_unified_insert; DROP TRIGGER IF EXISTS artifacts_fts_unified_delete;');
      }
      if((existingInsert?.sql&&!existingInsert.sql.includes('observation_key'))||(existingDelete?.sql&&existingDelete.sql.includes('json_each'))||(existingDescendants?.sql&&existingDescendants.sql.includes('json_each'))){
        db.exec(`
          DROP TRIGGER IF EXISTS context_observation_insert;
          DROP TRIGGER IF EXISTS context_observation_delete;
          DROP TRIGGER IF EXISTS context_observation_update;
          DROP TRIGGER IF EXISTS context_evidence_change;
          DROP TRIGGER IF EXISTS artifact_invalidate_descendants;
        `);
      }
      if(!db.prepare("SELECT 1 FROM settings WHERE key='ctx-artifact-edges-v1'").get()){
        if(db.prepare("SELECT 1 FROM item_artifacts WHERE kind='ctx_artifact' LIMIT 1").get()){
          db.exec(`
            INSERT OR IGNORE INTO ctx_artifact_edges(artifact_id,edge_kind,target_id,target_revision)
              SELECT a.id,'input',json_extract(i.value,'$.id'),''
                FROM item_artifacts a,json_each(a.metadata_json,'$._inputs') i
                WHERE a.kind='ctx_artifact' AND json_extract(i.value,'$.id') IS NOT NULL
              UNION ALL
              SELECT a.id,'parent',json_extract(p.value,'$.id'),''
                FROM item_artifacts a,json_each(a.metadata_json,'$.parents') p
                WHERE a.kind='ctx_artifact' AND json_extract(p.value,'$.id') IS NOT NULL
              UNION ALL
              SELECT a.id,'material',json_extract(m.value,'$.materialId'),COALESCE(json_extract(m.value,'$.revision'),'')
                FROM item_artifacts a,json_each(a.metadata_json,'$._materialDeps') m
                WHERE a.kind='ctx_artifact' AND json_extract(m.value,'$.materialId') IS NOT NULL;
          `);
        }
        db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('ctx-artifact-edges-v1','1')").run();
      }
      db.exec(`
        DROP TRIGGER IF EXISTS dirty_created;
        DROP TRIGGER IF EXISTS dirty_changed;
        DROP TRIGGER IF EXISTS artifacts_search_insert;
        DROP TRIGGER IF EXISTS artifacts_search_delete;
        DROP TABLE IF EXISTS artifacts_fts;
        DROP TABLE IF EXISTS memory_artifact_dependencies;
        DROP TABLE IF EXISTS artifact_dependencies;
        DROP TABLE IF EXISTS artifact_material_inputs;
        DROP TABLE IF EXISTS artifact_inputs;
        DROP TABLE IF EXISTS artifact_events;
        DROP TABLE IF EXISTS context_artifacts;
        DROP TABLE IF EXISTS context_dirty;
        DROP TABLE IF EXISTS context_observations;
        DROP TABLE IF EXISTS context_contents;

        CREATE INDEX IF NOT EXISTS captures_observation_key ON captures(observation_key,captured_at,id);

        CREATE TRIGGER IF NOT EXISTS context_observation_insert AFTER INSERT ON captures BEGIN
          UPDATE captures SET observation_key=mote_observation_key(new.json) WHERE id=new.id;
          DELETE FROM item_artifacts WHERE kind='ctx_artifact' AND item_id=mote_observation_key(new.json);
          ${upsertDirty('mote_observation_key(new.json)')}
        END;
        CREATE TRIGGER IF NOT EXISTS context_observation_delete BEFORE DELETE ON captures BEGIN
          ${upsertDirty('COALESCE(old.observation_key,mote_observation_key(old.json))')}
          DELETE FROM item_artifacts WHERE id IN (SELECT artifact_id FROM ctx_artifact_edges WHERE edge_kind='input' AND target_id=old.id) AND +kind='ctx_artifact';
        END;
        CREATE TRIGGER IF NOT EXISTS context_observation_update AFTER UPDATE OF json ON captures WHEN new.json!=old.json BEGIN
          UPDATE captures SET observation_key=mote_observation_key(new.json) WHERE id=new.id;
          DELETE FROM item_artifacts WHERE id IN (SELECT artifact_id FROM ctx_artifact_edges WHERE edge_kind='input' AND target_id=new.id) AND +kind='ctx_artifact';
          ${upsertDirty('COALESCE(old.observation_key,mote_observation_key(old.json))')}
          ${upsertDirty('mote_observation_key(new.json)')}
        END;
        CREATE TRIGGER IF NOT EXISTS context_evidence_change AFTER INSERT ON changes WHEN new.operation='supersede' BEGIN
          DELETE FROM item_artifacts WHERE id IN (SELECT artifact_id FROM ctx_artifact_edges WHERE edge_kind='input' AND target_id=new.id) AND +kind='ctx_artifact';
          INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
            SELECT 'ctx_dirty:'||COALESCE(c.observation_key,mote_observation_key(c.json)),COALESCE(c.observation_key,mote_observation_key(c.json)),'ctx_dirty','1','','{}',1,CAST(CAST(unixepoch('subsec')*1000 AS INTEGER) AS TEXT),CAST(CAST(unixepoch('subsec')*1000 AS INTEGER) AS TEXT)
            FROM captures c WHERE c.id=new.id
            ON CONFLICT(id) DO UPDATE SET revision=CAST(CAST(revision AS INTEGER)+1 AS TEXT),content_text='',updated_at=excluded.updated_at;
        END;
        DROP TRIGGER IF EXISTS artifact_memory_invalidation;
        CREATE TRIGGER artifact_memory_invalidation BEFORE DELETE ON item_artifacts WHEN old.kind='ctx_artifact' BEGIN
          DELETE FROM memory_checkpoints WHERE evidence_id IN (SELECT target_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id IN (SELECT revision FROM item_artifacts WHERE kind='mem_artifact_dep' AND item_id=old.id));
          UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed') WHERE id IN (SELECT revision FROM item_artifacts WHERE kind='mem_artifact_dep' AND item_id=old.id);
          DELETE FROM item_artifacts WHERE kind='mem_artifact_dep' AND item_id=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS artifact_invalidate_descendants BEFORE DELETE ON item_artifacts WHEN old.kind='ctx_artifact' BEGIN
          DELETE FROM item_artifacts WHERE id IN (SELECT artifact_id FROM ctx_artifact_edges WHERE edge_kind='parent' AND target_id=old.id) AND +kind='ctx_artifact';
        END;
        CREATE TRIGGER IF NOT EXISTS artifacts_fts_unified_insert AFTER INSERT ON item_artifacts WHEN new.kind='ctx_artifact' BEGIN
          INSERT INTO items_fts(item_id,kind,title,body) VALUES(new.id,'artifact','',new.content_text);
          INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('artifact',new.id,last_insert_rowid());
        END;
        CREATE TRIGGER IF NOT EXISTS artifacts_fts_unified_delete AFTER DELETE ON item_artifacts WHEN old.kind='ctx_artifact' BEGIN
          DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='artifact' AND item_id=old.id);
          DELETE FROM items_fts_keys WHERE kind='artifact' AND item_id=old.id;
        END;
      `);
      if(db.prepare('SELECT 1 FROM captures WHERE observation_key IS NULL LIMIT 1').get()){
        db.exec('UPDATE captures SET observation_key=mote_observation_key(json) WHERE observation_key IS NULL');
      }
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    store.installContextHistoryInvalidation();
  }
  revision(id:string){return this.store.db.prepare("SELECT revision FROM item_artifacts WHERE id=? AND kind='ctx_artifact'").get(id)?.revision;}
  /** Installed after MaterialStore creates its tables. Revision changes invalidate
   * derived artifacts and their descendants through the existing archive graph. */
  enableMaterialLineage(){installSchemaPlan(this.store.db,[evidenceMaterialLineageSchemaInstallation]);}
  fingerprint(id:string){const row=this.store.db.prepare("SELECT fingerprint,json_extract(json,'$.source') source FROM captures WHERE id=?").get(id);if(!row||!this.store.isCurrentEvidence(id))return null;return hash([row.fingerprint,...(row.source==='notification'?['notification-fields-v1']:[]),this.store.db.prepare("SELECT revision AS kind,json_extract(metadata_json,'$.text') AS text FROM item_artifacts WHERE item_id=? AND kind='perception_result' AND current=1 ORDER BY revision").all(id)]);}
  fingerprints(ids:readonly string[]):Map<string,string>{
    const out=new Map<string,string>(),unique=[...new Set(ids)];
    if(!unique.length)return out;
    const currentSet=this.store.currentEvidenceIds(unique);
    const currentIds=unique.filter(id=>currentSet.has(id));
    if(!currentIds.length)return out;
    const encoded=JSON.stringify(currentIds),db=this.store.db;
    const rows=db.prepare("SELECT id,fingerprint,json_extract(json,'$.source') source FROM captures WHERE id IN (SELECT value FROM json_each(?))").all(encoded) as {id:string;fingerprint:string;source:string|null}[];
    const perceptions=new Map<string,{kind:string;text:unknown}[]>();
    for(const p of db.prepare("SELECT item_id,revision AS kind,json_extract(metadata_json,'$.text') AS text FROM item_artifacts WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='perception_result' AND current=1 ORDER BY item_id,revision").all(encoded) as {item_id:string;kind:string;text:unknown}[]){
      const list=perceptions.get(p.item_id)??[];list.push({kind:p.kind,text:p.text});perceptions.set(p.item_id,list);
    }
    for(const row of rows){
      out.set(row.id,hash([row.fingerprint,...(row.source==='notification'?['notification-fields-v1']:[]),perceptions.get(row.id)??[]]));
    }
    return out;
  }
  /** Incremental, deterministic exact-text reduction. No semantic inference or model calls. */
  aggregate(limit=32,settledBefore?:number){
    const db=this.store.db,groups=db.prepare("SELECT item_id AS group_key,CAST(revision AS INTEGER) AS generation FROM item_artifacts WHERE kind='ctx_dirty' AND content_text='' AND (? IS NULL OR CAST(updated_at AS INTEGER)<=?) LIMIT ?").all(settledBefore??null,settledBefore??null,Math.min(100,Math.max(1,limit))) as {group_key:string;generation:number}[];
    for(const group of groups){
      // A 5-minute bucket may contain a replay burst: page on identity, bound every artifact.
      const ids=db.prepare('SELECT id FROM captures WHERE observation_key=? ORDER BY captured_at,id LIMIT 1001').all(group.group_key);
      if(ids.length>1000){db.prepare("UPDATE item_artifacts SET content_text='group_member_limit' WHERE id=? AND kind='ctx_dirty' AND revision=?").run(`ctx_dirty:${group.group_key}`,String(group.generation));continue;}
      const currentSet=this.store.currentEvidenceIds(ids.map(row=>String(row.id)));
      const orderedIds=ids.map(row=>String(row.id)).filter(id=>currentSet.has(id));
      const recordsById=new Map(this.store.evidence(orderedIds).map(record=>[record.id,record]));
      const parts:CaptureRecord[][]=[];let part:CaptureRecord[]=[],characters=0;const texts=new Set<string>();
      for(const id of orderedIds){
        const record=recordsById.get(id);if(!record)continue;
        // Field pages have a dedicated, original-preserving Material organizer.
        if(record.metadata?.uiPage?.version===3)continue;
        const text=record.ocrText;
        // Large originals remain directly pageable; segments carry a bounded preview and mark it.
        const cost=texts.has(text)?0:Math.min(text.length,12000);
        if(part.length&&(part.length>=100||characters+cost>12000)){parts.push(part);part=[];characters=0;texts.clear();}
        part.push(record);if(!texts.has(text)){characters+=Math.min(text.length,12000);texts.add(text);}
      }
      if(part.length)parts.push(part);
      db.exec('BEGIN IMMEDIATE');
      try{
        // The member snapshot was assembled outside the write transaction. A
        // concurrent intake, correction or deletion must keep this group dirty
        // instead of publishing a stale subset (and waking downstream models).
        const current=db.prepare("SELECT CAST(revision AS INTEGER) AS generation,content_text AS error FROM item_artifacts WHERE id=? AND kind='ctx_dirty'").get(`ctx_dirty:${group.group_key}`) as {generation:number;error:string}|undefined;
        const currentIds=db.prepare('SELECT id FROM captures WHERE observation_key=? ORDER BY captured_at,id LIMIT 1001').all(group.group_key);
        if(!current||current.generation!==group.generation||current.error!==''||
          ids.length!==currentIds.length||ids.some((row,index)=>row.id!==currentIds[index].id)){
          db.exec('ROLLBACK');continue;
        }
        const retained=new Set<string>();
        const fpMap=parts.length?this.fingerprints(parts.flatMap(records=>records.map(r=>r.id))):new Map<string,string>();
        for(const records of parts){
          records.sort((a,b)=>a.capturedAt.localeCompare(b.capturedAt)||a.id.localeCompare(b.id));
          const entries=new Map<string,{text:string;ids:string[];firstAt:string;lastAt:string;complete:boolean}>();
          for(const record of records){
            const contentHash=hash(record.ocrText),entry=entries.get(contentHash)??{text:record.ocrText.slice(0,12000),ids:[],firstAt:record.capturedAt,lastAt:record.capturedAt,complete:record.ocrText.length<=12000};
            entry.ids.push(record.id);entry.lastAt=record.capturedAt;entries.set(contentHash,entry);
          }
          if(!records.some(r=>r.ocrText.length))continue;
          const inputs=records.map(r=>({id:r.id,fingerprint:fpMap.get(r.id)??this.fingerprint(r.id)!}));
          const text=[...entries.values()].map(e=>e.text).filter(Boolean).join('\n\n').slice(0,12000);
          const metadata={grouping:'fixed_time_and_explicit_identity',semanticGrouping:false,observationCount:records.length,uniqueTexts:entries.size,complete:[...entries.values()].every(e=>e.complete)&&[...entries.values()].reduce((n,e)=>n+e.text.length+2,0)<=12002,entries:[...entries.values()].map(({text,...e})=>({...e,characters:text.length})),originalCharacters:records.reduce((n,r)=>n+r.ocrText.length,0),characters:text.length};
          const revision=hash([inputs,'mote.exact-segment','1',metadata]),id=hash([group.group_key,records[0].id]);retained.add(id);
          if(db.prepare("SELECT 1 FROM item_artifacts WHERE id=? AND kind='ctx_artifact' AND revision=?").get(id,revision))continue;
          this.save(id,String(group.group_key),revision,{kind:'segment',text,metadata},inputs,'mote.exact-segment','1',hash({windowMs:300000,maxCharacters:12000,maxMembers:100}),[...entries.values()].map(e=>e.ids[0]));
        }
        const staleArtifacts=db.prepare("SELECT id FROM item_artifacts WHERE kind='ctx_artifact' AND item_id=? AND json_extract(metadata_json,'$.kind')='segment'").all(group.group_key).map(row=>String(row.id)).filter(id=>!retained.has(id));
        if(staleArtifacts.length){
          onContextArtifactsDeleted(db,staleArtifacts);
          for(const id of staleArtifacts)db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='ctx_artifact'").run(id);
        }
        db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='ctx_dirty' AND revision=?").run(`ctx_dirty:${group.group_key}`,String(group.generation));
        db.exec('COMMIT');
      }catch(error){if(db.isTransaction){db.exec('ROLLBACK');}throw error;}
    }
    return groups.length;
  }
  save(id:string,group:string,revision:string,output:ArtifactOutput,inputs:{id:string;fingerprint:string}[],processor:string,version:string,configFingerprint:string,representatives=inputs.map(i=>i.id),parents:{id:string;revision:string}[]=[],materialInputs:ArtifactMaterialInput[]=[]){
    const db=this.store.db,records=inputs.map(i=>db.prepare("SELECT captured_at AS capturedAt,device_id AS deviceId,json_extract(json,'$.appId') AS appId,json_extract(json,'$.source') AS source FROM captures WHERE id=?").get(i.id)).filter(Boolean) as {capturedAt:string;deviceId:string;appId:string;source:string}[],upstream=parents.map(ref=>this.get(ref.id));
    if(materialInputs.length>32)throw new Error('material_input_limit');
    const materialHeads=materialInputs.map(ref=>{const match=/^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})$/.exec(ref.ref);if(!match||!Number.isSafeInteger(ref.offset)||ref.offset<0||!Number.isSafeInteger(ref.length)||ref.length<1||ref.length>12000)throw new Error('evidence_changed');
      const head=db.prepare('SELECT id,first_at,last_at,created_at FROM material_heads WHERE id=? AND revision=? AND retired=0').get(match[1],match[2]) as {id:string;first_at:string|null;last_at:string|null;created_at:string}|undefined;
      if(!head)throw new Error('evidence_changed');
      // Query indexes describe original captures, not the connector's logical
      // source ID. A material with unverifiable members remains unscoped here
      // and is rejected by EvidenceReader before model disclosure.
      const summary=db.prepare(`SELECT COUNT(*) AS members,
        SUM(CASE WHEN m.kind='capture' AND c.id IS NOT NULL THEN 1 ELSE 0 END) AS captures,
        MIN(c.device_id) AS min_device,MAX(c.device_id) AS max_device,
        MIN(COALESCE(json_extract(c.json,'$.appId'),'')) AS min_app,MAX(COALESCE(json_extract(c.json,'$.appId'),'')) AS max_app,
        MIN(COALESCE(json_extract(c.json,'$.source'),'')) AS min_source,MAX(COALESCE(json_extract(c.json,'$.source'),'')) AS max_source
        FROM material_members m LEFT JOIN captures c ON c.id=CASE WHEN m.kind='capture' AND substr(m.ref,1,8)='capture:' THEN substr(m.ref,9) WHEN m.kind='capture' THEN m.ref END
        WHERE m.material_id=? AND m.revision=?`).get(head.id,match[2]) as {members:number;captures:number|null;min_device:string|null;max_device:string|null;min_app:string|null;max_app:string|null;min_source:string|null;max_source:string|null};
      const verified=summary.members>0&&summary.members===summary.captures;
      const only=(min:string|null,max:string|null)=>verified&&min!==null&&min===max?min:'';
      return {head,revision:match[2],scope:{deviceId:only(summary.min_device,summary.max_device),appId:only(summary.min_app,summary.max_app),source:only(summary.min_source,summary.max_source)}};});
    if((!records.length&&!parents.length&&!materialHeads.length)||parents.some((ref,i)=>upstream[i]?.revision!==ref.revision)||inputs.some(i=>this.fingerprint(i.id)!==i.fingerprint))throw new Error('evidence_changed');
    const scopeRecords=[...records,...upstream.flatMap(a=>a?[{capturedAt:a.firstAt,deviceId:a.deviceId,appId:a.appId,source:a.source},{capturedAt:a.lastAt,deviceId:a.deviceId,appId:a.appId,source:a.source}]:[]),...materialHeads.flatMap(({head,scope})=>[{capturedAt:head.first_at??head.created_at,...scope},{capturedAt:head.last_at??head.created_at,...scope}])],times=scopeRecords.map(r=>r.capturedAt).sort(),contentHash=hash(output.text);
    const artifact:Artifact={id,revision,kind:output.kind,processor,processorVersion:version,configFingerprint,generatedAt:new Date().toISOString(),firstAt:times[0],lastAt:times.at(-1)!,deviceId:scopeRecords.every(r=>r.deviceId===scopeRecords[0].deviceId)?scopeRecords[0].deviceId:'',appId:scopeRecords.every(r=>r.appId===scopeRecords[0].appId)?scopeRecords[0].appId:'',source:scopeRecords.every(r=>r.source===scopeRecords[0].source)?scopeRecords[0].source:'',members:inputs.map(i=>i.id),representatives,contentHash,metadata:output.metadata,parents,...(materialInputs.length?{materialInputs}:{} )};
    // Replaying an immutable result must not evict its descendants or withdraw
    // Memory checkpoints. Validate all current inputs above before reusing it.
    const existingRow=db.prepare("SELECT item_id,content_text,metadata_json FROM item_artifacts WHERE id=? AND kind='ctx_artifact'").get(id) as {item_id:string;content_text:string;metadata_json:string}|undefined;
    if(existingRow&&existingRow.item_id===group){
      const parsed=JSON.parse(existingRow.metadata_json) as StoredArtifactPayload;
      const existing=stripArtifactInternal(parsed);
      const {generatedAt:priorGeneratedAt,...prior}=existing,{generatedAt:nextGeneratedAt,...next}=artifact;
      const priorInputs=[...(parsed._inputs??[])].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      if(existingRow.content_text===output.text&&isDeepStrictEqual(prior,JSON.parse(JSON.stringify(next)))&&isDeepStrictEqual(priorInputs,[...inputs].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0))){
        return existing;
      }
    }
    const dedupMaterialDeps=[...new Map(materialHeads.map(m=>[m.head.id,{materialId:m.head.id,revision:m.revision}])).values()];
    const stored:StoredArtifactPayload={...artifact,_inputs:inputs,...(dedupMaterialDeps.length?{_materialDeps:dedupMaterialDeps}:{})};
    onContextArtifactsDeleted(db,[id]);
    db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='ctx_artifact'").run(id);
    db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'ctx_artifact',?,?,?,1,?,?)")
      .run(id,group,revision,output.text,JSON.stringify(stored),artifact.firstAt,artifact.lastAt);
    const nowIso=new Date().toISOString();
    db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'ctx_artifact_event','ready','','{}',1,?,?)")
      .run(`art_ev:${randomUUID()}`,id,nowIso,nowIso);
    return artifact;
  }
  get(id:string){
    const row=this.store.db.prepare("SELECT content_text,metadata_json FROM item_artifacts WHERE id=? AND kind='ctx_artifact'").get(id) as {content_text:string;metadata_json:string}|undefined;
    return row?{...stripArtifactInternal(JSON.parse(row.metadata_json) as StoredArtifactPayload),text:row.content_text}:undefined;
  }
  page(args:Range&{query?:string;id?:string;maxCharacters?:number;originalTimeScope?:boolean}={}){
    const db=this.store.db,where=["a.kind='ctx_artifact'"],values:(string|number)[]=[],budget=Math.max(1000,Math.min(args.maxCharacters??(args.id?24000:12000),24000));
    if(args.sourceIds!==undefined){
      // Filter complete source lineage before paging: a hidden artifact must
      // contribute neither a preview, cursor position nor a character count.
      const materials=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_heads'").get());
      where.push(`(WITH RECURSIVE lineage(id) AS (
        SELECT a.id UNION SELECT json_extract(p.value,'$.id') FROM item_artifacts parent,json_each(parent.metadata_json,'$.parents') p JOIN lineage l ON parent.id=l.id WHERE parent.kind='ctx_artifact'
      ), origins(source_id) AS (
        SELECT COALESCE(json_extract(c.json,'$.provenance.sourceId'),'') FROM item_artifacts ia,json_each(ia.metadata_json,'$._inputs') i JOIN lineage l ON ia.id=l.id LEFT JOIN captures c ON c.id=json_extract(i.value,'$.id') WHERE ia.kind='ctx_artifact'
        ${materials?"UNION ALL SELECT h.source_id FROM item_artifacts ia,json_each(ia.metadata_json,'$._materialDeps') m JOIN lineage l ON ia.id=l.id LEFT JOIN material_heads h ON h.id=json_extract(m.value,'$.materialId') WHERE ia.kind='ctx_artifact'":''}
      ) SELECT COUNT(*)>0 AND MIN(COALESCE(source_id,'') IN (SELECT value FROM json_each(?))) FROM origins)`);
      values.push(JSON.stringify(args.sourceIds));
    }
    for(const [key,expr] of [['deviceId',"json_extract(a.metadata_json,'$.deviceId')"],['appId',"json_extract(a.metadata_json,'$.appId')"],['source',"json_extract(a.metadata_json,'$.source')"],['id','a.id']] as const)if(args[key]){
      // Missing aggregate scope is only a candidate. EvidenceReader validates
      // every original dependency before returning an original-scoped page.
      where.push(args.originalTimeScope&&key!=='id'?`(${expr}=? OR ${expr}='')`:`${expr}=?`);values.push(args[key]!);}
    // Only fully contained segments are disclosed under a narrowed query scope.
    if(!args.originalTimeScope){if(args.after){where.push('a.created_at>=?');values.push(args.after);}if(args.before){where.push('a.updated_at<?');values.push(args.before);}}
    // Model reads validate every original member after this page. A derived
    // material may be activity-only media even when its source is `media`.
    if(!args.originalTimeScope){if(args.collection==='activity')where.push("json_extract(a.metadata_json,'$.source')='activity'");else if(args.collection==='content')where.push("json_extract(a.metadata_json,'$.source')!='activity'");}
    if(args.query)for(const term of args.query.trim().split(/\s+/u).slice(0,12)){if(Array.from(term).length>=3){where.push("a.id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ? AND kind='artifact')");values.push('\"'+term.replaceAll('\"','\"\"')+'\"');}else{where.push('instr(lower(a.content_text),lower(?))>0');values.push(term);}}
    const scopeHash=hash({...args,cursor:undefined});let cursor:{at:string;id:string;scope:string}|undefined;
    if(args.cursor){cursor=z.object({at:z.string(),id:z.string(),scope:z.literal(scopeHash)}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));where.push('(a.updated_at<? OR (a.updated_at=? AND a.id>?))');values.push(cursor.at,cursor.at,cursor.id);}
    const rows=db.prepare(`SELECT a.id,a.metadata_json AS json,substr(a.content_text,1,?) AS preview,length(a.content_text) AS characters FROM item_artifacts a WHERE ${where.join(' AND ')} ORDER BY a.updated_at DESC,a.id LIMIT ?`).all(args.id?12000:400,...values,Math.min(args.limit??20,100)+1);
    const items:ReturnType<EvidenceArchive['get']>[]=[];let used=0,truncated=false;
    for(const row of rows){const artifact={...stripArtifactInternal(JSON.parse(String(row.json)) as StoredArtifactPayload),text:String(row.preview)};const {text,...metadata}=artifact;const {entries:memberDetails,...rawDetailMetadata}=artifact.metadata;
      // Unified products duplicate exact quotes for independent consumers. Keep
      // source expansion readable under the ordinary response budget instead of
      // returning an empty page when one full product bundle is larger than it.
      const {workRecords,events,memoryCandidates,actionCues,evidenceRanges,memoryCoverage,...productHeader}=rawDetailMetadata;
      const detailMetadata=artifact.kind==='semantic'&&[1,2,3].includes(Number(rawDetailMetadata.productsVersion))?{...productHeader,productCounts:{workRecords:Array.isArray(workRecords)?workRecords.length:0,events:Array.isArray(events)?events.length:0,memoryCandidates:Array.isArray(memoryCandidates)?memoryCandidates.length:0,actionCues:Array.isArray(actionCues)?actionCues.length:0,evidenceRanges:Array.isArray(evidenceRanges)?evidenceRanges.length:0},productBodiesOmitted:true}:rawDetailMetadata;const value={...metadata,metadata:detailMetadata,...(!args.id?{members:artifact.members.slice(0,3),representatives:artifact.representatives.slice(0,3),metadata:{observationCount:artifact.members.length,uniqueTexts:artifact.metadata.uniqueTexts,complete:artifact.metadata.complete,characters:artifact.metadata.characters,detail:artifact.id}}:{}),text:text.slice(0,args.id?12000:400),textRange:{offset:0,total:Number(row.characters),complete:Number(row.characters)<=text.length}};const cost=JSON.stringify(value).length;if(items.length>=Math.min(args.limit??20,100)||used+cost>budget){truncated=true;break;}items.push(value);used+=cost;}
    const last=items.at(-1);
    return {items,nextCursor:truncated&&last?Buffer.from(JSON.stringify({at:last.lastAt,id:last.id,scope:scopeHash})).toString('base64url'):null,truncated,characters:used,budget,coverage:{...(args.sourceIds===undefined?{pendingGroups:Number(db.prepare("SELECT COUNT(*) AS n FROM item_artifacts WHERE kind='ctx_dirty'").get()!.n),blockedGroups:Number(db.prepare("SELECT COUNT(*) AS n FROM item_artifacts WHERE kind='ctx_dirty' AND content_text!=''").get()!.n)}:{}),scope:'processed_segments_only',fallback:'search_context',originalsPreserved:true}};
  }
  artifactCount(){return Number(this.store.db.prepare("SELECT COUNT(*) AS n FROM item_artifacts WHERE kind='ctx_artifact'").get()!.n);}
  stats(){const db=this.store.db;return {observations:Number(db.prepare('SELECT COUNT(*) AS n FROM captures').get()!.n),contents:Number(db.prepare("SELECT COUNT(DISTINCT json_extract(metadata_json,'$.contentHash')) AS n FROM item_artifacts WHERE kind='ctx_artifact'").get()!.n),artifacts:Number(db.prepare("SELECT COUNT(*) AS n FROM item_artifacts WHERE kind='ctx_artifact'").get()!.n),pendingGroups:Number(db.prepare("SELECT COUNT(*) AS n FROM item_artifacts WHERE kind='ctx_dirty'").get()!.n),blockedGroups:Number(db.prepare("SELECT COUNT(*) AS n FROM item_artifacts WHERE kind='ctx_dirty' AND content_text!=''").get()!.n)};}
  collect(){}
}
