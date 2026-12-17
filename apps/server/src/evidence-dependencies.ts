import {installSchemaPlan} from './schema-installation.js';
import {evidenceDependenciesWithoutMaterialsInstallation,evidenceDependenciesWithMaterialsInstallation} from './asset-evidence-schema.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {reconcileSupersededMemoryJobs} from './memory-evidence-revocation.js';
import {onMemoriesUpdated,onMemoryBatchChanged} from './retirement-hooks.js';
import {hasMaterialsSchema} from './unified-storage.js';
export type EvidenceNode={kind:'capture'|'context_artifact'|'file_artifact'|'file_chunk'|'material_evidence'|'memory'|'memory_batch';id:string};
function materialEvidenceInstalled(store:Store){
 return hasMaterialsSchema(store.db);
}
/** A projection over existing lineage, never another authoritative job or artifact store. */
export function installEvidenceDependencies(store:Store){
 installSchemaPlan(store.db,[materialEvidenceInstalled(store)?evidenceDependenciesWithMaterialsInstallation:evidenceDependenciesWithoutMaterialsInstallation]);}
export function evidenceDependents(store:Store,node:EvidenceNode){return store.db.prepare(`WITH RECURSIVE descendants(kind,id) AS (
 SELECT ?,? UNION SELECT e.child_kind,e.child_id FROM evidence_dependency_edges e JOIN descendants d ON e.parent_kind=d.kind AND e.parent_id=d.id
 ) SELECT kind,id FROM descendants WHERE NOT(kind=? AND id=?) ORDER BY kind,id`).all(node.kind,node.id,node.kind,node.id) as EvidenceNode[];}

/** Retiring a derived container must only invalidate the evidence actually replaced. */
export function invalidateRetiredFileEvidence(store:Store,captureId:string){
 const db=store.db,materials=materialEvidenceInstalled(store);
 // File chunks can only lead to Material anchors, Memory, or batch dependencies.
 // SQLite builds an index over the entire union view when it is used in this
 // recursive join. Seek the existing parent indexes from the affected frontier.
 const evidenceParent=materials
  ? "(d.kind='material_evidence' OR (d.kind='file_chunk' AND NOT EXISTS(SELECT 1 FROM material_state WHERE id='me:'||d.id AND kind='material_evidence')))"
  : "d.kind='file_chunk'";
 const ids:Record<'file_chunk'|'material_evidence'|'memory'|'memory_batch',string[]>={file_chunk:[],material_evidence:[],memory:[],memory_batch:[]};
 const retired=db.prepare(`WITH RECURSIVE related_memory(parent_id,id) AS MATERIALIZED (
  SELECT p.value,m.id FROM memories m,json_each(m.json,'$.relatedMemoryIds') p
 ), descendants(kind,id) AS (
  SELECT 'file_chunk',c.id FROM item_chunks c JOIN item_outputs a ON a.id=json_extract(c.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE c.item_id=? AND (
   a.current=0 OR EXISTS(SELECT 1 FROM item_outputs p WHERE p.item_id=a.item_id AND p.kind='file_artifact' AND p.current=1 AND ((p.revision='corrected-dialogue' AND a.revision!='corrected-dialogue') OR (p.revision='refined-dialogue' AND a.revision NOT IN ('corrected-dialogue','refined-dialogue')) OR (p.revision='dialogue' AND a.revision IN ('transcript','text','image-text'))))
  )
  ${materials?`UNION SELECT 'material_evidence',e.owner_id FROM descendants d JOIN evidence_links e ON e.owner_type='material_anchor' AND e.target_type='item' AND e.target_id=d.id AND e.role='evidence' WHERE ${evidenceParent}`:''}
  UNION SELECT 'memory',e.owner_id FROM descendants d JOIN evidence_links e ON e.target_id=d.id WHERE e.owner_type='memory' AND e.target_type IN ('item','capture') AND e.role='evidence' AND ${evidenceParent}
  UNION SELECT 'memory_batch',e.owner_id FROM descendants d JOIN evidence_links e ON e.target_id=d.id WHERE e.owner_type='memory_batch' AND e.target_type IN ('item','capture') AND e.role='evidence' AND ${evidenceParent}
  UNION SELECT 'memory',r.id FROM descendants d CROSS JOIN related_memory r ON r.parent_id=d.id WHERE d.kind='memory'
 ) SELECT kind,id FROM descendants`).all(captureId) as {kind:keyof typeof ids;id:string}[];
 if(!retired.length)return;
 for(const {kind,id} of retired)ids[kind].push(id);
 store.retireMaterialEvidenceRevisions(ids.material_evidence);
 const batches=JSON.stringify(ids.memory_batch);
 const updatedMemories=db.prepare(`UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed','$.updatedAt',?)
  WHERE id IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.status')!='stale'
  RETURNING id,json_extract(json,'$.tier') AS tier`).all(new Date().toISOString(),JSON.stringify(ids.memory)) as Array<{id:string;tier:string|null}>;
 if(updatedMemories.length)onMemoriesUpdated(db,updatedMemories);
 db.prepare(`DELETE FROM memory_checkpoints WHERE evidence_id IN (SELECT value FROM json_each(?))
  OR evidence_id IN (SELECT target_id FROM evidence_links WHERE owner_type='memory_batch' AND target_type IN ('item','capture') AND role='evidence' AND owner_id IN (SELECT value FROM json_each(?)))`).run(JSON.stringify(ids.file_chunk),batches);
 const updatedBatches=db.prepare(`UPDATE memory_batches SET json=json_set(json,'$.status','superseded','$.errorCode','evidence_changed')
  WHERE id IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.status')!='superseded'
  RETURNING id,job_id`).all(batches) as {id:string;job_id:string}[];
 if(updatedBatches.length){for(const row of updatedBatches)onMemoryBatchChanged(db,String(row.id),String(row.job_id),'superseded',false);reconcileSupersededMemoryJobs(db,updatedBatches.map(row=>String(row.id)),'evidence_changed');}
}
