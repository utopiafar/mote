import {z} from 'zod';
import {captureFields,capturePolicy,type CaptureInput} from './captures.js';
import {sourceIdSchema,sourceItemSchema,sourceKindSchema,platformSchema} from './sources.js';
import {FILE_MAX_BYTES} from './source-kinds.js';

/** Content-addressed blob references on the sync wire are always lowercase
 * SHA-256 hex. The server verifies uploaded bytes against this exact digest. */
export const blobSha256Schema=z.string().regex(/^[a-f0-9]{64}$/);

export const SYNC_BATCH_MAX_ITEMS=500;
export const SYNC_BATCH_MAX_BYTES=24*1024*1024;
export const SYNC_BLOB_MAX_BYTES=64*1024*1024;
/** Inline file bytes inside a batch stay small; larger originals use PUT blobs. */
export const SYNC_FILE_INLINE_MAX_BYTES=2*1024*1024;

/** A sync capture is the canonical capture observation plus an optional
 * content-addressed blob instead of inline image bytes. The shared capture
 * policy is evaluated on a view where the blob stands in for the image, so
 * every image presence/absence rule applies identically to blob-backed captures. */
export const syncCaptureItemShape=z.object({
  ...captureFields,
  kind:z.literal('capture'),
  blobSha256:blobSha256Schema.optional(),
}).strict();
const syncCaptureItemPolicy=(v:z.infer<typeof syncCaptureItemShape>,ctx:z.RefinementCtx)=>{
  const view:CaptureInput={...v,imageBase64:v.imageBase64??(v.blobSha256?'blob':undefined)};
  capturePolicy(view,ctx);
  if(v.blobSha256&&v.imageBase64)ctx.addIssue({code:'custom',path:['blobSha256'],message:'Supply imageBase64 or blobSha256, not both'});
  if(v.blobSha256&&!v.imageMime)ctx.addIssue({code:'custom',path:['imageMime'],message:'A blob-backed capture requires imageMime'});
};
export const syncCaptureItemSchema=syncCaptureItemShape.superRefine(syncCaptureItemPolicy);
export type SyncCaptureItem=z.infer<typeof syncCaptureItemSchema>;

/** A 1-RTT original file revision. The bytes travel inline (up to 2 MiB) or as
 * a previously uploaded blob; the server admits them through the same FileStore
 * revision transaction as staged uploads. */
export const syncFileItemShape=z.object({
  kind:z.literal('file'),
  sourceId:sourceIdSchema,
  /** External item identity; (sourceId, id, revision) is the idempotency key. */
  id:z.string().min(1).max(1000),
  revision:z.string().min(1).max(200),
  /** Current head identity for revision chaining; omit for a first revision. */
  previousRevision:z.string().min(1).max(200).nullable().optional(),
  relativePath:z.string().max(4000).optional(),
  title:z.string().max(100000).optional(),
  mime:z.string().max(200).optional(),
  size:z.number().int().safe().min(0).max(FILE_MAX_BYTES),
  modifiedAt:z.string().max(64).datetime({offset:true}),
  blobSha256:blobSha256Schema.optional(),
  inlineBase64:z.string().max(Math.ceil(SYNC_FILE_INLINE_MAX_BYTES/3)*4).optional(),
}).strict();
const syncFileItemPolicy=(v:z.infer<typeof syncFileItemShape>,ctx:z.RefinementCtx)=>{
  if(Boolean(v.blobSha256)===Boolean(v.inlineBase64))ctx.addIssue({code:'custom',message:'File bytes require exactly one of blobSha256 or inlineBase64'});
  if(v.inlineBase64&&(!/^[A-Za-z0-9+/]*={0,2}$/.test(v.inlineBase64)||v.inlineBase64.length%4!==0))ctx.addIssue({code:'custom',path:['inlineBase64'],message:'Invalid base64 file bytes'});
  else if(v.inlineBase64&&Buffer.from(v.inlineBase64,'base64').length>SYNC_FILE_INLINE_MAX_BYTES)ctx.addIssue({code:'custom',path:['inlineBase64'],message:'Inline file bytes exceed 2 MiB'});
};
export const syncFileItemSchema=syncFileItemShape.superRefine(syncFileItemPolicy);
export type SyncFileItem=z.infer<typeof syncFileItemSchema>;

/** An idempotent source item upsert, optionally carrying the lightweight
 * first-time registration of its source connection. */
export const syncSourceItemShape=z.object({
  kind:z.literal('source_item'),
  sourceId:sourceIdSchema,
  item:sourceItemSchema,
  source:z.object({
    name:z.string().trim().min(1).max(200),
    kind:sourceKindSchema,
    deviceId:sourceIdSchema,
    platform:platformSchema,
  }).strict().optional(),
}).strict();
export const syncSourceItemSchema=syncSourceItemShape;
export type SyncSourceItem=z.infer<typeof syncSourceItemSchema>;

export const syncBatchItemSchema=z.discriminatedUnion('kind',[syncCaptureItemShape,syncFileItemShape,syncSourceItemShape])
  .superRefine((v,ctx)=>{if(v.kind==='capture')syncCaptureItemPolicy(v,ctx);else if(v.kind==='file')syncFileItemPolicy(v,ctx);});
export type SyncBatchItem=z.infer<typeof syncBatchItemSchema>;

export const syncBatchEnvelopeSchema=z.object({
  items:z.array(syncBatchItemSchema).min(1).max(SYNC_BATCH_MAX_ITEMS),
}).strict();
export type SyncBatchEnvelope=z.infer<typeof syncBatchEnvelopeSchema>;

/** Every accepted item appears in acked; the duplicates list is the idempotent
 * subset so clients can reconcile retained queues without a second upload. */
export const syncAckSchema=z.discriminatedUnion('kind',[
  z.object({id:z.string().uuid(),kind:z.literal('capture'),duplicate:z.boolean()}).strict(),
  z.object({id:z.string().uuid(),kind:z.literal('file'),sourceId:sourceIdSchema,externalId:z.string().min(1).max(1000),revision:z.string().min(1).max(200),duplicate:z.boolean()}).strict(),
  z.object({id:z.string().uuid(),kind:z.literal('source_item'),sourceId:sourceIdSchema,externalId:z.string().min(1).max(1000),revision:z.string().min(1).max(200),duplicate:z.boolean()}).strict(),
]);
export type SyncAck=z.infer<typeof syncAckSchema>;

export const syncFailedItemSchema=z.object({
  id:z.string().min(1).max(1000),
  kind:z.enum(['capture','file','source_item']),
  /** HTTP-shaped failure code: 4xx entries are not retryable, 5xx entries are. */
  code:z.number().int().min(400).max(599),
  error:z.string().min(1).max(100),
  retryable:z.boolean(),
}).strict();
export type SyncFailedItem=z.infer<typeof syncFailedItemSchema>;

export const syncBatchResponseSchema=z.object({
  serverVersion:z.string().min(1).max(100),
  acked:z.array(syncAckSchema).max(SYNC_BATCH_MAX_ITEMS),
  duplicates:z.array(syncAckSchema).max(SYNC_BATCH_MAX_ITEMS),
  missingBlobs:z.array(blobSha256Schema).max(SYNC_BATCH_MAX_ITEMS),
  failed:z.array(syncFailedItemSchema).max(SYNC_BATCH_MAX_ITEMS),
  cursors:z.object({perception:z.number().int().nonnegative().safe(),notifications:z.number().int().nonnegative().safe()}).strict(),
  lanUrls:z.array(z.string().max(500)).max(16),
}).strict();
export type SyncBatchResponse=z.infer<typeof syncBatchResponseSchema>;

export const syncBlobPutResponseSchema=z.object({sha256:blobSha256Schema,size:z.number().int().nonnegative().safe(),duplicate:z.boolean()}).strict();
export type SyncBlobPutResponse=z.infer<typeof syncBlobPutResponseSchema>;
