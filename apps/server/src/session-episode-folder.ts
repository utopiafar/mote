import type {CaptureRecord} from '@mote/shared';
import {samples} from '@mote/shared/state-series';
import {z} from 'zod';
import {hasMeaningfulStateSeries,isNavigationOnly,isSystemInterface} from './capture-memory-funnel.js';
import {ContextReadService} from './context-read-service.js';
import {sha256,type EvidenceStore,type Range} from './evidence-store.js';
import {fuseRrfHybrid,type VectorHit} from './hybrid-retrieval.js';
import {broadenedTerms,literalTerms,queryTerms,rankDocuments} from './lexical-bm25.js';
import {isSystemScreenshotSurface} from './screenshot-ocr-policy.js';
import {normalizeVector} from './vector-codec.js';

const MEMBER_LIMIT=64;
const TEXT_LIMIT=3000;
const PREVIEW_LIMIT=600;
const windowSchema=z.object({
  after:z.string().datetime({offset:true}),before:z.string().datetime({offset:true}),
  gapMs:z.number().int().nonnegative().safe().default(180_000),
  limit:z.number().int().positive().default(20).transform(value=>Math.min(100,value)),
}).refine(value=>Date.parse(value.before)>Date.parse(value.after),{message:'before must be later than after'});

type Vector=readonly number[]|Float32Array;
export type SessionEpisodeOptions=Omit<Range,'cursor'|'includeTotal'|'capturedOrder'>&{
  after:string;
  before:string;
  gapMs?:number;
  query?:string;
  queryVector?:Vector;
  episodeVectors?:ReadonlyMap<string,Vector>;
};

export interface SessionEpisode {
  episodeId:string;
  deviceId:string;
  appId:string;
  appName:string;
  firstAt:string;
  lastAt:string;
  durationMs:number;
  memberCount:number;
  memberIds:string[];
  membersTruncated:boolean;
  contentMemberIds:string[];
  screenCaptureIds:string[];
  screenshotCount:number;
  hasBlindSpotScreenshots:boolean;
  dedupedText:string;
  preview:string;
}

/** Host callbacks never come from query arguments. Hidden originals cannot
 * affect text, grouping or rank. Private lineage includes even omitted IDs. */
export interface SessionEpisodeAccess {
  allows(record:CaptureRecord):boolean|Promise<boolean>;
  onMembers(ids:readonly string[]):void;
}

function prefix(text:string,limit:number){
  return text.slice(0,limit).replace(/[\uD800-\uDBFF]$/u,'');
}

// The v3 ingest contract already projects the named field values into ocrText.
// Reading the normal evidence view also picks up the current server OCR layer.
// Never use fused search text here: it includes the app identity and summary.
function contentLines(text:string){
  const lines:string[]=[];
  for(const part of prefix(text,12_000).split(/[\r\n\u2028\u2029]+/u)){
    const line=part.trim().replace(/\s+/gu,' ');
    if(!line||isNavigationOnly(line)||line.split(/[\s|·•,，/]+/u).every(word=>!word||isNavigationOnly(word)))continue;
    lines.push(line);
  }
  return lines;
}

class SessionText {
  private readonly lines:{key:string;text:string}[]=[];
  private readonly keys=new Set<string>();
  private size=0;

  add(lines:string[]){
    for(const line of lines){
      if(this.size>=TEXT_LIMIT)break;
      // Normalize presentation noise, retaining punctuation inside numbers,
      // amounts and identifiers. A later price change is distinct evidence.
      const key=line.normalize('NFKC').toLowerCase().replace(/\s+/gu,'').replace(/^[•·…]+|[。.!！…]+$/gu,'');
      if(!key||this.keys.has(key))continue;
      // Scrolling often cuts off one end of a paragraph. Keep the longer
      // version in place and compare only against a bounded recent window.
      const overlap=key.length<12?undefined:this.lines.slice(-16).find(previous=>
        previous.key.length>=12&&(previous.key.includes(key)||key.includes(previous.key)));
      if(overlap&&overlap.key.length>=key.length)continue;
      this.keys.add(key);
      if(overlap){
        this.size+=line.length-overlap.text.length;
        overlap.key=key;
        overlap.text=line;
      }else{
        this.size+=line.length+Number(this.lines.length>0);
        this.lines.push({key,text:line});
      }
    }
  }

  body(){return prefix(this.lines.map(line=>line.text).join('\n'),TEXT_LIMIT);}
}

type Interval={start:number;end:number};
function activeDuration(intervals:Interval[]){
  let total=0,covered=-Infinity;
  for(const {start,end} of intervals.sort((a,b)=>a.start-b.start)){
    total+=Math.max(0,end-Math.max(start,covered));
    covered=Math.max(covered,end);
  }
  return total;
}

class Session {
  private readonly text=new SessionText();
  private readonly intervals:Interval[]=[];
  readonly ids:string[]=[];
  private readonly content:string[]=[];
  private readonly screens:string[]=[];
  private firstBlind?:string;
  lastAt:number;

  constructor(readonly deviceId:string,readonly appId:string,readonly appName:string,readonly firstAt:number){
    this.lastAt=firstAt;
  }

  add(record:CaptureRecord,lines:string[],lower:number,upper:number){
    this.ids.push(record.id);
    if(lines.length){this.content.push(record.id);this.text.add(lines);}
    if(record.source==='screen'){
      this.screens.push(record.id);
      if(!record.ocrText.trim())this.firstBlind??=record.id;
    }
    // As in EvidenceStore.activity, durations end at the observation time.
    // The first state sample already represents the scalar capture.
    for(const sample of samples(record)){
      const end=Date.parse(sample.at);
      if(end>=upper)break;
      this.lastAt=Math.max(this.lastAt,end);
      if(sample.durationMs>0)this.intervals.push({start:Math.max(lower,end-sample.durationMs),end});
    }
  }

  view():SessionEpisode{
    const dedupedText=this.text.body();
    // Reserve room for text and image anchors even after long activity bursts.
    const priority=new Set([...(this.firstBlind?[this.firstBlind]:[]),...this.content.slice(0,16),...this.screens.slice(0,16)]);
    const shown=new Set([...priority,...this.ids].slice(0,MEMBER_LIMIT));
    return {
      episodeId:'ep_'+sha256(JSON.stringify(this.ids)).slice(0,32),
      deviceId:this.deviceId,appId:this.appId,appName:this.appName,
      firstAt:new Date(this.firstAt).toISOString(),lastAt:new Date(this.lastAt).toISOString(),
      durationMs:activeDuration(this.intervals),memberCount:this.ids.length,
      memberIds:this.ids.filter(id=>shown.has(id)),membersTruncated:this.ids.length>shown.size,
      contentMemberIds:this.content.filter(id=>shown.has(id)),screenCaptureIds:this.screens.filter(id=>shown.has(id)),
      screenshotCount:this.screens.length,hasBlindSpotScreenshots:this.firstBlind!==undefined,
      dedupedText,preview:prefix(dedupedText,PREVIEW_LIMIT),
    };
  }
}

async function foldSessionEpisodes(store:EvidenceStore,options:SessionEpisodeOptions,access?:SessionEpisodeAccess){
  const {after,before,gapMs,limit}=windowSchema.parse(options);
  const lower=Date.parse(after),upper=Date.parse(before);
  const excluded=await new ContextReadService(store.db).excludedSourceIds();
  const {ids,scanTruncated}=await store.sessionCaptureWindow(options,[...excluded]);
  const sessions:Session[]=[],current=new Map<string,Session>();
  for(let offset=0;offset<ids.length;offset+=200){
    for(const record of await store.evidence(ids.slice(offset,offset+200))){
      const {appId,appName,deviceId,source,ocrText,metadata}=record;
      if(record.privacy.excluded||isSystemInterface(appId,record.windowTitle,Boolean(ocrText.trim()))||
        isSystemScreenshotSurface({appId,appName,activityName:metadata?.activityName||metadata?.uiPage?.activity}))continue;
      // A later state outside the window must not revive a zero-length sample.
      if(source==='activity'&&record.durationMs<=0&&
        !hasMeaningfulStateSeries(record.stateSeries?.samples.filter(sample=>Date.parse(sample.at)<upper)))continue;
      if(access&&!await access.allows(record))continue;
      const lines=source==='activity'?[]:contentLines(ocrText);
      if(source==='ui_page'&&!lines.length)continue;
      const at=Date.parse(record.capturedAt),key=JSON.stringify([deviceId,appId]);
      let session=current.get(key);
      if(!session||!appId||at-session.lastAt>gapMs){
        session=new Session(deviceId,appId,appName,at);
        sessions.push(session);
        current.set(key,session);
      }
      session.add(record,lines,lower,upper);
    }
  }
  const candidates=sessions.map(session=>({episode:session.view(),ids:session.ids}));
  candidates.sort((a,b)=>b.episode.lastAt.localeCompare(a.episode.lastAt)||a.episode.episodeId.localeCompare(b.episode.episodeId));
  return {candidates,limit,scannedCaptures:ids.length,scanTruncated};
}

function lexicalRanking(episodes:SessionEpisode[],query:string){
  const documents=episodes.map(episode=>({id:episode.episodeId,at:episode.lastAt,body:episode.dedupedText.toLowerCase(),meta:''}));
  const terms=literalTerms(query);
  let matches=documents.filter(document=>terms.every(term=>document.body.includes(term.text)));
  // BM25 includes a freshness prior. Only actual matches may open the RRF
  // lexical gate, even when every candidate is recent.
  if(matches.length)return rankDocuments(matches,terms,documents.length);
  // Broaden long Chinese runs independently. Explicit short terms must
  // still all match, as in the capture search plan.
  const normalized=query.replace(/[，。！？、；：!?]+/gu,' ');
  const groups=queryTerms(normalized).map(broadenedTerms);
  if(!groups.length)return [];
  matches=documents.filter(document=>groups.every(group=>group.some(term=>document.body.includes(term.text))));
  return rankDocuments(matches,broadenedTerms(normalized),documents.length);
}

function unit(vector:Vector){
  try{return normalizeVector([...vector]);}catch(error){
    if(error instanceof RangeError)return undefined;
    throw error;
  }
}

function vectorRanking(episodes:SessionEpisode[],options:SessionEpisodeOptions){
  const hits:VectorHit[]=[];
  const query=options.queryVector&&unit(options.queryVector);
  if(!query||!options.episodeVectors)return hits;
  for(const {episodeId:id} of episodes){
    const raw=options.episodeVectors.get(id);
    if(raw?.length!==query.length)continue;
    const vector=unit(raw);
    if(vector)hits.push({id,score:query.reduce((sum,value,index)=>sum+value*vector[index],0)});
  }
  return hits.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
}

/** Bounded, read-only projection. Rank the entire authorized window before
 * limiting the page. No embedding provider or persistent episode index. */
export async function searchSessionEpisodePage(store:EvidenceStore,options:SessionEpisodeOptions,access?:SessionEpisodeAccess){
  const {candidates,scannedCaptures,scanTruncated,limit}=await foldSessionEpisodes(store,options,access);
  const query=options.query?.trim();
  let ranked=candidates;
  if(query||options.queryVector){
    const episodes=candidates.map(candidate=>candidate.episode);
    const lexicalIds=query?lexicalRanking(episodes,query).map(hit=>hit.id):[];
    const vectorHits=vectorRanking(episodes,options);
    const byId=new Map(candidates.map(candidate=>[candidate.episode.episodeId,candidate]));
    ranked=fuseRrfHybrid({lexicalIds,vectorHits}).map(id=>byId.get(id)!);
  }
  const episodes=ranked.slice(0,limit).map(({episode,ids})=>{
    access?.onMembers(ids);
    return episode;
  });
  return {episodes,scannedCaptures,scanTruncated,matchedCount:ranked.length,hasMore:ranked.length>limit};
}

export async function searchSessionEpisodes(store:EvidenceStore,options:SessionEpisodeOptions):Promise<SessionEpisode[]>{
  return (await searchSessionEpisodePage(store,options)).episodes;
}
