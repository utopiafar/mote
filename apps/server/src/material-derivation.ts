import {z} from 'zod';
import {evidenceDependenciesSchema,sourceContextDeclarationSchema} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {SourceContextStore} from './source-context.js';
import {assertSourceContextDependencies} from './source-context-lineage.js';

/** Host-owned, immutable publication provenance. Independent delivery groups
 * retain their strict original/pixel reads alongside exact Memory bodies.
 * These references restrict reads; they cannot grant a source or native scope. */
export const materialDerivationSchema=z.object({
  version:z.literal(1),
  sourceItem:z.object({captureId:z.string().uuid(),revision:z.string().min(1).max(200)}).strict(),
  groups:z.array(z.object({
    evidenceDependencies:evidenceDependenciesSchema.refine(value=>value.complete,'Derived publication requires complete privacy lineage'),
    originalEvidenceIds:z.array(z.string().uuid()),
    sourceContextDependencies:z.array(sourceContextDeclarationSchema),
    memoryPins:z.array(z.object({id:z.string().uuid(),fingerprint:z.string().min(1),version:z.number().int().nonnegative().optional()}).strict()),
  }).strict()),
}).strict();
export type MaterialDerivation=z.infer<typeof materialDerivationSchema>;

/** Uses the real current read consumer supplied by the Material/Evidence owner.
 * No native session identity, activation, state namespace or persisted grant is
 * consulted when an independently accepted product is read. */
export function materialDerivationAllowed(input:{store:Store;sourceContexts:SourceContextStore;sourceId:string;externalId:string;derivation:MaterialDerivation;evidenceAllowed:(ids:readonly string[])=>boolean}):boolean {
  const {store,sourceContexts,sourceId,externalId,derivation,evidenceAllowed}=input;
  try{
    const source=store.db.prepare("SELECT kind FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId);
    const item=store.db.prepare("SELECT v.content_text AS capture_id,CASE WHEN h.current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state v JOIN connector_sync_state h ON h.kind='source_head' AND h.item_id=v.item_id AND h.revision=v.revision JOIN items c ON c.id=v.content_text AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE v.kind='source_version' AND v.item_id=? AND v.revision=? AND json_extract(v.metadata_json,'$.revision')=? AND v.content_text=?").get(sourceId,externalId,derivation.sourceItem.revision,derivation.sourceItem.captureId);
    if(!source||!item||item.deleted)return false;
    for(const group of derivation.groups){
      assertSourceContextDependencies(sourceContexts,group.sourceContextDependencies);
      for(const pin of group.memoryPins){
        const row=store.db.prepare('SELECT json FROM memories WHERE id=?').get(pin.id);if(!row)return false;const memory=JSON.parse(String(row.json));
        if(memory.status!=='published'||memory.fingerprint!==pin.fingerprint||pin.version!==undefined&&memory.version!==pin.version)return false;
      }
      if(!evidenceAllowed(group.evidenceDependencies.ids)||group.originalEvidenceIds.some(id=>!evidenceAllowed([id])))return false;
    }
    return true;
  }catch{return false;}
}
