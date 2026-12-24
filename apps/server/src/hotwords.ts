import {asyncMap} from './async-collections.js';
import {lockEvidence} from './pg-evidence.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {parseCallRecordingFilename} from '@mote/shared';
import {fuzzyPhoneticKey,isPureCjk,levenshtein,phoneticKey} from './phonetic.js';
import type {FileAnalysis} from './file-processing.js';
import type {FileProcessingSettings} from '@mote/shared';

export const HOTWORD_TRUST_TIERS=['T1','T2','T3'] as const;
export type HotwordTrustTier=typeof HOTWORD_TRUST_TIERS[number];
export const HOTWORD_CATEGORIES=['person','place','brand','tech','project','custom'] as const;
export type HotwordCategory=typeof HOTWORD_CATEGORIES[number];

export const MAX_INJECTED_HOTWORDS=30;
const TIER_RANK:Record<HotwordTrustTier,number>={T1:3,T2:2,T3:1};

export interface HotwordCandidate {
  readonly term:string;
  readonly category?:HotwordCategory;
  readonly tier:HotwordTrustTier;
  readonly source:string;
  readonly weight?:number;
  readonly aliases?:readonly string[];
}

export interface HotwordEntry {
  readonly id:string;
  readonly term:string;
  readonly normalizedTerm:string;
  readonly phoneticKey:string;
  readonly category:HotwordCategory;
  readonly tier:HotwordTrustTier;
  readonly source:string;
  readonly weight:number;
  readonly enabled:boolean;
  readonly hitCount:number;
  readonly aliases:string[];
  readonly createdAt:string;
  readonly updatedAt:string;
}

export interface HotwordProvider {
  readonly id:string;
  readonly version:string;
  readonly defaultTier:HotwordTrustTier;
  collect():readonly HotwordCandidate[]|Promise<readonly HotwordCandidate[]>;
}

export interface HotwordSpotMatch {
  readonly matchedText:string;
  readonly canonicalTerm:string;
  readonly tier:HotwordTrustTier;
  readonly category:HotwordCategory;
  readonly matchType:'confusion_alias'|'exact_phonetic'|'fuzzy_phonetic'|'ascii_near';
  readonly offset:number;
}

export interface UpsertHotwordOutcome {
  readonly action:'inserted'|'updated'|'blocked_as_alias'|'skipped_invalid';
  readonly entry?:HotwordEntry;
  readonly canonicalTerm?:string;
  readonly aliasRegistered?:string;
}

const MAX_TERM_LENGTH=48;
const INVALID_TERM=/^[\d\s\p{P}\p{S}]+$/u;

export function normalizeHotwordTerm(raw:string):string {
  return raw.normalize('NFKC').replace(/[,\r\n\t]+/g,' ').replace(/\s+/g,' ').trim();
}

function isValidHotwordTerm(term:string):boolean {
  if(term.length<2||term.length>MAX_TERM_LENGTH)return false;
  if(INVALID_TERM.test(term))return false;
  if(/^\d+$/.test(term))return false;
  return true;
}

/** Collection-style registry exposed via ProcessingPluginHost (`mote.hotword-provider@1`).
 * Any source plugin (contacts, coding, calendar, notes, Lark/DingTalk, etc.) can
 * contribute hotwords without hardcoding source dependencies in the ASR pipeline. */
export class HotwordRegistry {
  private providers=new Map<string,HotwordProvider>();
  register(provider:HotwordProvider):()=>void {
    if(!provider.id||!/^[a-z][a-z0-9._-]{1,99}$/.test(provider.id))throw new StoreError('Invalid hotword provider ID');
    if(this.providers.has(provider.id))throw new StoreError(`Hotword provider ${provider.id} is already registered`,409);
    this.providers.set(provider.id,provider);
    return ()=>{if(this.providers.get(provider.id)===provider)this.providers.delete(provider.id);};
  }
  unregister(id:string){this.providers.delete(id);}
  list():HotwordProvider[]{return [...this.providers.values()];}
}

type EntryRow={id:string;term:string;normalized_term:string;phonetic_key:string;category:string;tier:string;source:string;weight:number;enabled:boolean;hit_count:number;created_at:Date;updated_at:Date;aliases?:string[]};

/** Global cross-source personal hotword service with Tier-1/2/3 trust grading,
 * phonetic anti-poisoning, <=30 dynamic injection budget, two-stage phonetic
 * spotting, and optional Unified LLM periodic distillation. */
export class HotwordService {
  readonly registry:HotwordRegistry;
  constructor(private readonly store:Store,registry?:HotwordRegistry){
    this.registry=registry??new HotwordRegistry();
  }

  private async toEntry(row:EntryRow):Promise<HotwordEntry> {
    const aliases=row.aliases??(await this.store.db.all('SELECT alias FROM hotword_aliases WHERE entry_id=$1 ORDER BY alias',[row.id]) as {alias:string}[]).map(r=>r.alias);
    return {
      id:row.id,term:row.term,normalizedTerm:row.normalized_term,phoneticKey:row.phonetic_key,
      category:(HOTWORD_CATEGORIES.includes(row.category as HotwordCategory)?row.category:'custom') as HotwordCategory,
      tier:(HOTWORD_TRUST_TIERS.includes(row.tier as HotwordTrustTier)?row.tier:'T2') as HotwordTrustTier,
      source:row.source,weight:Number(row.weight),enabled:row.enabled,hitCount:Number(row.hit_count),
      aliases,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString(),
    };
  }

  /** Insert or update a hotword candidate while enforcing Tier-1/2/3 phonetic anti-poisoning.
   * - A T2/T3 candidate phonetically identical to an existing higher-tier term is BLOCKED
   *   from becoming an active hotword and auto-registered as a confusion alias instead.
   * - A T1 term demotes any existing T2/T3 homophones into confusion aliases on itself. */
  async upsert(candidate:HotwordCandidate):Promise<UpsertHotwordOutcome> {
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['audio:hotwords']);
      return await this.save(candidate);
    });
  }

  private async save(candidate:HotwordCandidate):Promise<UpsertHotwordOutcome> {
    const term=normalizeHotwordTerm(candidate.term);
    if(!isValidHotwordTerm(term))return {action:'skipped_invalid'};
    const normalized=term.toLowerCase();
    const pKey=phoneticKey(term);
    if(!pKey)return {action:'skipped_invalid'};
    const now=new Date().toISOString();
    const tier=candidate.tier;
    const category=candidate.category??'custom';
    const weight=Math.max(0.1,Math.min(100,Number.isFinite(candidate.weight)?candidate.weight!:tier==='T1'?5:tier==='T2'?2:1));
    const db=this.store.db;

    // 1. Check exact normalized match first.
    const existing=await db.get('SELECT * FROM hotword_entries WHERE normalized_term=$1',[normalized]) as EntryRow|undefined;
    if(existing){
      const existingTier=(HOTWORD_TRUST_TIERS.includes(existing.tier as HotwordTrustTier)?existing.tier:'T2') as HotwordTrustTier;
      const promotedTier=TIER_RANK[tier]>TIER_RANK[existingTier]?tier:existingTier;
      const nextTerm=TIER_RANK[tier]>TIER_RANK[existingTier]?term:existing.term;
      const nextWeight=Math.max(Number(existing.weight),weight);
      const nextCategory=existing.category==='custom'&&category!=='custom'?category:existing.category;
      await db.run('UPDATE hotword_entries SET term=$1,tier=$2,weight=$3,category=$4,updated_at=$5 WHERE id=$6',[nextTerm,promotedTier,nextWeight,nextCategory,now,existing.id]);
      await this.addAliases(existing.id,candidate.aliases??[],candidate.source,now);
      if(TIER_RANK[promotedTier]>TIER_RANK[existingTier]){
        await this.demoteWeakerHomophones(existing.id,normalized,pKey,promotedTier,now);
      }
      const updated=await db.get('SELECT * FROM hotword_entries WHERE id=$1',[existing.id]) as EntryRow;
      return {action:'updated',entry:await this.toEntry(updated)};
    }

    // 2. Phonetic conflict / anti-poisoning check across existing active entries.
    const homophones=await db.all('SELECT * FROM hotword_entries WHERE phonetic_key=$1 AND enabled',[pKey]) as EntryRow[];
    const stronger=homophones.find(row=>TIER_RANK[(row.tier as HotwordTrustTier)??'T2']>TIER_RANK[tier]);
    if(stronger){
      // Anti-poisoning: block weaker homophone and record it as a confusion alias on the authoritative term.
      await db.run('INSERT INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(alias,entry_id) DO NOTHING',[term,stronger.id,pKey,candidate.source,now]);
      return {action:'blocked_as_alias',canonicalTerm:stronger.term,aliasRegistered:term,entry:await this.toEntry(stronger)};
    }

    // 3. Insert new authoritative term; if this is higher-tier (e.g. T1), demote weaker homophones into aliases.
    const id=randomUUID();
    await db.run('INSERT INTO hotword_entries(id,term,normalized_term,phonetic_key,category,tier,source,weight,enabled,hit_count,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,0,$9,$10)',[id,term,normalized,pKey,category,tier,candidate.source,weight,now,now]);
    await this.addAliases(id,candidate.aliases??[],candidate.source,now);
    await this.demoteWeakerHomophones(id,normalized,pKey,tier,now);
    const inserted=await db.get('SELECT * FROM hotword_entries WHERE id=$1',[id]) as EntryRow;
    return {action:'inserted',entry:await this.toEntry(inserted)};
  }

  private async demoteWeakerHomophones(authoritativeId:string,normalizedTerm:string,pKey:string,tier:HotwordTrustTier,now:string){
    const db=this.store.db;
    const homophones=await db.all('SELECT * FROM hotword_entries WHERE phonetic_key=$1 AND id!=$2 AND enabled',[pKey,authoritativeId]) as EntryRow[];
    for(const weaker of homophones){
      if(TIER_RANK[tier]>TIER_RANK[(weaker.tier as HotwordTrustTier)??'T2']){
        const carried=(await db.all('SELECT alias,phonetic_key,source FROM hotword_aliases WHERE entry_id=$1',[weaker.id]) as {alias:string;phonetic_key:string;source:string}[]);
        await db.run('INSERT INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(alias,entry_id) DO NOTHING',[weaker.term,authoritativeId,weaker.phonetic_key,'anti-poisoning-demote',now]);
        for(const item of carried){
          if(item.alias.toLowerCase()!==normalizedTerm){
            await db.run('INSERT INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(alias,entry_id) DO NOTHING',[item.alias,authoritativeId,item.phonetic_key,item.source,now]);
          }
        }
        await db.run('DELETE FROM hotword_entries WHERE id=$1',[weaker.id]);
      }
    }
  }

  private async addAliases(entryId:string,aliases:readonly string[],source:string,now:string){
    const db=this.store.db;
    for(const raw of aliases){
      const alias=normalizeHotwordTerm(raw);
      if(!isValidHotwordTerm(alias))continue;
      const pKey=phoneticKey(alias);
      if(!pKey)continue;
      await db.run('INSERT INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(alias,entry_id) DO NOTHING',[alias,entryId,pKey,source,now]);
    }
  }

  async list(options?:{tier?:HotwordTrustTier;enabledOnly?:boolean;limit?:number}):Promise<HotwordEntry[]> {
    const limit=Math.max(1,Math.min(500,options?.limit??200));
    const rows=await this.store.db.all<EntryRow>(`SELECT e.*,
      ARRAY(SELECT a.alias FROM hotword_aliases a WHERE a.entry_id=e.id ORDER BY a.alias) AS aliases
      FROM hotword_entries e WHERE ($1::text IS NULL OR tier=$1) AND (NOT $2::boolean OR enabled)
      ORDER BY CASE tier WHEN 'T1' THEN 0 WHEN 'T2' THEN 1 ELSE 2 END, weight DESC, hit_count DESC, updated_at DESC,id LIMIT $3`,
      [options?.tier??null,!!options?.enabledOnly,limit]);
    return await asyncMap(rows,async row=>await this.toEntry(row));
  }

  async remove(id:string):Promise<boolean> {
    const result=await this.store.db.run('DELETE FROM hotword_entries WHERE id=$1',[id]);
    return Number(result.changes)>0;
  }

  async setEnabled(id:string,enabled:boolean):Promise<boolean> {
    const result=await this.store.db.run('UPDATE hotword_entries SET enabled=$1,updated_at=$2 WHERE id=$3',[enabled,new Date().toISOString(),id]);
    return Number(result.changes)>0;
  }

  /** Run all registered HotwordProviders in strict authority order (T1 -> T2 -> T3)
   * so high-trust entries always shield against lower-tier homophone poisoning. */
  async refreshFromProviders():Promise<{providersRun:number;inserted:number;updated:number;blockedAsAlias:number}> {
    const providers=[...this.registry.list()].sort((a,b)=>TIER_RANK[b.defaultTier]-TIER_RANK[a.defaultTier]);
    let inserted=0,updated=0,blockedAsAlias=0;
    for(const provider of providers){
      let candidates:readonly HotwordCandidate[];
      try{candidates=await provider.collect();}
      catch{continue;}
      const sorted=[...candidates].sort((a,b)=>TIER_RANK[b.tier]-TIER_RANK[a.tier]);
      for(const candidate of sorted){
        const res=await this.upsert(candidate);
        if(res.action==='inserted')inserted++;
        else if(res.action==='updated')updated++;
        else if(res.action==='blocked_as_alias')blockedAsAlias++;
      }
    }
    return {providersRun:providers.length,inserted,updated,blockedAsAlias};
  }

  /** Select <=30 high-value de-poisoned terms tailored to one recording:
   * 1) Call-recording filename terms, 2) T1 manual/edit terms, 3) top T1/T2 terms. */
  async selectForRecording(input:{title:string;sourceId?:string;limit?:number}):Promise<string[]> {
    const cap=Math.max(1,Math.min(MAX_INJECTED_HOTWORDS,input.limit??MAX_INJECTED_HOTWORDS));
    const selected:string[]=[];
    const seen=new Set<string>();
    const push=(term:string)=>{
      const clean=normalizeHotwordTerm(term);
      if(!isValidHotwordTerm(clean))return;
      const key=clean.toLowerCase();
      if(seen.has(key)||selected.length>=cap)return;
      seen.add(key);
      selected.push(clean);
    };
    const meta=parseCallRecordingFilename(input.title);
    for(const term of meta.filenameTerms)push(term);

    // Priority order: T1 owner/manual first, then T1 contacts/coding, then T2 memories. Never inject T3 directly.
    const rows=await this.store.db.all(`
      SELECT term FROM hotword_entries
      WHERE enabled AND tier IN ('T1','T2')
      ORDER BY
        CASE WHEN source IN ('owner-manual','transcript-edit') THEN 0 WHEN tier='T1' THEN 1 ELSE 2 END,
        weight DESC, hit_count DESC, updated_at DESC
      LIMIT $1
    `,[cap*2]) as {term:string}[];
    for(const row of rows){
      if(selected.length>=cap)break;
      push(row.term);
    }
    return selected;
  }

  /** Two-stage PhoneticHotwordSpotter: scan a Pass-1 transcript against the FULL
   * active hotword lexicon + registered confusion aliases to locate phonetic misses
   * for refinement triage or targeted chunk re-ASR. */
  async spotInTranscript(text:string):Promise<HotwordSpotMatch[]> {
    if(!text||!text.trim())return [];
    const entries=(await this.list({enabledOnly:true,limit:500})).filter(e=>e.tier!=='T3');
    if(!entries.length)return [];
    const matches:HotwordSpotMatch[]=[];
    const seenSpan=new Set<string>();
    const record=(match:HotwordSpotMatch)=>{
      const key=`${match.offset}:${match.matchedText}:${match.canonicalTerm}`;
      if(seenSpan.has(key))return;
      seenSpan.add(key);
      matches.push(match);
    };

    // Pass 1: explicit confusion aliases (highest precision)
    const lowerText=text.toLowerCase();
    for(const entry of entries){
      for(const alias of entry.aliases){
        if(alias.toLowerCase()===entry.normalizedTerm)continue;
        let idx=lowerText.indexOf(alias.toLowerCase());
        while(idx>=0){
          const matchedText=text.slice(idx,idx+alias.length);
          if(matchedText.toLowerCase()!==entry.normalizedTerm){
            record({matchedText,canonicalTerm:entry.term,tier:entry.tier,category:entry.category,matchType:'confusion_alias',offset:idx});
          }
          idx=lowerText.indexOf(alias.toLowerCase(),idx+alias.length);
        }
      }
    }

    // Pass 2: CJK n-gram phonetic matching for 2..5 character CJK hotwords
    const cjkByLength=new Map<number,Map<string,HotwordEntry>>();
    const fuzzyByLength=new Map<number,Map<string,HotwordEntry>>();
    const asciiEntries:HotwordEntry[]=[];
    for(const entry of entries){
      if(isPureCjk(entry.term)&&entry.term.length>=2&&entry.term.length<=5){
        const len=entry.term.length;
        const exactMap=cjkByLength.get(len)??new Map<string,HotwordEntry>();
        if(!exactMap.has(entry.phoneticKey))exactMap.set(entry.phoneticKey,entry);
        cjkByLength.set(len,exactMap);
        if(len>=3){
          const fKey=fuzzyPhoneticKey(entry.term);
          const fMap=fuzzyByLength.get(len)??new Map<string,HotwordEntry>();
          if(fKey&&!fMap.has(fKey))fMap.set(fKey,entry);
          fuzzyByLength.set(len,fMap);
        }
      }else if(/^[a-zA-Z][a-zA-Z0-9._-]{2,}$/.test(entry.term)){
        asciiEntries.push(entry);
      }
    }

    if(cjkByLength.size){
      const chars=[...text];
      for(const [len,exactMap] of cjkByLength){
        const fMap=fuzzyByLength.get(len);
        for(let i=0;i<=chars.length-len;i++){
          const slice=chars.slice(i,i+len).join('');
          if(!isPureCjk(slice))continue;
          const pKey=phoneticKey(slice);
          const exactHit=exactMap.get(pKey);
          if(exactHit&&slice!==exactHit.term){
            const offset=chars.slice(0,i).join('').length;
            record({matchedText:slice,canonicalTerm:exactHit.term,tier:exactHit.tier,category:exactHit.category,matchType:'exact_phonetic',offset});
            continue;
          }
          if(fMap){
            const fHit=fMap.get(fuzzyPhoneticKey(slice));
            if(fHit&&slice!==fHit.term){
              const offset=chars.slice(0,i).join('').length;
              record({matchedText:slice,canonicalTerm:fHit.term,tier:fHit.tier,category:fHit.category,matchType:'fuzzy_phonetic',offset});
            }
          }
        }
      }
    }

    // Pass 3: ASCII technical/brand token near-miss (edit distance 1 on tokens >=4 chars)
    if(asciiEntries.length){
      const tokenRegex=/[A-Za-z][A-Za-z0-9._-]{2,}/g;
      for(const m of text.matchAll(tokenRegex)){
        const word=m[0],lower=word.toLowerCase(),offset=m.index??0;
        for(const entry of asciiEntries){
          if(word===entry.term)continue;
          if(lower===entry.normalizedTerm){
            // Case mismatch only for distinctive mixed-case terms (e.g. Fastify / SQLite)
            if(entry.term!==entry.normalizedTerm){
              record({matchedText:word,canonicalTerm:entry.term,tier:entry.tier,category:entry.category,matchType:'ascii_near',offset});
            }
            continue;
          }
          if(entry.normalizedTerm.length>=4&&Math.abs(lower.length-entry.normalizedTerm.length)<=1&&levenshtein(lower,entry.normalizedTerm)===1){
            record({matchedText:word,canonicalTerm:entry.term,tier:entry.tier,category:entry.category,matchType:'ascii_near',offset});
          }
        }
      }
    }

    return matches.sort((a,b)=>a.offset-b.offset);
  }

  /** Optional Unified LLM distiller (routed through models.defaults.file via FileAnalysis).
   * Silently skips when no LLM is configured so local offline mode never fails. */
  async distillWithModel(
    candidates:readonly HotwordCandidate[],
    analyze?:FileAnalysis,
    settings?:FileProcessingSettings,
    signal?:AbortSignal,
  ):Promise<{distilled:number;skippedReason?:string}> {
    if(!candidates.length)return {distilled:0,skippedReason:'empty'};
    if(!analyze||!settings)return {distilled:0,skippedReason:'no_model_configured'};
    const bounded=candidates.slice(0,60);
    const syntheticId=randomUUID();
    const record={
      id:syntheticId,deviceId:'central',capturedAt:new Date().toISOString(),source:'file' as const,
      appId:'mote.hotwords',appName:'HotwordDistiller',windowTitle:'Hotword Candidate Batch',
      ocrText:JSON.stringify(bounded.map(c=>({term:c.term,tier:c.tier,source:c.source}))),
    };
    const prompt=`Filter these noisy candidate terms into clean personal hotwords (proper nouns, people, places, projects, brands, technical terms). Drop generic phrases and obvious ASR gibberish. Return JSON only: {"terms":[{"term":"...","category":"person|place|brand|tech|project|custom","aliases":["optional likely ASR homophone"]}]}.`;
    try{
      const result=await analyze([record],prompt,settings,signal,{operationId:'hotwords:distill',jobId:syntheticId,requestId:randomUUID()},undefined,{responseMode:'other'});
      const cleaned=result.answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'');
      const parsed=z.object({
        terms:z.array(z.object({
          term:z.string().min(2).max(MAX_TERM_LENGTH),
          category:z.enum(HOTWORD_CATEGORIES).default('custom'),
          aliases:z.array(z.string().min(2).max(MAX_TERM_LENGTH)).max(5).default([]),
        }).strict()).max(60),
      }).strict().parse(JSON.parse(cleaned));
      let distilled=0;
      for(const item of parsed.terms){
        const outcome=await this.upsert({term:item.term,category:item.category,tier:'T2',source:'llm-distill',weight:2.5,aliases:item.aliases});
        if(outcome.action==='inserted'||outcome.action==='updated')distilled++;
      }
      return {distilled};
    }catch(error){
      if(signal?.aborted)throw error;
      return {distilled:0,skippedReason:'model_unavailable'};
    }
  }
}

/** Register Mote's built-in source hotword providers (Contacts from filenames [T1],
 * Technical terms from coding sessions [T1], and Curated Memories [T2]). */
export function registerBuiltinHotwordProviders(registry:HotwordRegistry,store:Store):()=>void {
  const disposers:Array<()=>void>=[];

  disposers.push(registry.register({
    id:'mote.hotwords.contacts',
    version:'1',
    defaultTier:'T1',
    async collect(){
      const rows=await store.db.all(`
        SELECT v.metadata_json#>>'{manifest,item,title}' AS title
        FROM file_control_state v JOIN file_control_state h ON h.item_id=v.item_id AND h.kind='file_head' AND h.current
        JOIN sources s ON s.id=h.revision AND s.enabled AND NOT s.excluded
        WHERE v.kind='file_version' AND v.metadata_json#>>'{manifest,item,mimeType}' LIKE 'audio/%'
        GROUP BY 1 ORDER BY max(v.created_at) DESC LIMIT 500
      `) as {title:string|null}[];
      const freq=new Map<string,number>();
      for(const row of rows){
        if(!row.title)continue;
        const parsed=parseCallRecordingFilename(row.title);
        if(!parsed.isCallRecording||parsed.isServiceNumber)continue;
        for(const term of parsed.filenameTerms){
          freq.set(term,(freq.get(term)??0)+1);
        }
      }
      return [...freq.entries()].map(([term,count])=>({
        term,category:'person' as const,tier:'T1' as const,source:'mote.hotwords.contacts',
        weight:Math.min(10,3+Math.log2(count+1)),
      }));
    },
  }));

  disposers.push(registry.register({
    id:'mote.hotwords.coding',
    version:'1',
    defaultTier:'T1',
    async collect(){
      const rows=await store.db.all(`
        SELECT i.payload_json->>'windowTitle' AS window_title, i.payload_json#>>'{provenance,document,coding,repository}' AS repo
        FROM items i JOIN sources s ON s.id=coalesce(i.provenance_source_id,i.source_id) AND s.enabled AND NOT s.excluded
        WHERE i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.payload_json#>'{provenance,document,coding}' IS NOT NULL
        ORDER BY i.ingest_seq DESC LIMIT 300
      `) as {window_title:string|null;repo:string|null}[];
      const freq=new Map<string,number>();
      const tokenRe=/\b[A-Za-z][A-Za-z0-9._-]{2,28}\b/g;
      const stop=new Set(['src','app','apps','packages','test','tests','main','master','true','false','null','index','readme','json','yaml','http','https','localhost','users','documents','projects']);
      for(const row of rows){
        for(const text of [row.repo,row.window_title]){
          if(!text)continue;
          for(const m of text.matchAll(tokenRe)){
            const tok=m[0];
            if(stop.has(tok.toLowerCase()))continue;
            freq.set(tok,(freq.get(tok)??0)+1);
          }
        }
      }
      return [...freq.entries()]
        .filter(([,count])=>count>=2)
        .sort((a,b)=>b[1]-a[1])
        .slice(0,80)
        .map(([term,count])=>({
          term,category:'tech' as const,tier:'T1' as const,source:'mote.hotwords.coding',
          weight:Math.min(8,2+Math.log2(count)),
        }));
    },
  }));

  disposers.push(registry.register({
    id:'mote.hotwords.memories',
    version:'1',
    defaultTier:'T2',
    async collect(){
      const rows=await store.db.all(`
        SELECT title, statement AS summary FROM memories m
        WHERE status='published' AND superseded_by IS NULL
          AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(m.json->'evidenceIds') AS e(id)
            LEFT JOIN items i ON i.id=e.id LEFT JOIN sources s ON s.id=coalesce(i.provenance_source_id,i.source_id)
            WHERE i.id IS NULL OR i.deleted_at IS NOT NULL OR i.privacy_excluded OR s.enabled IS NOT TRUE OR s.excluded)
        ORDER BY created_at DESC,id LIMIT 200
      `) as {title:string|null;summary:string|null}[];
      const freq=new Map<string,number>();
      const tokenRe=/\b[A-Z][A-Za-z0-9._-]{2,28}\b/g;
      for(const row of rows){
        const text=`${row.title??''} ${row.summary??''}`;
        for(const m of text.matchAll(tokenRe)){
          const tok=m[0];
          freq.set(tok,(freq.get(tok)??0)+1);
        }
      }
      return [...freq.entries()]
        .filter(([,count])=>count>=2)
        .sort((a,b)=>b[1]-a[1])
        .slice(0,60)
        .map(([term,count])=>({
          term,category:'project' as const,tier:'T2' as const,source:'mote.hotwords.memories',
          weight:Math.min(5,1.5+Math.log2(count)),
        }));
    },
  }));

  return ()=>{for(const dispose of disposers.splice(0))dispose();};
}

const addHotwordBody=z.object({
  term:z.string().trim().min(2).max(MAX_TERM_LENGTH),
  category:z.enum(HOTWORD_CATEGORIES).default('custom'),
  aliases:z.array(z.string().trim().min(2).max(MAX_TERM_LENGTH)).max(10).default([]),
  source:z.enum(['owner-manual','transcript-edit']).default('owner-manual'),
}).strict();

export function registerHotwordRoutes(app:FastifyInstance,service:HotwordService,authorizeOwner:(req:FastifyRequest)=>void){
  app.get('/api/hotwords',async req=>{
    authorizeOwner(req);
    return {
      items:await service.list({limit:300}),
      providers:service.registry.list().map(p=>({id:p.id,version:p.version,defaultTier:p.defaultTier})),
      maxInjectedPerChunk:MAX_INJECTED_HOTWORDS,
    };
  });
  app.post('/api/hotwords',{bodyLimit:8192},async req=>{
    authorizeOwner(req);
    const body=addHotwordBody.parse(req.body);
    const outcome=await service.upsert({term:body.term,category:body.category,tier:'T1',source:body.source,weight:10,aliases:body.aliases});
    if(outcome.action==='skipped_invalid')throw new StoreError('Invalid hotword term',400);
    return outcome;
  });
  app.delete('/api/hotwords/:id',async req=>{
    authorizeOwner(req);
    const id=z.string().uuid().parse((req.params as {id:string}).id);
    if(!await service.remove(id))throw new StoreError('Hotword not found',404);
    return {deleted:true};
  });
  app.post('/api/hotwords/refresh',{bodyLimit:1024},async req=>{
    authorizeOwner(req);
    return await service.refreshFromProviders();
  });
}
