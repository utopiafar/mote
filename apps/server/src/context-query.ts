import {navigationScope,navigationRef,parseNavigationRef,intersectNavigationScope,type NavigationExpansion} from './context-navigation.js';
import {createHash} from 'node:crypto';
import type {BrowserEvidence} from '@mote/shared';
import {readUtf16Range} from './unicode-slice.js';
import {sourceContentTime,formatEvidenceRef,parseArtifactRef,parseEvidenceRef,fileViewSchema,type FileView,type CaptureRecord,type SourceConnection} from '@mote/shared';
import type {Memory} from './memory-schema.js';
import type {CaptureContextRead,ContextMemoryRevision,MemoryRead} from './evidence-read-ports.js';
import type {SourceStore} from './sources.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {StoreError,type Range} from './evidence-store.js';
import {defaultEvidenceExposurePolicy} from './evidence-exposure.js';

export type ContextQueryInput = Range & {
  query?:string;
  projectKey?:string;
  repositoryKey?:string;
  provider?:string;
  sessionId?:string;
  cursor?:string;
  limit?:number;
  maxCharacters?:number;
  includeRecentSessions?:boolean;
  includeMemories?:boolean;
};

export type ContextOrigin = {
  source:string;
  uri?:string;
  browser?:BrowserEvidence & {roleBasis?:'unverified_page_label'};
  ownerRelation?:'unknown';
  sourceId?:string;
  deviceId:string;
  appName:string;
  capturedAt:string;
  receivedAt:string;
  provider?:string;
  sessionId?:string;
  projectKey?:string;
  repositoryKey?:string;
  projectName?:string;
  branch?:string;
};

export type ContextCard = {
  ref:string;
  id:string;
  kind:string;
  title:string;
  snippet:string;
  matchReasons:string[];
  fileView?:FileView;
  origin:ContextOrigin;
  revision?:string;
  locator?:{offset:number;length:number;totalLength:number};
  evidenceRefs:string[];
  status?:string;
  applicability?:string;
  expansion?:NavigationExpansion;
};

export type ContextCoverage = {
  recordsScanned:number;
  recordsReturned:number;
  memoriesScanned:number;
  memoriesReturned:number;
  originalLatestAt:string|null;
  memoryLatestAt:string|null;
  sourceStates:Array<{id:string;name:string;state:string;lastSyncAt?:string}>;
  truncated:boolean;
};

export type ContextPage = {
  items:ContextCard[];
  coverage:ContextCoverage;
  nextCursor:string|null;
  truncated:boolean;
};

export type ContextReadItem = {
  evidenceCount?:number;
  evidenceRefsTruncated?:boolean;
  expansion?:NavigationExpansion;
  ref:string;
  id:string;
  kind:string;
  text:string;
  textRange:{offset:number;total:number;nextOffset:number|null};
  title?:string;
  origin?:ContextOrigin;
  evidenceRefs?:string[];
  status?:string;
  applicability?:string;
};

export type ContextReadPage = {
  items:ContextReadItem[];
  missingRefs:string[];
  truncated:boolean;
};

export type ContextBundle = {
  stableMemories:ContextCard[];
  recentSessions:ContextCard[];
  recentRecords:ContextCard[];
  coverage:ContextCoverage;
  nextCursor:string|null;
  truncated:boolean;
};

type CodingScope={provider:string;sessionId:string;projectKey:string;repositoryKey?:string;projectName?:string;branch?:string};
type Cursor={kind:'browse'|'search';hash:string;inner?:string|null};
const position=(r:CaptureRecord)=>Buffer.from(JSON.stringify({t:new Date(sourceContentTime(r)).toISOString(),id:r.id})).toString('base64url');

const MAX_SCAN=200;
const DEFAULT_LIMIT=20;
const MAX_LIMIT=100;
const MAX_MEMORY_PAGES=20;
const DEFAULT_SNIPPET=400;
const MAX_RESPONSE_CHARACTERS=16000;

function codingScope(record:CaptureRecord):CodingScope|undefined {
  const value=record.provenance?.document?.coding;
  return value?{provider:value.provider,sessionId:value.sessionId,projectKey:value.projectKey,...(value.repositoryKey?{repositoryKey:value.repositoryKey}:{}),...(value.projectName?{projectName:value.projectName}:{}),...(value.branch?{branch:value.branch}:{})}:undefined;
}

function hashQuery(value:unknown){return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);}
function encodeCursor(value:Cursor){const {inner,...rest}=value;return Buffer.from(JSON.stringify({...rest,...(inner?{position:JSON.parse(Buffer.from(inner,'base64url').toString())}:{})})).toString('base64url');}
function decodeCursor(value:string|undefined,kind:'browse'|'search',query:unknown):Cursor|undefined {
  if(!value)return;
  try {
    const parsed=JSON.parse(Buffer.from(value,'base64url').toString()) as Cursor;
    if(parsed.kind!==kind||parsed.hash!==hashQuery(query))throw Error();
    const position=(parsed as Cursor & {position?:unknown}).position;
    return {...parsed,...(position?{inner:Buffer.from(JSON.stringify(position)).toString('base64url')}:{})};
  } catch {throw new StoreError('Invalid context cursor');}
}

function boundLimit(value:number|undefined){return Math.max(1,Math.min(value??DEFAULT_LIMIT,MAX_LIMIT));}
function lower(value:string){return value.toLocaleLowerCase();}

function searchableText(record:CaptureRecord){
  const media=record.metadata?.media?.sessions.flatMap(session=>[session.appId,session.appName,session.title,session.artist,session.album,session.displaySubtitle,session.mediaId] as (string|undefined)[]).filter(Boolean)??[];
  return [record.appName,record.windowTitle,record.ocrText,record.mood,...media,record.metadata?JSON.stringify(record.metadata):''].filter(Boolean).join('\n');
}

function snippet(text:string,query:string|undefined,maxLength=DEFAULT_SNIPPET){
  const value=text||'';
  if(!value)return {text:'',locator:undefined};
  const terms=(query?.trim().split(/\s+/u).filter(Boolean)??[]).slice(0,12);
  const lowered=lower(value);
  let hit=-1,hitLength=0;
  for(const term of terms){const at=lowered.indexOf(lower(term));if(at>=0&&(hit<0||at<hit)){hit=at;hitLength=term.length;}}
  if(hit<0)return {text:value.slice(0,maxLength),locator:undefined};
  const radius=Math.max(40,Math.floor((maxLength-hitLength)/2));
  const start=Math.max(0,hit-radius),end=Math.min(value.length,start+maxLength);
  return {text:value.slice(start,end),locator:{offset:start,length:hitLength,totalLength:value.length}};
}

function recordOrigin(record:CaptureRecord):ContextOrigin {
  const scope=codingScope(record),p=record.provenance;
  const browser=p?.providerMeta?.browser??record.browserOrigin?.evidence;
  return {source:record.source,deviceId:record.deviceId,appName:record.appName,capturedAt:record.capturedAt,receivedAt:record.receivedAt,
    ...(p?.sourceId?{sourceId:p.sourceId}:{}),...scope,
    ...(browser?{uri:record.browserOrigin?.uri??p?.uri,...(browser.kind==='message'
      ?{sessionId:browser.sessionId,ownerRelation:'unknown' as const,browser:{...browser,roleBasis:'unverified_page_label' as const}}
      :{browser})}:{})};
}

function matches(record:CaptureRecord,args:ContextQueryInput,requireText=false){
  const scope=codingScope(record),p=record.provenance;
  if(requireText&&args.query){
    const haystack=lower([searchableText(record),scope?.projectKey,scope?.projectName,scope?.repositoryKey,scope?.sessionId,scope?.provider].filter(Boolean).join('\n'));
    for(const term of args.query.trim().split(/\s+/u).filter(Boolean).slice(0,12))if(!haystack.includes(lower(term)))return false;
  }
  if(p?.deleted)return false;
  return true;
}

function kind(record:CaptureRecord){
  if(record.provenance?.document?.coding||record.provenance?.providerMeta?.browser?.kind==='message'||record.browserOrigin?.evidence.kind==='message')return 'conversation';
  if(record.source==='note')return 'note';
  if(record.source==='file')return 'file';
  return record.source;
}

export function contextCard(record:CaptureRecord,query?:string,extra?:Partial<ContextCard>):ContextCard {
  const scope=codingScope(record),body=record.ocrText||record.windowTitle||(record.metadata?.media?searchableText(record):record.appName);
  const match=snippet(body,query);
  const reasons:string[]=[];
  if(query){
    if(record.source==='file'){const chunk=(record as CaptureRecord&{fileEvidence?:unknown}).fileEvidence;reasons.push(chunk&&match.locator?'extracted file text match':!chunk&&record.ocrText&&snippet(record.ocrText,query).locator?'literal text match':'file metadata or semantic match');}
    else reasons.push(match.locator?'literal text match':'metadata or prefix match');
  }
  if(scope?.projectKey)reasons.push(`projectKey=${scope.projectKey}`);
  if(scope?.sessionId)reasons.push(`sessionId=${scope.sessionId}`);
  const view=fileViewSchema.safeParse((record as CaptureRecord&{fileView?:unknown}).fileView);
  return {ref:formatEvidenceRef('capture',record.id),id:record.id,kind:kind(record),title:(record.windowTitle||record.appName||record.source).slice(0,200),snippet:match.text,matchReasons:reasons,origin:recordOrigin(record),...(view.success?{fileView:view.data}:{}),
    ...(record.provenance?.revision?{revision:record.provenance.revision}:{}),...(match.locator&&(record.source!=='file'||record.ocrText)?{locator:match.locator}:{}),evidenceRefs:[formatEvidenceRef('capture',record.id)],...extra};
}

function pageCoverage(records:number,items:number,memories:number,sources:SourceConnection[],stats:{lastCaptureAt?:string|null},memoryLatestAt:string|null,truncated:boolean):ContextCoverage {
  return {recordsScanned:records,recordsReturned:items,memoriesScanned:memories,memoriesReturned:memories,originalLatestAt:stats.lastCaptureAt??null,memoryLatestAt,
    sourceStates:sources.map(source=>({id:source.id,name:source.name,state:source.status?.state??'unknown',...(source.status?.lastSyncAt?{lastSyncAt:source.status.lastSyncAt}:{})})),truncated};
}

/** Metadata remains owned by its archive, source and Memory domains. It grants
 * no Memory body access or mutation capability. */
export interface ContextQueryMetadata {
  archive:Pick<Store,'stats'|'latestCaptureAt'>;
  sources:Pick<SourceStore,'listSources'>;
  latestMemoryCreatedAt():Promise<string|null>;
}

type ContextMemoryRead=Pick<MemoryRead,'memoryAsync'> & {
  page(args:ContextQueryInput):ReturnType<MemoryRead['memoryPageAsync']>;
  cursorFor(id:string):Promise<string|null>;
  revision(scope:ContextQueryInput):Promise<ContextMemoryRevision>;
  stillCurrent(items:Memory[],scope:ContextQueryInput,revision:ContextMemoryRevision):Promise<boolean>;
};

export class ContextQuery {
  constructor(
    private readonly captures:CaptureContextRead,
    private readonly memory:ContextMemoryRead,
    private readonly metadata:ContextQueryMetadata,
  ){}

  private async records(args:ContextQueryInput,queryRequired=false,innerCursor?:string|null,scanLimit=MAX_SCAN){
    return await this.captures.records({...args,limit:Math.min(MAX_SCAN,scanLimit),cursor:innerCursor??undefined},queryRequired);
  }

  private async page(raw:ContextQueryInput,mode:'browse'|'search'):Promise<ContextPage> {
    const args={...raw,limit:boundLimit(raw.limit)}, {cursor:_,limit:_limit,maxCharacters:_max,includeRecentSessions:_sessions,includeMemories:_memory,...query}=args;
    const cursor=decodeCursor(args.cursor,mode,query),records=await this.records(args,mode==='search'&&Boolean(args.query),cursor?.inner,mode==='search'?args.limit+1:MAX_SCAN);
    const max=Math.max(1000,Math.min(raw.maxCharacters??MAX_RESPONSE_CHARACTERS,MAX_RESPONSE_CHARACTERS));
    const items:ContextCard[]=[],groups=new Map<string,ContextCard>();let consumed:CaptureRecord|undefined,stopped=false;
    const makeCursor=()=>consumed?encodeCursor({kind:mode,hash:hashQuery(query),inner:position(consumed)}):raw.cursor??null;
    const result:ContextPage={items,coverage:pageCoverage(records.scanned,0,0,[],{lastCaptureAt:await this.metadata.archive.latestCaptureAt()},null,false),nextCursor:null,truncated:false};
    for(const record of records.items){
      if(!matches(record,args,mode==='browse'&&Boolean(args.query))){consumed=record;continue;}
      const scope=codingScope(record),key=scope?`project:${hashQuery([record.provenance?.sourceId,record.deviceId,scope.provider,scope.projectKey])}`:`source:${record.provenance?.sourceId??record.source}`;
      // Collection references are navigation objects, never unreadable evidence IDs.
      if(mode==='browse'&&groups.has(key)){consumed=record;continue;}
      if(items.length>=args.limit){stopped=true;break;}
      const item=contextCard(record,args.query);
      if(mode==='browse'){
        Object.assign(item,{ref:`collection:${hashQuery([key,record.id])}`,kind:scope?'project-candidate':'source-collection',title:scope?.projectName??scope?.projectKey??record.provenance?.sourceId??record.source,snippet:'Related records; this is a query view, not a canonical project identity.',expansion:{kind:'search',scope:{...(scope?{sourceId:record.provenance?.sourceId,deviceId:record.deviceId,provider:scope.provider,projectKey:scope.projectKey}:record.provenance?.sourceId?{sourceId:record.provenance.sourceId}:{source:record.source}),...(raw.deviceId?{deviceId:raw.deviceId}:{}),...(raw.repositoryKey?{repositoryKey:raw.repositoryKey}:{}),...(raw.after?{after:raw.after}:{}),...(raw.before?{before:raw.before}:{})},refs:[item.ref]}});
      }
      if(item.expansion){
        item.expansion.scope=navigationScope({...raw,...item.expansion.scope});
        item.ref=navigationRef('collection',formatEvidenceRef('capture',record.id),item.expansion.scope);
      }
      const previous=consumed;consumed=record;items.push(item);result.nextCursor=makeCursor();result.coverage.recordsReturned=items.length;
      if(JSON.stringify(result).length>max-16){
        if(items.length===1){item.snippet=item.snippet.slice(0,40);item.title=item.title.slice(0,40);item.matchReasons=[];delete item.locator;item.evidenceRefs=[];}
        if(JSON.stringify(result).length>max-16){items.pop();consumed=previous;stopped=true;break;}
      }
      if(mode==='browse')groups.set(key,item);
    }
    result.truncated=stopped||records.more;
    result.nextCursor=result.truncated?makeCursor():null;
    result.coverage.recordsReturned=items.length;result.coverage.truncated=result.truncated;
    if(!items.length&&stopped&&!consumed)throw new StoreError('Context response budget too small for one card',413);
    return result;
  }

  async browse(raw:ContextQueryInput):Promise<ContextPage> {return await this.page(raw,'browse');}
  async search(raw:ContextQueryInput):Promise<ContextPage> {return await this.page(raw,'search');}

  /** Ranked retrieval shares the Agent's optional-vector/lexical fallback path. */
  async retrieve(raw:ContextQueryInput){
    if(raw.cursor)throw new StoreError('Ranked retrieval does not accept pagination cursors');
    const rows=await this.captures.search({...raw,limit:boundLimit(raw.limit)}),max=Math.max(1000,Math.min(raw.maxCharacters??MAX_RESPONSE_CHARACTERS,MAX_RESPONSE_CHARACTERS));
    const page={items:[] as ContextCard[],retrieval:rows.retrieval,truncated:rows.length>=boundLimit(raw.limit)};
    for(const row of rows){
      page.items.push(contextCard(row,raw.query));
      if(JSON.stringify(page).length>max||Buffer.byteLength(JSON.stringify(page))>65536){page.items.pop();page.truncated=true;break;}
    }
    if(rows.length&&!page.items.length)throw new StoreError('Context response budget too small for one card',413);
    return page;
  }

  async read(refs:string[],offset=0,length=4000,scope:Range={}){return await this.readAsync(refs,offset,length,scope,true);}

  async readAsync(refs:string[],offset=0,length=4000,scope:Range={},reportWithdrawn=false):Promise<ContextReadPage>{
    const exposure=reportWithdrawn?{policy:defaultEvidenceExposurePolicy,operation:'expand' as const,reportWithdrawn}:undefined;
    const result:ContextReadItem[]=[];const missing:string[]=[];
    let remaining=12000;
    offset=Math.max(0,Math.floor(offset));length=Math.max(1,Math.min(4000,Math.floor(length)));
    for(const ref of refs.slice(0,5)){
      const take=Math.min(length,Math.floor(remaining/(Math.min(refs.length,5)-result.length-missing.length)));
      const readText=(value:string)=>{
        const range=readUtf16Range(value,offset,take);
        if(!range)throw new StoreError('Invalid UTF-16 text range',416);
        remaining-=range.text.length;
        return range;
      };
      const navigation=parseNavigationRef(ref);
      if(navigation){
        const narrowed=intersectNavigationScope(navigation.scope,scope),record=narrowed?(await this.captures.evidence([navigation.anchor],narrowed))[0]:undefined;
        if(!record||!narrowed){missing.push(ref);continue;}
        result.push({ref,id:ref,kind:navigation.kind,text:'',textRange:{offset:0,total:0,nextOffset:null},expansion:{kind:'search',scope:navigationScope(narrowed),refs:[navigation.anchor]}});
        continue;
      }
      if(parseArtifactRef(ref)){
        const artifact=await this.captures.artifact(ref,scope);if(!artifact){missing.push(ref);continue;}
        result.push({ref:artifact.ref,id:artifact.id,kind:'artifact',...readText(artifact.text),evidenceRefs:artifact.members.slice(0,30).map(id=>formatEvidenceRef('capture',id)),evidenceCount:artifact.members.length,evidenceRefsTruncated:artifact.members.length>30});
        continue;
      }
      const parsed=parseEvidenceRef(ref);if(!parsed){missing.push(ref);continue;}
      if(parsed.kind==='memory'){
        const memory=await this.memory.memoryAsync(ref,scope,false,exposure);if(!memory){missing.push(ref);continue;}const qualifier=attributionQualifier(memory);
        const text=qualifier+memory.title+'\n\n'+memory.statement+(qualifier?'':'\n\nUncertainty: '+memory.uncertainty);
        result.push({ref:formatEvidenceRef('memory',memory.id),id:memory.id,kind:'memory',...readText(text),...(qualifier?{admission:memory.admission,uncertainty:memory.uncertainty}:{}),title:memory.title,evidenceRefs:(memory.evidenceIds as string[]).map(id=>formatEvidenceRef('capture',id)),status:memory.status,applicability:memory.coding?.applicability??memory.admission?.scope});continue;
      }
      const record=(await this.captures.evidence([ref],scope))[0];if(!record){missing.push(ref);continue;}
      const text=record.ocrText||record.windowTitle||'';
      result.push({ref:formatEvidenceRef('capture',record.id),id:record.id,kind:kind(record),...readText(text),title:record.windowTitle||record.appName,origin:recordOrigin(record),evidenceRefs:[formatEvidenceRef('capture',record.id)]});
    }
    const page={items:result,missingRefs:missing,truncated:refs.length>5};
    // Metadata counts too. Preserve a resumable text offset for every shortened item.
    for(const item of [...result].reverse()){
      const excess=Math.max(JSON.stringify(page).length-MAX_RESPONSE_CHARACTERS,Math.ceil((Buffer.byteLength(JSON.stringify(page))-65536)/2));
      if(excess<=0)break;
      // Leave at least one complete scalar per nonempty result. If even that
      // cannot fit, the final budget check rejects this page.
      const shorter=readUtf16Range(item.text,0,Math.max(2,item.text.length-excess-64));
      if(!shorter||shorter.text.length===item.text.length)continue;
      item.text=shorter.text;
      item.textRange.nextOffset=item.textRange.offset+item.text.length;
      page.truncated=true;
    }
    if(JSON.stringify(page).length>MAX_RESPONSE_CHARACTERS||Buffer.byteLength(JSON.stringify(page))>65536)throw new StoreError('Context metadata exceeds response budget; read fewer references',413);
    return page;
  }

  async context(raw:ContextQueryInput){return await this.contextAsync(raw);}

  async contextAsync(raw:ContextQueryInput):Promise<ContextBundle> {
    const {cursor:_,limit:_limit,maxCharacters:_max,...scope}=raw,hash=hashQuery(scope),max=Math.max(1000,Math.min(raw.maxCharacters??MAX_RESPONSE_CHARACTERS,MAX_RESPONSE_CHARACTERS));
    type Position={kind:'context';hash:string;records?:string|null;memories?:string|null};
    let position:Position={kind:'context',hash};
    if(raw.cursor){try{position=JSON.parse(Buffer.from(raw.cursor,'base64url').toString());if(position.kind!=='context'||position.hash!==hash)throw Error();}catch(error){if(error instanceof StoreError)throw error;throw new StoreError('Invalid context cursor');}}
    const continuation=(value:Position)=>value.records===null&&value.memories===null?null:Buffer.from(JSON.stringify(value)).toString('base64url');
    const limit=boundLimit(raw.limit),budget=max-32;
    // Each read consumes one catalog page (at most 100 candidates). Refills
    // and retries share the request's allowance, including fully filtered pages.
    let pagesLeft=MAX_MEMORY_PAGES;
    retry:for(let attempt=0;attempt<3&&pagesLeft>0;attempt++){
      const base:ContextBundle={stableMemories:[],recentSessions:[],recentRecords:[],coverage:pageCoverage(0,0,0,[],{lastCaptureAt:await this.metadata.archive.latestCaptureAt()},null,false),nextCursor:null,truncated:false};
      const next:Position={...position};
      let budgetStopped=false;
      const size=(candidate:Position)=>JSON.stringify({...base,nextCursor:continuation(candidate)}).length;
      const fits=(candidate:Position)=>size(candidate)<=budget;
      if(scope.includeMemories===false)next.memories=null;
      const pins:Memory[]=[];
      const start=next.memories;
      const revision=start===null?undefined:await this.memory.revision({...scope,cursor:start});
      while(next.memories!==null&&pins.length<limit&&pagesLeft){
        const room=budget-size({...next,memories:null});
        const take=Math.min(DEFAULT_LIMIT,limit-pins.length,Math.max(1,Math.ceil(room/DEFAULT_SNIPPET)));
        pagesLeft--;
        const page=await this.memory.page({...scope,cursor:next.memories,limit:take});
        if(page.nextCursor&&page.nextCursor===next.memories)throw new StoreError('Memory cursor did not advance',409);
        for(const memory of page.items){
          if(!('evidenceIds' in memory))throw new StoreError('Memory detail unavailable',409);
          pins.push(memory);
          base.stableMemories.push(cardFromMemory(memory));
        }
        base.coverage.memoriesScanned=pins.length;
        // Check the serialized bundle before crossing a catalog page. A trim
        // must resume at the delivered prefix, never at the end of lookahead.
        let cursor=page.nextCursor;
        while(pins.length&&!fits({...next,memories:cursor})){
          budgetStopped=true;
          do{
            pins.pop();
            base.stableMemories.pop();
            base.coverage.memoriesScanned--;
          }while(pins.length&&!fits({...next,memories:null}));
          if(!pins.length)break;
          cursor=await this.memory.cursorFor(pins[pins.length-1].id);
          if(!cursor)continue retry;
        }
        next.memories=budgetStopped&&!pins.length?position.memories:cursor;
        if(budgetStopped)break;
      }
      // Count the first card that did not fit, excluding unused lookahead and rechecks.
      if(budgetStopped)base.coverage.memoriesScanned++;
      let total=base.stableMemories.length;
      for(let n=0;next.records!==null&&n<limit&&total<limit;n++){
        const page=await this.search({...scope,cursor:next.records,limit:1,maxCharacters:max});
        base.coverage.recordsScanned+=page.coverage.recordsScanned;
        const item=page.items[0];
        if(item){
          base.recentRecords.push(item);
          if(!fits({...next,records:page.nextCursor})){
            // A fully filtered window may leave room for the record only after
            // Memory is exhausted. Advance that window without consuming the record.
            const defer=!total&&next.memories!=null&&next.memories!==start&&
              fits({...next,memories:null,records:page.nextCursor});
            base.recentRecords.pop();
            budgetStopped=!defer;
            break;
          }
          total++;
        }
        next.records=page.nextCursor;
      }
      // A filtered window can advance the cursor even without delivered pins.
      if(start!==null&&(!revision||!await this.memory.stillCurrent(pins,scope,revision)))continue;
      base.nextCursor=continuation(next);
      base.truncated=base.coverage.truncated=Boolean(base.nextCursor);
      base.coverage.recordsReturned=base.recentRecords.length;
      base.coverage.memoriesReturned=base.stableMemories.length;
      if(scope.includeRecentSessions!==false)for(const session of this.sessionCards(base.recentRecords,scope)){
        base.recentSessions.push(session);
        if(JSON.stringify(base).length>max){base.recentSessions.pop();break;}
      }
      if(!total&&budgetStopped)throw new StoreError('Context response budget too small for one item',413);
      if(JSON.stringify(base).length>max)throw new StoreError('Context response budget too small',413);
      return base;
    }
    throw new StoreError('Context memories changed during read',409);
  }

  private sessionCards(records:ContextCard[],scope:ContextQueryInput):ContextCard[] {
    const map=new Map<string,ContextCard>();
    for(const record of records){const session=record.origin.sessionId;if(!session)continue;const identity=hashQuery([record.origin.sourceId,record.origin.deviceId,record.origin.provider,record.origin.projectKey,session]);const prior=map.get(identity);if(prior){prior.evidenceRefs=[...new Set([...prior.evidenceRefs,...record.evidenceRefs])].slice(0,20);continue;}map.set(identity,{...record,ref:`session:${identity}`,id:`session-${identity}`,expansion:{kind:'search',scope:{sourceId:record.origin.sourceId,deviceId:record.origin.deviceId,provider:record.origin.provider,projectKey:record.origin.projectKey,sessionId:session},refs:[record.ref]},kind:'session',title:session,snippet:`Recent session for ${record.origin.projectKey??'an unscoped source'}.`,matchReasons:['same sessionId'],evidenceRefs:[...record.evidenceRefs]});}
    return [...map.values()].map(item=>{item.expansion!.scope=navigationScope({...scope,...item.expansion!.scope});item.ref=navigationRef('session',item.expansion!.refs[0],item.expansion!.scope);return item;});
  }

  async status(){
    const stats=await this.metadata.archive.stats() as Record<string,unknown>,sources=await this.metadata.sources.listSources();
    const latestAt=await this.metadata.latestMemoryCreatedAt();
    return {archive:{captures:stats.captures??0,firstCaptureAt:stats.firstCaptureAt??null,lastCaptureAt:stats.lastCaptureAt??null,bytes:stats.bytes??0,logicalBytes:stats.logicalBytes??0},index:{counts:stats.indexing??[],mode:'postgres-trigram'},memories:{latestAt},sources:sources.map(source=>({id:source.id,name:source.name,kind:source.kind,enabled:source.enabled,state:source.status?.state??'unknown',lastSyncAt:source.status?.lastSyncAt??null})),limits:{maxItems:MAX_LIMIT,maxCharacters:MAX_RESPONSE_CHARACTERS}};
  }
}

function attributionQualifier(memory:Partial<Memory>){
  const admission=memory.admission;
  if(admission?.layer!=='observation'||admission.attribution!=='inferred')return '';
  return 'Tentative inference ('+admission.scope+'). '+(memory.uncertainty?memory.uncertainty+' ':'');
}

export function cardFromMemory(memory:Pick<Memory,'id'|'title'|'status'|'createdAt'|'evidenceIds'>&Partial<Memory>):ContextCard {
  const scope=memory.scopeRefs?.[0],capturedAt=memory.createdAt;
  return {ref:formatEvidenceRef('memory',memory.id),id:memory.id,kind:'memory',title:memory.title,snippet:(attributionQualifier(memory)+(memory.statement??'')).slice(0,DEFAULT_SNIPPET),matchReasons:['published memory','evidence-linked'],origin:{source:'memory',deviceId:scope?.deviceId??'memory',appName:'Mote memory',capturedAt,receivedAt:capturedAt,...(scope??{})},evidenceRefs:(memory.evidenceIds as string[]).map(id=>formatEvidenceRef('capture',id)),status:memory.status,applicability:memory.coding?.applicability??memory.admission?.scope};
}

/** Overview projections expose their Memory ref without disclosing original IDs. */
export function cardFromMemoryOverview(memory:Pick<Memory,'id'|'title'|'status'|'createdAt'>&Partial<Memory>):ContextCard {
  return cardFromMemory({...memory,evidenceIds:[]});
}
