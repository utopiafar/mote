import {sourceItemSchema,type CaptureInput} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {SourceStore} from './sources.js';
import type {FileStore} from './files.js';
import {ContextAnnotationStore,withoutOwnerDescription} from './context-annotations.js';
import {IngestPipeline} from './ingest-pipeline.js';
import {captureToIngestEnvelope,sourceItemToIngestEnvelope} from './ingest-adapters.js';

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

/** Owns the acknowledgement boundary for all three current physical stores.
 * In particular, a staged file upload has no receipt until commit succeeds. */
export class IngressService {
  private readonly annotations:ContextAnnotationStore;
  readonly pipeline:IngestPipeline;
  constructor(private store:Store,private sources:SourceStore,private files:FileStore){
    this.annotations=new ContextAnnotationStore(store);
    this.pipeline=new IngestPipeline(store.db);
  }
  private mirrorCapture(input:CaptureInput,id:string,blobHash?:string|null){
    try{this.pipeline.ingest(captureToIngestEnvelope(input,id,blobHash));}catch{/* keep legacy receipt contract intact */}
  }
  private mirrorSourceItem(sourceId:string,raw:unknown,id:string){
    try{
      const src=this.sources.getSource(sourceId);
      if(src.kind==='coding-agent'&&this.sources.pipelines)return;
      const item=sourceItemSchema.parse(raw);
      this.pipeline.ingest(sourceItemToIngestEnvelope({id:src.id,kind:src.kind,deviceId:src.deviceId,platform:src.platform},item,id));
    }catch{/* keep legacy receipt contract intact */}
  }
  private mirrorFileAck(ack:FileAck){
    try{
      const detail=this.files.detail(ack.id,false);
      const src=this.sources.getSource(ack.sourceId);
      const version=this.files.version(ack.id);
      this.pipeline.ingest(sourceItemToIngestEnvelope({id:src.id,kind:src.kind,deviceId:src.deviceId,platform:src.platform},detail.item,ack.id,version.object_hash));
    }catch{/* keep legacy receipt contract intact */}
  }
  /** Trusted assembly identity check for the single-Ingress contract. It compares
   * the exact constructor references and never exposes them, authorizes a write or
   * becomes an ordinary service. */
  usesRepositories(store:Store,sources:SourceStore,files:FileStore){return this.store===store&&this.sources===sources&&this.files===files;}
  async capture(input:CaptureInput,authorize?:()=>void){
    const ack=await this.store.ingest(withoutOwnerDescription(input),result=>{authorize?.();this.annotations.bindCaptureDescription(result.id,input.metadata?.ownerDescription);});
    this.store.captureReceived(input.deviceId);
    if(!ack.duplicate)this.mirrorCapture(input,ack.id,ack.blobHash);
    return {...ack,receipt:captureReceipt(ack)};
  }
  async captureSettled(inputs:CaptureInput[],authorize?:()=>void){
    const committed=await this.store.ingestSettled(inputs.map(withoutOwnerDescription),authorize,(result,index)=>this.annotations.bindCaptureDescription(result.id,inputs[index].metadata?.ownerDescription));
    return committed.map((item,index)=>{
      if(item.result&&!item.result.duplicate)this.mirrorCapture(inputs[index]!,item.result.id,item.result.blobHash);
      return item.result?{...item,result:{...item.result,receipt:captureReceipt(item.result)}}:item;
    });
  }
  async sourceItem(sourceId:string,input:unknown,authorize?:()=>void){
    const ack=await this.sources.upsert(sourceId,input,authorize);
    if(!ack.duplicate)this.mirrorSourceItem(sourceId,input,ack.id);
    return {...ack,receipt:sourceReceipt(ack)};
  }
  async sourceBatch(sourceId:string,inputs:unknown,authorize?:()=>void){
    const result=await this.sources.upsertBatch(sourceId,inputs,authorize);
    const list=Array.isArray(inputs)?inputs:[];
    return {...result,receipts:result.receipts.map((ack,index)=>{
      if(!ack.duplicate&&index<list.length)this.mirrorSourceItem(sourceId,list[index],ack.id);
      return {...ack,receipt:sourceReceipt(ack)};
    })};
  }
  async fileRevision(input:unknown,authorize:(sourceId:string)=>void){
    const ack=await this.files.revision(input,authorize) as FileAck;
    if(!ack.duplicate)this.mirrorFileAck(ack);
    return fileAcknowledgement(ack);
  }
  async fileCommit(uploadId:string,authorize:(sourceId:string)=>void,signal?:AbortSignal){
    const ack=await this.files.commit(uploadId,authorize,signal) as FileAck;
    if(!ack.duplicate)this.mirrorFileAck(ack);
    return fileAcknowledgement(ack);
  }
  async fileBegin(input:unknown,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    const upload=this.files.begin(input,authorize,admitUpload);
    const ack=upload.ack??await this.files.reuse(upload.uploadId,authorize);
    if(ack&&!(ack as FileAck).duplicate)this.mirrorFileAck(ack as FileAck);
    return {...upload,ack:ack?fileAcknowledgement(ack as FileAck):null};
  }
  async fileRecovery(id:string,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    const upload=this.files.beginSnapshotRecovery(id,authorize,admitUpload);
    const ack=upload.ack??await this.files.reuse(upload.uploadId,authorize);
    if(ack&&!(ack as FileAck).duplicate)this.mirrorFileAck(ack as FileAck);
    return {...upload,ack:ack?fileAcknowledgement(ack as FileAck):null};
  }
  fileUpload(id:string,authorize:(sourceId:string)=>void,afterPart=-1){
    const upload=this.files.upload(id,authorize,afterPart);
    return {...upload,ack:upload.ack?fileAcknowledgement(upload.ack as FileAck):null};
  }
  async fileManifests(input:unknown,authorize:(sourceId:string)=>void,admitUpload?:()=>void){
    const result=await this.files.manifestBatch(input,authorize,admitUpload);
    return {results:(result.results as Array<{ack?:FileAck;upload?:{ack?:FileAck};[key:string]:unknown}>).map(entry=>{
      if('ack' in entry&&entry.ack){if(!entry.ack.duplicate)this.mirrorFileAck(entry.ack);return {...entry,ack:fileAcknowledgement(entry.ack)};}
      if('upload' in entry&&entry.upload&&entry.upload.ack){if(!entry.upload.ack.duplicate)this.mirrorFileAck(entry.upload.ack as FileAck);return {...entry,upload:{...entry.upload,ack:fileAcknowledgement(entry.upload.ack as FileAck)}};}
      return entry;
    })};
  }
}
