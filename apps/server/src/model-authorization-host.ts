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
  constructor(readonly control:BackgroundModelAuthorization,private readonly store:Store,private readonly materials:MaterialStore,private readonly files?:FileStore){}
  capture(input:CaptureInput){return this.control.receive(captureModelIdentity(input.id),{sourceId:input.provenance?.sourceId??'device:'+input.deviceId});}
  source(input:{sourceId:string;inputKey:string;captureId?:string},automatic:boolean){const identity=sourceModelIdentity(input.sourceId,input.inputKey);if(input.captureId)this.control.derive(identity,[captureModelIdentity(input.captureId)]);else return this.control.receive(identity,{sourceId:input.sourceId},automatic);}
  conversation(turnId:string){return this.control.receive(conversationModelIdentity(turnId),{sourceId:moteConversationSourceId});}
  /** Resolve original trigger candidates in batched SQL passes without per-ID
   * recursive lineage queries or full material manifest parsing. */
  async evidenceTriggers(ids:readonly string[],seen=new Set<string>()):Promise<string[]>{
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
    if(rawIds.length){
      const captures=await db.all<{id:string;capture_id:string}>(`
        SELECT c.id,c.id capture_id FROM items c WHERE c.id=ANY($1) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
        UNION SELECT fc.id,c.id FROM item_chunks fc JOIN items c ON c.id=fc.item_id
          WHERE fc.id=ANY($1) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL`,[rawIds]);
      for(const row of captures){matched.add(row.id);result.add(captureModelIdentity(row.capture_id));}
      const anchors=await db.all<{id:string;source_id:string;input_key:string|null;capture_id:string|null}>(`
        SELECT e.content_text id,h.content_text source_id,r.content_text input_key,c.id capture_id
        FROM unnest($1::text[]) w(value)
        JOIN material_state e ON e.id='me:'||w.value AND e.kind='material_evidence'
        JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.current
        LEFT JOIN pipeline_work_queue r ON r.kind='material_memory_request' AND r.item_id=e.item_id AND r.metadata_json->>'revision'=e.revision
        LEFT JOIN evidence_links d ON r.id IS NULL AND e.revision<>h.revision AND e.current
          AND (h.metadata_json->>'sequence')::bigint>=coalesce((h.metadata_json->>'min_visible_sequence')::bigint,1)
          AND d.owner_type='material_anchor' AND d.owner_id=e.content_text AND d.target_type='item' AND d.role='evidence'
        LEFT JOIN item_chunks fc ON fc.id=d.target_id
        LEFT JOIN items c ON c.id=coalesce(fc.item_id,d.target_id) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL`,[rawIds]);
      for(const row of anchors){
        matched.add(row.id);
        if(row.input_key!==null)result.add(sourceModelIdentity(row.source_id,row.input_key));
        else if(row.capture_id)result.add(captureModelIdentity(row.capture_id));
      }
      for(const id of rawIds){
        if(matched.has(id))continue;
        const artifact=await this.store.archive.get(id);
        if(artifact){
          for(const root of await this.evidenceTriggers(artifact.members,seen))result.add(root);
          for(const input of artifact.materialInputs??[])for(const root of await this.evidenceTriggers([input.ref],seen))result.add(root);
        }
      }
    }
    if(materialTargets.length){
      const rows=await db.all<{source_id:string;input_key:string}>(`
        SELECT h.content_text source_id,r.content_text input_key FROM jsonb_to_recordset($1::jsonb) AS w(id text,revision text)
          JOIN material_state h ON h.id='mh:'||w.id AND h.kind='material_head' AND h.current
          JOIN pipeline_work_queue r ON r.kind='material_memory_request' AND r.item_id=h.item_id AND r.metadata_json->>'revision'=coalesce(w.revision,h.revision)`,
          [JSON.stringify(materialTargets)]);
      for(const row of rows)result.add(sourceModelIdentity(row.source_id,row.input_key));
    }
    return [...result];
  }
  async queryTriggers(input:QueryInput):Promise<string[]>{
    const candidates=[
      ...(input.evidenceIds??[]),
      ...(input.directImages?.map(image=>image.id)??[]),
      ...(input.processingMaterialInputs?.map(material=>material.materialId)??[]),
    ];
    const roots=await this.evidenceTriggers(candidates);
    const task=input.taskContext as {turns?:{turnId?:string}[];memoryWork?:{catalog?:{sourceId:string;inputKey:string}[]}}|undefined;
    for(const turn of task?.turns??[])if(turn.turnId)roots.push(conversationModelIdentity(turn.turnId));
    for(const member of task?.memoryWork?.catalog??[])roots.push(sourceModelIdentity(member.sourceId,member.inputKey));
    return [...new Set(roots)];
  }
  async automatic<T>(id:string,purpose:AutomaticModelPurpose,candidates:readonly string[]|(()=>readonly string[]|Promise<readonly string[]>),task:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T>{
    if(this.control.currentId)return this.control.run(this.control.currentId,task,signal);
    const roots=this.control.automaticTriggers(id,purpose)??await this.control.freshTriggers(typeof candidates==='function'?await candidates():candidates,purpose);
    await this.control.automatic(id,roots,purpose);
    return this.control.run(id,task,signal);
  }
  async disclosure(ids:readonly string[]):Promise<ModelDisclosure[]>{
    if(!ids.length)return [];
    const rows=await this.store.db.all<{sourceId:string}>(`
      WITH wanted AS (SELECT DISTINCT unnest($1::text[]) id), origins AS (
        SELECT coalesce(c.source_id,'device:'||c.device_id) source_id
          FROM items c JOIN (
            SELECT id FROM wanted UNION SELECT fc.item_id FROM item_chunks fc JOIN wanted w ON w.id=fc.id
          ) t ON t.id=c.id WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
        UNION SELECT h.content_text FROM wanted w
          JOIN material_state e ON e.id='me:'||w.id AND e.kind='material_evidence'
          JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
        UNION SELECT coalesce(r.json #>> '{scope,sourceId}','device:'||(r.json #>> '{scope,deviceId}'))
          FROM conversation_retired_roots r JOIN wanted w ON w.id=r.id
        UNION SELECT coalesce(r.json #>> '{releasedOriginal,record,provenance,sourceId}','device:'||(r.json #>> '{releasedOriginal,record,deviceId}'))
          FROM memory_provider_evidence_revocations r JOIN wanted w ON w.id=r.id
      ) SELECT source_id AS "sourceId" FROM origins WHERE source_id IS NOT NULL ORDER BY source_id`,[ids]);
    return rows;
  }
  assertEvidence(ids:readonly string[]|(()=>readonly string[]|Promise<readonly string[]>)){
    return this.control.assertDisclosure(async()=>this.disclosure(typeof ids==='function'?await ids():ids));
  }
  async manual<T>(id:string,connections:ModelConnection[],task:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal,kind:'manual'|'probe'='manual',identities:readonly string[]=[]){
    this.control.manual(id,kind,identities,connections);return this.control.run(id,task,signal);
  }
}
