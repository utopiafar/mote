import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {
  ownerIdentityInferenceSchema,ownerIdentityProfileSchema,ownerIdentityRulesSchema,
  ownerIdentityUpdateSchema,ownerIdentityViewSchema,
  type KnownPerson,type OwnerIdentityInference,type OwnerIdentityProfile,
  type OwnerIdentityReprocessCandidates,type OwnerIdentityReprocessResult,
  type OwnerIdentityUpdate,type OwnerIdentityView,
} from '@mote/shared';
import {parseCallRecordingFilename} from '@mote/shared';
import {computeOwnerSelfProfileHash} from '@mote/shared/fingerprints';
import {identityConfigDomain} from './config.js';
import type {ConfigService} from './config-service.js';
import {enqueueConfigDomainUpdate,tryReadDomain} from './config-migration.js';
import {sha256,type EvidenceStore as Store} from './evidence-store.js';
import type {InvalidationCoordinator} from './invalidation-coordinator.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import type {VoiceprintService} from './voiceprints.js';

const SETTINGS_KEY='owner-identity-profile-v1';

function normalizeToken(value:string):string {
  return value.trim().toLocaleLowerCase().replace(/[\s\-_()（）【】[\]·.,，。]+/g,'');
}

function normalizePhone(value:string):string {
  return value.replace(/[\s\-()+]/g,'').trim();
}

function uniqueStrings(values:readonly string[],limit:number):string[] {
  const seen=new Set<string>(),out:string[]=[];
  for(const raw of values){
    const clean=raw.trim();
    if(!clean)continue;
    const key=normalizeToken(clean);
    if(!key||seen.has(key))continue;
    seen.add(key);
    out.push(clean);
    if(out.length>=limit)break;
  }
  return out;
}

function profileFingerprint(input:Omit<OwnerIdentityProfile,'fingerprint'|'updatedAt'|'attributionVersion'>):string {
  return sha256(JSON.stringify([
    'owner-identity@1',
    input.version,
    input.confirmed,
    input.canonicalName,
    [...input.aliases].sort(),
    [...input.phoneNumbers].sort(),
    input.knownPeople.map(p=>[p.id,p.name,[...p.aliases].sort(),[...p.phoneNumbers].sort(),p.relation??'']).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),
    input.rules,
  ]));
}

/** Semantic fingerprint covering only fields emitted into attributionSnapshot().
 * Edits to unrelated profile fields (e.g. knownPeople, phoneNumbers) bump
 * profile.version/fingerprint without churning attributionVersion or snapshots. */
function attributionSemanticFingerprint(input:Pick<OwnerIdentityProfile,'confirmed'|'canonicalName'|'aliases'|'rules'>):string {
  return computeOwnerSelfProfileHash(input)??sha256(JSON.stringify([
    'owner-identity-attribution@1',
    false,
    input.canonicalName,
    [...input.aliases].sort(),
    input.rules.personalRecordingMonologueIsOwner,
  ]));
}

export interface OwnerIdentityOptions {
  readonly voiceprints?:Pick<VoiceprintService,'ownerAnchorStatus'|'confirmOwnerAnchor'|'getCallAttributions'>;
  readonly configService?:ConfigService;
  readonly invalidation?:InvalidationCoordinator;
  readonly onProfileChanged?:(profile:OwnerIdentityProfile)=>void;
  readonly now?:()=>string;
}

/** Central owner-identity capability shared by Material attribution, Memory
 * extraction, Owner Questions, Context Recall, and Assistant Follow-up.
 * Persisted in the core settings table; every change bumps version & fingerprint
 * so confirmations remain explicitly revocable. */
export class OwnerIdentityService {
  private cached?:OwnerIdentityProfile;
  private changeEpoch=0;
  private readonly listeners=new Set<(profile:OwnerIdentityProfile)=>void>();

  constructor(private readonly store:Store,private readonly options:OwnerIdentityOptions={}){
    if(options.onProfileChanged)this.listeners.add(options.onProfileChanged);
  }

  onChange(listener:(profile:OwnerIdentityProfile)=>void):()=>void {
    this.listeners.add(listener);
    return ()=>{this.listeners.delete(listener);};
  }

  private now():string {
    return (this.options.now??(()=>new Date().toISOString()))();
  }

  private defaultProfile():OwnerIdentityProfile {
    const base={
      version:0,
      attributionVersion:0,
      canonicalName:'',
      aliases:[] as string[],
      phoneNumbers:[] as string[],
      knownPeople:[] as KnownPerson[],
      rules:ownerIdentityRulesSchema.parse({}),
      confirmed:false,
    };
    return ownerIdentityProfileSchema.parse({
      ...base,
      updatedAt:'1970-01-01T00:00:00.000Z',
      fingerprint:profileFingerprint(base),
    });
  }

  get():OwnerIdentityProfile {
    if(this.cached)return structuredClone(this.cached);
    const fromConfig=tryReadDomain(this.options.configService,identityConfigDomain);
    if(fromConfig&&(fromConfig.version>0||fromConfig.confirmed||fromConfig.canonicalName||fromConfig.aliases.length||fromConfig.phoneNumbers.length||fromConfig.knownPeople.length)){
      const fp=fromConfig.fingerprint&&/^[a-f0-9]{64}$/.test(fromConfig.fingerprint)?fromConfig.fingerprint:profileFingerprint(fromConfig);
      const normalized=ownerIdentityProfileSchema.parse({...fromConfig,fingerprint:fp});
      this.cached=normalized;
      return structuredClone(normalized);
    }
    const db=this.store.db;
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get()){
      return this.defaultProfile();
    }
    const row=db.prepare('SELECT value FROM runtime_state WHERE key=?').get(SETTINGS_KEY) as {value:string}|undefined;
    if(!row?.value){
      const fallback=this.defaultProfile();
      this.cached=fallback;
      return structuredClone(fallback);
    }
    try{
      const parsed=ownerIdentityProfileSchema.parse(JSON.parse(row.value));
      this.cached=parsed;
      return structuredClone(parsed);
    }catch{
      const fallback=this.defaultProfile();
      this.cached=fallback;
      return structuredClone(fallback);
    }
  }

  epoch():string {
    const profile=this.get();
    return `${this.changeEpoch}:${profile.version}:${profile.confirmed?1:0}:${profile.fingerprint.slice(0,12)}`;
  }

  update(raw:OwnerIdentityUpdate):{profile:OwnerIdentityProfile;voiceprintAttributedCalls?:number} {
    const input=ownerIdentityUpdateSchema.parse(raw);
    const current=this.get();
    const now=this.now();
    const canonicalName=input.canonicalName!==undefined?input.canonicalName.trim():current.canonicalName;
    const aliases=input.aliases!==undefined?uniqueStrings(input.aliases,50):current.aliases;
    const phoneNumbers=input.phoneNumbers!==undefined?uniqueStrings(input.phoneNumbers.map(normalizePhone),10):current.phoneNumbers;
    const knownPeople=input.knownPeople!==undefined
      ?input.knownPeople.map(person=>({
        id:person.id.trim()||randomUUID(),
        name:person.name.trim(),
        aliases:uniqueStrings(person.aliases,20),
        phoneNumbers:uniqueStrings(person.phoneNumbers.map(normalizePhone),10),
        ...(person.relation?.trim()?{relation:person.relation.trim()}:{}),
      }))
      :current.knownPeople;
    const rules=ownerIdentityRulesSchema.parse({...current.rules,...(input.rules??{})});
    const confirmed=input.confirmed!==undefined?input.confirmed:current.confirmed;
    const confirmedAt=confirmed?(current.confirmed&&current.confirmedAt?current.confirmedAt:now):undefined;
    const version=current.version+1;
    const priorAttributionVersion=current.attributionVersion??(current.confirmed?Math.max(1,current.version):0);
    const attributionChanged=attributionSemanticFingerprint({confirmed,canonicalName,aliases,rules})!==attributionSemanticFingerprint(current);
    const attributionVersion=attributionChanged?priorAttributionVersion+1:priorAttributionVersion;
    const core={version,attributionVersion,canonicalName,aliases,phoneNumbers,knownPeople,rules,confirmed,...(confirmedAt?{confirmedAt}:{})};
    const next=ownerIdentityProfileSchema.parse({...core,updatedAt:now,fingerprint:profileFingerprint(core)});

    if(this.options.configService&&tryReadDomain(this.options.configService,identityConfigDomain)){
      void enqueueConfigDomainUpdate(this.options.configService,identityConfigDomain,()=>next);
    }
    if(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get()){
      this.store.db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(SETTINGS_KEY,JSON.stringify(next));
      bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    }
    this.cached=next;
    this.changeEpoch++;

    let voiceprintAttributedCalls:number|undefined;
    if(confirmed&&this.options.voiceprints){
      const anchor=input.confirmVoiceprintAnchor??(rules.autoEnrollVoiceprint?this.options.voiceprints.ownerAnchorStatus().candidate:undefined);
      if(anchor){
        try{
          const res=this.options.voiceprints.confirmOwnerAnchor({
            captureId:anchor.captureId,
            artifactId:anchor.artifactId,
            speakerLabel:anchor.speakerLabel,
            name:canonicalName||'Owner',
          });
          voiceprintAttributedCalls=res.attributedCalls;
        }catch{/* Optional anchor confirmation never fails profile save. */}
      }
    }

    if(this.options.invalidation){
      try{this.options.invalidation.onIdentityUpdated({profile:structuredClone(next)});}catch{/* Never break profile save on listener error. */}
    }
    for(const listener of this.listeners){
      try{listener(structuredClone(next));}catch{/* Never break profile save on listener error. */}
    }
    return {profile:structuredClone(next),...(voiceprintAttributedCalls!==undefined?{voiceprintAttributedCalls}:{})};
  }

  revoke():OwnerIdentityProfile {
    return this.update({confirmed:false}).profile;
  }

  /** Deterministically infer an initial owner-identity draft from connected
   * accounts, frequent call-recording contacts, and pending voiceprint anchor.
   * Never guesses private facts or mutates storage. */
  infer():OwnerIdentityInference {
    const db=this.store.db;
    const accountNames:string[]=[];
    const evidenceSummary:string[]=[];

    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sources'").get()){
      const rows=db.prepare("SELECT json_extract(config_json,'$.name') AS source_name, json_extract(config_json,'$.ownerAccount.name') AS acc_name, json_extract(config_json,'$.ownerAccount.provider') AS provider FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL AND json_extract(config_json,'$.ownerAccount.name') IS NOT NULL").all() as {source_name:string|null;acc_name:string|null;provider:string|null}[];
      for(const row of rows){
        if(row.acc_name?.trim()){
          accountNames.push(row.acc_name.trim());
          evidenceSummary.push(`已连接账号（${row.provider||row.source_name||'source'}）：${row.acc_name.trim()}`);
        }
      }
    }

    // Collect top recurring named contacts from call-recording filenames
    const contactCounts=new Map<string,{name:string;phones:Set<string>;count:number}>();
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items'").get()){
      const rows=db.prepare("SELECT json_extract(payload_json,'$.windowTitle') AS title FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND json_extract(payload_json,'$.windowTitle') IS NOT NULL ORDER BY occurred_at DESC LIMIT 1200").all() as {title:string|null}[];
      for(const row of rows){
        if(!row.title)continue;
        const meta=parseCallRecordingFilename(row.title);
        if(!meta.isCallRecording||meta.isServiceNumber||!meta.contactName)continue;
        const key=normalizeToken(meta.contactName);
        if(!key)continue;
        const entry=contactCounts.get(key)??{name:meta.contactName,phones:new Set<string>(),count:0};
        entry.count++;
        if(meta.phoneNumber)entry.phones.add(normalizePhone(meta.phoneNumber));
        contactCounts.set(key,entry);
      }
    }

    const knownPeople:KnownPerson[]=[...contactCounts.values()]
      .filter(entry=>entry.count>=2)
      .sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name))
      .slice(0,12)
      .map(entry=>({
        id:'contact:'+sha256(normalizeToken(entry.name)).slice(0,16),
        name:entry.name,
        aliases:[],
        phoneNumbers:[...entry.phones].slice(0,5),
      }));
    if(knownPeople.length){
      evidenceSummary.push(`通话录音高频联系人（${knownPeople.slice(0,4).map(p=>p.name).join('、')}${knownPeople.length>4?' 等':''}）`);
    }

    let pendingOwnerQuestionsCount=0;
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_questions'").get()){
      const row=db.prepare("SELECT COUNT(*) AS n FROM owner_questions WHERE json_extract(json,'$.state') IN ('open','deferred')").get() as {n:number}|undefined;
      pendingOwnerQuestionsCount=Number(row?.n??0);
    }

    const anchorStatus=this.options.voiceprints?.ownerAnchorStatus();
    const pendingVoiceprintAnchor=anchorStatus?.state==='pending_confirmation'?anchorStatus.candidate:undefined;
    if(pendingVoiceprintAnchor){
      evidenceSummary.push(`跨 ${pendingVoiceprintAnchor.distinctPhones} 个号码发现高频共同声纹（${pendingVoiceprintAnchor.clusterSize} 段）`);
    }

    const current=this.get();
    const mergedAliases=uniqueStrings([...current.aliases,...accountNames],50);
    const canonicalName=current.canonicalName||accountNames[0]||'';
    const existingPeopleKeys=new Set(current.knownPeople.map(p=>normalizeToken(p.name)));
    const mergedPeople=[...current.knownPeople,...knownPeople.filter(p=>!existingPeopleKeys.has(normalizeToken(p.name)))].slice(0,200);

    return ownerIdentityInferenceSchema.parse({
      canonicalName,
      aliases:mergedAliases.filter(alias=>normalizeToken(alias)!==normalizeToken(canonicalName)),
      knownPeople:mergedPeople,
      evidenceSummary:evidenceSummary.slice(0,8),
      pendingOwnerQuestionsCount,
      ...(pendingVoiceprintAnchor?{pendingVoiceprintAnchor}:{}),
    });
  }

  view():OwnerIdentityView {
    return ownerIdentityViewSchema.parse({profile:this.get(),inference:this.infer()});
  }

  matchesOwnerName(candidate:string|undefined):boolean {
    if(!candidate)return false;
    const profile=this.get();
    if(!profile.confirmed)return false;
    const needle=normalizeToken(candidate);
    if(!needle)return false;
    if(profile.canonicalName&&normalizeToken(profile.canonicalName)===needle)return true;
    return profile.aliases.some(alias=>normalizeToken(alias)===needle);
  }

  findKnownPerson(contactName?:string,phoneNumber?:string):KnownPerson|undefined {
    const profile=this.get();
    const normPhone=phoneNumber?normalizePhone(phoneNumber):'';
    const normName=contactName?normalizeToken(contactName):'';
    if(!normPhone&&!normName)return undefined;
    for(const person of profile.knownPeople){
      if(normPhone&&person.phoneNumbers.some(p=>normalizePhone(p)===normPhone))return person;
      if(normName&&(normalizeToken(person.name)===normName||person.aliases.some(a=>normalizeToken(a)===normName)))return person;
    }
    return undefined;
  }

  /** Compact owner-identity snapshot exposed via AmbientContext once confirmed. */
  attributionSnapshot(){
    const profile=this.get();
    if(!profile.confirmed)return undefined;
    const attributionVersion=profile.attributionVersion??Math.max(1,profile.version);
    return {
      version:attributionVersion,
      fingerprint:sha256(JSON.stringify(['owner-identity-snapshot@1',attributionVersion,attributionSemanticFingerprint(profile)])),
      ...(profile.canonicalName?{canonicalName:profile.canonicalName}:{}),
      ...(profile.aliases.length?{aliases:profile.aliases}:{}),
      confirmed:true,
      personalMonologueIsOwner:profile.rules.personalRecordingMonologueIsOwner,
    };
  }

  /** Build structured call-recording participant context from filename + profile. */
  resolveCallContext(title?:string){
    if(!title)return undefined;
    const meta=parseCallRecordingFilename(title);
    if(!meta.isCallRecording)return undefined;
    const profile=this.get();
    const known=this.findKnownPerson(meta.contactName,meta.phoneNumber);
    return {
      isCallRecording:true as const,
      ...(meta.contactName?{contactName:meta.contactName}:{}),
      ...(meta.phoneNumber?{phoneNumber:meta.phoneNumber}:{}),
      isServiceNumber:meta.isServiceNumber,
      ownerAlwaysPresent:profile.confirmed&&profile.rules.callRecordingOwnerAlwaysPresent,
      ...(known?{knownPersonName:known.name,...(known.relation?{knownPersonRelation:known.relation}:{})}:{}),
    };
  }
}

export interface OwnerIdentityReprocessHandlers {
  readonly preview:()=>OwnerIdentityReprocessCandidates;
  readonly reprocess:()=>Promise<OwnerIdentityReprocessResult>;
}

export function registerOwnerIdentityRoutes(
  app:FastifyInstance,
  service:OwnerIdentityService,
  owner:(request:FastifyRequest)=>void,
  handlers?:OwnerIdentityReprocessHandlers,
){
  app.get('/api/owner-identity',async request=>{
    owner(request);
    return service.view();
  });
  if(handlers){
    app.get('/api/owner-identity/reprocess-candidates',async request=>{
      owner(request);
      return handlers.preview();
    });
    app.post('/api/owner-identity/reprocess-candidates',{bodyLimit:1024},async request=>{
      owner(request);
      return handlers.reprocess();
    });
  }
  app.put('/api/owner-identity',{bodyLimit:32768},async request=>{
    owner(request);
    return service.update(ownerIdentityUpdateSchema.parse(request.body));
  });
  app.post('/api/owner-identity/confirm',{bodyLimit:32768},async request=>{
    owner(request);
    const body=request.body&&typeof request.body==='object'?ownerIdentityUpdateSchema.parse(request.body):{};
    const inferred=service.infer();
    return service.update({
      canonicalName:body.canonicalName??inferred.canonicalName,
      aliases:body.aliases??inferred.aliases,
      phoneNumbers:body.phoneNumbers,
      knownPeople:body.knownPeople??inferred.knownPeople,
      rules:body.rules,
      confirmVoiceprintAnchor:body.confirmVoiceprintAnchor,
      confirmed:true,
    });
  });
  app.post('/api/owner-identity/revoke',{bodyLimit:1024},async request=>{
    owner(request);
    return {profile:service.revoke()};
  });
}
