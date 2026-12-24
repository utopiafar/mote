import assert from 'node:assert/strict';
import type {EvidenceStore} from '../../src/evidence-store.js';
import type {ImageMaterialSnapshot} from '../../src/image-materials.js';

/** Independent read of generated producer records for the envelope assertions.
 * Product order selects the latest OCR. Step order determines section order.
 * Updates can change physical row order without changing either contract. */
export async function producerSnapshot(store:EvidenceStore,id:string,originalAvailable:boolean,understandingEnabled:boolean):Promise<ImageMaterialSnapshot>{
  const source=await store.db.get<{metadata_json:ImageMaterialSnapshot['input']}>(
    "SELECT metadata_json FROM pipeline_work_queue WHERE item_id=$1 AND kind='image_input'",[id]);
  assert.ok(source);
  const products=await store.db.all<ImageMaterialSnapshot['products'][number]>(`
    SELECT id,revision AS name,metadata_json->>'kind' AS kind,metadata_json::text AS json
    FROM item_outputs WHERE item_id=$1 AND kind='image_product' AND current
    ORDER BY created_at,id`,[id]);
  const jobs=await store.db.all<{name:string;state:string;error:string|null;kind:string|null}>(`
    SELECT q.revision AS name,q.content_text AS state,q.metadata_json->>'error' AS error,
           substr(j.kind,8) AS kind
    FROM pipeline_work_queue q LEFT JOIN jobs j ON j.operation_id=$2
      AND j.slot=q.revision AND j.active AND j.kind LIKE 'images.%'
    WHERE q.kind='perception_job' AND q.item_id=$1
    ORDER BY q.revision,q.id`,[id,'image:'+id]);
  return {input:source.metadata_json,originalAvailable,understandingEnabled,products,
    jobs:jobs.map(row=>({...row,kind:row.kind??undefined}))};
}

export async function currentOcr(store:EvidenceStore,id:string){
  const row=await store.db.get<{payload:unknown}>(`
    SELECT metadata_json->'payload' AS payload FROM item_outputs
    WHERE item_id=$1 AND kind='image_product' AND metadata_json->>'kind'='ocr' AND current
    ORDER BY created_at DESC,id DESC LIMIT 1`,[id]);
  return row?.payload;
}

export function materialRequestErrors(store:EvidenceStore,jobId:string){
  return store.db.all(`SELECT metadata_json->>'error' AS error FROM pipeline_work_queue
    WHERE kind='material_memory_request' AND metadata_json->>'job_id'=$1`,[jobId]);
}

/** Compare all intake fields before claim and the entire rows after claim. */
export async function imageGrantSnapshot(store:EvidenceStore,id:string){
  const claims=await store.db.all(`SELECT * FROM memory_input_authorizations
    WHERE capture_id=$1 ORDER BY source_id,input_key,scope`,[id]);
  const receipts=claims.map(({job_id,...receipt})=>receipt);
  return {claims,receipts};
}
