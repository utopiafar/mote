import {asyncFlatMap,asyncMap} from './async-collections.js';
import {createHash,randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import type {SourceStore} from './sources.js';
import type {NoteProjection} from './material-note-identity.js';
import type {MaterialStore} from './materials.js';
import type {EvidenceReader} from './evidence-reader.js';
import {ConnectionError,type ConnectionCredential} from './connections.js';
import {storedCaptureLibraryVersion} from './capture-library-version.js';

const identity=z.object({sourceId:z.string().min(1).max(256),externalId:z.string().min(1).max(4096),revision:z.string().min(1).max(256),deviceId:z.string().min(1).max(128),captureId:z.string().uuid().optional()}).strict();
const query=z.object({after:z.string().datetime({offset:true}),before:z.string().datetime({offset:true}),sourceId:z.string().min(1).max(256).optional(),kind:z.string().min(1).max(128).optional(),stream:z.enum(['originals','materials']),limit:z.number().int().min(1).max(20).default(20),cursor:z.string().max(4096).optional(),candidates:z.array(identity).max(20).default([])}).strict().refine(q=>Date.parse(q.after)<Date.parse(q.before)&& (q.stream==='originals'||!q.candidates.length),{message:'Invalid source library query'});

/** Owner-only, bounded metadata projection. No ingestion, ACK or material publication. */
export function registerLibrarySourceView(app:FastifyInstance,{store,sources,materials,noteProjection,evidenceReader,credential}:{store:Store;sources:SourceStore;materials:MaterialStore;noteProjection:NoteProjection;evidenceReader:EvidenceReader;credential:(req:FastifyRequest)=>ConnectionCredential|undefined}){
  const session=randomUUID();
  const sourceName=async(id:string)=>(await sources.findSource(id))?.name;
  const original=async (id:string)=>{
    const record=(await evidenceReader.archivedEvidence(['capture:'+id]))[0];
    const p=record?.provenance;
    if(!record||!p?.sourceId||!p.externalId||!p.revision||p.deleted)return undefined;
    const file=await store.hasArchivedVersion(id);
    const materialRef=await evidenceReader.currentMemoryMaterialRef(record);
    const result={type:'original' as const,captureId:id,deviceId:record.deviceId,sourceId:p.sourceId,sourceName:await sourceName(p.sourceId),externalId:p.externalId,revision:p.revision,libraryVersion:await storedCaptureLibraryVersion(store,id),sortAt:record.capturedAt,title:record.windowTitle,kind:record.source,layer:p.layer,metadata:p.metadata,attribution:record.attributionContext,...(file?{fileArchive:{captureId:id}}:{}),...(materialRef?{materialRef}:{})};
    if(!(await evidenceReader.archivedEvidence(['capture:'+id]))[0])return;
    return result;
  };
  app.post('/api/library/source-view',{bodyLimit:131072},async req=>{
    if(credential(req))throw new ConnectionError('connection_scope_denied',403,'Owner access required');
    const q=query.parse(req.body);
    const scope=createHash('sha256').update(JSON.stringify([session,q.stream,q.after,q.before,q.sourceId??null,q.kind??null,q.limit])).digest('hex');
    let cursor:string|undefined;
    if(q.cursor)try{const decoded=z.object({scope:z.string(),position:z.string()}).strict().parse(JSON.parse(Buffer.from(q.cursor,'base64url').toString()));if(decoded.scope!==scope)throw Error();cursor=decoded.position;}catch{throw new StoreError('Invalid library cursor',409);}
    let items:unknown[],nextCursor:string|null;
    try{
      if(q.stream==='originals'){
        const page=await sources.listItems({...q,cursor,collectedOrder:true});items=await asyncFlatMap(page.items,async item=>{const row=await original(item.captureId);return row?[row]:[];});nextCursor=page.nextCursor;
      }else{
        const page=await materials.list({...q,cursor,order:'library'});
        const originals=await noteProjection.originals(page.items,evidenceReader,{sourceId:q.sourceId,after:q.after,before:q.before});
        items=await asyncMap(page.items,async item=>({...item,type:'material',noteOriginal:originals.get(item.ref),
          sourceName:await sourceName(item.origin.sourceId),sortAt:item.origin.lastAt??item.updatedAt}));
        for(const item of page.items)await materials.assertMetadataDelivery(item);
        nextCursor=page.nextCursor;
      }
    }catch(error){if(q.cursor&&error instanceof StoreError&&error.statusCode===400)throw new StoreError('Invalid library cursor',409);throw error;}
    const matches=await asyncMap(q.candidates,async candidate=>{
      const version=await sources.versionCapture(candidate.sourceId,candidate.externalId,candidate.revision);
      const row=version&&(!candidate.captureId||candidate.captureId===version)?await original(String(version)):undefined;
      const exact=row&&row.sourceId===candidate.sourceId&&row.externalId===candidate.externalId&&row.revision===candidate.revision&&row.deviceId===candidate.deviceId;
      return {...candidate,state:exact?'readable':'unavailable',...(exact?{original:row}:{})};
    });
    return {stream:q.stream,items,matches,nextCursor:nextCursor?Buffer.from(JSON.stringify({scope,position:nextCursor})).toString('base64url'):null};
  });
}
