import {parseRawPageCursor,encodeRawPageCursor} from './raw-page-cursor.js';
import {createHash} from 'node:crypto';
import {sourceItemSchema,type CaptureRecord,type SourceItem,type SourceItemRecord} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import {MAX_RAW_PAGE_ITEMS,MAX_RAW_READ_BYTES} from './raw-reader.js';
import type {RawCollectionRef,RawPageRequest,RawPageResult,RawReadRequest,RawReadResult,RawReader,RawRef} from './raw-reader.js';

export const CAPTURE_RAW_READER_VERSION='1';
const mediaType='application/vnd.mote.source-item+json';
const captureRef=/^raw-capture:v1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const collectionPrefix='raw-capture-collection:v1:';
const sourceKinds=['calendar','file','event','message','metric','memory'] as const;
type SourceKind=SourceItem['kind'];
type CurrentRow={source_id:string;external_id:string;capture_id:string;observed_at:Date;revision:string;hash:string;capture:CaptureRecord;received_at:Date};

export type CaptureRawAccess={
  mayReadSource:(sourceId:string)=>boolean|Promise<boolean>;
  /** A SourceItem's stable organizer group is its external ID within a source. */
  mayReadGroup:(sourceId:string,externalId:string)=>boolean|Promise<boolean>;
  mayListKind:(sourceId:string,kind:SourceKind)=>boolean|Promise<boolean>;
};

/** The capture ID pins one accepted source revision, but reads still require it to be current. */
export function captureRawRef(captureId:string):RawRef {
  if(!captureRef.test(`raw-capture:v1:${captureId}`))throw Error('Invalid capture identity');
  return `raw-capture:v1:${captureId}`;
}

export function captureCollectionRef(sourceId:string,kind:SourceKind):RawCollectionRef {
  if(!sourceId||sourceId.length>128||!sourceKinds.includes(kind))throw Error('Invalid capture collection identity');
  return collectionPrefix+Buffer.from(JSON.stringify([sourceId,kind])).toString('base64url');
}

function parseCollection(ref:string):{sourceId:string;kind:SourceKind}|undefined {
  if(!ref.startsWith(collectionPrefix)||ref.length>500)return;
  try {
    const value=JSON.parse(Buffer.from(ref.slice(collectionPrefix.length),'base64url').toString()) as unknown;
    if(!Array.isArray(value)||value.length!==2||typeof value[0]!=='string'||!value[0]||value[0].length>128||!sourceKinds.includes(value[1] as SourceKind))return;
    return {sourceId:value[0],kind:value[1] as SourceKind};
  }catch{return;}
}

/** Read-only adapter for SourceStore records in captures/source_heads/source_versions.
 * Policy is mandatory and checked again on every chunk, including after a prior page/ref lookup. */
export class CaptureRawReader implements RawReader {
  constructor(private readonly store:Store,private readonly access:CaptureRawAccess) {}

  private async permitted(check:()=>boolean|Promise<boolean>){
    try{return await check()===true;}catch{return false;}
  }
  private async sourceExists(sourceId:string){
    return Boolean(await this.store.db.get("SELECT FROM sources WHERE id=$1 AND enabled AND config_json->>'id' IS NOT NULL",[sourceId]));
  }
  private readonly heads=`SELECT h.item_id source_id,h.revision external_id,h.content_text capture_id,h.updated_at observed_at,
    v.metadata_json->>'revision' revision,v.metadata_json->>'hash' hash,c.payload_json AS capture,c.created_at received_at
    FROM connector_sync_state h JOIN connector_sync_state v ON v.kind='source_version'
      AND v.item_id=h.item_id AND v.revision=h.revision AND v.content_text=h.content_text
    JOIN items c ON c.id=h.content_text AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND NOT c.privacy_excluded
    JOIN sources s ON s.id=h.item_id AND s.enabled AND s.config_json->>'id' IS NOT NULL
    WHERE h.kind='source_head' AND h.current`;
  private async currentByItem(sourceId:string,externalId:string){
    return await this.store.db.get<CurrentRow>(this.heads+' AND h.item_id=$1 AND h.revision=$2',[sourceId,externalId]);
  }
  private async currentByCapture(captureId:string){
    return await this.store.db.get<CurrentRow>(this.heads+' AND h.content_text=$1',[captureId]);
  }
  private async authorized(row:CurrentRow){
    if(!await this.permitted(async ()=>await this.access.mayReadSource(row.source_id))||
       !await this.permitted(async ()=>await this.access.mayReadGroup(row.source_id,row.external_id)))return false;
    const latest=await this.currentByItem(row.source_id,row.external_id);
    return latest?.capture_id===row.capture_id&&latest.hash===row.hash;
  }
  private record(row:CurrentRow,capture=row.capture):SourceItemRecord|undefined {
    const p=capture.provenance;
    if(!p||p.sourceId!==row.source_id||p.externalId!==row.external_id||p.revision!==row.revision||capture.id!==row.capture_id||p.deleted||Date.parse(capture.capturedAt)!==row.observed_at.getTime())return;
    const parsed=sourceItemSchema.safeParse({externalId:p.externalId,revision:p.revision,observedAt:capture.capturedAt,
      modifiedAt:p.modifiedAt,title:capture.windowTitle,text:p.layer==='reference'?'':capture.ocrText,uri:p.uri,kind:capture.source,
      layer:p.layer,calendar:p.calendar,mimeType:p.mimeType,deleted:p.deleted,metadata:p.metadata,document:p.document});
    if(!parsed.success)return;
    const {observedAt:_,...semantic}=parsed.data;
    if(createHash('sha256').update(JSON.stringify(semantic)).digest('hex')!==row.hash)return;
    return {...parsed.data,sourceId:row.source_id,captureId:row.capture_id,receivedAt:row.received_at.toISOString(),current:true};
  }
  /** One authorized typed snapshot for an organizer build; no paging/serialization round trip. */
  async snapshotForItem(sourceId:string,externalId:string){
    const row=await this.currentByItem(sourceId,externalId);if(!row||!await this.authorized(row))return;
    const capture=row.capture,item=this.record(row,capture);
    if(!item||!await this.authorized(row))return;
    const evidence=(await this.store.evidence([row.capture_id]))[0];if(!evidence)return;
    if(!await this.authorized(row))return;
    return {ref:captureRawRef(row.capture_id),item,capture:evidence};
  }
  async currentRefForItem(sourceId:string,externalId:string){
    const row=await this.currentByItem(sourceId,externalId);return row&&await this.authorized(row)?captureRawRef(row.capture_id):undefined;
  }
  /** Resolve an exact SourceItem group to a revision-pinned ref after checking access. */
  async refForItem(sourceId:string,externalId:string):Promise<RawRef|undefined> {
    if(!sourceId||!externalId||sourceId.length>128||externalId.length>1000||!await this.sourceExists(sourceId)||
      !await this.permitted(async ()=>await this.access.mayReadSource(sourceId))||!await this.permitted(async ()=>await this.access.mayReadGroup(sourceId,externalId)))return;
    const row=await this.currentByItem(sourceId,externalId);
    return row&&this.record(row)&&await this.authorized(row)?captureRawRef(row.capture_id):undefined;
  }
  async read(ref:RawRef,request:RawReadRequest):Promise<RawReadResult> {
    if(!Number.isSafeInteger(request.offset)||request.offset<0||!Number.isSafeInteger(request.length)||request.length<1)return {status:'invalid_range'};
    if(request.length>MAX_RAW_READ_BYTES)return {status:'limit_exceeded',maxBytes:MAX_RAW_READ_BYTES};
    const id=captureRef.exec(ref)?.[1];if(!id)return {status:'missing'};
    const row=await this.currentByCapture(id);
    if(!row)return {status:await this.store.db.get("SELECT 1 FROM connector_sync_state WHERE kind='source_version' AND content_text=$1",[id])?'unavailable':'missing'};
    if(!await this.authorized(row))return {status:'unavailable'};
    const record=this.record(row);if(!record)return {status:'unavailable'};
    const bytes=Buffer.from(JSON.stringify(record)),totalBytes=bytes.length;
    if(request.offset>totalBytes)return {status:'invalid_range',totalBytes};
    const end=Math.min(totalBytes,request.offset+request.length);
    // Recheck after constructing the payload so a concurrent revocation cannot use a cached ref.
    if((await this.currentByCapture(id))?.capture_id!==id||!await this.authorized(row))return {status:'unavailable'};
    return {status:'available',ref,mediaType,totalBytes,offset:request.offset,
      bytes:Uint8Array.from(bytes.subarray(request.offset,end)),nextOffset:end<totalBytes?end:null};
  }
  async page(request:RawPageRequest):Promise<RawPageResult> {
    const limit=request.limit??50;
    if(!Number.isSafeInteger(limit)||limit<1||limit>MAX_RAW_PAGE_ITEMS)return {status:'limit_exceeded',maxItems:MAX_RAW_PAGE_ITEMS};
    const collection=parseCollection(request.collectionRef);
    if(!collection||!await this.sourceExists(collection.sourceId)||!await this.permitted(async ()=>await this.access.mayReadSource(collection.sourceId))||
      !await this.permitted(async ()=>await this.access.mayListKind(collection.sourceId,collection.kind)))return {status:'unavailable'};
    const cursor=request.cursor?parseRawPageCursor(request.cursor):undefined;
    if(request.cursor&&!cursor||cursor&&cursor.collectionRef!==request.collectionRef)return {status:'invalid_cursor'};
    const offset=cursor?.offset??0,items:{ref:RawRef;observedAt:string}[]=[],hash=createHash('sha256').update(request.collectionRef);let total=0;
    let after:string|null=null;
    const selected:CurrentRow[]=[];
    do{
      const rows:CurrentRow[]=await this.store.db.all<CurrentRow>(this.heads+`
        AND h.item_id=$1 AND c.capture_source=$2 AND ($3::text IS NULL OR h.revision>$3)
        ORDER BY h.revision LIMIT 128`,[collection.sourceId,collection.kind,after]);
      for(const row of rows){
        if(!await this.permitted(async ()=>await this.access.mayReadGroup(row.source_id,row.external_id))||!this.record(row))continue;
        const observedAt=row.observed_at.toISOString();
        hash.update(JSON.stringify([row.external_id,row.capture_id,observedAt]));
        if(total>=offset&&items.length<limit){
          selected.push(row);items.push({ref:captureRawRef(row.capture_id),observedAt});
        }
        total++;
      }
      after=rows.length===128?rows[127]!.external_id:null;
    }while(after!==null);
    for(const row of selected)if(!await this.authorized(row))return {status:'unavailable'};
    if(!await this.sourceExists(collection.sourceId)||!await this.permitted(async ()=>await this.access.mayReadSource(collection.sourceId))||
      !await this.permitted(async ()=>await this.access.mayListKind(collection.sourceId,collection.kind)))return {status:'unavailable'};
    const final=await this.store.db.get<{n:number}>(`SELECT count(*) AS n FROM (${this.heads}) visible
      WHERE source_id=$1 AND capture_id=ANY($2::text[])`,[collection.sourceId,selected.map(row=>row.capture_id)]);
    if(final?.n!==selected.length||!await this.sourceExists(collection.sourceId))return {status:'unavailable'};
    const snapshot=hash.digest('hex');
    if(cursor&&cursor.snapshot!==snapshot)return {status:'stale_cursor'};
    if(offset>total)return {status:'invalid_cursor'};
    const nextOffset=offset+items.length;
    return {status:'available',items,nextCursor:nextOffset<total?encodeRawPageCursor(request.collectionRef,snapshot,nextOffset):null,snapshot,total};
  }
}
