import {createHash} from 'node:crypto';
import {evidenceRefId,formatEvidenceRef,parseEvidenceRef} from '@mote/shared';
import {StoreError,type Range} from './evidence-store.js';
import {defaultEvidenceExposurePolicy,type EvidenceExposurePolicy} from './evidence-exposure.js';
import type {MemoryProviderRead,MemoryRead,MemoryReadExposure,MemoryReadSnapshot,MemoryReadSnapshots} from './evidence-read-ports.js';
import {MemoryProviderError,memoryProviderKey,memoryProviderRecordSchema,memoryProviderNamespaceSchema,memoryBodyDigest,withMemoryHostState} from './memory-provider-contract.js';
import {memorySchema,type Memory} from './memory-schema.js';
import type {MemoryStore} from './memory.js';

export type MemoryPageArgs=NonNullable<Parameters<MemoryStore['page']>[0]>&Range;
type MemoryPage=ReturnType<MemoryStore['page']>;
export const ownerChatMemory=Symbol('owner chat Memory');
export type MemoryExposure=MemoryReadExposure&{[ownerChatMemory]?:true};
export class MemoryOriginalWithdrawn extends StoreError {
  constructor(){super('Memory invalidated by original deletion',410);}
}

/** The evidence owner checks live originals, declarations and grants. The
 * published reader uses these checks both before and after provider reads. */
interface MemoryReadAuthority {
  catalogPage(args:MemoryPageArgs,ownerArchive:boolean):MemoryPage;
  modelPage(args:MemoryPageArgs,exposure:MemoryExposure):MemoryPage;
  detailVisible(id:string,scope:Range,ownerArchive:boolean,exposure:MemoryExposure,strictProof:boolean,pinned?:MemoryReadSnapshot['lineage'][string]):boolean;
  pinnedLineageVisible(id:string,lineage:MemoryReadSnapshot['lineage'][string],scope:Range,exposure:MemoryExposure):boolean;
  ownerListVisible(items:Memory[],scope:Range,pin?:MemoryReadSnapshot):Memory[];
  withdrawnIds(ids:readonly string[]):Set<string>;
  stillPresent(items:Memory[],ownerArchive:boolean):Memory[];
  originalAvailability(memory:Memory):Memory;
  assertReadable(cards:readonly Memory[],policy?:EvidenceExposurePolicy):void;
}

/** Reads published bodies through the currently bound provider, with retained
 * revisions scoped to a request. It cannot admit inputs or mutate a binding. */
export class PublishedMemoryReader implements MemoryRead,MemoryReadSnapshots {
  private readonly memorySnapshots=new WeakMap<object,MemoryReadSnapshot>();
  private readonly retainedSnapshots=new Set<MemoryReadSnapshot>();
  private disposed=false;

  constructor(private readonly records:Pick<MemoryStore,'get'>,private readonly authority:MemoryReadAuthority,
    private readonly provider:()=>MemoryProviderRead|undefined){}

  private assertOpen(){
    if(this.disposed)throw new StoreError('Evidence context reader is unavailable',503);
  }

  private activeProvider(){
    this.assertOpen();
    return this.provider();
  }

  private requireProvider(provider:MemoryProviderRead|undefined){
    if(!provider)throw new StoreError('The bound Memory provider is unavailable',503);
    return provider;
  }

  get memoryBindings():MemoryReadSnapshots['memoryBindings']{
    if(this.disposed||!this.provider())return undefined;
    return Object.freeze({retainSnapshot:(ids?:readonly string[])=>this.requireProvider(this.activeProvider()).retainSnapshot(ids)});
  }

  dispose(){
    if(this.disposed)return;
    this.disposed=true;
    for(const snapshot of this.retainedSnapshots){try{snapshot.release();}catch{}}
    this.retainedSnapshots.clear();
  }

  retainMemorySnapshot(context:object){
    this.assertOpen();
    let snapshot=this.memorySnapshots.get(context);
    if(!snapshot){
      snapshot=this.provider()?.retainSnapshot();
      if(snapshot){this.memorySnapshots.set(context,snapshot);this.retainedSnapshots.add(snapshot);}
    }
    return snapshot;
  }

  memorySnapshot(context?:object){
    return this.disposed||!context?undefined:this.memorySnapshots.get(context);
  }

  releaseMemorySnapshot(context:object){
    if(this.disposed)return;
    const snapshot=this.memorySnapshots.get(context);
    if(snapshot){this.memorySnapshots.delete(context);this.retainedSnapshots.delete(snapshot);snapshot.release();}
  }

  snapshotForTool(context?:object){
    const retained=this.memorySnapshot(context),owned=retained?undefined:this.activeProvider()?.retainSnapshot();
    return {snapshot:retained??owned,release:()=>owned?.release()};
  }

  memoryPage(args:MemoryPageArgs={},ownerArchive=false){
    const provider=this.activeProvider();
    if((args.level==='detail'||args.query)&&provider?.binding().namespace)throw new StoreError('External Memory bodies and retrieval require an asynchronous provider read',503);
    return this.authority.catalogPage(args,ownerArchive);
  }

  assertMemoryReadable(cards:readonly Memory[],policy?:EvidenceExposurePolicy){
    this.assertOpen();
    this.authority.assertReadable(cards,policy);
  }

  memoryListStillPresent(items:Memory[],ownerArchive:boolean){
    return this.authority.stillPresent(items,ownerArchive);
  }

  memory(ref:string,scope:Range={},ownerArchive=false){
    if(this.activeProvider()?.binding().namespace)throw new StoreError('External Memory bodies require an asynchronous provider read',503);
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!this.authority.detailVisible(parsed.id,scope,ownerArchive,{policy:defaultEvidenceExposurePolicy,operation:'expand',reportWithdrawn:true},true))return;
    return this.authority.originalAvailability(this.records.get(parsed.id));
  }

  /** Used by trusted owner chat preparation. Shared reads use MemoryRead. */
  ownerChatMemoryPage(args:MemoryPageArgs={}){
    return this.memoryPageAsync(args,false,undefined,{policy:defaultEvidenceExposurePolicy,operation:'discover',[ownerChatMemory]:true});
  }
  async memoryAsync(ref:string,scope:Range={},ownerArchive=false,snapshot?:MemoryReadSnapshot,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'expand'}):Promise<Memory|undefined>{
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    const provider=this.activeProvider(),owned=!snapshot?provider?.retainSnapshot([parsed.id]):undefined,pin=snapshot??owned;
    try{
      const visible=()=>this.authority.detailVisible(parsed.id,scope,ownerArchive,exposure,exposure.operation==='memory',pin?.lineage[parsed.id]);
      if(!visible())return;const key=pin?.catalog[parsed.id];if(pin&&!key)return;
      const body=pin?.records?.[parsed.id]??(pin?.binding.namespace?await this.requireProvider(provider).read(parsed.id,pin.binding,key):this.records.get(parsed.id));
      const memory=memorySchema.parse(body);
      if(key&&JSON.stringify(memoryProviderKey(memory))!==JSON.stringify(key)||pin&&memoryBodyDigest(memory)!==pin.recordDigests[parsed.id])throw new StoreError('The bound Memory body does not match its pinned revision',502);
      // An in-flight read retains its old version, but never an old permission.
      this.assertOpen();
      if(!visible())return;return this.authority.originalAvailability(pin?.metadata[parsed.id]?withMemoryHostState(memory,pin.metadata[parsed.id] as Pick<Memory,'status'|'staleReason'|'updatedAt'>):memory);
    }catch(error){if(error instanceof MemoryProviderError)throw new StoreError(error.message,error.code==='invalid_record'||error.code==='conflict'?502:503);throw error;}finally{owned?.release();}
  }
  async memoryPageAsync(args:MemoryPageArgs={},ownerArchive=false,snapshot?:MemoryReadSnapshot,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'discover'}):Promise<MemoryPage>{
    const selectedId=args.id===undefined?undefined:evidenceRefId(args.id,'memory');
    const provider=this.activeProvider(),externalSearch=args.query&&provider?.binding().namespace;
    let owned=!snapshot&&(externalSearch||args.id!==undefined)?provider?.retainSnapshot(externalSearch?undefined:selectedId?[selectedId]:[]):undefined;
    let pin=snapshot??owned;
    try{
      const catalogPage=(scope:MemoryPageArgs)=>ownerArchive?this.memoryPage({...scope,level:'overview'},true):this.authority.modelPage({...scope,level:'overview'},exposure);
      const visibleMetadata=(page:MemoryPage,scope:MemoryPageArgs):MemoryPage=>{
        if(ownerArchive){
          if(!pin&&!provider)return page;
          return {...page,items:this.authority.ownerListVisible(page.items,scope,pin)};
        }
        const items=page.items.filter(value=>{
          const lineage=pin?.lineage[value.id];
          return !lineage||this.authority.pinnedLineageVisible(value.id,lineage,scope,exposure);
        });
        return {...page,items};
      };
      const metadataPage=(scope:MemoryPageArgs)=>visibleMetadata(catalogPage(scope),scope);
      const pinnedMetadata=(current:any)=>pin?.metadata[current.id]?{...pin.metadata[current.id],disclosure:current.disclosure}:current;
      const readBody=async(id:string)=>{
        try{return await this.memoryAsync(formatEvidenceRef('memory',id),args,ownerArchive,pin,exposure);}
        catch(error){if(!(error instanceof MemoryOriginalWithdrawn))throw error;}
      };
      if(args.query&&pin?.binding.namespace){
        const withdrawn=this.authority.withdrawnIds(Object.keys(pin.catalog));
        const keys=Object.values(pin.catalog).filter(key=>!withdrawn.has(key.memoryId));if(!keys.length)return {items:[],nextCursor:null};
        const signature=createHash('sha256').update(JSON.stringify({binding:pin.binding,keys,args:{...args,cursor:undefined,limit:undefined,level:undefined}})).digest('hex');let offset=0;
        if(args.cursor){try{const cursor=JSON.parse(Buffer.from(args.cursor,'base64url').toString());if(cursor.kind!=='provider-memory'||cursor.signature!==signature||!Number.isSafeInteger(cursor.offset)||cursor.offset<0)throw Error();offset=cursor.offset;}catch{throw new StoreError('Memory query binding or catalog changed; restart this search',409);}}
        const hits=await this.requireProvider(provider).search({namespace:pin.binding.namespace,query:args.query,keys,limit:keys.length});
        this.assertOpen();
        const expectedNamespace=JSON.stringify(memoryProviderNamespaceSchema.parse(pin.binding.namespace));
        const candidates=hits.map(hit=>memoryProviderRecordSchema.parse({namespace:hit.namespace,key:hit.key,memory:hit.memory})).filter(hit=>{
          if(JSON.stringify(hit.namespace)!==expectedNamespace)throw new StoreError('Memory retrieval crossed its bound namespace',502);
          if(!pin!.catalog[hit.key.memoryId]||withdrawn.has(hit.key.memoryId)||JSON.stringify(pin!.catalog[hit.key.memoryId])!==JSON.stringify(hit.key))return false;
          if(memoryBodyDigest(hit.memory)!==pin!.recordDigests[hit.key.memoryId])throw new StoreError('Memory retrieval did not preserve its pinned immutable body',502);return true;
        });
        const selected:Memory[]=[];let scanned=offset;const limit=args.limit??30;
        for(;scanned<candidates.length&&selected.length<limit;scanned++){
          const hit=candidates[scanned],scope={...args,query:undefined,cursor:undefined,id:formatEvidenceRef('memory',hit.key.memoryId),level:'overview' as const,limit:1};
          const metadata=metadataPage(scope).items[0];if(!metadata)continue;
          const memory=await readBody(hit.key.memoryId);
          if(memory&&metadataPage(scope).items.length)selected.push(args.level==='detail'?memory:pinnedMetadata(metadata) as Memory);
        }
        return {items:this.memoryListStillPresent(selected,ownerArchive||exposure[ownerChatMemory]===true),nextCursor:scanned<candidates.length?Buffer.from(JSON.stringify({kind:'provider-memory',signature,offset:scanned})).toString('base64url'):null};
      }
      const candidates=catalogPage(args);
      // Ordinary pages pin just their candidates. Explicit query snapshots keep
      // the older version semantics while disclosure is checked against live rows.
      if(!pin&&(!ownerArchive||args.level==='detail')){owned=provider?.retainSnapshot(candidates.items.map(value=>value.id));pin=owned;}
      const page=visibleMetadata(candidates,args),items:Memory[]=[];
      for(const metadata of page.items){
        if(pin&&!pin.catalog[metadata.id])continue;
        if(args.level==='detail'){
          const memory=await readBody(metadata.id);
          if(memory&&metadataPage({...args,query:undefined,cursor:undefined,id:formatEvidenceRef('memory',metadata.id),limit:1}).items.length)items.push(memory);
        }else items.push(pinnedMetadata(metadata) as Memory);
      }
      return {...page,items:args.level==='detail'?this.memoryListStillPresent(items,ownerArchive||exposure[ownerChatMemory]===true):items};
    }catch(error){if(error instanceof MemoryProviderError)throw new StoreError(error.message,error.code==='invalid_record'||error.code==='conflict'?502:503);throw error;}finally{owned?.release();}
  }
}
