import type {CaptureInput,SyncCaptureItem} from '@mote/shared';
import type {CaptureFence,EvidenceStore as Store} from './evidence-store.js';
import type {SourceStore} from './sources.js';
import type {FileStore} from './files.js';
import {ContextAnnotationStore,withoutOwnerDescription} from './context-annotations.js';
import {IngestPipeline} from './ingest-pipeline.js';

export const INGRESS_PROTOCOL_VERSION='2';
/** Scope this gate to collector writes; owner imports and queries are independent. */
export function collectorIngressWrite(method:string,route:string):boolean {
  if(method==='POST'&&(route==='/api/captures'||route==='/api/captures/batch'||route==='/api/captures/bundle'||route==='/api/notes'))return true;
  if(method==='PUT'&&route==='/api/sources/:id/items')return true;
  if(method==='POST'&&route==='/api/sources/:id/items/batch')return true;
  if(method==='POST'&&route==='/api/capture-browser/:id/ocr')return true;
  if(route.startsWith('/api/file-sync/v1/')&&['POST','PUT'].includes(method))return true;
  return false;
}

/** A receipt attests that input can be recovered. It says nothing about
 * transformation, publication, indexing, or availability to an agent. */
export type IngressReceipt={
  version:2;
  id:string;
  kind:'capture'|'source-item'|'file-revision';
  state:'received';
  duplicate:boolean;
  sourceId?:string;
  externalId?:string;
  revision?:string;
};

type CaptureAck=Awaited<ReturnType<Store['ingest']>>;
type SourceAck=Awaited<ReturnType<SourceStore['upsert']>>;
type FileAck={id:string;sourceId:string;externalId:string;revision:string;duplicate:boolean;[key:string]:unknown};

export function captureReceipt(ack:Pick<CaptureAck,'id'|'duplicate'>):IngressReceipt {
  return {version:2,id:ack.id,kind:'capture',state:'received',duplicate:ack.duplicate};
}
export function sourceReceipt(ack:Pick<SourceAck,'id'|'sourceId'|'externalId'|'revision'|'duplicate'>):IngressReceipt {
  return {version:2,id:ack.id,kind:'source-item',state:'received',duplicate:ack.duplicate,sourceId:ack.sourceId,externalId:ack.externalId,revision:ack.revision};
}
export function fileReceipt(ack:FileAck):IngressReceipt {
  return {version:2,id:ack.id,kind:'file-revision',state:'received',duplicate:ack.duplicate,sourceId:ack.sourceId,externalId:ack.externalId,revision:ack.revision};
}
function fileAcknowledgement(ack:FileAck){return {...ack,receipt:fileReceipt(ack)};}

/** Owns the acknowledgement boundary for single-track Clean v2 `items` ingest (zero dual-write).
 * A staged file upload has no receipt until commit succeeds. */
export class IngressService {
  private readonly annotations:ContextAnnotationStore;
  readonly pipeline:IngestPipeline;
  constructor(private store:Store,private sources:SourceStore,private files:FileStore){
    this.annotations=new ContextAnnotationStore(store);
    this.pipeline=new IngestPipeline(store.db);
  }
  /** Trusted assembly identity check for the single-Ingress contract. It compares
   * the exact constructor references and never exposes them, authorizes a write or
   * becomes an ordinary service. */
  usesRepositories(store:Store,sources:SourceStore,files:FileStore){return this.store===store&&this.sources===sources&&this.files===files;}
  async capture(input:CaptureInput,authorize?:()=>void|Promise<void>,fence?:CaptureFence){
    const ack=await this.store.ingest(withoutOwnerDescription(input),async result=>{
      await authorize?.();
      await this.annotations.bindCaptureDescription(result.id,input.metadata?.ownerDescription);
      await this.store.captureReceived(input.deviceId);
    },fence);
    return {...ack,receipt:captureReceipt(ack)};
  }
  async captureSettled(inputs:CaptureInput[],authorize?:(start:number,end:number)=>void|Promise<void>,fence?:CaptureFence){
    const committed=await this.store.ingestSettled(inputs,authorize,(result,index)=>this.annotations.bindCaptureDescription(result.id,inputs[index].metadata?.ownerDescription),item=>this.store.prepare(withoutOwnerDescription(item)),fence?.signal,fence?.assertCurrent);
    return committed.map(item=>item.result?{...item,result:{...item.result,receipt:captureReceipt(item.result)}}:item);
  }
  /** Sync batch path: captures whose image bytes are already admitted as
   * content-addressed blobs. Idempotency and fingerprints are identical to the
   * inline path because both hash the same original bytes. */
  async captureSettledBlobs(items:SyncCaptureItem[],authorize:(start:number,end:number)=>Promise<void>,signal:AbortSignal,assertCurrent?:()=>void){
    const inputs=items.map(({kind,blobSha256,...input})=>input);
    const committed=await this.store.ingestSettled(inputs,authorize,
      (result,index)=>this.annotations.bindCaptureDescription(result.id,items[index]!.metadata?.ownerDescription),
      (item,index)=>this.store.prepareSyncCapture(withoutOwnerDescription(item),items[index]!.blobSha256),signal,assertCurrent);
    return committed.map(item=>item.result?{...item,result:{...item.result,receipt:captureReceipt(item.result)}}:item);
  }
  async sourceItem(sourceId:string,input:unknown,authorize?:()=>void|Promise<void>){
    const ack=await this.sources.upsert(sourceId,input,authorize);
    return {...ack,receipt:sourceReceipt(ack)};
  }
  async sourceBatch(sourceId:string,inputs:unknown,authorize?:()=>void|Promise<void>){
    const result=await this.sources.upsertBatch(sourceId,inputs,authorize);
    return {...result,receipts:result.receipts.map(ack=>({...ack,receipt:sourceReceipt(ack)}))};
  }
  async fileRevision(input:unknown,authorize:(sourceId:string)=>void|Promise<void>){
    const ack=await this.files.revision(input,authorize) as FileAck;
    return fileAcknowledgement(ack);
  }
  async fileCommit(uploadId:string,authorize:(sourceId:string)=>void|Promise<void>,signal?:AbortSignal){
    const ack=await this.files.commit(uploadId,authorize,signal) as FileAck;
    return fileAcknowledgement(ack);
  }
  async fileBegin(input:unknown,authorize:(sourceId:string)=>void|Promise<void>,admitUpload?:()=>void){
    const upload=await this.files.begin(input,authorize,admitUpload);
    const ack=upload.ack??await this.files.reuse(upload.uploadId,authorize);
    return {...upload,ack:ack?fileAcknowledgement(ack as FileAck):null};
  }
  async fileRecovery(id:string,authorize:(sourceId:string)=>void|Promise<void>,admitUpload?:()=>void){
    const upload=await this.files.beginSnapshotRecovery(id,authorize,admitUpload);
    const ack=upload.ack??await this.files.reuse(upload.uploadId,authorize);
    return {...upload,ack:ack?fileAcknowledgement(ack as FileAck):null};
  }
  async fileUpload(id:string,authorize:(sourceId:string)=>void|Promise<void>,afterPart=-1){
    const upload=await this.files.upload(id,authorize,afterPart);
    return {...upload,ack:upload.ack?fileAcknowledgement(upload.ack as FileAck):null};
  }
  async fileManifests(input:unknown,authorize:(sourceId:string)=>void|Promise<void>,admitUpload?:()=>void){
    const result=await this.files.manifestBatch(input,authorize,admitUpload);
    return {results:(result.results as Array<{ack?:FileAck;upload?:{ack?:FileAck};[key:string]:unknown}>).map(entry=>{
      if('ack' in entry&&entry.ack)return {...entry,ack:fileAcknowledgement(entry.ack)};
      if('upload' in entry&&entry.upload&&entry.upload.ack)return {...entry,upload:{...entry.upload,ack:fileAcknowledgement(entry.upload.ack as FileAck)}};
      return entry;
    })};
  }
}
