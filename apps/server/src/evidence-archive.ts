import {allocateSequence} from './pg-database.js';
import {PgParams,removeArtifacts,substringPattern} from './pg-evidence.js';
import {visibleCaptureSql} from './file-access.js';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {CaptureRecord} from '@mote/shared';
import type {EvidenceStore as Store,Range} from './evidence-store.js';
import {syncContextArtifactEdges} from './evidence-links.js';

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
  constructor(readonly store:Store){}
  /** Missing links, stale parent revisions and withdrawn input grants all fail closed.
   * A device observation without an explicit source remains valid in an unscoped read. */
  private readable(sources='NULL'){
    return `(WITH RECURSIVE lineage(id) AS (
      SELECT a.id UNION SELECT e.target_id FROM lineage l JOIN evidence_links e ON e.owner_id=l.id
        AND e.owner_type='ctx_artifact' AND e.target_type='ctx_artifact'
    ), origins AS (
      -- Join the exact origin first. Evaluating the full visibility graph in
      -- the join condition can scan all visible items for every artifact.
      SELECT (i.id IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded
          AND i.canonical_item_id IS NULL AND ${visibleCaptureSql(this.store.db)}) IS TRUE AS valid,
        i.source_id FROM lineage l
        JOIN evidence_links e ON e.owner_id=l.id AND e.owner_type='ctx_artifact' AND e.target_type='item'
        LEFT JOIN items i ON i.id=e.target_id
      UNION ALL SELECT m.id IS NOT NULL,m.content_text FROM lineage l
        JOIN evidence_links e ON e.owner_id=l.id AND e.owner_type='ctx_artifact' AND e.target_type='material'
        LEFT JOIN material_state m ON m.id='mh:'||e.target_id AND m.current AND e.role='material:'||m.revision
          AND NOT EXISTS(SELECT FROM sources s WHERE s.id=m.content_text AND (NOT s.enabled OR s.excluded))
    ) SELECT count(*)>0 AND bool_and(valid AND (${sources}::text[] IS NULL OR coalesce(source_id,'')=ANY(${sources}::text[])))
      AND NOT EXISTS(SELECT FROM lineage l LEFT JOIN item_outputs o ON o.id=l.id AND o.kind='ctx_artifact' AND o.current
        WHERE o.id IS NULL OR EXISTS(SELECT FROM jsonb_array_elements(o.metadata_json->'parents') p
          WHERE NOT EXISTS(SELECT FROM item_outputs parent WHERE parent.id=p->>'id' AND parent.revision=p->>'revision'
            AND parent.kind='ctx_artifact' AND parent.current))) FROM origins)`;
  }
  async revision(id:string){
    return (await this.store.db.get<{revision:string}>(`SELECT revision FROM item_outputs a WHERE a.id=$1
      AND a.kind='ctx_artifact' AND ${this.readable()}`,[id]))?.revision;
  }
  async fingerprint(id:string){return (await this.fingerprints([id])).get(id)??null;}
  async fingerprints(ids:readonly string[]){
    const rows=await this.store.db.all<{id:string;fingerprint:string;source:string;results:unknown[]}>(`
      SELECT i.id,i.fingerprint,i.capture_source AS source,coalesce((
        SELECT jsonb_agg(jsonb_build_object('kind',o.revision,'text',o.metadata_json->>'text') ORDER BY o.revision)
        FROM item_outputs o WHERE o.item_id=i.id AND o.kind='perception_result' AND o.current),'[]') AS results
      FROM items i WHERE i.id=ANY($1) AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded
        AND i.canonical_item_id IS NULL AND ${visibleCaptureSql(this.store.db)}`,[ids]);
    return new Map(rows.map(r=>[r.id,hash([r.fingerprint,...(r.source==='notification'?['notification-fields-v1']:[]),r.results])]));
  }
  async aggregate(limit=32,settledBefore?:number){
    const db=this.store.db;
    const groups=await db.all<{group_key:string;generation:string}>(`SELECT item_id AS group_key,revision AS generation
      FROM pipeline_work_queue WHERE kind='ctx_dirty' AND content_text='' AND ($1::timestamptz IS NULL OR updated_at<=$1)
      ORDER BY updated_at,id LIMIT $2`,[settledBefore===undefined?null:new Date(settledBefore),Math.min(100,Math.max(1,limit))]);
    for(const group of groups)await db.transaction(async tx=>{
      const current=await tx.get(`SELECT id FROM pipeline_work_queue WHERE kind='ctx_dirty' AND item_id=$1
        AND revision=$2 AND content_text='' FOR UPDATE SKIP LOCKED`,[group.group_key,group.generation]);
      if(!current)return;
      const ids=await tx.all<{id:string}>('SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND observation_key=$1 ORDER BY occurred_at,id LIMIT 1001 FOR SHARE',[group.group_key]);
      if(ids.length>1000){
        await tx.run("UPDATE pipeline_work_queue SET content_text='group_member_limit' WHERE id=$1",[current.id]);
        return;
      }
      const orderedIds=ids.map(r=>r.id);
      const recordsById=new Map((await this.store.evidence(orderedIds)).map(record=>[record.id,record]));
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
        const retained=new Set<string>();
        const fpMap=parts.length?await this.fingerprints(parts.flatMap(records=>records.map(r=>r.id))):new Map<string,string>();
        for(const records of parts){
          records.sort((a,b)=>a.capturedAt.localeCompare(b.capturedAt)||a.id.localeCompare(b.id));
          const entries=new Map<string,{text:string;ids:string[];firstAt:string;lastAt:string;complete:boolean}>();
          for(const record of records){
            const contentHash=hash(record.ocrText),entry=entries.get(contentHash)??{text:record.ocrText.slice(0,12000),ids:[],firstAt:record.capturedAt,lastAt:record.capturedAt,complete:record.ocrText.length<=12000};
            entry.ids.push(record.id);entry.lastAt=record.capturedAt;entries.set(contentHash,entry);
          }
          if(!records.some(r=>r.ocrText.length))continue;
          const inputs=records.map(r=>({id:r.id,fingerprint:fpMap.get(r.id)!}));
          const text=[...entries.values()].map(e=>e.text).filter(Boolean).join('\n\n').slice(0,12000);
          const metadata={grouping:'fixed_time_and_explicit_identity',semanticGrouping:false,observationCount:records.length,uniqueTexts:entries.size,complete:[...entries.values()].every(e=>e.complete)&&[...entries.values()].reduce((n,e)=>n+e.text.length+2,0)<=12002,entries:[...entries.values()].map(({text,...e})=>({...e,characters:text.length})),originalCharacters:records.reduce((n,r)=>n+r.ocrText.length,0),characters:text.length};
          const revision=hash([inputs,'mote.exact-segment','1',metadata]),id=hash([group.group_key,records[0].id]);retained.add(id);
          if(await this.revision(id)===revision)continue;
          await this.save(id,String(group.group_key),revision,{kind:'segment',text,metadata},inputs,'mote.exact-segment','1',hash({windowMs:300000,maxCharacters:12000,maxMembers:100}),[...entries.values()].map(e=>e.ids[0]));
        }
        const stale=await tx.all<{id:string}>(`SELECT id FROM item_outputs WHERE kind='ctx_artifact' AND item_id=$1
          AND metadata_json->>'kind'='segment' AND id<>ALL($2)`,[group.group_key,[...retained]]);
        if(stale.length)await this.evict(stale.map(r=>r.id));
        await tx.run('DELETE FROM pipeline_work_queue WHERE id=$1 AND revision=$2',[current.id,group.generation]);
    });
    return groups.length;
  }
  // An artifact is part of a frozen conversation even when its source
  // survives. Expire the entire dependent closure before publishing a replacement.
  async evict(ids:readonly string[]){
    return this.store.db.transaction(async tx=>{
      const removed=await removeArtifacts(tx,ids);
      await this.store.invalidateSemanticEvidence(removed);
      return removed;
    });
  }
  async save(id:string,group:string,revision:string,output:ArtifactOutput,inputs:{id:string;fingerprint:string}[],processor:string,version:string,configFingerprint:string,representatives=inputs.map(i=>i.id),parents:{id:string;revision:string}[]=[],materialInputs:ArtifactMaterialInput[]=[]){
    const db=this.store.db;
    return db.transaction(async tx=>{
    const ids=inputs.map(i=>i.id);
    const raw=await tx.all<{occurred_at:Date;deviceId:string;appId:string;source:string}>(`
      SELECT occurred_at,device_id AS "deviceId",app_id AS "appId",capture_source AS source FROM items
      WHERE id=ANY($1) AND fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded ORDER BY id FOR SHARE`,[ids]);
    const records=raw.map(r=>({...r,capturedAt:r.occurred_at.toISOString()}));
    const fp=await this.fingerprints(ids);
    if(inputs.some(i=>!fp.has(i.id)||fp.get(i.id)!==i.fingerprint))throw Error('evidence_changed');
    const upstream=await tx.all<{id:string;revision:string;metadata_json:Artifact}>(`SELECT id,revision,metadata_json FROM item_outputs a
      WHERE kind='ctx_artifact' AND id=ANY($1) AND ${this.readable()} ORDER BY id FOR SHARE OF a`,[parents.map(p=>p.id)]);
    if(parents.some(p=>p.id===id||!upstream.some(r=>p.id===r.id&&p.revision===r.revision)))throw Error('evidence_changed');
    if(materialInputs.length>32)throw new Error('material_input_limit');
    const materialHeads=[];
    for(const ref of materialInputs){
      const match=/^material:(mat_[a-f0-9]{64})@([a-f0-9]{64})$/.exec(ref.ref);
      if(!match||!Number.isSafeInteger(ref.offset)||ref.offset<0||!Number.isSafeInteger(ref.length)||ref.length<1||ref.length>12000)throw Error('evidence_changed');
      const row=await tx.get<{id:string;first_at:string|null;last_at:string|null;created_at:Date}>(`SELECT item_id id,
        metadata_json->>'first_at' first_at,metadata_json->>'last_at' last_at,created_at FROM material_state
        WHERE id='mh:'||$1 AND kind='material_head' AND revision=$2 AND current FOR SHARE`,[match[1],match[2]]);
      if(!row)throw Error('evidence_changed');
      const head={...row,created_at:row.created_at.toISOString()};
      const members=await tx.all<{device_id:string;app_id:string;capture_source:string}>(`SELECT i.device_id,i.app_id,i.capture_source
        FROM evidence_links e LEFT JOIN items i ON e.target_type='capture' AND i.id=regexp_replace(e.target_id,'^capture:','')
          AND i.deleted_at IS NULL AND NOT i.privacy_excluded WHERE e.owner_type='material_rev' AND e.owner_id=$1`,[match[1]+'@'+match[2]]);
      const only=(key:keyof typeof members[number])=>members.every(m=>m[key]===members[0][key])?members[0]?.[key]??'':'';
      materialHeads.push({head,revision:match[2],scope:{deviceId:only('device_id'),appId:only('app_id'),source:only('capture_source')}});
    }
    if(!records.length&&!parents.length&&!materialHeads.length)throw Error('evidence_changed');
    const scopeRecords=[...records,...upstream.map(r=>r.metadata_json).flatMap(a=>a?[{capturedAt:a.firstAt,deviceId:a.deviceId,appId:a.appId,source:a.source},{capturedAt:a.lastAt,deviceId:a.deviceId,appId:a.appId,source:a.source}]:[]),...materialHeads.flatMap(({head,scope})=>[{capturedAt:head.first_at??head.created_at,...scope},{capturedAt:head.last_at??head.created_at,...scope}])],times=scopeRecords.map(r=>r.capturedAt).sort(),contentHash=hash(output.text);
    const artifact:Artifact={id,revision,kind:output.kind,processor,processorVersion:version,configFingerprint,generatedAt:new Date().toISOString(),firstAt:times[0],lastAt:times.at(-1)!,deviceId:scopeRecords.every(r=>r.deviceId===scopeRecords[0].deviceId)?scopeRecords[0].deviceId:'',appId:scopeRecords.every(r=>r.appId===scopeRecords[0].appId)?scopeRecords[0].appId:'',source:scopeRecords.every(r=>r.source===scopeRecords[0].source)?scopeRecords[0].source:'',members:inputs.map(i=>i.id),representatives,contentHash,metadata:output.metadata,parents,...(materialInputs.length?{materialInputs}:{} )};
    // Replaying an immutable result must not evict its descendants or withdraw
    // Memory checkpoints. Validate all current inputs above before reusing it.
    const existingRow=await tx.get<{item_id:string;content_text:string;metadata_json:StoredArtifactPayload}>(
      "SELECT item_id,content_text,metadata_json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact' FOR UPDATE",[id]);
    if(existingRow&&existingRow.item_id===group){
      const parsed=existingRow.metadata_json;
      const existing=stripArtifactInternal(parsed);
      const {generatedAt:priorGeneratedAt,...prior}=existing,{generatedAt:nextGeneratedAt,...next}=artifact;
      const priorInputs=[...(parsed._inputs??[])].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      if(existingRow.content_text===output.text&&isDeepStrictEqual(prior,JSON.parse(JSON.stringify(next)))&&isDeepStrictEqual(priorInputs,[...inputs].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0))){
        return existing;
      }
    }
    const dedupMaterialDeps=[...new Map(materialHeads.map(m=>[m.head.id,{materialId:m.head.id,revision:m.revision}])).values()];
    const stored:StoredArtifactPayload={...artifact,_inputs:inputs,...(dedupMaterialDeps.length?{_materialDeps:dedupMaterialDeps}:{})};
    if(existingRow)await this.evict([id]);
    await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
      VALUES($1,$2,'ctx_artifact',$3,$4,$5,$6,$7)`,[id,group,revision,output.text,stored,artifact.firstAt,artifact.lastAt]);
    await syncContextArtifactEdges(tx,id,inputs,parents,dedupMaterialDeps);
    await tx.run(`INSERT INTO memory_events(seq,id,item_id,kind,revision)
      VALUES($1,$2,$3,'ctx_artifact_event','ready')`,[await allocateSequence(tx,'memory_events'),'art_ev:'+randomUUID(),id]);
    return artifact;
    });
  }
  async get(id:string){
    const row=await this.store.db.get<{metadata_json:StoredArtifactPayload;content_text:string}>(
      `SELECT metadata_json,content_text FROM item_outputs a WHERE id=$1 AND kind='ctx_artifact' AND ${this.readable()}`,[id]);
    return row?{...stripArtifactInternal(row.metadata_json),text:row.content_text}:undefined;
  }
  async page(args:Range&{query?:string;id?:string;maxCharacters?:number;originalTimeScope?:boolean}={}){
    const db=this.store.db,p=new PgParams(),where=["a.kind='ctx_artifact'"],budget=Math.max(1000,Math.min(args.maxCharacters??(args.id?24000:12000),24000));
    const sources=p.bind(args.sourceId?(args.sourceIds&&!args.sourceIds.includes(args.sourceId)?[]:[args.sourceId]):args.sourceIds);
    where.push(this.readable(sources));
    for(const key of ['deviceId','appId','source','id'] as const)if(args[key]){
      const col=key==='id'?'a.id':`a.metadata_json->>'${key}'`;
      where.push(`(${col}=${p.bind(args[key])}${args.originalTimeScope&&key!=='id'?" OR "+col+"=''":''})`);
    }
    if(!args.originalTimeScope){
      if(args.after)where.push('a.created_at>='+p.bind(args.after));
      if(args.before)where.push('a.updated_at<'+p.bind(args.before));
      if(args.collection)where.push("a.metadata_json->>'source'"+(args.collection==='activity'?'=':'<>')+"'activity'");
    }
    if(args.query)for(const word of args.query.trim().split(/\s+/u).slice(0,12))where.push('a.content_text ILIKE '+p.bind(substringPattern(word)));
    const scopeHash=hash({...args,cursor:undefined});
    if(args.cursor){
      const c=z.object({at:z.string(),id:z.string(),scope:z.literal(scopeHash)}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));
      const pos=p.bind(c.at);where.push(`(a.updated_at<${pos} OR (a.updated_at=${pos} AND a.id>${p.bind(c.id)}))`);
    }
    const rows=await db.all<{json:StoredArtifactPayload;preview:string;characters:number}>(`SELECT a.metadata_json AS json,
      left(a.content_text,${p.bind(args.id?12000:400)}) AS preview,length(a.content_text) AS characters FROM item_outputs a
      WHERE ${where.join(' AND ')} ORDER BY a.updated_at DESC,a.id LIMIT ${p.bind(Math.min(args.limit??20,100)+1)}`,p.values);
    const items:(Artifact&{text:string})[]=[];let used=0,truncated=false;
    for(const row of rows){const artifact={...stripArtifactInternal(row.json),text:String(row.preview)};const {text,...metadata}=artifact;const {entries:memberDetails,...rawDetailMetadata}=artifact.metadata;
      // Unified products duplicate exact quotes for independent consumers. Keep
      // source expansion readable under the ordinary response budget instead of
      // returning an empty page when one full product bundle is larger than it.
      const {workRecords,events,memoryCandidates,actionCues,evidenceRanges,memoryCoverage,...productHeader}=rawDetailMetadata;
      const detailMetadata=artifact.kind==='semantic'&&[1,2,3].includes(Number(rawDetailMetadata.productsVersion))?{...productHeader,productCounts:{workRecords:Array.isArray(workRecords)?workRecords.length:0,events:Array.isArray(events)?events.length:0,memoryCandidates:Array.isArray(memoryCandidates)?memoryCandidates.length:0,actionCues:Array.isArray(actionCues)?actionCues.length:0,evidenceRanges:Array.isArray(evidenceRanges)?evidenceRanges.length:0},productBodiesOmitted:true}:rawDetailMetadata;const value={...metadata,metadata:detailMetadata,...(!args.id?{members:artifact.members.slice(0,3),representatives:artifact.representatives.slice(0,3),metadata:{observationCount:artifact.members.length,uniqueTexts:artifact.metadata.uniqueTexts,complete:artifact.metadata.complete,characters:artifact.metadata.characters,detail:artifact.id}}:{}),text:text.slice(0,args.id?12000:400),textRange:{offset:0,total:Number(row.characters),complete:Number(row.characters)<=text.length}};const cost=JSON.stringify(value).length;if(items.length>=Math.min(args.limit??20,100)||used+cost>budget){truncated=true;break;}items.push(value);used+=cost;}
    const last=items.at(-1);
    return {items,nextCursor:truncated&&last?Buffer.from(JSON.stringify({at:last.lastAt,id:last.id,scope:scopeHash})).toString('base64url'):null,truncated,characters:used,budget,coverage:{...(args.sourceIds===undefined?{...await this.pending()}:{}),scope:'processed_segments_only',fallback:'search_context',originalsPreserved:true}};
  }
  private async pending(){
    return (await this.store.db.get<{pendingGroups:number;blockedGroups:number}>(`SELECT count(*) AS "pendingGroups",
      count(*) FILTER(WHERE content_text!='') AS "blockedGroups" FROM pipeline_work_queue WHERE kind='ctx_dirty'`))!;
  }
  async artifactCount(){return (await this.store.db.get<{n:number}>("SELECT count(*) n FROM item_outputs WHERE kind='ctx_artifact'"))!.n;}
  async stats(){
    const row=await this.store.db.get<{observations:number;contents:number;artifacts:number}>(`SELECT
      (SELECT count(*) FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL) observations,
      count(DISTINCT metadata_json->>'contentHash') contents,count(*) artifacts FROM item_outputs WHERE kind='ctx_artifact'`);
    return {...row!,...await this.pending()};
  }
}
