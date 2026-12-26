import {lockEvidence} from './pg-evidence.js';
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

type ProfileRow={id:string;name:string;role:string;phone_number:string|null;confirmed:boolean;prototype_json:number[];sample_count:number;created_at:Date;updated_at:Date};
type SampleRow={id:string;capture_id:string;artifact_id:string;speaker_label:string;phone_number:string|null;contact_hint:string|null;duration_ms:number;vector_json:number[];assigned_profile_id:string|null;confidence:number|null;match_basis:string|null;created_at:Date};

export class VoiceprintService {
  constructor(private readonly store:Store,private readonly configService?:ConfigService){
  }
  private async write<T>(apply:()=>Promise<T>){
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['audio:voiceprints']);
      return await apply();
    });
  }

  private async getSetting(key:string):Promise<string|undefined> {
    const row=await this.store.db.get('SELECT value FROM runtime_state WHERE key=$1',[`audio.voiceprint.${key}`]) as {value:string}|undefined;
    return row?.value;
  }

  private async setSetting(key:string,value:string){
    await this.store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[`audio.voiceprint.${key}`,value]);
  }

  async isEnabled():Promise<boolean> {
    const dom=tryReadDomain(this.configService,audioConfigDomain);
    if(dom)return dom.voiceprint.enabled;
    return await this.getSetting('enabled')!=='false';
  }

  async setEnabled(enabled:boolean):Promise<{enabled:boolean}> {
    if(this.configService&&tryReadDomain(this.configService,audioConfigDomain)){
      await enqueueConfigDomainUpdate(this.configService,audioConfigDomain,cur=>({...cur,voiceprint:{...cur.voiceprint,enabled}}));
    }else{
      await this.setSetting('enabled',enabled?'true':'false');
    }
    return {enabled};
  }

  private toProfile(row:ProfileRow):VoiceprintProfile {
    return {
      id:row.id,name:row.name,role:row.role==='owner'?'owner':'contact',
      ...(row.phone_number?{phoneNumber:row.phone_number}:{}),
      confirmed:row.confirmed,sampleCount:Number(row.sample_count),
      createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),
    };
  }

  async listProfiles():Promise<VoiceprintProfile[]> {
    const rows=await this.store.db.all("SELECT * FROM voiceprint_profiles ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, confirmed DESC, sample_count DESC, name ASC") as ProfileRow[];
    return rows.map(r=>this.toProfile(r));
  }

  private async loadedProfiles():Promise<Array<{profile:VoiceprintProfile;vector:number[]}>> {
    const rows=await this.store.db.all('SELECT * FROM voiceprint_profiles') as ProfileRow[];
    return rows.flatMap(row=>{
      try{
        const vec=row.prototype_json;
        return Array.isArray(vec)&&vec.length?[{profile:this.toProfile(row),vector:l2Normalize(vec)}]:[];
      }catch{return [];}
    });
  }

  /** Ingest per-cluster L2-normalized embeddings from a completed diarization,
   * enroll eligible contact prototypes (medoid-filtered), and return calibrated
   * speaker attributions for this recording. */
  async ingestDiarization(input:{
    captureId:string;
    artifactId:string;
    title:string;
    embeddings:readonly FunasrSpeakerEmbedding[];
  }):Promise<VoiceprintAttribution[]> {
    return await this.write(async()=>{
      if(!await this.isEnabled()||!input.embeddings.length)return [];
      const db=this.store.db,now=new Date().toISOString();
      const meta=parseCallRecordingFilename(input.title);
      const phone=meta.phoneNumber??null;
      const contactHint=meta.isServiceNumber?null:(meta.contactName??null);

      for(const entry of input.embeddings){
        const label=`SPEAKER_${entry.speaker}`;
        const unit=l2Normalize(entry.vector);
        if(!unit.some(x=>x!==0))continue;
        await db.run(`
          INSERT INTO voiceprint_samples(id,capture_id,artifact_id,speaker_label,phone_number,contact_hint,duration_ms,vector_json,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT(capture_id,artifact_id,speaker_label) DO UPDATE SET
            phone_number=excluded.phone_number,contact_hint=excluded.contact_hint,duration_ms=excluded.duration_ms,vector_json=excluded.vector_json
        `,[randomUUID(),input.captureId,input.artifactId,label,phone,contactHint,entry.durationMs,JSON.stringify(unit),now]);
      }

      // Attribute speakers against confirmed owner + contact voiceprint bank
      const attributions=await this.attributeCall(input.captureId,input.artifactId,contactHint??undefined);

      // Auto-enroll non-owner cluster for named non-service calls (>=2.5s) ONLY AFTER
      // a confirmed owner anchor exists so owner-dominant calls never register the owner as a contact.
      const hasConfirmedOwner=Boolean(await db.get("SELECT 1 FROM voiceprint_profiles WHERE role='owner' AND confirmed=true LIMIT 1"));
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
            await this.enrollContactFromHint(contactHint,phone??undefined,primary.vector);
          }
        }
      }
      return await this.attributeCall(input.captureId,input.artifactId,contactHint??undefined);
    });
  }

  private async enrollContactFromHint(contactName:string,phone:string|undefined,newVector:readonly number[]){
    const db=this.store.db,now=new Date().toISOString();
    const existing=await db.get("SELECT * FROM voiceprint_profiles WHERE role='contact' AND name=$1 LIMIT 1",[contactName]) as ProfileRow|undefined;
    // Gather all qualifying non-owner samples associated with this contact hint for medoid filtering
    const ownerId=await db.get("SELECT id FROM voiceprint_profiles WHERE role='owner' AND confirmed=true LIMIT 1") as {id:string}|undefined;
    const ownerVec=ownerId?await (async() => {
      const row=await db.get('SELECT prototype_json FROM voiceprint_profiles WHERE id=$1',[ownerId.id]) as {prototype_json:number[]}|undefined;
      return row?l2Normalize(row.prototype_json):undefined;
    })():undefined;

    const hintRows=await db.all('SELECT vector_json,duration_ms FROM voiceprint_samples WHERE contact_hint=$1 AND duration_ms>=$2 ORDER BY created_at DESC LIMIT 40',[contactName,VOICEPRINT_THRESHOLDS.minEnrollDurationMs]) as {vector_json:number[];duration_ms:number}[];
    const vectors:number[][]=[];
    for(const row of hintRows){
      try{
        const v=l2Normalize(row.vector_json);
        if(ownerVec&&cosineSimilarity(v,ownerVec)>=VOICEPRINT_THRESHOLDS.ownerMatchCos)continue;
        vectors.push(v);
      }catch{/* ignore malformed */}
    }
    if(!vectors.length)vectors.push(l2Normalize(newVector));
    const {prototype,keptCount}=buildMedoidFilteredPrototype(vectors);
    if(!prototype.length)return;

    if(existing){
      await db.run('UPDATE voiceprint_profiles SET prototype_json=$1,sample_count=$2,phone_number=COALESCE(phone_number,$3),updated_at=$4 WHERE id=$5',[JSON.stringify(prototype),keptCount,phone??null,now,existing.id]);
    }else{
      await db.run("INSERT INTO voiceprint_profiles(id,name,role,phone_number,confirmed,prototype_json,sample_count,created_at,updated_at) VALUES($1,$2,'contact',$3,false,$4,$5,$6,$7)",[randomUUID(),contactName,phone??null,JSON.stringify(prototype),keptCount,now,now]);
    }
  }

  /** Run calibrated two-tier voiceprint attribution on a recording's speaker clusters:
   * - Owner anchor: top matching cluster >= 0.50
   * - Open-set override / unknown phone: top1 >= 0.72 AND (top1 - top2) >= 0.10 (0% stranger FP)
   * - Filename-verified contact: contact prototype >= 0.55 */
  async attributeCall(captureId:string,artifactId:string,contactHint?:string):Promise<VoiceprintAttribution[]> {
    return await this.write(async()=>{
      if(!await this.isEnabled())return [];
      const samples=await this.store.db.all('SELECT * FROM voiceprint_samples WHERE capture_id=$1 AND artifact_id=$2 ORDER BY duration_ms DESC',[captureId,artifactId]) as SampleRow[];
      if(!samples.length)return [];
      const profiles=await this.loadedProfiles();
      if(!profiles.length)return [];

      const owner=profiles.find(p=>p.profile.role==='owner'&&p.profile.confirmed);
      const contacts=profiles.filter(p=>p.profile.role==='contact');
      const results:VoiceprintAttribution[]=[];
      let ownerAssignedLabel:string|undefined;

      // 1. Identify Owner cluster first (at most one cluster per call is primary owner anchor)
      if(owner){
        let bestSample:SampleRow|undefined,bestScore=-1;
        for(const sample of samples){
          const vec=sample.vector_json;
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
          await this.persistSampleAttribution(bestSample.id,attr);
        }
      }

      // 2. Identify non-owner speaker clusters with calibrated two-tier thresholds
      for(const sample of samples){
        if(sample.speaker_label===ownerAssignedLabel)continue;
        const vec=sample.vector_json;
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
          await this.persistSampleAttribution(sample.id,attr);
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
            await this.persistSampleAttribution(sample.id,attr);
          }
        }
      }
      return results;
    });
  }

  private async persistSampleAttribution(sampleId:string,attr:VoiceprintAttribution){
    await this.store.db.run('UPDATE voiceprint_samples SET assigned_profile_id=$1,confidence=$2,match_basis=$3 WHERE id=$4',[attr.profileId,attr.confidence,attr.matchBasis,sampleId]);
  }

  /** Unsupervised cross-phone Owner Discovery: finds the voice cluster present
   * across the most distinct phone numbers (cos >= 0.65) and surfaces its best
   * 3-12s clip for the one-time "listen 3s & confirm it's me" prompt. */
  async ownerAnchorStatus():Promise<OwnerAnchorStatus> {
    const confirmedRow=await this.store.db.get("SELECT * FROM voiceprint_profiles WHERE role='owner' AND confirmed=true LIMIT 1") as ProfileRow|undefined;
    if(confirmedRow)return {state:'confirmed',ownerProfile:this.toProfile(confirmedRow)};
    if(await this.getSetting('owner_candidate_dismissed')==='true')return {state:'dismissed'};

    const rows=await this.store.db.all('SELECT * FROM voiceprint_samples WHERE phone_number IS NOT NULL AND duration_ms>=2000 ORDER BY created_at DESC LIMIT 200') as SampleRow[];
    if(rows.length<VOICEPRINT_THRESHOLDS.minDistinctPhonesForOwner)return {state:'insufficient_data'};

    const items=rows.map(r=>({row:r,vec:l2Normalize(r.vector_json)}));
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
  async confirmOwnerAnchor(input:{captureId:string;artifactId:string;speakerLabel:string;name?:string}):Promise<{ownerProfile:VoiceprintProfile;attributedCalls:number}> {
    return await this.write(async()=>{
      const db=this.store.db,now=new Date().toISOString();
      const seed=await db.get('SELECT * FROM voiceprint_samples WHERE capture_id=$1 AND artifact_id=$2 AND speaker_label=$3',[input.captureId,input.artifactId,input.speakerLabel]) as SampleRow|undefined;
      if(!seed)throw new StoreError('Voiceprint sample not found for owner confirmation',404);
      const seedVec=l2Normalize(seed.vector_json);

      // Collect core hub samples across all recordings matching seed at >= 0.68
      const allSamples=await db.all('SELECT * FROM voiceprint_samples WHERE duration_ms>=1500') as SampleRow[];
      const coreVectors:number[][]=[seedVec];
      for(const row of allSamples){
        if(row.id===seed.id)continue;
        const v=l2Normalize(row.vector_json);
        if(cosineSimilarity(seedVec,v)>=VOICEPRINT_THRESHOLDS.ownerPrototypeCoreCos)coreVectors.push(v);
      }
      const {prototype,keptCount}=buildMedoidFilteredPrototype(coreVectors,VOICEPRINT_THRESHOLDS.ownerDiscoveryLinkCos);
      const displayName=(input.name?.trim()||'Owner').slice(0,100);

      const existingOwner=await db.get("SELECT * FROM voiceprint_profiles WHERE role='owner' LIMIT 1") as ProfileRow|undefined;
      let ownerId:string;
      if(existingOwner){
        ownerId=existingOwner.id;
        await db.run('UPDATE voiceprint_profiles SET name=$1,confirmed=true,prototype_json=$2,sample_count=$3,updated_at=$4 WHERE id=$5',[displayName,JSON.stringify(prototype),keptCount,now,ownerId]);
      }else{
        ownerId=randomUUID();
        await db.run("INSERT INTO voiceprint_profiles(id,name,role,phone_number,confirmed,prototype_json,sample_count,created_at,updated_at) VALUES($1,$2,'owner',NULL,true,$3,$4,$5,$6)",[ownerId,displayName,JSON.stringify(prototype),keptCount,now,now]);
      }
      await this.setSetting('owner_candidate_dismissed','false');

      // Now that the confirmed owner anchor is established, backfill-enroll named contacts
      // from stored calls while safely excluding the owner's voiceprint.
      const namedHints=await db.all('SELECT DISTINCT contact_hint, phone_number FROM voiceprint_samples WHERE contact_hint IS NOT NULL AND duration_ms>=$1',[VOICEPRINT_THRESHOLDS.minEnrollDurationMs]) as {contact_hint:string;phone_number:string|null}[];
      for(const item of namedHints){
        const nonOwnerVecs=await db.all('SELECT vector_json FROM voiceprint_samples WHERE contact_hint=$1 AND duration_ms>=$2 ORDER BY created_at DESC LIMIT 40',[item.contact_hint,VOICEPRINT_THRESHOLDS.minEnrollDurationMs]) as {vector_json:number[]}[];
        const filtered=nonOwnerVecs.map(r=>l2Normalize(r.vector_json))
          .filter(v=>cosineSimilarity(v,prototype)<VOICEPRINT_THRESHOLDS.ownerMatchCos);
        if(filtered.length)await this.enrollContactFromHint(item.contact_hint,item.phone_number??undefined,filtered[0]);
      }

      // Retroactively attribute owner & enrolled contacts across stored voiceprint samples
      const distinctCalls=await db.all('SELECT DISTINCT capture_id,artifact_id FROM voiceprint_samples') as {capture_id:string;artifact_id:string}[];
      let attributedCalls=0;
      for(const call of distinctCalls){
        const attrs=await this.attributeCall(call.capture_id,call.artifact_id);
        if(attrs.some(a=>a.role==='owner'))attributedCalls++;
      }
      const saved=await db.get('SELECT * FROM voiceprint_profiles WHERE id=$1',[ownerId]) as ProfileRow;
      return {ownerProfile:this.toProfile(saved),attributedCalls};
    });
  }

  async dismissOwnerCandidate():Promise<{dismissed:true}> {
    await this.setSetting('owner_candidate_dismissed','true');
    return {dismissed:true};
  }

  /** Name a speaker from a recording and optionally propagate their confirmed
   * voiceprint across matching recordings globally. */
  async assignSpeaker(input:{captureId:string;artifactId:string;speakerLabel:string;name:string;role?:'owner'|'contact';propagateGlobal?:boolean}):Promise<{profile:VoiceprintProfile;propagatedCalls:number}> {
    return await this.write(async()=>{
      const cleanName=input.name.trim().slice(0,100);
      if(!cleanName)throw new StoreError('Speaker name is required',400);
      if(input.role==='owner'){
        const res=await this.confirmOwnerAnchor({captureId:input.captureId,artifactId:input.artifactId,speakerLabel:input.speakerLabel,name:cleanName});
        return {profile:res.ownerProfile,propagatedCalls:res.attributedCalls};
      }
      const db=this.store.db,now=new Date().toISOString();
      const sample=await db.get('SELECT * FROM voiceprint_samples WHERE capture_id=$1 AND artifact_id=$2 AND speaker_label=$3',[input.captureId,input.artifactId,input.speakerLabel]) as SampleRow|undefined;
      if(!sample)throw new StoreError('Voiceprint sample not found for speaker assignment',404);
      const vec=l2Normalize(sample.vector_json);
      const existing=await db.get("SELECT * FROM voiceprint_profiles WHERE role='contact' AND name=$1 LIMIT 1",[cleanName]) as ProfileRow|undefined;
      let profileId:string;
      if(existing){
        profileId=existing.id;
        const oldVec=l2Normalize(existing.prototype_json);
        const {prototype}=buildMedoidFilteredPrototype([oldVec,vec],0.45);
        await db.run('UPDATE voiceprint_profiles SET confirmed=true,prototype_json=$1,sample_count=sample_count+1,updated_at=$2 WHERE id=$3',[JSON.stringify(prototype),now,profileId]);
      }else{
        profileId=randomUUID();
        await db.run("INSERT INTO voiceprint_profiles(id,name,role,phone_number,confirmed,prototype_json,sample_count,created_at,updated_at) VALUES($1,$2,'contact',$3,true,$4,1,$5,$6)",[profileId,cleanName,sample.phone_number??null,JSON.stringify(vec),now,now]);
      }
      await db.run("UPDATE voiceprint_samples SET assigned_profile_id=$1,confidence=1.0,match_basis='manual_owner_confirmed' WHERE id=$2",[profileId,sample.id]);

      let propagatedCalls=0;
      if(input.propagateGlobal!==false){
        const calls=await db.all('SELECT DISTINCT capture_id,artifact_id FROM voiceprint_samples WHERE capture_id!=$1',[input.captureId]) as {capture_id:string;artifact_id:string}[];
        for(const call of calls){
          const attrs=await this.attributeCall(call.capture_id,call.artifact_id);
          if(attrs.some(a=>a.profileId===profileId))propagatedCalls++;
        }
      }
      const saved=await db.get('SELECT * FROM voiceprint_profiles WHERE id=$1',[profileId]) as ProfileRow;
      return {profile:this.toProfile(saved),propagatedCalls};
    });
  }

  async getCallAttributions(captureId:string,artifactId?:string):Promise<VoiceprintAttribution[]> {
    const rows=(artifactId
      ?await this.store.db.all('SELECT s.*, p.name AS profile_name, p.role AS profile_role FROM voiceprint_samples s JOIN voiceprint_profiles p ON p.id=s.assigned_profile_id WHERE s.capture_id=$1 AND s.artifact_id=$2',[captureId,artifactId])
      :await this.store.db.all('SELECT s.*, p.name AS profile_name, p.role AS profile_role FROM voiceprint_samples s JOIN voiceprint_profiles p ON p.id=s.assigned_profile_id WHERE s.capture_id=$1 ORDER BY s.created_at DESC',[captureId])) as (SampleRow&{profile_name:string;profile_role:string})[];
    return rows.map(row=>({
      speakerLabel:row.speaker_label,profileId:row.assigned_profile_id!,name:row.profile_name,
      role:row.profile_role==='owner'?'owner':'contact',
      confidence:Number(row.confidence??0),
      matchBasis:(row.match_basis as VoiceprintAttribution['matchBasis'])??'open_set_voiceprint',
    }));
  }

  async deleteProfile(id:string):Promise<boolean> {
    return await this.write(async()=>{
      const res=await this.store.db.run('DELETE FROM voiceprint_profiles WHERE id=$1',[id]);
      return Number(res.changes)>0;
    });
  }

  /** One-click privacy wipe: permanently clears all voiceprint profiles, sample
   * embeddings, and owner anchor settings. Transcripts remain untouched. */
  async wipeAll():Promise<{deletedProfiles:number;deletedSamples:number}> {
    const db=this.store.db;
    return await this.write(async()=>{
      const samples=await db.run('DELETE FROM voiceprint_samples');
      const profiles=await db.run('DELETE FROM voiceprint_profiles');
      await db.run("DELETE FROM runtime_state WHERE key LIKE 'audio.voiceprint.%' AND key!='audio.voiceprint.enabled'");
      return {deletedProfiles:profiles.changes,deletedSamples:samples.changes};
    });
  }
}

export function registerVoiceprintRoutes(app:FastifyInstance,service:VoiceprintService,authorizeOwner:(req:FastifyRequest)=>void){
  app.get('/api/voiceprints',async req=>{
    authorizeOwner(req);
    return {
      enabled:await service.isEnabled(),
      ownerAnchor:await service.ownerAnchorStatus(),
      profiles:await service.listProfiles(),
    };
  });
  app.post('/api/voiceprints/settings',{bodyLimit:1024},async req=>{
    authorizeOwner(req);
    const body=z.object({enabled:z.boolean()}).strict().parse(req.body);
    return await service.setEnabled(body.enabled);
  });
  app.post('/api/voiceprints/owner-confirm',{bodyLimit:4096},async req=>{
    authorizeOwner(req);
    const body=z.union([
      z.object({action:z.literal('dismiss')}).strict(),
      z.object({captureId:z.string().uuid(),artifactId:z.string().uuid(),speakerLabel:z.string().regex(/^SPEAKER_[0-9]{1,5}$/),name:z.string().trim().min(1).max(100).optional()}).strict(),
    ]).parse(req.body);
    if('action' in body)return await service.dismissOwnerCandidate();
    return await service.confirmOwnerAnchor(body);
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
    return await service.assignSpeaker(body);
  });
  app.delete('/api/voiceprints/:id',async req=>{
    authorizeOwner(req);
    const id=z.string().uuid().parse((req.params as {id:string}).id);
    if(!await service.deleteProfile(id))throw new StoreError('Voiceprint profile not found',404);
    return {deleted:true};
  });
  app.delete('/api/voiceprints',async req=>{
    authorizeOwner(req);
    return await service.wipeAll();
  });
}
