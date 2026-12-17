import type {DatabaseSync} from 'node:sqlite';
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
import {onMemoriesUpdated} from './retirement-hooks.js';

export const IDENTITY_REPROCESS_ORIGIN_PREFIX='identity-reprocess:';
const REPROCESS_MARKS_SETTINGS_KEY='owner-identity-reprocess-v1';
export const IDENTITY_REPROCESS_CANDIDATES_PER_BATCH=20;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNRESOLVED_SPEAKER_RE=/\bSPEAKER_\d{1,5}\b|未知说话人|未知发言人|unknown speaker/i;
const UNCLEAR_ATTRIBUTION_REASON_RE=/归属|说话人|发言人|身份|未明|未知|无法确认|不确定|speaker|attribution|unclear|unknown|unidentified|ambiguous/i;

type MemoryRow={id:string;created_at:string;json:string};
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

function tableExists(db:DatabaseSync,name:string):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function normalizeToken(value:string):string{
  return value.trim().toLocaleLowerCase().replace(/[\s\-_()（）【】[\]·.,，。]+/g,'');
}

function normalizePhone(value:string):string{
  return value.replace(/[\s\-()+]/g,'').trim();
}

function parseMarks(db:DatabaseSync,fingerprint:string):Set<string>{
  if(!tableExists(db,'runtime_state'))return new Set();
  const row=db.prepare('SELECT value FROM runtime_state WHERE key=?').get(REPROCESS_MARKS_SETTINGS_KEY) as {value:string}|undefined;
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
export function recordIdentityReprocessCompleted(db:DatabaseSync,fingerprint:string,keys:readonly string[]):void{
  if(!keys.length||!tableExists(db,'runtime_state'))return;
  const existing=parseMarks(db,fingerprint);
  let changed=false;
  for(const key of keys){
    if(key&&!existing.has(key)){
      existing.add(key);
      changed=true;
    }
  }
  if(!changed)return;
  const payload:ReprocessMarks={fingerprint,completedKeys:[...existing].slice(-50000)};
  db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(REPROCESS_MARKS_SETTINGS_KEY,JSON.stringify(payload));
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
export function effectiveIdentityFingerprint(
  db:DatabaseSync,
  profile:OwnerIdentityProfile,
):{fingerprint:string;hasConfirmedVoiceprint:boolean;latestVoiceprintUpdatedAt:string|undefined;voiceprintCaptures:Map<string,string>}{
  const voiceprintCaptures=new Map<string,string>();
  const confirmedProfiles:Array<[string,string,string,string]>=[];
  let latestVoiceprintUpdatedAt:string|undefined;
  if(tableExists(db,'voiceprint_profiles')){
    const rows=db.prepare(
      'SELECT id,role,name,updated_at FROM voiceprint_profiles WHERE confirmed=1 ORDER BY id',
    ).all() as Array<{id:string;role:string;name:string;updated_at:string}>;
    for(const row of rows){
      const updatedAt=String(row.updated_at??'');
      confirmedProfiles.push([String(row.id),String(row.role),String(row.name),updatedAt]);
      if(updatedAt&&(!latestVoiceprintUpdatedAt||updatedAt>latestVoiceprintUpdatedAt))latestVoiceprintUpdatedAt=updatedAt;
    }
    if(confirmedProfiles.length&&tableExists(db,'voiceprint_samples')){
      const sampleRows=db.prepare(`SELECT s.capture_id,p.updated_at
        FROM voiceprint_samples s
        JOIN voiceprint_profiles p ON p.id=s.assigned_profile_id
        WHERE p.confirmed=1`).all() as Array<{capture_id:string;updated_at:string}>;
      for(const row of sampleRows){
        const cid=String(row.capture_id),at=String(row.updated_at??'');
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
function activeReprocessEvidenceIds(db:DatabaseSync,fingerprint:string):Set<string>{
  const covered=new Set<string>();
  if(!tableExists(db,'memory_jobs'))return covered;
  const prefix=`${IDENTITY_REPROCESS_ORIGIN_PREFIX}${fingerprint}:%`;
  const rows=db.prepare(
    "SELECT json FROM memory_jobs WHERE json_extract(json,'$.originKey') LIKE ? AND json_extract(json,'$.status') IN ('queued','running','waiting_for_model','waiting_for_input','paused','pausing','completed')",
  ).all(prefix) as {json:string}[];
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
export function scanIdentityReprocessCandidates(
  store:Store,
  profile:OwnerIdentityProfile,
  materials?:Pick<MaterialStore,'get'|'evidenceIds'>,
  isCurrentEvidence:(id:string)=>boolean=id=>store.isCurrentEvidence(id),
):IdentityReprocessScan{
  const db=store.db;
  const {fingerprint,hasConfirmedVoiceprint,voiceprintCaptures}=effectiveIdentityFingerprint(db,profile);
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
  if(!tableExists(db,'memories'))return empty();

  const memoryRows=db.prepare(
    "SELECT id,created_at,json FROM memories WHERE json_extract(json,'$.status')!='stale' AND json_extract(json,'$.supersededBy') IS NULL",
  ).all() as MemoryRow[];
  if(!memoryRows.length)return empty();

  const hasMaterialEvidence=tableExists(db,'material_state');
  const hasMaterialHeads=hasMaterialEvidence;
  const hasMaterialMembers=tableExists(db,'evidence_links');
  const hasCaptures=tableExists(db,'items');
  const hasFileChunks=tableExists(db,'item_chunks');
  const hasMaterialBlockPayloads=hasMaterialEvidence&&hasFileChunks;
  const hasSources=tableExists(db,'sources');

  const sourceNames=new Map<string,string>();
  if(hasSources){
    for(const row of db.prepare("SELECT id,json_extract(config_json,'$.name') AS name FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL").all() as {id:string;name:string|null}[]){
      sourceNames.set(String(row.id),row.name?.trim()||String(row.id));
    }
  }

  const completedMarks=parseMarks(db,fingerprint);
  const inFlightEvidence=activeReprocessEvidenceIds(db,fingerprint);

  const anchorToMaterialStmt=hasMaterialEvidence?db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence' LIMIT 1"):undefined;
  const materialHeadStmt=hasMaterialHeads?db.prepare("SELECT h.item_id AS id,h.content_text AS source_id,json_extract(r.metadata_json,'$.manifest.title') AS title,h.revision,CASE WHEN h.current=0 THEN 1 ELSE 0 END AS retired FROM material_state h LEFT JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision' WHERE h.id='mh:'||? AND h.kind='material_head' LIMIT 1"):undefined;
  const materialCapturesStmt=hasMaterialMembers?db.prepare("SELECT target_id AS ref FROM evidence_links WHERE owner_type='material_rev' AND owner_id=?||'@'||? AND target_type='capture' AND target_id LIKE 'capture:%'"):undefined;
  const materialTextStmt=hasMaterialBlockPayloads
    ?db.prepare(`SELECT substr(COALESCE(sc.text,p.content_text,''),1,16000) AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? LIMIT 20`)
    :undefined;
  const captureStmt=hasCaptures?db.prepare("SELECT id,json_extract(payload_json,'$.windowTitle') AS title,json_extract(payload_json,'$.ocrText') AS text,json_extract(payload_json,'$.provenance.sourceId') AS source_id,json_extract(payload_json,'$.appName') AS app_name FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL LIMIT 1"):undefined;
  const chunkTextStmt=hasFileChunks?db.prepare('SELECT item_id AS capture_id,text FROM item_chunks WHERE id=? LIMIT 1'):undefined;
  const captureChunksStmt=hasFileChunks?db.prepare('SELECT text FROM item_chunks WHERE item_id=? LIMIT 20'):undefined;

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

  const resolveMaterialId=(evidenceId:string):string|undefined=>{
    if(!anchorToMaterialStmt)return undefined;
    const row=anchorToMaterialStmt.get(evidenceId) as {material_id?:string}|undefined;
    return row?.material_id?String(row.material_id):undefined;
  };

  for(const row of memoryRows){
    let parsed:ParsedMemory;
    try{parsed=JSON.parse(row.json) as ParsedMemory;}catch{continue;}
    if(!parsed.createdAt)parsed.createdAt=row.created_at;
    const evIds=(parsed.evidenceIds??[]).filter((id):id is string=>typeof id==='string'&&id.length>0);
    if(!evIds.length)continue;

    const touchedGroups=new Set<string>();
    for(const evId of evIds){
      const matId=resolveMaterialId(evId);
      const groupKey=matId?`material:${matId}`:`evidence:${evId}`;
      if(!touchedGroups.has(groupKey)){
        touchedGroups.add(groupKey);
        let group=groups.get(groupKey);
        if(!group){
          let sourceId='local',sourceName='Local',title='';
          const captureIds=new Set<string>();
          if(matId&&materialHeadStmt){
            const head=materialHeadStmt.get(matId) as {id:string;source_id:string;title:string;revision:string;retired:number}|undefined;
            if(!head||head.retired)continue;
            sourceId=String(head.source_id||'local');
            sourceName=sourceNames.get(sourceId)??sourceId;
            title=String(head.title??'');
            if(materialCapturesStmt){
              for(const m of materialCapturesStmt.all(matId,head.revision) as {ref:string}[]){
                captureIds.add(String(m.ref).slice('capture:'.length));
              }
            }
          }else{
            let capId:string|undefined;
            if(chunkTextStmt){
              const chunk=chunkTextStmt.get(evId) as {capture_id?:string}|undefined;
              if(chunk?.capture_id)capId=String(chunk.capture_id);
            }
            if(!capId)capId=evId;
            captureIds.add(capId);
            const cap=captureStmt?.get(capId) as {title?:string;source_id?:string;app_name?:string}|undefined;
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
      const mat=materials.get(group.materialId);
      if(!mat||mat.coverage.state!=='complete')continue;
      for(const id of materials.evidenceIds(mat.ref))if(UUID_RE.test(id))currentEvidence.add(id);
    }
    if(!currentEvidence.size){
      for(const id of group.evidenceIds){
        if(UUID_RE.test(id)&&isCurrentEvidence(id))currentEvidence.add(id);
      }
    }
    if(!currentEvidence.size)continue;
    const evList=[...currentEvidence].sort();
    if(evList.every(id=>completedMarks.has(id)||inFlightEvidence.has(id)))continue;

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
      if(group.materialId&&materialHeadStmt&&materialTextStmt){
        const head=materialHeadStmt.get(group.materialId) as {revision:string}|undefined;
        if(head){
          for(const block of materialTextStmt.all(group.materialId,head.revision) as {text:string}[]){
            if(UNRESOLVED_SPEAKER_RE.test(block.text??'')){hasSpeakerLabel=true;break;}
          }
        }
      }
      if(!hasSpeakerLabel&&captureStmt){
        for(const capId of group.captureIds){
          const cap=captureStmt.get(capId) as {text?:string}|undefined;
          if(cap?.text&&UNRESOLVED_SPEAKER_RE.test(cap.text)){hasSpeakerLabel=true;break;}
          if(captureChunksStmt){
            for(const ch of captureChunksStmt.all(capId) as {text?:string}[]){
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
export function finalizeIdentityReprocessBatch(
  db:DatabaseSync,
  newMemories:readonly {id:string;evidenceIds:readonly string[]}[],
  batchEvidenceIds:readonly string[],
  originKey:string|undefined,
):string[]{
  const fingerprint=parseIdentityReprocessFingerprint(originKey);
  if(!fingerprint)return [];

  const completedKeys=new Set<string>();
  const scopeEvidenceIds=new Set<string>(batchEvidenceIds);
  const scopeMaterialIds=new Set<string>();
  const hasMaterialEvidence=tableExists(db,'material_state');
  const matStmt=hasMaterialEvidence?db.prepare("SELECT item_id AS material_id FROM material_state WHERE id='me:'||? AND kind='material_evidence' LIMIT 1"):undefined;

  for(const evId of batchEvidenceIds){
    completedKeys.add(evId);
    completedKeys.add(`evidence:${evId}`);
    const matRow=matStmt?.get(evId) as {material_id?:string}|undefined;
    if(matRow?.material_id){
      const mid=String(matRow.material_id);
      scopeMaterialIds.add(mid);
      completedKeys.add(mid);
      completedKeys.add(`material:${mid}`);
    }
  }
  if(hasMaterialEvidence&&scopeMaterialIds.size){
    for(const row of db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...scopeMaterialIds])) as {id:string}[]){
      scopeEvidenceIds.add(String(row.id));
    }
  }

  const supersededIds:string[]=[];
  if(newMemories.length&&tableExists(db,'memories')){
    const newIdSet=new Set(newMemories.map(m=>m.id));
    const replacementByEvidence=new Map<string,string>();
    for(const mem of newMemories){
      for(const evId of mem.evidenceIds){
        if(!replacementByEvidence.has(evId))replacementByEvidence.set(evId,mem.id);
        const matRow=matStmt?.get(evId) as {material_id?:string}|undefined;
        if(matRow?.material_id&&!replacementByEvidence.has(`mat:${matRow.material_id}`)){
          replacementByEvidence.set(`mat:${matRow.material_id}`,mem.id);
        }
      }
    }
    const nowIso=new Date().toISOString();
    const candidates=db.prepare(
      `SELECT DISTINCT m.id,m.created_at,m.json FROM memories m
       JOIN evidence_links d ON d.owner_id=m.id
       WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence'
         AND d.target_id IN (SELECT value FROM json_each(?))
         AND json_extract(m.json,'$.status')!='stale'
         AND json_extract(m.json,'$.supersededBy') IS NULL`,
    ).all(JSON.stringify([...scopeEvidenceIds])) as Array<{id:string;created_at:string;json:string}>;

    const updatedRows:Array<{id:string;tier:string|null}>=[];
    for(const row of candidates){
      if(newIdSet.has(row.id))continue;
      let target:ParsedMemory;
      try{target=JSON.parse(row.json) as ParsedMemory;}catch{continue;}
      // Find a replacement memory covering the same evidence or material.
      let replacementId:string|undefined;
      for(const evId of target.evidenceIds??[]){
        replacementId=replacementByEvidence.get(evId);
        if(!replacementId&&matStmt){
          const matRow=matStmt.get(evId) as {material_id?:string}|undefined;
          if(matRow?.material_id)replacementId=replacementByEvidence.get(`mat:${matRow.material_id}`);
        }
        if(replacementId)break;
      }
      if(!replacementId)continue;
      target.supersededBy=replacementId;
      target.supersededAt=nowIso;
      target.version=(target.version??1)+1;
      target.updatedAt=nowIso;
      const upd=updateMemoryRowJson(db,target.id,JSON.stringify(target),row.created_at);
      if(upd.changes>0)updatedRows.push({id:target.id,tier:upd.tier});
      supersededIds.push(target.id);
    }
    if(updatedRows.length)onMemoriesUpdated(db,updatedRows);
    if(supersededIds.length){
      bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    }
  }

  recordIdentityReprocessCompleted(db,fingerprint,[...completedKeys]);
  return supersededIds;
}
