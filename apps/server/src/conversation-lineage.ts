import type {EvidenceDependencies} from '@mote/shared';
import type {StatementSync} from 'node:sqlite';
import type {EvidenceStore as Store} from './evidence-store.js';

const lineageStatements=new WeakMap<Store,{schema:StatementSync;parents:Map<string,StatementSync>}>();

export function combineDependencies(values:(EvidenceDependencies|undefined)[]):EvidenceDependencies|undefined {
  if(values.some(value=>!value))return;
  return {version:1,complete:values.every(value=>value!.complete),ids:[...new Set(values.flatMap(value=>value!.ids))]};
}

/** Resolve derived disclosures while their lineage still exists, before deletion can cascade. */
export function resolveDependencies(store:Store,value:EvidenceDependencies|undefined):EvidenceDependencies|undefined {
  if(!value)return;
  if(!value.ids.length)return {...value,ids:[]};
  // The graph is installed by file processing in a full node. The fallback
  // covers lightweight Store/Conversations consumers without that service.
  let statements=lineageStatements.get(store);
  if(!statements){
    statements={schema:store.db.prepare(`SELECT name FROM sqlite_master WHERE name IN
      ('evidence_dependency_edges','material_state','evidence_links') ORDER BY name`),parents:new Map()};
    lineageStatements.set(store,statements);
  }
  // Retain compiled SQL only. Schema availability and every edge are read from
  // the current transaction, including after a plugin installs its tables.
  const tables=statements.schema.all().map(row=>row.name),key=tables.join(',');
  const graph=tables.includes('evidence_dependency_edges'),materialInputs=tables.includes('material_state'),materialEvidence=tables.includes('evidence_links');
  // A recursive join to the compound graph view materializes every edge and
  // parses unrelated file/Memory JSON before looking up even one original.
  // Push each bounded set of selected child IDs into the view so its branches
  // use their existing indexes. Retain every ancestor; the visited set only
  // deduplicates work and terminates cycles, never limits disclosure lineage.
  let parents=statements.parents.get(key);
  if(!parents){
    parents=store.db.prepare(`WITH selected(id) AS (SELECT value FROM json_each(?))
    ${graph?'SELECT parent_id id FROM evidence_dependency_edges WHERE child_id IN (SELECT id FROM selected) UNION ':''}
    SELECT target_id id FROM evidence_links WHERE owner_type='memory' AND target_type IN ('item','capture') AND role='evidence' AND owner_id IN (SELECT id FROM selected)
    UNION SELECT owner_id FROM evidence_links WHERE owner_type='file' AND target_type='item' AND role='file_evidence' AND target_id IN (SELECT id FROM selected)
    UNION SELECT item_id FROM item_chunks WHERE id IN (SELECT id FROM selected)
    ${materialEvidence?"UNION SELECT target_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id IN (SELECT id FROM selected)":''}
    ${materialInputs?"UNION SELECT e.content_text FROM evidence_links ce JOIN material_state e ON e.kind='material_evidence' AND e.item_id=ce.target_id AND e.revision=substr(ce.role,10) WHERE ce.owner_type='ctx_artifact' AND ce.target_type='material' AND ce.role GLOB 'material:*' AND ce.owner_id IN (SELECT id FROM selected)":''}`);
    statements.parents.set(key,parents);
  }
  const seen=new Set(value.ids),pending=[...seen];
  for(let offset=0;offset<pending.length;){
    const page=pending.slice(offset,offset+256);offset+=page.length;
    for(const row of parents.all(JSON.stringify(page))){
      const id=String(row.id);if(!seen.has(id)){seen.add(id);pending.push(id);}
    }
  }
  return {...value,ids:pending};
}

/** Dialogue retains its full privacy lineage, including disposable derived IDs.
 * Permission checks use the retained original roots instead of requiring an old
 * cache entry to exist. These receipts grant no original reads or citations. */
export function historyEvidenceDependencies(store:Store,value:EvidenceDependencies|undefined,inherited:readonly {result?:{evidenceDependencies?:EvidenceDependencies};historyEvidenceDependencies?:EvidenceDependencies}[]=[],originals?:EvidenceDependencies):EvidenceDependencies|undefined {
  if(!value)return;
  const encoded=JSON.stringify(value.ids),exists=(name:string)=>Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const roots=new Set(store.db.prepare(`SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))
    ${exists('material_state')?"UNION SELECT e.content_text FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'":''}`)
    .all(...(exists('material_state')?[encoded,encoded]:[encoded])).map(row=>String(row.id)));
  const known=new Set(roots),selected=new Set(value.ids);
  // Only a positive Host delivery receipt can distinguish a derived Memory
  // claim from original content. Unknown historical results keep raw roots.
  if(originals?.complete===true){
    const strict=new Set(resolveDependencies(store,originals)?.ids??[]);
    for(const row of store.db.prepare('SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?))').all(encoded)){
      const id=String(row.id),lineage=resolveDependencies(store,{version:1,complete:true,ids:[id]})!.ids;
      for(const member of lineage){known.add(member);if(!strict.has(member))roots.delete(member);}roots.add(id);
    }
  }
  for(const table of ['memories','item_chunks'])if(exists(table))for(const row of store.db.prepare(`SELECT id FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`).all(encoded))known.add(String(row.id));
  if(exists('item_outputs'))for(const row of store.db.prepare("SELECT id FROM item_outputs WHERE kind IN ('ctx_artifact','file_artifact') AND id IN (SELECT value FROM json_each(?))").all(encoded))known.add(String(row.id));
  let complete=value.complete;
  for(const turn of inherited){
    const ids=turn.result?.evidenceDependencies?.ids??[],receipt=turn.historyEvidenceDependencies;
    if(!receipt||!ids.some(id=>selected.has(id)))continue;
    complete&&=receipt.complete;for(const id of ids)known.add(id);for(const id of receipt.ids)roots.add(id);
  }
  return {version:1,complete:complete&&value.ids.every(id=>known.has(id))&&(!value.ids.length||roots.size>0),ids:[...roots]};
}
