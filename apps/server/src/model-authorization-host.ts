import {moteConversationSourceId,type CaptureInput} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import type {ModelSettings} from '@mote/shared/models';
import type {ModelAgentIdentity} from './model-agent.js';
import type {MaterialStore} from './materials.js';
import type {FileStore} from './files.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {BackgroundModelAuthorization,modelConnection,type AutomaticModelPurpose,type ModelConnection,type ModelDisclosure} from './background-model-authorization.js';

export const captureModelIdentity=(id:string)=>'capture:'+id;
export const sourceModelIdentity=(sourceId:string,inputKey:string)=>'source:'+JSON.stringify([sourceId,inputKey]);
export const conversationModelIdentity=(id:string)=>'conversation-turn:'+id;
export const agentModelConnection=(identity:ModelAgentIdentity,settings:ModelSettings)=>modelConnection(`${identity.kind}:${identity.id}:${settings.model}`,settings);

function parseMaterialTarget(id:string):{id:string;revision?:string}|undefined{
  if(id.startsWith('material:')){
    const body=id.slice('material:'.length).split('#')[0];
    const at=body.indexOf('@');
    return at>0?{id:body.slice(0,at),revision:body.slice(at+1)}:{id:body};
  }
  if(id.startsWith('mat_'))return {id};
  return undefined;
}

/** Only the host's typed objects and durable lineage are inspected here.
 * Source text, dates, lane names and arbitrary operation-id prefixes never
 * create a foreground request or original intake permission. */
export class ModelAuthorizationHost {
  private readonly knownTables=new Set<string>();
  constructor(readonly control:BackgroundModelAuthorization,private readonly store:Store,private readonly materials:MaterialStore,private readonly files?:FileStore){}
  private hasTable(name:string):boolean{
    if(this.knownTables.has(name))return true;
    const exists=Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if(exists)this.knownTables.add(name);
    return exists;
  }
  capture(input:CaptureInput){this.control.receive(captureModelIdentity(input.id),{sourceId:input.provenance?.sourceId??'device:'+input.deviceId});}
  source(input:{sourceId:string;inputKey:string;captureId?:string},automatic:boolean){const identity=sourceModelIdentity(input.sourceId,input.inputKey);if(input.captureId)this.control.derive(identity,[captureModelIdentity(input.captureId)]);else this.control.receive(identity,{sourceId:input.sourceId},automatic);}
  conversation(turnId:string){this.control.receive(conversationModelIdentity(turnId),{sourceId:moteConversationSourceId});}
  /** Resolve original trigger candidates in batched SQL passes without per-ID
   * recursive lineage queries or full material manifest parsing. */
  evidenceTriggers(ids:readonly string[],seen=new Set<string>()):string[]{
    const fresh:string[]=[];
    for(const id of ids)if(id&&!seen.has(id)){seen.add(id);fresh.push(id);}
    if(!fresh.length)return [];
    const result=new Set<string>(),matched=new Set<string>(),db=this.store.db;
    const materialTargets:{raw:string;id:string;revision?:string}[]=[],rawIds:string[]=[];
    for(const id of fresh){
      const target=parseMaterialTarget(id);
      if(target)materialTargets.push({raw:id,...target});
      else rawIds.push(id);
    }
    const hasCaptures=this.hasTable('items'),hasChunks=this.hasTable('item_chunks');
    const hasMaterials=this.hasTable('material_state');
    const hasRequests=hasMaterials&&this.hasTable('pipeline_work_queue');
    const hasDeps=hasMaterials&&this.hasTable('evidence_links');
    if(rawIds.length){
      const encoded=JSON.stringify(rawIds);
      if(hasCaptures){
        for(const row of db.prepare('SELECT c.id FROM json_each(?) w JOIN items c ON c.id=w.value AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL').all(encoded) as {id:string}[]){
          matched.add(row.id);result.add(captureModelIdentity(row.id));
        }
      }
      if(hasCaptures&&hasChunks){
        for(const row of db.prepare('SELECT fc.id,c.id AS capture_id FROM json_each(?) w JOIN item_chunks fc ON fc.id=w.value JOIN items c ON c.id=fc.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL').all(encoded) as {id:string;capture_id:string}[]){
          matched.add(row.id);result.add(captureModelIdentity(row.capture_id));
        }
      }
      if(hasMaterials){
        if(hasRequests){
          for(const row of db.prepare(`SELECT e.content_text AS id,h.content_text AS source_id,r.content_text AS input_key
            FROM json_each(?) w CROSS JOIN material_state e ON e.id='me:'||w.value AND e.kind='material_evidence'
            CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.current=1
            CROSS JOIN pipeline_work_queue r ON r.kind='material_memory_request' AND r.item_id=e.item_id AND json_extract(r.metadata_json,'$.revision')=e.revision`).all(encoded) as {id:string;source_id:string;input_key:string}[]){
            matched.add(row.id);result.add(sourceModelIdentity(row.source_id,row.input_key));
          }
        }
        if(hasDeps&&hasCaptures){
          const withoutRequests=hasRequests?"AND NOT EXISTS(SELECT 1 FROM pipeline_work_queue r WHERE r.kind='material_memory_request' AND r.item_id=e.item_id AND json_extract(r.metadata_json,'$.revision')=e.revision)":'';
          const chunkJoin=hasChunks?'LEFT JOIN item_chunks fc ON fc.id=d.target_id':'';
          const captureExpr=hasChunks?'coalesce(fc.item_id,d.target_id)':'d.target_id';
          for(const row of db.prepare(`SELECT e.content_text AS id,c.id AS capture_id
            FROM json_each(?) w CROSS JOIN material_state e ON e.id='me:'||w.value AND e.kind='material_evidence'
            CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.current=1
            CROSS JOIN evidence_links d ON d.owner_type='material_anchor' AND d.owner_id=e.content_text AND d.target_type='item' AND d.role='evidence'
            ${chunkJoin}
            JOIN items c ON c.id=${captureExpr} AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
            WHERE e.revision!=h.revision AND e.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) ${withoutRequests}`).all(encoded) as {id:string;capture_id:string}[]){
            matched.add(row.id);result.add(captureModelIdentity(row.capture_id));
          }
        }
        for(const row of db.prepare("SELECT e.content_text AS id FROM json_each(?) w CROSS JOIN material_state e ON e.id='me:'||w.value AND e.kind='material_evidence' CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE h.current=1").all(encoded) as {id:string}[]){
          matched.add(row.id);
        }
      }
      for(const id of rawIds){
        if(matched.has(id))continue;
        const artifact=this.store.archive.get(id);
        if(artifact){
          for(const root of this.evidenceTriggers(artifact.members,seen))result.add(root);
          for(const input of artifact.materialInputs??[])for(const root of this.evidenceTriggers([input.ref],seen))result.add(root);
        }
      }
    }
    if(materialTargets.length&&hasRequests){
      const stmt=db.prepare(`SELECT h.content_text AS source_id,r.content_text AS input_key FROM material_state h
        JOIN pipeline_work_queue r ON r.kind='material_memory_request' AND r.item_id=h.item_id AND json_extract(r.metadata_json,'$.revision')=coalesce(?,h.revision)
        WHERE h.id='mh:'||? AND h.kind='material_head' AND h.current=1`);
      for(const target of materialTargets){
        for(const row of stmt.all(target.revision??null,target.id) as {source_id:string;input_key:string}[]){
          result.add(sourceModelIdentity(row.source_id,row.input_key));
        }
      }
    }
    return [...result];
  }
  queryTriggers(input:QueryInput):string[]{
    const candidates=[
      ...(input.evidenceIds??[]),
      ...(input.directImages?.map(image=>image.id)??[]),
      ...(input.processingMaterialInputs?.map(material=>material.materialId)??[]),
    ];
    const roots=this.evidenceTriggers(candidates);
    const task=input.taskContext as {turns?:{turnId?:string}[];memoryWork?:{catalog?:{sourceId:string;inputKey:string}[]}}|undefined;
    for(const turn of task?.turns??[])if(turn.turnId)roots.push(conversationModelIdentity(turn.turnId));
    for(const member of task?.memoryWork?.catalog??[])roots.push(sourceModelIdentity(member.sourceId,member.inputKey));
    return [...new Set(roots)];
  }
  async automatic<T>(id:string,purpose:AutomaticModelPurpose,candidates:readonly string[]|(()=>readonly string[]),task:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T>{
    if(this.control.currentId)return this.control.run(this.control.currentId,task,signal);
    const roots=this.control.automaticTriggers(id,purpose)??this.control.freshTriggers(typeof candidates==='function'?candidates():candidates,purpose);
    this.control.automatic(id,roots,purpose);
    return this.control.run(id,task,signal);
  }
  disclosure(ids:readonly string[]):ModelDisclosure[]{
    const uniqueIds=[...new Set(ids)];
    if(!uniqueIds.length)return [];
    const encoded=JSON.stringify(uniqueIds),db=this.store.db,sources=new Set<string>();
    if(this.hasTable('items')){
      for(const row of db.prepare("SELECT DISTINCT coalesce(json_extract(c.payload_json,'$.provenance.sourceId'),'device:'||c.device_id) AS source_id FROM json_each(?) w JOIN items c ON c.id=w.value AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL").all(encoded) as {source_id:string|null}[]){
        if(row.source_id)sources.add(row.source_id);
      }
      if(this.hasTable('item_chunks')){
        for(const row of db.prepare("SELECT DISTINCT coalesce(json_extract(c.payload_json,'$.provenance.sourceId'),'device:'||c.device_id) AS source_id FROM json_each(?) w JOIN item_chunks fc ON fc.id=w.value JOIN items c ON c.id=fc.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL").all(encoded) as {source_id:string|null}[]){
          if(row.source_id)sources.add(row.source_id);
        }
      }
    }
    if(this.hasTable('material_state')){
      for(const row of db.prepare("SELECT DISTINCT h.content_text AS source_id FROM json_each(?) w CROSS JOIN material_state e ON e.id='me:'||w.value AND e.kind='material_evidence' CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'").all(encoded) as {source_id:string|null}[]){
        if(row.source_id)sources.add(row.source_id);
      }
    }
    if(this.hasTable('conversation_retired_roots')){
      for(const row of db.prepare('SELECT json FROM conversation_retired_roots WHERE id IN (SELECT value FROM json_each(?))').all(encoded) as {json:string}[]){
        const root=JSON.parse(row.json) as {scope?:{sourceId?:string;deviceId?:string}};
        if(root.scope)sources.add(root.scope.sourceId??'device:'+root.scope.deviceId);
      }
    }
    if(this.hasTable('memory_provider_evidence_revocations')){
      for(const row of db.prepare('SELECT json FROM memory_provider_evidence_revocations WHERE id IN (SELECT value FROM json_each(?))').all(encoded) as {json:string}[]){
        const released=(JSON.parse(row.json) as {releasedOriginal?:{record?:{provenance?:{sourceId?:string};deviceId?:string}}}).releasedOriginal;
        if(released?.record)sources.add(released.record.provenance?.sourceId??'device:'+released.record.deviceId);
      }
    }
    return [...sources].map(sourceId=>({sourceId}));
  }
  assertEvidence(ids:readonly string[]|(()=>readonly string[])){
    this.control.assertDisclosure(()=>this.disclosure(typeof ids==='function'?ids():ids));
  }
  async manual<T>(id:string,connections:ModelConnection[],task:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal,kind:'manual'|'probe'='manual',identities:readonly string[]=[]){
    this.control.manual(id,kind,identities,connections);return this.control.run(id,task,signal);
  }
}
