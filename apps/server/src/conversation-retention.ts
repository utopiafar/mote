import type {EvidenceStore} from './evidence-store.js';
import type {EvidenceExposureContext} from './evidence-exposure.js';
import type {ConversationTurn} from './conversations.js';
import {imageViewSchema,type QueryResult} from '@mote/shared';
import {releasedMemoryOriginal} from './memory-original-retention.js';

/** Identity and exposure metadata only. No body, description, tool arguments or
 * owner declaration is retained here, and this table is never a retrieval source. */
export type RetiredConversationRoot={version:1;scope:EvidenceExposureContext;sourceRegistered:boolean;materialId?:string;externalId?:string;file?:{sourceId:string;externalId:string}};
/** Retain the turn's tool count and exact evidence identities without keeping
 * free-form queries, declaration text, unexpected payloads or original bodies. */
export function retainedConversationResult(result:QueryResult):QueryResult {
 const ids=new Set(result.evidenceDependencies?.ids??[]),identity=(value:unknown):value is string=>typeof value==='string'&&ids.has(value);
 const argumentsOnly=(value:unknown)=>{
  const out:Record<string,unknown>={};if(!value||typeof value!=='object'||Array.isArray(value))return out;
  const args=value as Record<string,unknown>;
  for(const key of ['id','attachmentId'])if(identity(args[key]))out[key]=args[key];
  if(Array.isArray(args.ids))out.ids=args.ids.filter(identity);
  if(typeof args.ref==='string'&&args.ref.startsWith('capture:')&&identity(args.ref.slice(8)))out.ref=args.ref;
  for(const key of ['offset','length','returnedLength','limit'])if(Number.isSafeInteger(args[key])&&Number(args[key])>=0)out[key]=args[key];
  return out;
 };
 const trace=result.trace.map(step=>{
  const raw=step.imageView,view=raw?imageViewSchema.safeParse((({id:_id,attachmentId:_attachment,delivery:_delivery,...metadata})=>metadata)(raw)):undefined;
  const imageView=raw&&identity(raw.id)&&view?.success?{...view.data,id:raw.id,...(identity(raw.attachmentId)?{attachmentId:raw.attachmentId}:{}),delivery:raw.delivery}:undefined;
  return {tool:step.tool,arguments:argumentsOnly(step.arguments),count:step.count,...(imageView?{imageView}:{})};
 });
 const imageReadReceipts=result.imageReadReceipts?.flatMap(receipt=>{const parsed=imageViewSchema.safeParse(receipt.imageView);return identity(receipt.id)&&parsed.success?[{id:receipt.id,imageView:parsed.data}]:[];});
 return {...result,trace,...(imageReadReceipts?{imageReadReceipts}:{})};
}

async function identity(store:EvidenceStore,id:string):Promise<{root:RetiredConversationRoot;expiresAt:Date|null}|undefined> {
 // Older file revisions can still support saved turns when a newer head
 // exists. Preserve their scoped identity before the archive is released.
 const db=store.db,record=(await store.historicalEvidence([id],true))[0];
 const sourceKind=async(sourceId:string|undefined,fallback:string)=>{
  const source=sourceId?await db.get("SELECT kind FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[sourceId]):undefined;
  return {kind:source?String(source.kind):fallback,registered:Boolean(source)};
 };
 const formal=await db.get(`SELECT h.item_id AS id,h.content_text AS source_id,h.metadata_json->>'external_id' AS external_id,
    h.metadata_json->>'device_id' AS device_id,h.metadata_json->>'kind' AS kind,(r.metadata_json->'manifest')::text AS manifest
    FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
    WHERE h.kind='material_head' AND h.current AND ((h.content_text=$1 AND h.metadata_json->>'external_id'=$2)
      OR EXISTS(SELECT FROM material_state e WHERE e.id='me:'||$3 AND e.item_id=h.item_id AND e.kind='material_evidence'))
    ORDER BY h.id LIMIT 1`,[record?.provenance?.sourceId,record?.provenance?.externalId,id]);
 const file=await db.get(`SELECT metadata_json->>'source_id' AS source_id,metadata_json->>'external_id' AS external_id
   FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'`,[id]);
 const expiresAt=record&&!file?(await db.get<{context_end:Date}>('SELECT context_end FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL',[id]))?.context_end??null:null;
 if(formal){
  const manifest=JSON.parse(String(formal.manifest)),sourceId=String(formal.source_id),source=await sourceKind(sourceId,formal.kind==='mote.screen-segment'?'screen':formal.kind==='mote.coding-session'?'coding-agent':'material');
  if(!['pending','partial','complete'].includes(manifest.coverage?.state))return;
  return {expiresAt,root:{version:1,sourceRegistered:source.registered,materialId:String(formal.id),externalId:String(formal.external_id),scope:{sourceKind:source.kind,sourceId,...(formal.device_id?{deviceId:String(formal.device_id)}:{}),representation:'material',operation:'expand',phase:manifest.coverage.state},...(file?{file:{sourceId:String(file.source_id),externalId:String(file.external_id)}}:{})}};
 }
 if(!record)return;
 const p=record.provenance,source=await sourceKind(p?.sourceId,record.source==='screen'||record.source==='ui_page'?'screen':p?.document?.coding?'coding-agent':record.source);
 return {expiresAt,root:{version:1,sourceRegistered:source.registered,scope:{sourceKind:source.kind,sourceId:p?.sourceId,deviceId:record.deviceId,representation:'capture',operation:'expand',phase:record.ocr?.status==='pending'?'pending':record.ocr?.status==='failed'?'partial':'complete'},...(p?.externalId?{externalId:p.externalId}:{}),...(file?{file:{sourceId:String(file.source_id),externalId:String(file.external_id)}}:{})}};
}

/** Only ordinary retirement, inside the original mutation transaction, may
 * mint proof. Missing or previously erased originals are never reconstructed. */
export async function retainConversationRoots(store:EvidenceStore,ids:readonly string[]){
 const db=store.db;
 if(!db.inTransaction)throw Error('Conversation retirement requires the original transaction');
 const turns=await db.all<{id:string;conversation_id:string;run_id:string;evidence_id:string}>(`SELECT t.id,t.conversation_id,
   t.json#>>'{result,runId}' run_id,root.id evidence_id FROM conversation_turns t
   CROSS JOIN LATERAL jsonb_array_elements_text(t.json#>'{historyEvidenceDependencies,ids}') root(id)
   WHERE t.json->>'evidenceDeleted' IS DISTINCT FROM 'true' AND t.json->>'status'='completed'
     AND t.json#>>'{historyEvidenceDependencies,complete}'='true' AND root.id=ANY($1)
   ORDER BY t.id FOR UPDATE OF t`,[ids]);
 const pinned=new Set<string>();
 for(const turn of turns){
   if(!turn.run_id)continue;
   const id=turn.evidence_id;
   if(!pinned.has(id)){
     if(!await db.get('SELECT FROM conversation_retired_roots WHERE id=$1',[id])){
       const value=await identity(store,id);
       if(!value)continue;
       await db.run(`INSERT INTO conversation_retired_roots(id,json,expires_at) VALUES($1,$2,$3)
         ON CONFLICT DO NOTHING`,[id,value.root,value.expiresAt]);
     }
     pinned.add(id);
   }
   await db.run(`INSERT INTO conversation_retired_turn_roots(conversation_id,turn_id,evidence_id,result_run_id)
     VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[turn.conversation_id,turn.id,id,turn.run_id]);
 }
}

export async function retiredConversationRoot(store:EvidenceStore,id:string){
 return (await store.db.get<{json:RetiredConversationRoot}>('SELECT json FROM conversation_retired_roots WHERE id=$1',[id]))?.json;
}

/** The result lineage includes the dialogue supplied to the model. Only an
 * exact turn/run receipt for a deletion that predates this query can prove
 * that an overlapping ID came from saved history, never a fresh read. */
export async function retiredDraftHistory(store:EvidenceStore,conversationId:string,turn:ConversationTurn):Promise<Set<string>>{
 const history=turn.historyEvidenceDependencies,result=turn.result;
 if(!history?.complete||!history.ids.length||!result?.draft||turn.evidenceDeleted||turn.evidenceUnavailable||turn.evidenceStale)return new Set();
 const pins=await store.db.all(`SELECT r.evidence_id FROM conversation_retired_turn_roots r
   JOIN conversation_retired_roots root ON root.id=r.evidence_id
   WHERE r.conversation_id=$1 AND r.turn_id=$2 AND r.result_run_id=$3`,[conversationId,turn.id,result.runId]);
 if(!pins.length)return new Set();
 const retired=new Set(pins.map(row=>String(row.evidence_id)));
 const direct=new Set([...(turn.scope.evidenceIds??[]),...(turn.scope.anchorEvidenceIds??[]),...(result.draft.scope.evidenceIds??[]),
   ...(turn.attachments??[]).map(item=>item.id),...result.citations.map(item=>item.id),...(result.imageReadReceipts??[]).map(item=>item.id)]);
 const disclosed=new Set(result.evidenceDependencies?.ids);
 const candidates=history.ids.filter(id=>retired.has(id)&&!direct.has(id));
 const inherited=new Set(candidates.filter(id=>!disclosed.has(id)));
 if(inherited.size===candidates.length||!result.evidenceDependencies?.complete)return inherited;
 const query=await store.db.get(`SELECT json->'evidenceRevision' revision FROM query_runs
   WHERE ($1::text IS NULL OR id=$1) AND json->>'conversationId'=$2 AND json->>'turnId'=$3`,[turn.runId,conversationId,turn.id]);
 if(typeof query?.revision==='number'){
  const deleted=await store.db.all(`SELECT id FROM changes WHERE operation='delete' AND id=ANY($1)
    GROUP BY id HAVING max(seq)<=$2`,[candidates,query.revision]);
  for(const row of deleted)inherited.add(String(row.id));
 }
 return inherited;
}

/** Presentation-only availability of saved citation/scope identities. This does
 * not change the owner's separate immutable-archive routes or grant model reads. */
export async function unavailableHistoryEvidence(store:EvidenceStore,ids:readonly string[]){
 const db=store.db;
 const rows=await db.all<{id:string;capture_id:string;retired:boolean;anchor:boolean}>(`SELECT k.id,coalesce(c.item_id,k.id) capture_id,
   root.id IS NOT NULL AS retired,h.current AS anchor
   FROM unnest($1::text[]) k(id) LEFT JOIN conversation_retired_roots root ON root.id=k.id
   LEFT JOIN item_chunks c ON c.id=k.id
   LEFT JOIN material_state e ON e.id='me:'||k.id AND e.kind='material_evidence'
   LEFT JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'`,[[...new Set(ids)]]);
 const captures=new Map((await store.evidenceMetadata(rows.map(r=>r.capture_id))).map(r=>[r.id,r]));
 return rows.filter(r=>{
   const capture=captures.get(r.capture_id);
   return r.retired||(capture?capture.privacy.excluded||capture.provenance?.deleted:!r.anchor);
 }).map(r=>r.id);
}

/** New answers may inherit proof only from retained turns in the same dialogue. */
export async function inheritRetiredConversationRoots(store:EvidenceStore,conversationId:string,turn:{id:string;result?:{runId:string};historyEvidenceDependencies?:{complete:boolean;ids:string[]}}){
 if(!turn.result||!turn.historyEvidenceDependencies?.complete)return;
 await store.db.run(`INSERT INTO conversation_retired_turn_roots(conversation_id,turn_id,evidence_id,result_run_id)
   SELECT DISTINCT r.conversation_id,$2::text,r.evidence_id,$3::text FROM conversation_retired_turn_roots r
   JOIN conversation_turns t ON t.id=r.turn_id AND t.conversation_id=r.conversation_id
   WHERE r.conversation_id=$1 AND r.evidence_id=ANY($4) AND r.result_run_id=t.json#>>'{result,runId}'
     AND t.json->>'evidenceDeleted' IS DISTINCT FROM 'true' ON CONFLICT DO NOTHING`,
   [conversationId,turn.id,turn.result.runId,turn.historyEvidenceDependencies.ids]);
}

export async function forgetRetiredConversationRoots(store:EvidenceStore,scope:{sourceId?:string;materialId?:string;file?:{sourceId:string;externalId:string}},retainPublishedMemory=false){
 await store.db.transaction(async tx=>{
   const rows=await tx.all<{id:string}>(`SELECT id FROM conversation_retired_roots WHERE json#>>'{scope,sourceId}'=$1
     OR json->>'materialId'=$2 OR (json#>>'{file,sourceId}'=$3 AND json#>>'{file,externalId}'=$4) ORDER BY id FOR UPDATE`,
     [scope.sourceId,scope.materialId,scope.file?.sourceId,scope.file?.externalId]);
   if(!rows.length)return;
   const retained:Record<string,string>|undefined=retainPublishedMemory?{}:undefined;
   if(retained)for(const {id} of rows)Object.assign(retained,(await releasedMemoryOriginal(store,id))?.memoryFingerprints);
   await store.invalidateConversationAnswers(rows.map(r=>r.id),true,retained);
 });
}
