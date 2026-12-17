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

export function installHotwordSchema(store:Store){
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS hotword_entries (
      id TEXT PRIMARY KEY,
      term TEXT NOT NULL UNIQUE,
      normalized_term TEXT NOT NULL,
      phonetic_key TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'custom',
      tier TEXT NOT NULL DEFAULT 'T2',
      source TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      enabled INTEGER NOT NULL DEFAULT 1,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hotword_entries_phonetic ON hotword_entries(phonetic_key);
    CREATE INDEX IF NOT EXISTS idx_hotword_entries_tier ON hotword_entries(tier, enabled, weight DESC);
    CREATE TABLE IF NOT EXISTS hotword_aliases (
      alias TEXT NOT NULL,
      entry_id TEXT NOT NULL REFERENCES hotword_entries(id) ON DELETE CASCADE,
      phonetic_key TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(alias, entry_id)
    );
    CREATE INDEX IF NOT EXISTS idx_hotword_aliases_alias ON hotword_aliases(alias);
  `);
}

type EntryRow={id:string;term:string;normalized_term:string;phonetic_key:string;category:string;tier:string;source:string;weight:number;enabled:number;hit_count:number;created_at:string;updated_at:string};

/** Global cross-source personal hotword service with Tier-1/2/3 trust grading,
 * phonetic anti-poisoning, <=30 dynamic injection budget, two-stage phonetic
 * spotting, and optional Unified LLM periodic distillation. */
export class HotwordService {
  readonly registry:HotwordRegistry;
  constructor(private readonly store:Store,registry?:HotwordRegistry){
    installHotwordSchema(store);
    this.registry=registry??new HotwordRegistry();
  }

  private toEntry(row:EntryRow):HotwordEntry {
    const aliases=(this.store.db.prepare('SELECT alias FROM hotword_aliases WHERE entry_id=? ORDER BY alias').all(row.id) as {alias:string}[]).map(r=>r.alias);
    return {
      id:row.id,term:row.term,normalizedTerm:row.normalized_term,phoneticKey:row.phonetic_key,
      category:(HOTWORD_CATEGORIES.includes(row.category as HotwordCategory)?row.category:'custom') as HotwordCategory,
      tier:(HOTWORD_TRUST_TIERS.includes(row.tier as HotwordTrustTier)?row.tier:'T2') as HotwordTrustTier,
      source:row.source,weight:Number(row.weight),enabled:row.enabled!==0,hitCount:Number(row.hit_count),
      aliases,createdAt:row.created_at,updatedAt:row.updated_at,
    };
  }

  /** Insert or update a hotword candidate while enforcing Tier-1/2/3 phonetic anti-poisoning.
   * - A T2/T3 candidate phonetically identical to an existing higher-tier term is BLOCKED
   *   from becoming an active hotword and auto-registered as a confusion alias instead.
   * - A T1 term demotes any existing T2/T3 homophones into confusion aliases on itself. */
  upsert(candidate:HotwordCandidate):UpsertHotwordOutcome {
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
    const existing=db.prepare('SELECT * FROM hotword_entries WHERE normalized_term=?').get(normalized) as EntryRow|undefined;
    if(existing){
      const existingTier=(HOTWORD_TRUST_TIERS.includes(existing.tier as HotwordTrustTier)?existing.tier:'T2') as HotwordTrustTier;
      const promotedTier=TIER_RANK[tier]>TIER_RANK[existingTier]?tier:existingTier;
      const nextTerm=TIER_RANK[tier]>TIER_RANK[existingTier]?term:existing.term;
      const nextWeight=Math.max(Number(existing.weight),weight);
      const nextCategory=existing.category==='custom'&&category!=='custom'?category:existing.category;
      const own=!db.isTransaction;
      if(own)db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare('UPDATE hotword_entries SET term=?,tier=?,weight=?,category=?,updated_at=? WHERE id=?')
          .run(nextTerm,promotedTier,nextWeight,nextCategory,now,existing.id);
        this.addAliases(existing.id,candidate.aliases??[],candidate.source,now);
        if(TIER_RANK[promotedTier]>TIER_RANK[existingTier]){
          this.demoteWeakerHomophones(existing.id,normalized,pKey,promotedTier,now);
        }
        if(own)db.exec('COMMIT');
      }catch(error){
        if(own&&db.isTransaction)db.exec('ROLLBACK');
        throw error;
      }
      const updated=db.prepare('SELECT * FROM hotword_entries WHERE id=?').get(existing.id) as EntryRow;
      return {action:'updated',entry:this.toEntry(updated)};
    }

    // 2. Phonetic conflict / anti-poisoning check across existing active entries.
    const homophones=db.prepare('SELECT * FROM hotword_entries WHERE phonetic_key=? AND enabled=1').all(pKey) as EntryRow[];
    const stronger=homophones.find(row=>TIER_RANK[(row.tier as HotwordTrustTier)??'T2']>TIER_RANK[tier]);
    if(stronger){
      // Anti-poisoning: block weaker homophone and record it as a confusion alias on the authoritative term.
      db.prepare('INSERT OR IGNORE INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES(?,?,?,?,?)')
        .run(term,stronger.id,pKey,candidate.source,now);
      return {action:'blocked_as_alias',canonicalTerm:stronger.term,aliasRegistered:term,entry:this.toEntry(stronger)};
    }

    // 3. Insert new authoritative term; if this is higher-tier (e.g. T1), demote weaker homophones into aliases.
    const id=randomUUID();
    const own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('INSERT INTO hotword_entries(id,term,normalized_term,phonetic_key,category,tier,source,weight,enabled,hit_count,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,0,?,?)')
        .run(id,term,normalized,pKey,category,tier,candidate.source,weight,now,now);
      this.addAliases(id,candidate.aliases??[],candidate.source,now);
      this.demoteWeakerHomophones(id,normalized,pKey,tier,now);
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
    const inserted=db.prepare('SELECT * FROM hotword_entries WHERE id=?').get(id) as EntryRow;
    return {action:'inserted',entry:this.toEntry(inserted)};
  }

  private demoteWeakerHomophones(authoritativeId:string,normalizedTerm:string,pKey:string,tier:HotwordTrustTier,now:string){
    const db=this.store.db;
    const homophones=db.prepare('SELECT * FROM hotword_entries WHERE phonetic_key=? AND id!=? AND enabled=1').all(pKey,authoritativeId) as EntryRow[];
    for(const weaker of homophones){
      if(TIER_RANK[tier]>TIER_RANK[(weaker.tier as HotwordTrustTier)??'T2']){
        const carried=(db.prepare('SELECT alias,phonetic_key,source FROM hotword_aliases WHERE entry_id=?').all(weaker.id) as {alias:string;phonetic_key:string;source:string}[]);
        db.prepare('INSERT OR IGNORE INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES(?,?,?,?,?)')
          .run(weaker.term,authoritativeId,weaker.phonetic_key,'anti-poisoning-demote',now);
        for(const item of carried){
          if(item.alias.toLowerCase()!==normalizedTerm){
            db.prepare('INSERT OR IGNORE INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES(?,?,?,?,?)')
              .run(item.alias,authoritativeId,item.phonetic_key,item.source,now);
          }
        }
        db.prepare('DELETE FROM hotword_entries WHERE id=?').run(weaker.id);
      }
    }
  }

  private addAliases(entryId:string,aliases:readonly string[],source:string,now:string){
    const db=this.store.db;
    for(const raw of aliases){
      const alias=normalizeHotwordTerm(raw);
      if(!isValidHotwordTerm(alias))continue;
      const pKey=phoneticKey(alias);
      if(!pKey)continue;
      db.prepare('INSERT OR IGNORE INTO hotword_aliases(alias,entry_id,phonetic_key,source,created_at) VALUES(?,?,?,?,?)')
        .run(alias,entryId,pKey,source,now);
    }
  }

  list(options?:{tier?:HotwordTrustTier;enabledOnly?:boolean;limit?:number}):HotwordEntry[] {
    const limit=Math.max(1,Math.min(500,options?.limit??200));
    const where:string[]=[];
    const params:(string|number)[]=[];
    if(options?.tier){where.push('tier=?');params.push(options.tier);}
    if(options?.enabledOnly){where.push('enabled=1');}
    const clause=where.length?`WHERE ${where.join(' AND ')}`:'';
    const rows=this.store.db.prepare(`SELECT * FROM hotword_entries ${clause} ORDER BY CASE tier WHEN 'T1' THEN 0 WHEN 'T2' THEN 1 ELSE 2 END, weight DESC, hit_count DESC, updated_at DESC LIMIT ?`).all(...params,limit) as EntryRow[];
    return rows.map(row=>this.toEntry(row));
  }

  remove(id:string):boolean {
    const result=this.store.db.prepare('DELETE FROM hotword_entries WHERE id=?').run(id);
    return Number(result.changes)>0;
  }

  setEnabled(id:string,enabled:boolean):boolean {
    const result=this.store.db.prepare('UPDATE hotword_entries SET enabled=?,updated_at=? WHERE id=?').run(enabled?1:0,new Date().toISOString(),id);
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
        const res=this.upsert(candidate);
        if(res.action==='inserted')inserted++;
        else if(res.action==='updated')updated++;
        else if(res.action==='blocked_as_alias')blockedAsAlias++;
      }
    }
    return {providersRun:providers.length,inserted,updated,blockedAsAlias};
  }

  /** Select <=30 high-value de-poisoned terms tailored to one recording:
   * 1) Call-recording filename terms, 2) T1 manual/edit terms, 3) top T1/T2 terms. */
  selectForRecording(input:{title:string;sourceId?:string;limit?:number}):string[] {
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
    const rows=this.store.db.prepare(`
      SELECT term FROM hotword_entries
      WHERE enabled=1 AND tier IN ('T1','T2')
      ORDER BY
        CASE WHEN source IN ('owner-manual','transcript-edit') THEN 0 WHEN tier='T1' THEN 1 ELSE 2 END,
        weight DESC, hit_count DESC, updated_at DESC
      LIMIT ?
    `).all(cap*2) as {term:string}[];
    for(const row of rows){
      if(selected.length>=cap)break;
      push(row.term);
    }
    return selected;
  }

  /** Two-stage PhoneticHotwordSpotter: scan a Pass-1 transcript against the FULL
   * active hotword lexicon + registered confusion aliases to locate phonetic misses
   * for refinement triage or targeted chunk re-ASR. */
  spotInTranscript(text:string):HotwordSpotMatch[] {
    if(!text||!text.trim())return [];
    const entries=this.list({enabledOnly:true,limit:500}).filter(e=>e.tier!=='T3');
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
        const outcome=this.upsert({term:item.term,category:item.category,tier:'T2',source:'llm-distill',weight:2.5,aliases:item.aliases});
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
    collect(){
      const rows=store.db.prepare(`
        SELECT DISTINCT json_extract(metadata_json,'$.manifest.item.title') AS title
        FROM file_control_state
        WHERE kind='file_version' AND json_extract(metadata_json,'$.manifest.item.mimeType') LIKE 'audio/%'
        ORDER BY rowid DESC LIMIT 500
      `).all() as {title:string|null}[];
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
    collect(){
      const rows=store.db.prepare(`
        SELECT json_extract(payload_json,'$.windowTitle') AS window_title, json_extract(payload_json,'$.provenance.document.coding.repository') AS repo
        FROM items
        WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND json_extract(payload_json,'$.provenance.document.coding') IS NOT NULL
        ORDER BY rowid DESC LIMIT 300
      `).all() as {window_title:string|null;repo:string|null}[];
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
    collect(){
      const rows=store.db.prepare(`
        SELECT title, summary FROM memories
        WHERE state='active'
        ORDER BY rowid DESC LIMIT 200
      `).all() as {title:string|null;summary:string|null}[];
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
      items:service.list({limit:300}),
      providers:service.registry.list().map(p=>({id:p.id,version:p.version,defaultTier:p.defaultTier})),
      maxInjectedPerChunk:MAX_INJECTED_HOTWORDS,
    };
  });
  app.post('/api/hotwords',{bodyLimit:8192},async req=>{
    authorizeOwner(req);
    const body=addHotwordBody.parse(req.body);
    const outcome=service.upsert({term:body.term,category:body.category,tier:'T1',source:body.source,weight:10,aliases:body.aliases});
    if(outcome.action==='skipped_invalid')throw new StoreError('Invalid hotword term',400);
    return outcome;
  });
  app.delete('/api/hotwords/:id',async req=>{
    authorizeOwner(req);
    const id=z.string().uuid().parse((req.params as {id:string}).id);
    if(!service.remove(id))throw new StoreError('Hotword not found',404);
    return {deleted:true};
  });
  app.post('/api/hotwords/refresh',{bodyLimit:1024},async req=>{
    authorizeOwner(req);
    return service.refreshFromProviders();
  });
}
