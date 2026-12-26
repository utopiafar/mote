import {ownerRelationSchema,libraryMaterialTypes} from '@mote/shared';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {MaterialStore,formatMaterialRef} from './materials.js';
import type {MaterialOrganizerRuntime} from './material-organizers.js';
import {StoreError} from './evidence-store.js';
import {sendConditionalJson} from './http-etag.js';

const id=z.string().regex(/^mat_[a-f0-9]{64}$/);
const revision=z.string().regex(/^[a-f0-9]{64}$/);
const listQuery=z.object({query:z.string().min(1).max(500).optional(),sourceId:z.string().min(1).max(128).optional(),kind:z.string().min(1).max(128).optional(),
  deviceId:z.string().min(1).max(128).optional(),after:z.string().datetime({offset:true}).optional(),
  before:z.string().datetime({offset:true}).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),
  cursor:z.string().max(4096).optional()}).strict();
const catalogQuery=listQuery.extend({type:z.enum(libraryMaterialTypes).optional()});
const readQuery=z.object({revision:revision.optional(),offset:z.coerce.number().int().min(0).optional(),
  length:z.coerce.number().int().min(1).max(12000).optional()}).strict();
const memberQuery=z.object({revision:revision.optional(),offset:z.coerce.number().int().min(0).optional(),
  limit:z.coerce.number().int().min(1).max(200).optional()}).strict();

/** Mounted after the application's owner bearer authorization hook. */
export function registerMaterialRoutes(app:FastifyInstance,materials:MaterialStore,organizers?:MaterialOrganizerRuntime){
  if(organizers)app.get('/api/materials/status',async()=>await organizers.status());
  app.get('/api/library/descriptor',async(request,reply)=>sendConditionalJson(request,reply,materials.catalog.registry.describe()));
  app.get('/api/library/catalog',async req=>await materials.catalog.list(catalogQuery.parse(req.query),String(req.headers.authorization??'')));
  app.patch('/api/materials/:id/context',async req=>{const materialId=id.parse((req.params as {id:string}).id);const body=z.object({expectedRevision:revision,ownerRelation:ownerRelationSchema.nullable()}).strict().parse(req.body);return await materials.correctContext(materialId,body.expectedRevision,body.ownerRelation);});
  app.get('/api/materials',async req=>await materials.list(listQuery.parse(req.query)));
  app.post('/api/materials/:id/index/retry',async req=>{
    const materialId=id.parse((req.params as {id:string}).id);
    if(!materials.index)throw new StoreError('Material indexing is unavailable',503);
    const indexing=await materials.index.retry(materialId);void materials.index.tick();return {indexing};
  });
  app.get('/api/materials/:id',async req=>await materials.withReadMetadata(async()=>{
    const material=await materials.get(id.parse((req.params as {id:string}).id));
    if(!material)throw new StoreError('Material not found',404);
    // The owner UI must use stored, current anchors rather than reconstructing
    // their IDs from a Material's title, source, or revision. A multi-block
    // Material remains one explicit selection on the existing Memory route.
    const anchors=material.coverage.state==='complete'?await materials.evidenceIds(material.ref):[];
    const uniqueAnchors=anchors.length>0&&anchors.length<=20000?new Set(anchors):undefined;
    const memorySource=material.coverage.state!=='complete'?{status:'waiting' as const,evidenceIds:[]}:
      anchors.length>20000?{status:'too_large' as const,evidenceIds:[]}:
      !anchors.length||(await materials.currentEvidenceIds(anchors)).size!==uniqueAnchors!.size?{status:'unavailable' as const,evidenceIds:[]}:
      {status:'ready' as const,evidenceIds:anchors};
    const codingContext=await materials.codingContext(material);
    await materials.assertMetadataDelivery(material);
    return {...material,memorySource,...(codingContext?{codingContext}:{})};
  }));
  app.get('/api/materials/:id/read',async req=>{
    const materialId=id.parse((req.params as {id:string}).id),{revision:version,...range}=readQuery.parse(req.query);
    return await materials.read(version?formatMaterialRef(materialId,version):materialId,range);
  });
  app.get('/api/materials/:id/members',async req=>{
    const materialId=id.parse((req.params as {id:string}).id),{revision:version,...range}=memberQuery.parse(req.query);
    return await materials.members(version?formatMaterialRef(materialId,version):materialId,range);
  });
  app.get('/api/materials/:id/revisions/:revision',async req=>{
    const params=req.params as {id:string;revision:string};
    const material=await materials.get(formatMaterialRef(id.parse(params.id),revision.parse(params.revision)));
    if(!material)throw new StoreError('Material not found',404);
    await materials.assertMetadataDelivery(material);
    return material;
  });
}
