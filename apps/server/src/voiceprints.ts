import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {audioConfigDomain} from './config.js';
import type {ConfigService} from './config-service.js';
import {enqueueConfigDomainUpdate,tryReadDomain} from './config-migration.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {parseCallRecordingFilename} from '@mote/shared';
import type {FunasrSpeakerEmbedding} from './funasr-contract.js';

export const VOICEPRINT_THRESHOLDS={
  ownerDiscoveryLinkCos:0.65,
  ownerPrototypeCoreCos:0.68,
  ownerMatchCos:0.50,
  verifiedContactCos:0.55,
  openSetMatchCos:0.72,
  openSetMargin:0.10,
  minEnrollDurationMs:2500,
  medoidFilterCos:0.55,
  minDistinctPhonesForOwner:2,
} as const;

export interface VoiceprintProfile {
  readonly id:string;
  readonly name:string;
  readonly role:'owner'|'contact';
  readonly phoneNumber?:string;
  readonly confirmed:boolean;
  readonly sampleCount:number;
  readonly createdAt:string;
  readonly updatedAt:string;
}

export interface VoiceprintAttribution {
  readonly speakerLabel:string;
  readonly profileId:string;
  readonly name:string;
  readonly role:'owner'|'contact';
  readonly confidence:number;
  readonly matchBasis:'owner_anchor'|'verified_contact'|'open_set_voiceprint'|'manual_owner_confirmed';
}

export interface OwnerAnchorCandidate {
  readonly captureId:string;
  readonly artifactId:string;
  readonly speakerLabel:string;
  readonly durationMs:number;
  readonly distinctPhones:number;
  readonly clusterSize:number;
}

export interface OwnerAnchorStatus {
  readonly state:'confirmed'|'pending_confirmation'|'dismissed'|'insufficient_data';
  readonly ownerProfile?:VoiceprintProfile;
  readonly candidate?:OwnerAnchorCandidate;
}

function l2Normalize(vec:readonly number[]):number[] {
  let sumSq=0;
  for(const v of vec)sumSq+=v*v;
  const norm=Math.sqrt(sumSq);
  if(norm<=1e-12)return vec.map(()=>0);
  return vec.map(v=>v/norm);
}

export function cosineSimilarity(a:readonly number[],b:readonly number[]):number {
  const len=Math.min(a.length,b.length);
  if(!len)return 0;
  let dot=0,na=0,nb=0;
  for(let i=0;i<len;i++){dot+=a[i]*b[i];na+=a[i]*a[i];nb+=b[i]*b[i];}
  const denom=Math.sqrt(na)*Math.sqrt(nb);
  return denom<=1e-12?0:Math.max(-1,Math.min(1,dot/denom));
}

/** Medoid-filtered mean prototype: drops outlier samples (<0.55 cos to medoid)
 * so family phone-swaps or misdiarized clips never poison a contact's voiceprint. */
export function buildMedoidFilteredPrototype(vectors:readonly (readonly number[])[],filterCos:number=VOICEPRINT_THRESHOLDS.medoidFilterCos):{prototype:number[];keptCount:number} {
  const normalized=vectors.map(v=>l2Normalize(v)).filter(v=>v.some(x=>x!==0));
  if(!normalized.length)return {prototype:[],keptCount:0};
  if(normalized.length===1)return {prototype:normalized[0],keptCount:1};
  // Find medoid (sample with highest average cosine similarity to all other samples)
  let bestIdx=0,bestAvg=-Infinity;
  for(let i=0;i<normalized.length;i++){
    let sum=0;
    for(let j=0;j<normalized.length;j++)if(i!==j)sum+=cosineSimilarity(normalized[i],normalized[j]);
    const avg=sum/(normalized.length-1);
    if(avg>bestAvg){bestAvg=avg;bestIdx=i;}
  }
  const medoid=normalized[bestIdx];
  const kept=normalized.filter(v=>cosineSimilarity(v,medoid)>=filterCos);
  const chosen=kept.length?kept:[medoid];
  const dim=chosen[0].length,acc=new Array<number>(dim).fill(0);
  for(const vec of chosen)for(let d=0;d<dim;d++)acc[d]+=vec[d];
  return {prototype:l2Normalize(acc),keptCount:chosen.length};
}

export function installVoiceprintSchema(store:Store){
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS voiceprint_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'contact',
      phone_number TEXT,
      confirmed INTEGER NOT NULL DEFAULT 0,
      prototype_json TEXT NOT NULL,
      sample_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_voiceprint_profiles_role ON voiceprint_profiles(role, confirmed);
    CREATE TABLE IF NOT EXISTS voiceprint_samples (
      id TEXT PRIMARY KEY,
      capture_id TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      speaker_label TEXT NOT NULL,
      phone_number TEXT,
      contact_hint TEXT,
      duration_ms REAL NOT NULL,
      vector_json TEXT NOT NULL,
      assigned_profile_id TEXT REFERENCES voiceprint_profiles(id) ON DELETE SET NULL,
      confidence REAL,
      match_basis TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(capture_id, artifact_id, speaker_label)
    );
    CREATE INDEX IF NOT EXISTS idx_voiceprint_samples_capture ON voiceprint_samples(capture_id, artifact_id);
    CREATE INDEX IF NOT EXISTS idx_voiceprint_samples_phone ON voiceprint_samples(phone_number);
  `);
}

type ProfileRow={id:string;name:string;role:string;phone_number:string|null;confirmed:number;prototype_json:string;sample_count:number;created_at:string;updated_at:string};
type SampleRow={id:string;capture_id:string;artifact_id:string;speaker_label:string;phone_number:string|null;contact_hint:string|null;duration_ms:number;vector_json:string;assigned_profile_id:string|null;confidence:number|null;match_basis:string|null;created_at:string};

export class VoiceprintService {
  private cachedEnabled?:boolean;
  constructor(private readonly store:Store,private readonly configService?:ConfigService){
    installVoiceprintSchema(store);
  }

  private getSetting(key:string):string|undefined {
    if(!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get())return undefined;
    const row=this.store.db.prepare('SELECT value FROM runtime_state WHERE key=?').get(`audio.voiceprint.${key}`) as {value:string}|undefined;
    return row?.value;
  }

  private setSetting(key:string,value:string){
    if(!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get())return;
    this.store.db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(`audio.voiceprint.${key}`,value);
  }

  isEnabled():boolean {
    if(this.cachedEnabled!==undefined)return this.cachedEnabled;
    const dom=tryReadDomain(this.configService,audioConfigDomain);
    if(dom)return dom.voiceprint.enabled;
    return this.getSetting('enabled')!=='false';
  }

  setEnabled(enabled:boolean):{enabled:boolean} {
    this.cachedEnabled=enabled;
    if(this.configService&&tryReadDomain(this.configService,audioConfigDomain)){
      void enqueueConfigDomainUpdate(this.configService,audioConfigDomain,cur=>({...cur,voiceprint:{...cur.voiceprint,enabled}}));
    }else{
      this.setSetting('enabled',enabled?'true':'false');
    }
    return {enabled};
  }

  private toProfile(row:ProfileRow):VoiceprintProfile {
    return {
      id:row.id,name:row.name,role:row.role==='owner'?'owner':'contact',
      ...(row.phone_number?{phoneNumber:row.phone_number}:{}),
      confirmed:row.confirmed!==0,sampleCount:Number(row.sample_count),
      createdAt:row.created_at,updatedAt:row.updated_at,
    };
  }

  listProfiles():VoiceprintProfile[] {
    const rows=this.store.db.prepare("SELECT * FROM voiceprint_profiles ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, confirmed DESC, sample_count DESC, name ASC").all() as ProfileRow[];
    return rows.map(r=>this.toProfile(r));
  }

  private loadedProfiles():Array<{profile:VoiceprintProfile;vector:number[]}> {
    const rows=this.store.db.prepare('SELECT * FROM voiceprint_profiles').all() as ProfileRow[];
    return rows.flatMap(row=>{
      try{
        const vec=JSON.parse(row.prototype_json) as number[];
        return Array.isArray(vec)&&vec.length?[{profile:this.toProfile(row),vector:l2Normalize(vec)}]:[];
      }catch{return [];}
    });
  }

  /** Ingest per-cluster L2-normalized embeddings from a completed diarization,
   * enroll eligible contact prototypes (medoid-filtered), and return calibrated
   * speaker attributions for this recording. */
  ingestDiarization(input:{
    captureId:string;
    artifactId:string;
    title:string;
    embeddings:readonly FunasrSpeakerEmbedding[];
  }):VoiceprintAttribution[] {
    if(!this.isEnabled()||!input.embeddings.length)return [];
    const db=this.store.db,now=new Date().toISOString();
    const meta=parseCallRecordingFilename(input.title);
    const phone=meta.phoneNumber??null;
    const contactHint=meta.isServiceNumber?null:(meta.contactName??null);

    for(const entry of input.embeddings){
      const label=`SPEAKER_${entry.speaker}`;
      const unit=l2Normalize(entry.vector);
      if(!unit.some(x=>x!==0))continue;
      db.prepare(`
        INSERT INTO voiceprint_samples(id,capture_id,artifact_id,speaker_label,phone_number,contact_hint,duration_ms,vector_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(capture_id,artifact_id,speaker_label) DO UPDATE SET
          phone_number=excluded.phone_number,contact_hint=excluded.contact_hint,duration_ms=excluded.duration_ms,vector_json=excluded.vector_json
      `).run(randomUUID(),input.captureId,input.artifactId,label,phone,contactHint,entry.durationMs,JSON.stringify(unit),now);
    }

    // Attribute speakers against confirmed owner + contact voiceprint bank
    const attributions=this.attributeCall(input.captureId,input.artifactId,contactHint??undefined);

    // Auto-enroll non-owner cluster for named non-service calls (>=2.5s) ONLY AFTER
    // a confirmed owner anchor exists so owner-dominant calls never register the owner as a contact.
    const hasConfirmedOwner=Boolean(db.prepare("SELECT 1 FROM voiceprint_profiles WHERE role='owner' AND confirmed=1 LIMIT 1").get());
    if(hasConfirmedOwner&&contactHint&&!meta.isServiceNumber){
      const ownerLabel=attributions.find(a=>a.role==='owner')?.speakerLabel;
      const nonOwnerSamples=input.embeddings
        .filter(e=>`SPEAKER_${e.speaker}`!==ownerLabel&&e.durationMs>=VOICEPRINT_THRESHOLDS.minEnrollDurationMs)
        .sort((a,b)=>b.durationMs-a.durationMs);
      if(nonOwnerSamples.length){
        const primary=nonOwnerSamples[0];
        // Do not pollute contact bank if open-set voiceprint already identified a DIFFERENT confirmed person (speaker swap!)
        const primaryAttr=attributions.find(a=>a.speakerLabel===`SPEAKER_${primary.speaker}`);
        if(!primaryAttr||primaryAttr.name===contactHint){
          this.enrollContactFromHint(contactHint,phone??undefined,primary.vector);
        }
      }
    }
    return this.attributeCall(input.captureId,input.artifactId,contactHint??undefined);
  }

  private enrollContactFromHint(contactName:string,phone:string|undefined,newVector:readonly number[]){
    const db=this.store.db,now=new Date().toISOString();
    const existing=db.prepare("SELECT * FROM voiceprint_profiles WHERE role='contact' AND name=? LIMIT 1").get(contactName) as ProfileRow|undefined;
    // Gather all qualifying non-owner samples associated with this contact hint for medoid filtering
    const ownerId=db.prepare("SELECT id FROM voiceprint_profiles WHERE role='owner' AND confirmed=1 LIMIT 1").get() as {id:string}|undefined;
    const ownerVec=ownerId?(() => {
      const row=db.prepare('SELECT prototype_json FROM voiceprint_profiles WHERE id=?').get(ownerId.id) as {prototype_json:string}|undefined;
      return row?l2Normalize(JSON.parse(row.prototype_json) as number[]):undefined;
    })():undefined;

    const hintRows=db.prepare('SELECT vector_json,duration_ms FROM voiceprint_samples WHERE contact_hint=? AND duration_ms>=? ORDER BY created_at DESC LIMIT 40')
      .all(contactName,VOICEPRINT_THRESHOLDS.minEnrollDurationMs) as {vector_json:string;duration_ms:number}[];
    const vectors:number[][]=[];
    for(const row of hintRows){
      try{
        const v=l2Normalize(JSON.parse(row.vector_json) as number[]);
        if(ownerVec&&cosineSimilarity(v,ownerVec)>=VOICEPRINT_THRESHOLDS.ownerMatchCos)continue;
        vectors.push(v);
      }catch{/* ignore malformed */}
    }
    if(!vectors.length)vectors.push(l2Normalize(newVector));
    const {prototype,keptCount}=buildMedoidFilteredPrototype(vectors);
    if(!prototype.length)return;

    if(existing){
      db.prepare('UPDATE voiceprint_profiles SET prototype_json=?,sample_count=?,phone_number=COALESCE(phone_number,?),updated_at=? WHERE id=?')
        .run(JSON.stringify(prototype),keptCount,phone??null,now,existing.id);
    }else{
      db.prepare("INSERT INTO voiceprint_profiles(id,name,role,phone_number,confirmed,prototype_json,sample_count,created_at,updated_at) VALUES(?,?,'contact',?,0,?,?,?,?)")
        .run(randomUUID(),contactName,phone??null,JSON.stringify(prototype),keptCount,now,now);
    }
  }

  /** Run calibrated two-tier voiceprint attribution on a recording's speaker clusters:
   * - Owner anchor: top matching cluster >= 0.50
   * - Open-set override / unknown phone: top1 >= 0.72 AND (top1 - top2) >= 0.10 (0% stranger FP)
   * - Filename-verified contact: contact prototype >= 0.55 */
  attributeCall(captureId:string,artifactId:string,contactHint?:string):VoiceprintAttribution[] {
    if(!this.isEnabled())return [];
    const samples=this.store.db.prepare('SELECT * FROM voiceprint_samples WHERE capture_id=? AND artifact_id=? ORDER BY duration_ms DESC')
      .all(captureId,artifactId) as SampleRow[];
    if(!samples.length)return [];
    const profiles=this.loadedProfiles();
    if(!profiles.length)return [];

    const owner=profiles.find(p=>p.profile.role==='owner'&&p.profile.confirmed);
    const contacts=profiles.filter(p=>p.profile.role==='contact');
    const results:VoiceprintAttribution[]=[];
    let ownerAssignedLabel:string|undefined;

    // 1. Identify Owner cluster first (at most one cluster per call is primary owner anchor)
    if(owner){
      let bestSample:SampleRow|undefined,bestScore=-1;
      for(const sample of samples){
        const vec=JSON.parse(sample.vector_json) as number[];
        const score=cosineSimilarity(vec,owner.vector);
        if(score>bestScore){bestScore=score;bestSample=sample;}
      }
      if(bestSample&&bestScore>=VOICEPRINT_THRESHOLDS.ownerMatchCos){
        ownerAssignedLabel=bestSample.speaker_label;
        const attr:VoiceprintAttribution={
          speakerLabel:bestSample.speaker_label,profileId:owner.profile.id,name:owner.profile.name,
          role:'owner',confidence:Number(bestScore.toFixed(4)),matchBasis:'owner_anchor',
        };
        results.push(attr);
        this.persistSampleAttribution(bestSample.id,attr);
      }
    }

    // 2. Identify non-owner speaker clusters with calibrated two-tier thresholds
    for(const sample of samples){
      if(sample.speaker_label===ownerAssignedLabel)continue;
      const vec=JSON.parse(sample.vector_json) as number[];
      const scored=contacts.map(c=>({entry:c,score:cosineSimilarity(vec,c.vector)})).sort((a,b)=>b.score-a.score);
      if(!scored.length)continue;
      const top1=scored[0],top2=scored[1];
      const margin=top2?top1.score-top2.score:top1.score;
      const hint=contactHint??sample.contact_hint??undefined;

      // Priority A: Strong open-set voiceprint match (>=0.72 AND margin >=0.10) — works on unknown numbers AND detects speaker swaps!
      if(top1.score>=VOICEPRINT_THRESHOLDS.openSetMatchCos&&margin>=VOICEPRINT_THRESHOLDS.openSetMargin){
        const attr:VoiceprintAttribution={
          speakerLabel:sample.speaker_label,profileId:top1.entry.profile.id,name:top1.entry.profile.name,
          role:'contact',confidence:Number(top1.score.toFixed(4)),matchBasis:'open_set_voiceprint',
        };
        results.push(attr);
        this.persistSampleAttribution(sample.id,attr);
        continue;
      }

      // Priority B: Filename-verified contact match (>=0.55)
      if(hint){
        const hinted=scored.find(s=>s.entry.profile.name===hint);
        if(hinted&&hinted.score>=VOICEPRINT_THRESHOLDS.verifiedContactCos){
          const attr:VoiceprintAttribution={
            speakerLabel:sample.speaker_label,profileId:hinted.entry.profile.id,name:hinted.entry.profile.name,
            role:'contact',confidence:Number(hinted.score.toFixed(4)),matchBasis:'verified_contact',
          };
          results.push(attr);
          this.persistSampleAttribution(sample.id,attr);
        }
      }
    }
    return results;
  }

  private persistSampleAttribution(sampleId:string,attr:VoiceprintAttribution){
    this.store.db.prepare('UPDATE voiceprint_samples SET assigned_profile_id=?,confidence=?,match_basis=? WHERE id=?')
      .run(attr.profileId,attr.confidence,attr.matchBasis,sampleId);
  }

  /** Unsupervised cross-phone Owner Discovery: finds the voice cluster present
   * across the most distinct phone numbers (cos >= 0.65) and surfaces its best
   * 3-12s clip for the one-time "listen 3s & confirm it's me" prompt. */
  ownerAnchorStatus():OwnerAnchorStatus {
    const confirmedRow=this.store.db.prepare("SELECT * FROM voiceprint_profiles WHERE role='owner' AND confirmed=1 LIMIT 1").get() as ProfileRow|undefined;
    if(confirmedRow)return {state:'confirmed',ownerProfile:this.toProfile(confirmedRow)};
    if(this.getSetting('owner_candidate_dismissed')==='true')return {state:'dismissed'};

    const rows=this.store.db.prepare('SELECT * FROM voiceprint_samples WHERE phone_number IS NOT NULL AND duration_ms>=2000 ORDER BY created_at DESC LIMIT 200').all() as SampleRow[];
    if(rows.length<VOICEPRINT_THRESHOLDS.minDistinctPhonesForOwner)return {state:'insufficient_data'};

    const items=rows.map(r=>({row:r,vec:l2Normalize(JSON.parse(r.vector_json) as number[])}));
    let bestIdx=-1,bestPhones=0,bestCluster:typeof items=[];
    for(let i=0;i<items.length;i++){
      const neighbors=items.filter(other=>cosineSimilarity(items[i].vec,other.vec)>=VOICEPRINT_THRESHOLDS.ownerDiscoveryLinkCos);
      const phones=new Set(neighbors.map(n=>n.row.phone_number).filter(Boolean));
      if(phones.size>bestPhones||(phones.size===bestPhones&&neighbors.length>bestCluster.length)){
        bestIdx=i;bestPhones=phones.size;bestCluster=neighbors;
      }
    }
    if(bestIdx<0||bestPhones<VOICEPRINT_THRESHOLDS.minDistinctPhonesForOwner)return {state:'insufficient_data'};

    // Pick clearest 3-12s sample from the discovered owner hub for one-time playback confirmation
    const sortedClip=[...bestCluster].sort((a,b)=>{
      const idealA=Math.abs(Math.min(12000,a.row.duration_ms)-5000);
      const idealB=Math.abs(Math.min(12000,b.row.duration_ms)-5000);
      return idealA-idealB;
    });
    const best=sortedClip[0].row;
    return {
      state:'pending_confirmation',
      candidate:{
        captureId:best.capture_id,artifactId:best.artifact_id,speakerLabel:best.speaker_label,
        durationMs:best.duration_ms,distinctPhones:bestPhones,clusterSize:bestCluster.length,
      },
    };
  }

  /** Confirm the one-time global Owner voiceprint anchor from a verified clip
   * and build the refined prototype from core hub samples (cos >= 0.68). */
  confirmOwnerAnchor(input:{captureId:string;artifactId:string;speakerLabel:string;name?:string}):{ownerProfile:VoiceprintProfile;attributedCalls:number} {
    const db=this.store.db,now=new Date().toISOString();
    const seed=db.prepare('SELECT * FROM voiceprint_samples WHERE capture_id=? AND artifact_id=? AND speaker_label=?')
      .get(input.captureId,input.artifactId,input.speakerLabel) as SampleRow|undefined;
    if(!seed)throw new StoreError('Voiceprint sample not found for owner confirmation',404);
    const seedVec=l2Normalize(JSON.parse(seed.vector_json) as number[]);

    // Collect core hub samples across all recordings matching seed at >= 0.68
    const allSamples=db.prepare('SELECT * FROM voiceprint_samples WHERE duration_ms>=1500').all() as SampleRow[];
    const coreVectors:number[][]=[seedVec];
    for(const row of allSamples){
      if(row.id===seed.id)continue;
      const v=l2Normalize(JSON.parse(row.vector_json) as number[]);
      if(cosineSimilarity(seedVec,v)>=VOICEPRINT_THRESHOLDS.ownerPrototypeCoreCos)coreVectors.push(v);
    }
    const {prototype,keptCount}=buildMedoidFilteredPrototype(coreVectors,VOICEPRINT_THRESHOLDS.ownerDiscoveryLinkCos);
    const displayName=(input.name?.trim()||'Owner').slice(0,100);

    const existingOwner=db.prepare("SELECT * FROM voiceprint_profiles WHERE role='owner' LIMIT 1").get() as ProfileRow|undefined;
    let ownerId:string;
    if(existingOwner){
      ownerId=existingOwner.id;
      db.prepare('UPDATE voiceprint_profiles SET name=?,confirmed=1,prototype_json=?,sample_count=?,updated_at=? WHERE id=?')
        .run(displayName,JSON.stringify(prototype),keptCount,now,ownerId);
    }else{
      ownerId=randomUUID();
      db.prepare("INSERT INTO voiceprint_profiles(id,name,role,phone_number,confirmed,prototype_json,sample_count,created_at,updated_at) VALUES(?,?,'owner',NULL,1,?,?,?,?)")
        .run(ownerId,displayName,JSON.stringify(prototype),keptCount,now,now);
    }
    this.setSetting('owner_candidate_dismissed','false');

    // Now that the confirmed owner anchor is established, backfill-enroll named contacts
    // from stored calls while safely excluding the owner's voiceprint.
    const namedHints=db.prepare('SELECT DISTINCT contact_hint, phone_number FROM voiceprint_samples WHERE contact_hint IS NOT NULL AND duration_ms>=?')
      .all(VOICEPRINT_THRESHOLDS.minEnrollDurationMs) as {contact_hint:string;phone_number:string|null}[];
    for(const item of namedHints){
      const nonOwnerVecs=db.prepare('SELECT vector_json FROM voiceprint_samples WHERE contact_hint=? AND duration_ms>=? ORDER BY created_at DESC LIMIT 40')
        .all(item.contact_hint,VOICEPRINT_THRESHOLDS.minEnrollDurationMs) as {vector_json:string}[];
      const filtered=nonOwnerVecs.map(r=>l2Normalize(JSON.parse(r.vector_json) as number[]))
        .filter(v=>cosineSimilarity(v,prototype)<VOICEPRINT_THRESHOLDS.ownerMatchCos);
      if(filtered.length)this.enrollContactFromHint(item.contact_hint,item.phone_number??undefined,filtered[0]);
    }

    // Retroactively attribute owner & enrolled contacts across stored voiceprint samples
    const distinctCalls=db.prepare('SELECT DISTINCT capture_id,artifact_id FROM voiceprint_samples').all() as {capture_id:string;artifact_id:string}[];
    let attributedCalls=0;
    for(const call of distinctCalls){
      const attrs=this.attributeCall(call.capture_id,call.artifact_id);
      if(attrs.some(a=>a.role==='owner'))attributedCalls++;
    }
    const saved=db.prepare('SELECT * FROM voiceprint_profiles WHERE id=?').get(ownerId) as ProfileRow;
    return {ownerProfile:this.toProfile(saved),attributedCalls};
  }

  dismissOwnerCandidate():{dismissed:true} {
    this.setSetting('owner_candidate_dismissed','true');
    return {dismissed:true};
  }

  /** Name a speaker from a recording and optionally propagate their confirmed
   * voiceprint across matching recordings globally. */
  assignSpeaker(input:{captureId:string;artifactId:string;speakerLabel:string;name:string;role?:'owner'|'contact';propagateGlobal?:boolean}):{profile:VoiceprintProfile;propagatedCalls:number} {
    const cleanName=input.name.trim().slice(0,100);
    if(!cleanName)throw new StoreError('Speaker name is required',400);
    if(input.role==='owner'){
      const res=this.confirmOwnerAnchor({captureId:input.captureId,artifactId:input.artifactId,speakerLabel:input.speakerLabel,name:cleanName});
      return {profile:res.ownerProfile,propagatedCalls:res.attributedCalls};
    }
    const db=this.store.db,now=new Date().toISOString();
    const sample=db.prepare('SELECT * FROM voiceprint_samples WHERE capture_id=? AND artifact_id=? AND speaker_label=?')
      .get(input.captureId,input.artifactId,input.speakerLabel) as SampleRow|undefined;
    if(!sample)throw new StoreError('Voiceprint sample not found for speaker assignment',404);
    const vec=l2Normalize(JSON.parse(sample.vector_json) as number[]);
    const existing=db.prepare("SELECT * FROM voiceprint_profiles WHERE role='contact' AND name=? LIMIT 1").get(cleanName) as ProfileRow|undefined;
    let profileId:string;
    if(existing){
      profileId=existing.id;
      const oldVec=l2Normalize(JSON.parse(existing.prototype_json) as number[]);
      const {prototype}=buildMedoidFilteredPrototype([oldVec,vec],0.45);
      db.prepare('UPDATE voiceprint_profiles SET confirmed=1,prototype_json=?,sample_count=sample_count+1,updated_at=? WHERE id=?')
        .run(JSON.stringify(prototype),now,profileId);
    }else{
      profileId=randomUUID();
      db.prepare("INSERT INTO voiceprint_profiles(id,name,role,phone_number,confirmed,prototype_json,sample_count,created_at,updated_at) VALUES(?,?,'contact',?,1,?,1,?,?)")
        .run(profileId,cleanName,sample.phone_number??null,JSON.stringify(vec),now,now);
    }
    db.prepare("UPDATE voiceprint_samples SET assigned_profile_id=?,confidence=1.0,match_basis='manual_owner_confirmed' WHERE id=?").run(profileId,sample.id);

    let propagatedCalls=0;
    if(input.propagateGlobal!==false){
      const calls=db.prepare('SELECT DISTINCT capture_id,artifact_id FROM voiceprint_samples WHERE capture_id!=?').all(input.captureId) as {capture_id:string;artifact_id:string}[];
      for(const call of calls){
        const attrs=this.attributeCall(call.capture_id,call.artifact_id);
        if(attrs.some(a=>a.profileId===profileId))propagatedCalls++;
      }
    }
    const saved=db.prepare('SELECT * FROM voiceprint_profiles WHERE id=?').get(profileId) as ProfileRow;
    return {profile:this.toProfile(saved),propagatedCalls};
  }

  getCallAttributions(captureId:string,artifactId?:string):VoiceprintAttribution[] {
    const rows=(artifactId
      ?this.store.db.prepare('SELECT s.*, p.name AS profile_name, p.role AS profile_role FROM voiceprint_samples s JOIN voiceprint_profiles p ON p.id=s.assigned_profile_id WHERE s.capture_id=? AND s.artifact_id=?')
        .all(captureId,artifactId)
      :this.store.db.prepare('SELECT s.*, p.name AS profile_name, p.role AS profile_role FROM voiceprint_samples s JOIN voiceprint_profiles p ON p.id=s.assigned_profile_id WHERE s.capture_id=? ORDER BY s.created_at DESC')
        .all(captureId)) as (SampleRow&{profile_name:string;profile_role:string})[];
    return rows.map(row=>({
      speakerLabel:row.speaker_label,profileId:row.assigned_profile_id!,name:row.profile_name,
      role:row.profile_role==='owner'?'owner':'contact',
      confidence:Number(row.confidence??0),
      matchBasis:(row.match_basis as VoiceprintAttribution['matchBasis'])??'open_set_voiceprint',
    }));
  }

  deleteProfile(id:string):boolean {
    const res=this.store.db.prepare('DELETE FROM voiceprint_profiles WHERE id=?').run(id);
    return Number(res.changes)>0;
  }

  /** One-click privacy wipe: permanently clears all voiceprint profiles, sample
   * embeddings, and owner anchor settings. Transcripts remain untouched. */
  wipeAll():{deletedProfiles:number;deletedSamples:number} {
    const db=this.store.db;
    const own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const samples=Number(db.prepare('DELETE FROM voiceprint_samples').run().changes);
      const profiles=Number(db.prepare('DELETE FROM voiceprint_profiles').run().changes);
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get()){
        db.prepare("DELETE FROM runtime_state WHERE key LIKE 'audio.voiceprint.%' AND key!='audio.voiceprint.enabled'").run();
      }
      if(own)db.exec('COMMIT');
      return {deletedProfiles:profiles,deletedSamples:samples};
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function registerVoiceprintRoutes(app:FastifyInstance,service:VoiceprintService,authorizeOwner:(req:FastifyRequest)=>void){
  app.get('/api/voiceprints',async req=>{
    authorizeOwner(req);
    return {
      enabled:service.isEnabled(),
      ownerAnchor:service.ownerAnchorStatus(),
      profiles:service.listProfiles(),
    };
  });
  app.post('/api/voiceprints/settings',{bodyLimit:1024},async req=>{
    authorizeOwner(req);
    const body=z.object({enabled:z.boolean()}).strict().parse(req.body);
    return service.setEnabled(body.enabled);
  });
  app.post('/api/voiceprints/owner-confirm',{bodyLimit:4096},async req=>{
    authorizeOwner(req);
    const body=z.union([
      z.object({action:z.literal('dismiss')}).strict(),
      z.object({captureId:z.string().uuid(),artifactId:z.string().uuid(),speakerLabel:z.string().regex(/^SPEAKER_[0-9]{1,5}$/),name:z.string().trim().min(1).max(100).optional()}).strict(),
    ]).parse(req.body);
    if('action' in body)return service.dismissOwnerCandidate();
    return service.confirmOwnerAnchor(body);
  });
  app.post('/api/voiceprints/assign',{bodyLimit:4096},async req=>{
    authorizeOwner(req);
    const body=z.object({
      captureId:z.string().uuid(),artifactId:z.string().uuid(),
      speakerLabel:z.string().regex(/^SPEAKER_[0-9]{1,5}$/),
      name:z.string().trim().min(1).max(100),
      role:z.enum(['owner','contact']).default('contact'),
      propagateGlobal:z.boolean().default(true),
    }).strict().parse(req.body);
    return service.assignSpeaker(body);
  });
  app.delete('/api/voiceprints/:id',async req=>{
    authorizeOwner(req);
    const id=z.string().uuid().parse((req.params as {id:string}).id);
    if(!service.deleteProfile(id))throw new StoreError('Voiceprint profile not found',404);
    return {deleted:true};
  });
  app.delete('/api/voiceprints',async req=>{
    authorizeOwner(req);
    return service.wipeAll();
  });
}
