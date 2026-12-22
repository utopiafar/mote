import {formatArtifactRef,formatEvidenceRef,moteConversationSourceId,type SourceContextDeclaration} from '@mote/shared';
import type {EvidenceStore as Store,Range} from './evidence-store.js';
import type {MemoryStore} from './memory.js';
import type {SourceStore} from './sources.js';
import {StoreError} from './evidence-store.js';
import {browseSourceContexts} from './source-context-catalog.js';
import {searchSessionEpisodePage,type SessionEpisodeAccess} from './session-episode-folder.js';

export const CONTEXT_DIRECTORIES=[
 {path:'/context/overview',layer:'L1–L4',description:'Source-stratified overview across active sources and memory/observation layers ordered by event time',expand:'memories'},
 {path:'/context/memory',layer:'L3/L4',description:'Selected candidate and long-term memories',expand:'memories'},
 {path:'/context/episodes',layer:'L2',description:'Bounded segments and semantic interpretations. Supply after and before for capture sessions and screenshot IDs.',expand:'segments'},
 {path:'/context/sources',layer:'L0/L1',description:'Original source catalog; exact or fresh evidence remains directly searchable',expand:'sources'},
] as const;

export type SourceCodingActivity={totalSessions:number;interactiveSessions:number;singleTurnSessions:number;emptySessions?:number;truncated?:boolean};
export type OverviewProviders={
 codingActivity?:(sourceId:string,scope:Range)=>SourceCodingActivity|undefined;
 captureAccess?:SessionEpisodeAccess;
};

type MemoryOverviewItem={id:string;title?:string;layer?:string;domain?:string;eventAt?:string;createdAt?:string;admission?:{layer?:string}};
function overviewRecentItems(items:unknown[]){
 return (items as MemoryOverviewItem[]).map(item=>({
  id:item.id,title:item.title,layer:item.admission?.layer??item.layer??'memory',
  ...(item.domain?{domain:item.domain}:{}),
  ...(item.eventAt?{eventAt:item.eventAt}:item.createdAt?{eventAt:item.createdAt}:{}),
 }));
}
function overviewEntryFromPage(source:{id:string;name:string;kind:string;ownerRelation?:string;sourceContextRef?:string},page:{items:unknown[];nextCursor:string|null},coding?:SourceCodingActivity){
 const recentItems=overviewRecentItems(page.items);
 return {
  layer:'source_overview' as const,
  sourceId:source.id,
  id:source.id,
  title:source.name,
  sourceName:source.name,
  sourceKind:source.kind,
  ownerRelation:source.ownerRelation??'unset',
  ...(source.sourceContextRef?{sourceContextRef:source.sourceContextRef}:{}),
  ...(coding?{codingActivity:coding}:{}),
  recentItems,
  hasMoreMemories:Boolean(page.nextCursor),
  expand:'memories' as const,
 };
}

/** Virtual read-only directories. Names express storage layers, never inferred user intent. */
export function contextIndex(store:Store,memories:Pick<MemoryStore,'page'>,sources:SourceStore,args:Range&{path?:string;query?:string}={},segments:Store['archive']['page']=args=>store.archive.page(args),overview?:OverviewProviders){
 const path=args.path??'/context',limit=Math.min(args.limit??6,12);
 if(!['/context','/context/overview','/context/memory','/context/episodes','/context/sources'].includes(path))throw new StoreError('Unknown context directory');
 const entries:unknown[]=[];
 // The root describes capabilities, not corpus statistics. Avoid a full-vault
 // count on the first screen; actual pages are loaded only on expansion.
 if(path==='/context'&&!args.query)return {path,entries:CONTEXT_DIRECTORIES,nextCursor:null,coverage:{scope:'directory_metadata'},next:'Search multiple layers with query, or select a path. This directory is not exhaustive evidence.',disclosureDependencies:{version:1 as const,complete:true,ids:[]},sourceContextDependencies:[] as SourceContextDeclaration[]};
 const sourceContextDependencies:SourceContextDeclaration[]=[];
 let nextCursor:string|null=null;
 if(path==='/context/overview'){
  const sourceLimit=args.limit!==undefined?Math.max(1,Math.min(args.limit,50)):24;
  const sourcePage=browseSourceContexts(store,sources,{...args,limit:sourceLimit});
  const relations=new Map(sources.listSources().map(s=>[s.id,s.ownerRelation]));
  const seenMemoryIds=new Set<string>();
  nextCursor=sourcePage.nextCursor;
  sourceContextDependencies.push(...sourcePage.sourceContextDependencies);
  for(const source of sourcePage.items){
   const isCoding=source.kind==='coding-agent';
   const coding=isCoding?overview?.codingActivity?.(source.id,args):undefined;
   const page=memories.page({...args,sourceId:source.id,layer:'all',order:'event',limit:isCoding?Math.min(limit,2):Math.min(limit,6),cursor:undefined});
   if(!page.items.length&&!(coding&&coding.totalSessions>0))continue;
   const entry=overviewEntryFromPage({...source,ownerRelation:relations.get(source.id)},page,coding);
   for(const item of entry.recentItems)if(item.id)seenMemoryIds.add(item.id);
   entries.push(entry);
  }
  if(!args.cursor&&!args.sourceId&&(args.sourceIds===undefined||args.sourceIds.includes(moteConversationSourceId))){
   const chatPage=memories.page({...args,sourceId:moteConversationSourceId,layer:'all',order:'event',limit:Math.min(limit,6),cursor:undefined});
   if(chatPage.items.length){
    const entry=overviewEntryFromPage({id:moteConversationSourceId,name:'Mote Chat',kind:'mote-conversation',ownerRelation:'owner'},chatPage);
    for(const item of entry.recentItems)if(item.id)seenMemoryIds.add(item.id);
    entries.push(entry);
   }
  }
  let otherMemoriesTruncated=false;
  if(!args.cursor&&!args.sourceId&&args.sourceIds===undefined){
   const otherPage=memories.page({...args,layer:'memory',order:'event',limit:Math.min(Math.max(limit*3,18),50),cursor:undefined});
   const remaining=overviewRecentItems(otherPage.items).filter(item=>item.id&&!seenMemoryIds.has(item.id)).slice(0,Math.min(limit,6));
   if(remaining.length){
    entries.push({layer:'memory_overview' as const,id:'other-memories',title:'Other memories',recentItems:remaining,hasMoreMemories:Boolean(otherPage.nextCursor)||otherPage.items.length>remaining.length,expand:'memories' as const});
   }else if(otherPage.nextCursor){
    otherMemoriesTruncated=true;
   }
  }
  return {path,entries,nextCursor,coverage:{scope:'source_stratified_overview',...(otherMemoriesTruncated?{otherMemoriesTruncated:true}:{}),note:'Ordered by real event time across memory and observation layers per active source. Use memories(sourceId, layer="all", order="event") or material_catalog(sourceId) to expand a source.'},sourceContextDependencies};
 }
 if(path==='/context'||path==='/context/memory'){
  const page=memories.page({...args,layer:'memory',limit});if(path==='/context/memory')nextCursor=page.nextCursor;
  for(const item of page.items)entries.push({layer:'memory',ref:formatEvidenceRef('memory',item.id),id:item.id,title:item.title,revision:item.revision,status:item.status,evidenceCount:item.evidenceCount,estimatedCharacters:6000,expand:'memories'});
 }
 if(path==='/context'||path==='/context/episodes'){
  const page=segments({...args,limit,maxCharacters:6000});if(path==='/context/episodes')nextCursor=page.nextCursor;
  for(const item of page.items)if(item)entries.push({layer:item.kind,ref:formatArtifactRef(item.id,item.revision),id:item.id,revision:item.revision,preview:item.text,firstAt:item.firstAt,lastAt:item.lastAt,deviceId:item.deviceId,coverage:item.metadata.complete===true?'bounded_complete':'partial',estimatedCharacters:item.metadata.characters??12000,expand:'segments'});
 }
 if(path==='/context/sources'||path==='/context'&&args.query){
  const page=browseSourceContexts(store,sources,{...args,cursor:path==='/context/sources'?args.cursor:undefined,limit});
  if(path==='/context/sources')nextCursor=page.nextCursor;
  sourceContextDependencies.push(...page.sourceContextDependencies);
  for(const source of page.items)entries.push({layer:'source',...source,title:source.name,expand:'source_items'});
 }

 // The existing cursor belongs to the archive. Never reinterpret it as a
 // capture cursor or repeat the same session summaries on subsequent pages.
 if(path==='/context/episodes'&&args.after&&args.before&&!args.cursor){
  const page=searchSessionEpisodePage(store,{...args,after:args.after,before:args.before,limit},overview?.captureAccess);
  const captureEpisodes=page.episodes.map(({dedupedText:_,...summary})=>({...summary,expand:'evidence' as const}));
  return {path,entries,nextCursor,captureEpisodes,coverage:{scope:'bounded_candidates',
   captureScanTruncated:page.scanTruncated,moreCaptureEpisodes:page.hasMore,
   originals:'Capture previews are discovery only. Narrow the time range for omitted members. Expand memberIds with evidence before quoting. For image details, expand screenCaptureIds with evidence, then use read_image if authorized.'},sourceContextDependencies};
 }
 return {path,entries,nextCursor,coverage:{scope:'bounded_candidates',originals:'Not searched by this overview. Use search_context for exact or fresh facts; missing candidates do not establish absence.'},sourceContextDependencies};
}

/** Resolves replaceable retrieval before rendering the same directory UI. */
export async function contextIndexAsync(store:Store,memories:{page:(args:Parameters<MemoryStore['page']>[0]&Range)=>Promise<ReturnType<MemoryStore['page']>>},sources:SourceStore,args:Range&{path?:string;query?:string}={},segments:Store['archive']['page']=scope=>store.archive.page(scope),overview?:OverviewProviders){
 const path=args.path??'/context';
 if(!['/context','/context/overview','/context/memory','/context/episodes','/context/sources'].includes(path))throw new StoreError('Unknown context directory');
 if(path==='/context/overview'){
  const limit=Math.min(args.limit??6,12),sourceLimit=args.limit!==undefined?Math.max(1,Math.min(args.limit,50)):24;
  const sourcePage=browseSourceContexts(store,sources,{...args,limit:sourceLimit});
  const relations=new Map(sources.listSources().map(s=>[s.id,s.ownerRelation]));
  const entries:unknown[]=[],seenMemoryIds=new Set<string>();
  for(const source of sourcePage.items){
   const isCoding=source.kind==='coding-agent';
   const coding=isCoding?overview?.codingActivity?.(source.id,args):undefined;
   const page=await memories.page({...args,sourceId:source.id,layer:'all',order:'event',limit:isCoding?Math.min(limit,2):Math.min(limit,6),cursor:undefined});
   if(!page.items.length&&!(coding&&coding.totalSessions>0))continue;
   const entry=overviewEntryFromPage({...source,ownerRelation:relations.get(source.id)},page,coding);
   for(const item of entry.recentItems)if(item.id)seenMemoryIds.add(item.id);
   entries.push(entry);
  }
  if(!args.cursor&&!args.sourceId&&(args.sourceIds===undefined||args.sourceIds.includes(moteConversationSourceId))){
   const chatPage=await memories.page({...args,sourceId:moteConversationSourceId,layer:'all',order:'event',limit:Math.min(limit,6),cursor:undefined});
   if(chatPage.items.length){
    const entry=overviewEntryFromPage({id:moteConversationSourceId,name:'Mote Chat',kind:'mote-conversation',ownerRelation:'owner'},chatPage);
    for(const item of entry.recentItems)if(item.id)seenMemoryIds.add(item.id);
    entries.push(entry);
   }
  }
  let otherMemoriesTruncated=false;
  if(!args.cursor&&!args.sourceId&&args.sourceIds===undefined){
   const otherPage=await memories.page({...args,layer:'memory',order:'event',limit:Math.min(Math.max(limit*3,18),50),cursor:undefined});
   const remaining=overviewRecentItems(otherPage.items).filter(item=>item.id&&!seenMemoryIds.has(item.id)).slice(0,Math.min(limit,6));
   if(remaining.length){
    entries.push({layer:'memory_overview' as const,id:'other-memories',title:'Other memories',recentItems:remaining,hasMoreMemories:Boolean(otherPage.nextCursor)||otherPage.items.length>remaining.length,expand:'memories' as const});
   }else if(otherPage.nextCursor){
    otherMemoriesTruncated=true;
   }
  }
  return {path,entries,nextCursor:sourcePage.nextCursor,coverage:{scope:'source_stratified_overview',...(otherMemoriesTruncated?{otherMemoriesTruncated:true}:{}),note:'Ordered by real event time across memory and observation layers per active source. Use memories(sourceId, layer="all", order="event") or material_catalog(sourceId) to expand a source.'},sourceContextDependencies:sourcePage.sourceContextDependencies};
 }
 if((path!=='/context'&&path!=='/context/memory')||path==='/context'&&!args.query)return contextIndex(store,{page:()=>({items:[],nextCursor:null})},sources,args,segments,overview);
 const page=await memories.page({...args,layer:'memory',limit:Math.min(args.limit??6,12)});
 return contextIndex(store,{page:()=>page},sources,args,segments,overview);
}
