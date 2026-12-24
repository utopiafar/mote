import type {EvidenceDependencies} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';

export function combineDependencies(values:(EvidenceDependencies|undefined)[]):EvidenceDependencies|undefined {
  if(values.some(value=>!value))return;
  return {version:1,complete:values.every(value=>value!.complete),ids:[...new Set(values.flatMap(value=>value!.ids))]};
}

/** Resolve derived disclosures while their lineage still exists, before deletion can cascade. */
export async function resolveDependencies(store:Store,value:EvidenceDependencies|undefined):Promise<EvidenceDependencies|undefined> {
  if(!value)return;
  if(!value.ids.length)return {...value,ids:[]};
  // Bound each lookup, retaining all ancestors even for cycles across views.
  const parents=`WITH selected(id) AS (SELECT unnest($1::text[]))
    SELECT parent_id id FROM evidence_dependency_edges WHERE child_id IN (SELECT id FROM selected)
    UNION SELECT target_id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id IN (SELECT id FROM selected)
    UNION SELECT owner_id FROM evidence_links WHERE owner_type='file' AND target_type='item' AND role='file_evidence' AND target_id IN (SELECT id FROM selected)
    UNION SELECT item_id FROM item_chunks WHERE id IN (SELECT id FROM selected)
    UNION SELECT target_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id IN (SELECT id FROM selected)
    UNION SELECT e.content_text FROM evidence_links ce JOIN material_state e ON e.kind='material_evidence' AND e.item_id=ce.target_id AND e.revision=substr(ce.role,10)
      WHERE ce.owner_type='ctx_artifact' AND ce.target_type='material' AND ce.role LIKE 'material:%' AND ce.owner_id IN (SELECT id FROM selected)
    ORDER BY id`;
  const seen=new Set(value.ids),pending=[...seen];
  for(let offset=0;offset<pending.length;){
    const page=pending.slice(offset,offset+256);offset+=page.length;
    for(const row of await store.db.all(parents,[page])){
      const id=String(row.id);if(!seen.has(id)){seen.add(id);pending.push(id);}
    }
  }
  return {...value,ids:pending};
}

/** Dialogue retains its full privacy lineage, including disposable derived IDs.
 * Permission checks use the retained original roots instead of requiring an old
 * cache entry to exist. These receipts grant no original reads or citations. */
export async function historyEvidenceDependencies(store:Store,value:EvidenceDependencies|undefined,inherited:readonly {result?:{evidenceDependencies?:EvidenceDependencies};historyEvidenceDependencies?:EvidenceDependencies}[]=[],originals?:EvidenceDependencies):Promise<EvidenceDependencies|undefined> {
  if(!value)return;
  const roots=new Set((await store.db.all<{id:string}>(`SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND id=ANY($1)
    UNION SELECT e.content_text FROM unnest($1::text[]) wanted(id) JOIN material_state e ON e.id='me:'||wanted.id AND e.kind='material_evidence' ORDER BY id`,[value.ids])).map(row=>row.id));
  const known=new Set(roots),selected=new Set(value.ids);
  // Only a positive Host delivery receipt can distinguish a derived Memory
  // claim from original content. Unknown historical results keep raw roots.
  if(originals?.complete===true){
    const strict=new Set((await resolveDependencies(store,originals))?.ids??[]);
    for(const row of await store.db.all('SELECT id FROM memories WHERE id=ANY($1) ORDER BY id',[value.ids])){
      const id=String(row.id),lineage=(await resolveDependencies(store,{version:1,complete:true,ids:[id]}))!.ids;
      for(const member of lineage){known.add(member);if(!strict.has(member))roots.delete(member);}roots.add(id);
    }
  }
  for(const row of await store.db.all(`SELECT id FROM memories WHERE id=ANY($1)
    UNION SELECT id FROM item_chunks WHERE id=ANY($1)
    UNION SELECT id FROM item_outputs WHERE kind IN ('ctx_artifact','file_artifact') AND id=ANY($1)`,[value.ids]))known.add(String(row.id));
  let complete=value.complete;
  for(const turn of inherited){
    const ids=turn.result?.evidenceDependencies?.ids??[],receipt=turn.historyEvidenceDependencies;
    if(!receipt||!ids.some(id=>selected.has(id)))continue;
    complete&&=receipt.complete;for(const id of ids)known.add(id);for(const id of receipt.ids)roots.add(id);
  }
  return {version:1,complete:complete&&value.ids.every(id=>known.has(id))&&(!value.ids.length||roots.size>0),ids:[...roots]};
}
