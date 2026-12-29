import type {PgDatabase} from './pg-database.js';
import {lockEvidence} from './pg-evidence.js';
import {
  ownerIdentityReprocessCandidatesSchema,
  parseCallRecordingFilename,
  type OwnerIdentityProfile,
  type OwnerIdentityReprocessCandidates,
} from '@mote/shared';
import {sha256,type EvidenceStore as Store} from './evidence-store.js';
import type {MaterialStore} from './materials.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {updateMemoryRowJson} from './memory-storage-schema.js';
import {retireMemoryProducts} from './memory-evidence-revocation.js';

export const IDENTITY_REPROCESS_ORIGIN_PREFIX='identity-reprocess:';
const REPROCESS_MARKS_SETTINGS_KEY='owner-identity-reprocess-v1';
export const IDENTITY_REPROCESS_CANDIDATES_PER_BATCH=20;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNRESOLVED_SPEAKER_RE=/\bSPEAKER_\d{1,5}\b|未知说话人|未知发言人|unknown speaker/i;
const UNCLEAR_ATTRIBUTION_REASON_RE=/归属|说话人|发言人|身份|未明|未知|无法确认|不确定|speaker|attribution|unclear|unknown|unidentified|ambiguous/i;

type MemoryRow={id:string;created_at:Date;json:string};
type ParsedMemory={
  id:string;
  title?:string;
  statement?:string;
  status?:string;
  supersededBy?:string;
  supersededAt?:string;
  version?:number;
  updatedAt?:string;
  createdAt?:string;
  evidenceIds?:string[];
  admission?:{layer?:string;attribution?:string;reason?:string};
};

type ReprocessMarks={
  fingerprint:string;
  completedKeys:string[];
};

export interface IdentityReprocessCandidate {
  readonly key:string;
  readonly materialId?:string;
  readonly sourceId:string;
  readonly sourceName:string;
  readonly evidenceIds:string[];
  readonly doubtfulMemoryIds:string[];
  readonly reasons:string[];
}

export interface IdentityReprocessScan {
  readonly summary:OwnerIdentityReprocessCandidates;
  readonly candidates:IdentityReprocessCandidate[];
}

function normalizeToken(value:string):string{
  return value.trim().toLocaleLowerCase().replace(/[\s\-_()（）【】[\]·.,，。]+/g,'');
}

function normalizePhone(value:string):string{
  return value.replace(/[\s\-()+]/g,'').trim();
}

async function parseMarks(db:PgDatabase,fingerprint:string):Promise<Set<string>>{
  const row=await db.get('SELECT value FROM runtime_state WHERE key=$1',[REPROCESS_MARKS_SETTINGS_KEY]) as {value:string}|undefined;
  if(!row?.value)return new Set();
  try{
    const parsed=JSON.parse(row.value) as Partial<ReprocessMarks>;
    if(parsed.fingerprint!==fingerprint||!Array.isArray(parsed.completedKeys))return new Set();
    return new Set(parsed.completedKeys.filter((item):item is string=>typeof item==='string'));
  }catch{
    return new Set();
  }
}

/** Persist completed candidate keys for the given identity fingerprint.
 * Stored in `settings` (runtime/profile marker, never inside derived-output tables). */
export async function recordIdentityReprocessCompleted(db:PgDatabase,fingerprint:string,keys:readonly string[]):Promise<void>{
  if(!keys.length)return;
  await db.transaction(async tx=>{
  await lockEvidence(tx,[REPROCESS_MARKS_SETTINGS_KEY]);
  const existing=await parseMarks(db,fingerprint);
  let changed=false;
  for(const key of keys){
    if(key&&!existing.has(key)){
      existing.add(key);
      changed=true;
    }
  }
  if(!changed)return;
  const payload:ReprocessMarks={fingerprint,completedKeys:[...existing].slice(-50000)};
  await db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()',[REPROCESS_MARKS_SETTINGS_KEY,JSON.stringify(payload)]);
  });
}

/** Extract the 64-hex identity fingerprint encoded in a reprocess job's `originKey`. */
export function parseIdentityReprocessFingerprint(originKey:string|undefined):string|undefined{
  if(!originKey||!originKey.startsWith(IDENTITY_REPROCESS_ORIGIN_PREFIX))return undefined;
  const rest=originKey.slice(IDENTITY_REPROCESS_ORIGIN_PREFIX.length);
  const fp=rest.split(':')[0]??'';
  return /^[a-f0-9]{64}$/.test(fp)?fp:undefined;
}

/** Combine the owner identity profile fingerprint with confirmed voiceprint profiles
 * so confirming a voiceprint anchor also advances candidate eligibility. */
export async function effectiveIdentityFingerprint(
  db:PgDatabase,
  profile:OwnerIdentityProfile,
):Promise<{fingerprint:string;hasConfirmedVoiceprint:boolean;latestVoiceprintUpdatedAt:string|undefined;voiceprintCaptures:Map<string,string>}>{
  const voiceprintCaptures=new Map<string,string>();
  const confirmedProfiles:Array<[string,string,string,string]>=[];
  let latestVoiceprintUpdatedAt:string|undefined;
  {
    const rows=await db.all('SELECT id,role,name,updated_at FROM voiceprint_profiles WHERE confirmed ORDER BY id') as Array<{id:string;role:string;name:string;updated_at:Date}>;
    for(const row of rows){
      const updatedAt=row.updated_at.toISOString();
      confirmedProfiles.push([String(row.id),String(row.role),String(row.name),updatedAt]);
      if(updatedAt&&(!latestVoiceprintUpdatedAt||updatedAt>latestVoiceprintUpdatedAt))latestVoiceprintUpdatedAt=updatedAt;
    }
    if(confirmedProfiles.length){
      const sampleRows=await db.all(`SELECT s.capture_id,p.updated_at
        FROM voiceprint_samples s
        JOIN voiceprint_profiles p ON p.id=s.assigned_profile_id
        WHERE p.confirmed`) as Array<{capture_id:string;updated_at:Date}>;
      for(const row of sampleRows){
        const cid=String(row.capture_id),at=row.updated_at.toISOString();
        const prev=voiceprintCaptures.get(cid);
        if(!prev||at>prev)voiceprintCaptures.set(cid,at);
      }
    }
  }
  const hasConfirmedVoiceprint=confirmedProfiles.length>0;
  const fingerprint=sha256(JSON.stringify(['owner-identity-reprocess@1',profile.fingerprint,confirmedProfiles]));
  return {fingerprint,hasConfirmedVoiceprint,latestVoiceprintUpdatedAt,voiceprintCaptures};
}

function matchesKnownPerson(profile:OwnerIdentityProfile,contactName?:string,phoneNumber?:string):boolean{
  const normName=contactName?normalizeToken(contactName):'';
  const normPhone=phoneNumber?normalizePhone(phoneNumber):'';
  if(!normName&&!normPhone)return false;
  for(const person of profile.knownPeople){
    if(normPhone&&person.phoneNumbers.some(p=>normalizePhone(p)===normPhone))return true;
    if(normName&&(normalizeToken(person.name)===normName||person.aliases.some(a=>normalizeToken(a)===normName)))return true;
  }
  return false;
}

/** Collect keys currently covered by active (non-failed/non-cancelled/non-superseded)
 * identity-reprocess jobs for this fingerprint so double-clicks cannot duplicate work. */
async function activeReprocessEvidenceIds(db:PgDatabase,fingerprint:string):Promise<Set<string>>{
  const covered=new Set<string>();
  const prefix=`${IDENTITY_REPROCESS_ORIGIN_PREFIX}${fingerprint}:%`;
  const rows=await db.all("SELECT json::text FROM memory_jobs WHERE origin_key LIKE $1 AND status IN ('queued','running','waiting_for_model','waiting_for_input','paused','pausing','completed')",[prefix]) as {json:string}[];
  for(const row of rows){
    try{
      const job=JSON.parse(row.json) as {evidenceIds?:string[]};
      for(const id of job.evidenceIds??[])if(typeof id==='string')covered.add(id);
    }catch{/* ignore malformed */}
  }
  return covered;
}

/** Strictly read-only scan identifying already-processed historical items with
 * uncertain attribution that may benefit from reprocessing under the current
 * OwnerIdentity / knownPeople / calibrated voiceprints. Performs ZERO writes. */
export async function scanIdentityReprocessCandidates(
  store:Store,
  profile:OwnerIdentityProfile,
  materials?:Pick<MaterialStore,'get'|'evidenceIds'>,
  isCurrentEvidence:(id:string)=>boolean|Promise<boolean>=async id=>await store.isCurrentEvidence(id),
):Promise<IdentityReprocessScan>{
  const db=store.db;
  const {fingerprint,hasConfirmedVoiceprint,voiceprintCaptures}=await effectiveIdentityFingerprint(db,profile);
  const empty=():IdentityReprocessScan=>({
    summary:ownerIdentityReprocessCandidatesSchema.parse({
      count:0,
      bySource:[],
      estimatedBatches:0,
      identityFingerprint:fingerprint,
      identityConfirmed:profile.confirmed,
    }),
    candidates:[],
  });

  if(!profile.confirmed&&profile.knownPeople.length===0&&!hasConfirmedVoiceprint)return empty();


  const memoryRows=await db.all("SELECT id,created_at,json::text FROM memories WHERE status!='stale' AND superseded_by IS NULL") as MemoryRow[];
  if(!memoryRows.length)return empty();

  const sourceNames=new Map<string,string>();
  {
    for(const row of await db.all("SELECT id,name FROM sources") as {id:string;name:string|null}[]){
      sourceNames.set(String(row.id),row.name?.trim()||String(row.id));
    }
  }

  const completedMarks=await parseMarks(db,fingerprint);
  const inFlightEvidence=await activeReprocessEvidenceIds(db,fingerprint);

  const materialHead=async (id:string)=>await db.get(`SELECT h.item_id AS id,h.content_text AS source_id,
    r.metadata_json#>>'{manifest,title}' AS title,h.revision,NOT h.current AS retired
    FROM material_state h LEFT JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
    WHERE h.id='mh:'||$1 AND h.kind='material_head'`,[id]);
  const materialCaptures=async (id:string,revision:string)=>await db.all(`SELECT target_id AS ref FROM evidence_links
    WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture' AND target_id LIKE 'capture:%'`,[id,revision]);
  const materialText=async (id:string,revision:string)=>await db.all(`SELECT substr(COALESCE(sc.content_text,p.content_text,''),1,16000) AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=b.metadata_json->>'source_chunk_id'
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 LIMIT 20`,[id,revision]);
  const capture=async (id:string)=>await db.get(`SELECT id,payload_json->>'windowTitle' AS title,payload_json->>'ocrText' AS text,
    source_id,payload_json->>'appName' AS app_name FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded`,[id]);
  const chunkText=async (id:string)=>await db.get('SELECT item_id AS capture_id,content_text AS text FROM item_chunks WHERE id=$1',[id]);
  const captureChunks=async (id:string)=>await db.all('SELECT content_text AS text FROM item_chunks WHERE item_id=$1 LIMIT 20',[id]);

  const groups=new Map<string,{
    key:string;
    materialId?:string;
    sourceId:string;
    sourceName:string;
    title:string;
    evidenceIds:Set<string>;
    captureIds:Set<string>;
    memories:ParsedMemory[];
    reasons:Set<string>;
    doubtfulMemoryIds:Set<string>;
  }>();

  const resolveMaterialId=async (evidenceId:string):Promise<string|undefined>=>{
    const row=await db.get("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[evidenceId]) as {material_id?:string}|undefined;
    return row?.material_id?String(row.material_id):undefined;
  };

  for(const row of memoryRows){
    let parsed:ParsedMemory;
    try{parsed=JSON.parse(row.json) as ParsedMemory;}catch{continue;}
    if(!parsed.createdAt)parsed.createdAt=row.created_at.toISOString();
    const evIds=(parsed.evidenceIds??[]).filter((id):id is string=>typeof id==='string'&&id.length>0);
    if(!evIds.length)continue;

    const touchedGroups=new Set<string>();
    for(const evId of evIds){
      const matId=await resolveMaterialId(evId);
      const groupKey=matId?`material:${matId}`:`evidence:${evId}`;
      if(!touchedGroups.has(groupKey)){
        touchedGroups.add(groupKey);
        let group=groups.get(groupKey);
        if(!group){
          let sourceId='local',sourceName='Local',title='';
          const captureIds=new Set<string>();
          if(matId){
            const head=await materialHead(matId) as {id:string;source_id:string;title:string;revision:string;retired:boolean}|undefined;
            if(!head||head.retired)continue;
            sourceId=String(head.source_id||'local');
            sourceName=sourceNames.get(sourceId)??sourceId;
            title=String(head.title??'');
            {
              for(const m of await materialCaptures(matId,head.revision) as {ref:string}[]){
                captureIds.add(String(m.ref).slice('capture:'.length));
              }
            }
          }else{
            let capId:string|undefined;
            {
              const chunk=await chunkText(evId) as {capture_id?:string}|undefined;
              if(chunk?.capture_id)capId=String(chunk.capture_id);
            }
            if(!capId)capId=evId;
            captureIds.add(capId);
            const cap=await capture(capId) as {title?:string;source_id?:string;app_name?:string}|undefined;
            if(!cap)continue;
            sourceId=cap.source_id?String(cap.source_id):'local';
            sourceName=sourceNames.get(sourceId)??cap.app_name?.trim()??sourceId;
            title=String(cap.title??'');
          }
          group={
            key:groupKey,
            ...(matId?{materialId:matId}:{}),
            sourceId,
            sourceName,
            title,
            evidenceIds:new Set(),
            captureIds,
            memories:[],
            reasons:new Set(),
            doubtfulMemoryIds:new Set(),
          };
          groups.set(groupKey,group);
        }
        group.evidenceIds.add(evId);
        group.memories.push(parsed);
      }
    }
  }

  const identityChangedAt=profile.confirmedAt??profile.updatedAt;
  const candidates:IdentityReprocessCandidate[]=[];
  const bySourceMap=new Map<string,{sourceId:string;sourceName:string;count:number}>();

  for(const group of groups.values()){
    if(completedMarks.has(group.key))continue;
    if(group.materialId&&completedMarks.has(group.materialId))continue;

    // Resolve current valid evidence IDs for reprocessing.
    const currentEvidence=new Set<string>();
    if(group.materialId&&materials){
      const mat=await materials.get(group.materialId);
      if(!mat||mat.coverage.state!=='complete')continue;
      for(const id of await materials.evidenceIds(mat.ref))if(UUID_RE.test(id))currentEvidence.add(id);
    }
    if(!currentEvidence.size){
      for(const id of group.evidenceIds){
        if(UUID_RE.test(id)&&await isCurrentEvidence(id))currentEvidence.add(id);
      }
    }
    if(!currentEvidence.size)continue;
    // A second explicit request must not clear a completed sibling's checkpoints.
    const evList=[...currentEvidence].filter(id=>!completedMarks.has(id)&&!inFlightEvidence.has(id)).sort();
    if(!evList.length)continue;

    // Criterion 1 & 2 on existing active memories.
    for(const mem of group.memories){
      const memText=`${mem.title??''}\n${mem.statement??''}`;
      if(UNRESOLVED_SPEAKER_RE.test(memText)){
        group.reasons.add('unresolved_speaker_memory');
        group.doubtfulMemoryIds.add(mem.id);
      }
      if(mem.admission?.layer==='observation'){
        const attr=mem.admission.attribution;
        if(attr==='observed'||attr==='inferred'||attr==='third_party'||UNCLEAR_ATTRIBUTION_REASON_RE.test(mem.admission.reason??'')){
          group.reasons.add('downgraded_observation');
          group.doubtfulMemoryIds.add(mem.id);
        }
      }
    }

    // Criterion 1 on underlying transcript / material text.
    if(!group.reasons.has('unresolved_speaker_memory')){
      let hasSpeakerLabel=false;
      if(group.materialId){
        const head=await materialHead(group.materialId) as {revision:string}|undefined;
        if(head){
          for(const block of await materialText(group.materialId,head.revision) as {text:string}[]){
            if(UNRESOLVED_SPEAKER_RE.test(block.text??'')){hasSpeakerLabel=true;break;}
          }
        }
      }
      if(!hasSpeakerLabel){
        for(const capId of group.captureIds){
          const cap=await capture(capId) as {text?:string}|undefined;
          if(cap?.text&&UNRESOLVED_SPEAKER_RE.test(cap.text)){hasSpeakerLabel=true;break;}
          {
            for(const ch of await captureChunks(capId) as {text?:string}[]){
              if(ch.text&&UNRESOLVED_SPEAKER_RE.test(ch.text)){hasSpeakerLabel=true;break;}
            }
            if(hasSpeakerLabel)break;
          }
        }
      }
      if(hasSpeakerLabel){
        group.reasons.add('unresolved_speaker_transcript');
        for(const mem of group.memories)group.doubtfulMemoryIds.add(mem.id);
      }
    }

    // Criterion 3: call recording matching confirmed OwnerIdentity / knownPeople / calibrated voiceprint,
    // with at least one memory predating that confirmation.
    const oldestMemoryAt=group.memories.reduce((min,m)=>!min||(m.createdAt&&m.createdAt<min)?(m.createdAt??min):min,'');
    const callMeta=group.title?parseCallRecordingFilename(group.title):undefined;
    if(callMeta?.isCallRecording&&oldestMemoryAt){
      const matchesIdentity=profile.confirmed&&profile.rules.callRecordingOwnerAlwaysPresent;
      const matchesContact=matchesKnownPerson(profile,callMeta.contactName,callMeta.phoneNumber);
      let matchedVoiceprintAt:string|undefined;
      for(const capId of group.captureIds){
        const at=voiceprintCaptures.get(capId);
        if(at&&(!matchedVoiceprintAt||at>matchedVoiceprintAt))matchedVoiceprintAt=at;
      }
      const predatesIdentity=(matchesIdentity||matchesContact)&&identityChangedAt&&oldestMemoryAt<identityChangedAt;
      const predatesVoiceprint=Boolean(matchedVoiceprintAt&&oldestMemoryAt<matchedVoiceprintAt);
      if(predatesIdentity||predatesVoiceprint){
        group.reasons.add(predatesVoiceprint?'call_matched_voiceprint':'call_matched_identity');
        for(const mem of group.memories){
          const cutoff=predatesVoiceprint&&matchedVoiceprintAt?matchedVoiceprintAt:identityChangedAt;
          if(!mem.createdAt||mem.createdAt<cutoff)group.doubtfulMemoryIds.add(mem.id);
        }
      }
    }

    if(!group.reasons.size)continue;
    candidates.push({
      key:group.key,
      ...(group.materialId?{materialId:group.materialId}:{}),
      sourceId:group.sourceId,
      sourceName:group.sourceName,
      evidenceIds:evList,
      doubtfulMemoryIds:[...group.doubtfulMemoryIds],
      reasons:[...group.reasons],
    });
    const bucket=bySourceMap.get(group.sourceId)??{sourceId:group.sourceId,sourceName:group.sourceName,count:0};
    bucket.count++;
    bySourceMap.set(group.sourceId,bucket);
  }

  candidates.sort((a,b)=>a.key.localeCompare(b.key));
  const bySource=[...bySourceMap.values()].sort((a,b)=>b.count-a.count||a.sourceName.localeCompare(b.sourceName));
  const count=candidates.length;
  return {
    summary:ownerIdentityReprocessCandidatesSchema.parse({
      count,
      bySource,
      estimatedBatches:count===0?0:Math.ceil(count/IDENTITY_REPROCESS_CANDIDATES_PER_BATCH),
      identityFingerprint:fingerprint,
      identityConfirmed:profile.confirmed,
    }),
    candidates,
  };
}

/** Smoothly supersede prior doubtful memories referencing the same evidence/material
 * when an explicit identity-reprocess batch saves new memories, and record the
 * batch's evidence/material keys as completed for the job's identity fingerprint. */
export async function finalizeIdentityReprocessBatch(
  db:PgDatabase,
  newMemories:readonly {id:string;evidenceIds:readonly string[]}[],
  completedEvidenceIds:readonly string[],
  originKey:string|undefined,
  outstanding:ReadonlySet<string>=new Set(),
):Promise<string[]>{
  const fingerprint=parseIdentityReprocessFingerprint(originKey);
  if(!fingerprint||!completedEvidenceIds.length)return [];

  const completedKeys=new Set<string>();
  const scopeEvidenceIds=new Set<string>(completedEvidenceIds);
  const scopeMaterialIds=new Set<string>();
  const mat=async (evId:string)=>await db.get<{material_id:string}>("SELECT item_id AS material_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[evId]);

  for(const evId of completedEvidenceIds){
    completedKeys.add(evId);
    completedKeys.add(`evidence:${evId}`);
    const matRow=await mat(evId) as {material_id?:string}|undefined;
    if(matRow?.material_id)scopeMaterialIds.add(matRow.material_id);
  }
  if(scopeMaterialIds.size){
    const prior=await parseMarks(db,fingerprint);
    const anchors=await db.all<{id:string;material_id:string;current:boolean}>(
      "SELECT content_text AS id,item_id AS material_id,current FROM material_state WHERE kind='material_evidence' AND item_id=ANY($1::text[])",[[...scopeMaterialIds]]);
    for(const anchor of anchors){
      if(anchor.current&&!scopeEvidenceIds.has(anchor.id)&&(outstanding.has(anchor.id)||!prior.has(anchor.id)))scopeMaterialIds.delete(anchor.material_id);
    }
    for(const mid of scopeMaterialIds){
      completedKeys.add(mid);
      completedKeys.add(`material:${mid}`);
    }
    // Material fallback can reach an older revision only after every current
    // block is done. Current sibling blocks have their own exact replacements.
    for(const anchor of anchors)if(!anchor.current&&scopeMaterialIds.has(anchor.material_id))scopeEvidenceIds.add(anchor.id);
  }

  const supersededIds:string[]=[];
  // A previous publication in this operation may have supplied the replacement
  // for an earlier window of the same original. Never replace those cards.
  const publications=new Map(newMemories.map(memory=>[memory.id,memory.evidenceIds]));
  for(const row of await db.all<{id:string;evidence:string[]}>(`
    SELECT m.id,m.json->'evidenceIds' AS evidence FROM memory_jobs j
    JOIN memory_batches b ON b.job_id=j.id
    CROSS JOIN LATERAL jsonb_array_elements_text(b.json->'memoryIds') saved(id)
    JOIN memories m ON m.id=saved.id
    WHERE j.origin_key=$1 AND jsonb_array_length(b.json->'memoryIds')>0
      AND m.status='published' AND m.superseded_by IS NULL`,[originKey])){
    publications.set(row.id,row.evidence);
  }
  if(publications.size){
    const replacementByEvidence=new Map<string,string>();
    for(const [id,evidence] of publications){
      for(const evId of evidence){
        if(!scopeEvidenceIds.has(evId))continue;
        if(!replacementByEvidence.has(evId))replacementByEvidence.set(evId,id);
        const matRow=await mat(evId) as {material_id?:string}|undefined;
        if(matRow?.material_id&&scopeMaterialIds.has(matRow.material_id)&&!replacementByEvidence.has(`mat:${matRow.material_id}`)){
          replacementByEvidence.set(`mat:${matRow.material_id}`,id);
        }
      }
    }
    const nowIso=new Date().toISOString();
    const candidates=await db.all<MemoryRow>(
      `SELECT m.id,m.created_at,m.json::text FROM memories m
       WHERE m.status!='stale' AND m.superseded_by IS NULL AND EXISTS (
         SELECT 1 FROM evidence_links d WHERE d.owner_id=m.id AND d.owner_type='memory'
         AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.target_id=ANY($1::text[]))
       ORDER BY m.id FOR UPDATE`,[[...scopeEvidenceIds]]);

    const updatedRows:Array<{id:string;tier:string|null}>=[];
    for(const row of candidates){
      if(publications.has(row.id))continue;
      let target:ParsedMemory;
      try{target=JSON.parse(row.json) as ParsedMemory;}catch{continue;}
      // A shared card can be the only remaining preview entry for a gap.
      if(target.evidenceIds?.some(id=>outstanding.has(id)))continue;
      // Find a replacement memory covering the same evidence or material.
      let replacementId:string|undefined;
      for(const evId of target.evidenceIds??[]){
        replacementId=replacementByEvidence.get(evId);
        if(!replacementId){
          const matRow=await mat(evId) as {material_id?:string}|undefined;
          if(matRow?.material_id)replacementId=replacementByEvidence.get(`mat:${matRow.material_id}`);
        }
        if(replacementId)break;
      }
      if(!replacementId)continue;
      target.supersededBy=replacementId;
      target.supersededAt=nowIso;
      target.version=(target.version??1)+1;
      target.updatedAt=nowIso;
      const upd=await updateMemoryRowJson(db,target.id,JSON.stringify(target),row.created_at.toISOString());
      if(upd.changes>0)updatedRows.push({id:target.id,tier:upd.tier});
      supersededIds.push(target.id);
    }
    if(updatedRows.length)await retireMemoryProducts(db,updatedRows.map(row=>row.id));
    if(supersededIds.length){
      await bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    }
  }

  await recordIdentityReprocessCompleted(db,fingerprint,[...completedKeys]);
  return supersededIds;
}
