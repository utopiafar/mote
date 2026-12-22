import {estimateSerializedTokens,type ContextReader,type OpeningStandingIndex,type OpeningStandingIndexEntry,type QueryInput} from '@mote/agent';
import type {EvidenceDependencies} from '@mote/shared';
import {z} from 'zod';
import {StoreError} from './evidence-store.js';

export const FULL_STANDING_INLINE_MAX_CARDS=20;
export const FULL_STANDING_INLINE_MAX_TOKENS=6_000;
export const STANDING_INDEX_MAX_ENTRIES=250;
export const STANDING_INDEX_MAX_TOKENS=12_000;

type Lead=NonNullable<QueryInput['openingMemories']>[number];
type Scope=Pick<QueryInput,'after'|'before'|'deviceId'|'contextTime'>&{
  projectKey?:string;repositoryKey?:string;provider?:string;sessionId?:string;
  includeCodingStanding?:boolean;
};
const validityTime=z.string().max(64).datetime({offset:true});

function isCodingScopedMemory(memory:Record<string,unknown>):boolean {
  if(memory.domain==='coding')return true;
  return Array.isArray(memory.scopeRefs)&&memory.scopeRefs.length>0;
}

function hasCodingScope(scope:Scope):boolean {
  return scope.includeCodingStanding===true||Boolean(scope.projectKey||scope.repositoryKey||scope.provider||scope.sessionId);
}

/** Standing has its own complete pass. Keep search and recency from scanning
 * the same cards again, including coding rules hidden from general chat. */
export function openingMemoryFilters(args:{id?:string;contextPriority?:'standing'},includeCodingStanding:boolean){
  if(args.id)return {};
  return args.contextPriority==='standing'?{excludeCodingScoped:!includeCodingStanding}:{excludeStanding:true};
}

/** One projection for preparation and transport revalidation. Preserve complete
 * derived claims and limits; the real model budget owns request capacity. */
export function openingMemoryLead(memory:Record<string,unknown>):Lead|undefined {
  if(typeof memory.id!=='string'||memory.status!=='published')return;
  const admission=memory.admission&&typeof memory.admission==='object'&&!Array.isArray(memory.admission)?memory.admission as Record<string,unknown>:undefined;
  if(admission&&admission.layer!=='memory')return;
  if(typeof memory.title!=='string'||typeof memory.statement!=='string'||typeof memory.createdAt!=='string')return;
  const attribution=admission?.attribution;
  const scopedAdmission=typeof admission?.scope==='string'&&admission.scope.trim()&&typeof attribution==='string'&&['user','third_party','observed','inferred'].includes(attribution)?
    {scope:admission.scope,attribution:attribution as NonNullable<Lead['admission']>['attribution']}:undefined;
  if(memory.contextPriority==='standing'&&!scopedAdmission)return;
  const validity=(field:'validFrom'|'validUntil')=>{const parsed=validityTime.safeParse(memory[field]);return parsed.success?parsed.data:undefined;};
  const validFrom=validity('validFrom'),validUntil=validity('validUntil');
  return {id:memory.id,title:memory.title,statement:memory.statement,uncertainty:typeof memory.uncertainty==='string'?memory.uncertainty:'',status:'published',tier:memory.tier==='consolidated'?'consolidated':'episode',createdAt:memory.createdAt,
    ...(memory.contextPriority==='standing'?{contextPriority:'standing'}:{}),...(scopedAdmission?{admission:scopedAdmission}:{}),...(validFrom?{validFrom}:{}),...(validUntil?{validUntil}:{})};
}

function indexEntry(lead:Lead):OpeningStandingIndexEntry {
  const {id,title,tier,createdAt,validFrom,validUntil}=lead;
  const {scope,attribution}=lead.admission!;
  return {id,title,scope,attribution,tier,createdAt,...(validFrom?{validFrom}:{}),...(validUntil?{validUntil}:{})};
}

/** Reuse the same admission checks and exact projection at every model boundary. */
export function openingMemoryStandingIndexEntry(memory:Record<string,unknown>):OpeningStandingIndexEntry|undefined {
  const lead=openingMemoryLead(memory);
  return lead?.contextPriority==='standing'?indexEntry(lead):undefined;
}

type Candidate={lead:Lead;evidenceIds:unknown;preferred:boolean};
type OpeningContext={leads:Lead[];standingIndex?:OpeningStandingIndex;evidenceDependencies:EvidenceDependencies};

/** The same privacy-aware reader as model tools. Page the whole standing set
 * before selecting the core so priority survives page boundaries. */
export async function openingMemoryContext(reader:Pick<ContextReader,'memories'>,question:string,scope:Scope):Promise<OpeningContext> {
  const evidenceDependencies:EvidenceDependencies={version:1,complete:true,ids:[]};
  if(!reader.memories)return {leads:[],evidenceDependencies};
  const bounds={after:scope.after,before:scope.before,deviceId:scope.deviceId,asOf:scope.contextTime,layer:'memory' as const,status:'published' as const};
  const selected:Lead[]=[],seen=new Set<string>(),standing:Candidate[]=[];
  const includeCodingStanding=hasCodingScope(scope);
  const read=async(candidate:unknown,standingPass:boolean):Promise<Candidate|undefined>=>{
    if(!candidate||typeof candidate!=='object')return;
    const overview=candidate as Record<string,unknown>,id=overview.id;
    if(typeof id!=='string'||seen.has(id))return;
    if((standingPass||overview.contextPriority==='standing')&&!includeCodingStanding&&isCodingScopedMemory(overview)){seen.add(id);return;}
    const detail=typeof overview.statement==='string'&&Array.isArray(overview.evidenceIds)
      ?overview:(await reader.memories!({...bounds,id,limit:1})).items[0];
    if(!detail||typeof detail!=='object')return;
    const memory=detail as Record<string,unknown>;
    if((standingPass||memory.contextPriority==='standing')&&!includeCodingStanding&&isCodingScopedMemory(memory)){seen.add(id);return;}
    const lead=openingMemoryLead(memory);
    if(!lead||lead.id!==id||standingPass!==(lead.contextPriority==='standing'))return;
    seen.add(id);
    // Publishing an unedited proposal also increments version. Only an explicit
    // correction identifies an owner edit.
    return {lead,evidenceIds:memory.evidenceIds,preferred:lead.tier==='consolidated'||Boolean(memory.correction)};
  };
  const disclose=({lead,evidenceIds}:Candidate)=>{
    evidenceDependencies.ids.push(lead.id);
    if(!Array.isArray(evidenceIds)||!evidenceIds.length||evidenceIds.some(id=>typeof id!=='string'||!id))evidenceDependencies.complete=false;
    else evidenceDependencies.ids.push(...evidenceIds);
  };
  let cursor:string|undefined;
  const cursors=new Set<string>();
  do{
    const page=await reader.memories({...bounds,contextPriority:'standing',order:'created',limit:100,...(cursor?{cursor}:{})});
    for(const candidate of page.items){
      const card=await read(candidate,true);
      if(card)standing.push(card);
    }
    cursor=page.nextCursor??undefined;
    if(cursor){
      if(cursors.has(cursor))throw new StoreError('Memory context pagination changed; retry preparation',409);
      cursors.add(cursor);
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
  }while(cursor);
  // Preserve the reader's stable id order for equal timestamps.
  standing.sort((a,b)=>Number(b.preferred)-Number(a.preferred)||Date.parse(b.lead.createdAt)-Date.parse(a.lead.createdAt));
  const overflow:Candidate[]=[];
  for(const card of standing){
    if(selected.length<FULL_STANDING_INLINE_MAX_CARDS&&estimateSerializedTokens([...selected,card.lead]).tokens<=FULL_STANDING_INLINE_MAX_TOKENS){
      selected.push(card.lead);
      disclose(card);
    }else overflow.push(card);
  }
  const standingIndex:OpeningStandingIndex={total:standing.length,inlineCount:selected.length,omittedCount:overflow.length,entries:[]};
  // Reserve the counter fields and array delimiters. Charge each separator
  // conservatively without repeatedly serializing the growing index.
  let indexTokens=estimateSerializedTokens(standingIndex).tokens;
  for(const card of overflow){
    if(standingIndex.entries.length>=STANDING_INDEX_MAX_ENTRIES)break;
    const entry=indexEntry(card.lead);
    const cost=estimateSerializedTokens(entry).tokens+(standingIndex.entries.length?1:0);
    if(indexTokens+cost>STANDING_INDEX_MAX_TOKENS)continue;
    indexTokens+=cost;
    standingIndex.entries.push(entry);
    standingIndex.omittedCount--;
    disclose(card);
  }
  const add=async(candidate:unknown)=>{
    const card=await read(candidate,false);
    if(!card)return false;
    selected.push(card.lead);
    disclose(card);
    return true;
  };
  const search=question.trim().length<=160?question.trim():'';
  const [consolidated,searched]=await Promise.all([
    reader.memories({...bounds,tier:'consolidated',order:'event',limit:2}),
    search?reader.memories({...bounds,query:search,order:'event',limit:3}):Promise.resolve({items:[]}),
  ]);
  let ordinary=0;
  for(const candidate of [...consolidated.items,...searched.items]){
    if(ordinary===5)break;
    if(await add(candidate))ordinary++;
  }
  let recentCursor:string|undefined;
  const recentCursors=new Set<string>();
  const recentLimit=Math.min(100,Math.max(20,seen.size+5));
  while(ordinary<5){
    const page=await reader.memories({...bounds,order:'event',limit:recentLimit,...(recentCursor?{cursor:recentCursor}:{})});
    for(const candidate of page.items){
      if(ordinary===5)break;
      if(await add(candidate))ordinary++;
    }
    recentCursor=page.nextCursor??undefined;
    if(!recentCursor)break;
    if(recentCursors.has(recentCursor))throw new StoreError('Memory context pagination changed; retry preparation',409);
    recentCursors.add(recentCursor);
  }
  evidenceDependencies.ids=[...new Set(evidenceDependencies.ids)];
  return {leads:selected,...(overflow.length?{standingIndex}:{}),evidenceDependencies};
}
