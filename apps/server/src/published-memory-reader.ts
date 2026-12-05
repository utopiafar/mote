import {formatEvidenceRef,parseEvidenceRef} from '@mote/shared';
import {StoreError,type Range} from './evidence-store.js';
import {defaultEvidenceExposurePolicy,type EvidenceExposurePolicy} from './evidence-exposure.js';
import type {MemoryRead,MemoryReadExposure} from './evidence-read-ports.js';
import {memorySchema,type Memory} from './memory-schema.js';
import type {MemoryStore} from './memory.js';

export type MemoryPageArgs=NonNullable<Parameters<MemoryStore['page']>[0]>&Range;
type MemoryPage=ReturnType<MemoryStore['page']>;
export const ownerChatMemory=Symbol('owner chat Memory');
export type MemoryExposure=MemoryReadExposure&{[ownerChatMemory]?:true};
export class MemoryOriginalWithdrawn extends StoreError {
  constructor(){super('Memory invalidated by original deletion',410);}
}

/** The evidence owner checks live originals, declarations and grants. */
interface MemoryReadAuthority {
  catalogPage(args:MemoryPageArgs,ownerArchive:boolean):MemoryPage;
  modelPage(args:MemoryPageArgs,exposure:MemoryExposure):MemoryPage;
  detailVisible(id:string,scope:Range,ownerArchive:boolean,exposure:MemoryExposure,strictProof:boolean):boolean;
  ownerListVisible(items:Memory[],scope:Range):Memory[];
  stillPresent(items:Memory[],ownerArchive:boolean):Memory[];
  originalAvailability(memory:Memory):Memory;
  assertReadable(cards:readonly Memory[],policy?:EvidenceExposurePolicy):void;
}

/** Reads published Memory records from the local SQLite store under current
 * evidence visibility, withdrawal, and exposure checks. */
export class PublishedMemoryReader implements MemoryRead {
  private disposed=false;

  constructor(private readonly records:Pick<MemoryStore,'get'>,private readonly authority:MemoryReadAuthority){}

  private assertOpen(){
    if(this.disposed)throw new StoreError('Evidence context reader is unavailable',503);
  }

  dispose(){
    this.disposed=true;
  }

  memoryPage(args:MemoryPageArgs={},ownerArchive=false){
    this.assertOpen();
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
    this.assertOpen();
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!this.authority.detailVisible(parsed.id,scope,ownerArchive,{policy:defaultEvidenceExposurePolicy,operation:'expand',reportWithdrawn:true},true))return;
    return this.authority.originalAvailability(this.records.get(parsed.id));
  }

  /** Used by trusted owner chat preparation. Shared reads use MemoryRead. */
  ownerChatMemoryPage(args:MemoryPageArgs={}){
    return this.memoryPageAsync(args,false,{policy:defaultEvidenceExposurePolicy,operation:'discover',[ownerChatMemory]:true});
  }

  async memoryAsync(ref:string,scope:Range={},ownerArchive=false,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'expand'}):Promise<Memory|undefined>{
    this.assertOpen();
    const parsed=parseEvidenceRef(ref);if(parsed?.kind!=='memory')return;
    if(!this.authority.detailVisible(parsed.id,scope,ownerArchive,exposure,exposure.operation==='memory'))return;
    const memory=memorySchema.parse(this.records.get(parsed.id));
    return this.authority.originalAvailability(memory);
  }

  async memoryPageAsync(args:MemoryPageArgs={},ownerArchive=false,exposure:MemoryExposure={policy:defaultEvidenceExposurePolicy,operation:'discover'}):Promise<MemoryPage>{
    this.assertOpen();
    const candidates=ownerArchive?this.memoryPage({...args,level:'overview'},true):this.authority.modelPage({...args,level:'overview'},exposure);
    const page=ownerArchive?{...candidates,items:this.authority.ownerListVisible(candidates.items,args)}:candidates;
    if(args.level!=='detail')return page;
    const items:Memory[]=[];
    for(const metadata of page.items){
      try{
        const memory=await this.memoryAsync(formatEvidenceRef('memory',metadata.id),args,ownerArchive,exposure);
        if(memory)items.push(memory);
      }catch(error){
        if(!(error instanceof MemoryOriginalWithdrawn))throw error;
      }
    }
    return {...page,items:this.memoryListStillPresent(items,ownerArchive||exposure[ownerChatMemory]===true)};
  }
}
