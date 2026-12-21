export * from './usage.js';
export * from './opencode-usage.js';
export * from './usage-statistics.js';
export * from './ui-page.js';
export * from './capture-policy.js';
import { z } from 'zod';
import {platformSchema} from './sources.js';
export * from './state-series.js';
import {recordMetadataSchema,ocrSchema,type OcrState,type MediaMetadata} from './metadata.js';
import {sourceSchema,type CaptureRecord} from './captures.js';
export * from './captures.js';
export * from './sources.js';
export * from './ingest.js';
export * from './owner-identity.js';
export * from './source-presentation.js';
export * from './metadata.js';
export * from './mobile-layout.js';
export * from './imports.js';
export type { ServerConfiguration, ConfigurationSource, ConfigurationEffect, ConfigFieldMetadata, ConfigDomainView, ConfigServiceView } from './configuration.js';

export type CapturePreview = Pick<CaptureRecord,'id'|'deviceId'|'deviceName'|'platform'|'capturedAt'|'source'|'appId'|'appName'|'windowTitle'|'durationMs'> & {
  stateSummary?: {count:number;lastAt:string}; hasImage: boolean; ocr: OcrState; textPreview: string; sizeBytes?: number;
  media?: MediaMetadata;
};
/** Owner browsing projections. These locators never grant original access. */
export interface CaptureTimelineGroup {
  type:'group'; id:string; kind:'screen-session'|'source';
  source:CapturePreview['source']; deviceId:string; deviceName:string; day:string;
  firstAt:string; lastAt:string; recordCount:number; imageCount:number;
  /** Complete only when every member carries its actual stateSeries. */
  sampleCount:number|null;
  /** Only screen sessions have an observed common application identity. */
  appId?:string; appName?:string;
}
/** id identifies this dated projection; record.id retains the exact original. */
export interface CaptureTimelineRecord {type:'record';id:string;day:string;firstAt:string;lastAt:string;sampleCount:number|null;record:CapturePreview}
export interface CaptureTimelinePage {revision:string;items:(CaptureTimelineGroup|CaptureTimelineRecord)[];nextCursor:string|null}
export interface CaptureTimelineMember {record:CapturePreview;firstAt:string;lastAt:string;sampleCount:number|null}
export interface CaptureTimelineMembers {revision:string;group:CaptureTimelineGroup;items:CaptureTimelineMember[];nextCursor:string|null}
export const heartbeatSchema = z.object({
  deviceId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/), deviceName: z.string().min(1).max(200), platform: platformSchema,
  status: z.enum(['capturing','paused','permission_required','error','offline']),
  queueDepth: z.number().int().min(0).max(1000000), lastCaptureAt: z.string().max(64).datetime({offset:true}).nullable().optional(),
  error: z.string().max(1000).nullable().optional(),
  metadata: recordMetadataSchema.omit({ownerDescription:true}).strict().optional(),
  sync: z.object({
    mode: z.enum(['realtime','interval','batch','manual']),
    state: z.enum(['unconfigured','idle','waiting','uploading','error','manual']),
    intervalMinutes: z.number().int().min(1).max(1440),
    batchSize: z.number().int().min(1).max(500),
    pendingRecords: z.number().int().min(0).max(1000000),
    blockedRecords: z.number().int().min(0).max(1000000).optional(),
    awaitingOcrRecords: z.number().int().min(0).max(1000000).optional(),
    retainedRecords: z.number().int().min(0).max(1000000).optional(),
    lastUploadAt: z.string().max(64).datetime({offset:true}).optional(),
    nextUploadAt: z.string().max(64).datetime({offset:true}).optional(),
  }).strict().optional(),
}).strict();
export type Heartbeat = z.infer<typeof heartbeatSchema>;
export type DeviceRecord = Heartbeat & {lastSeenAt:string};
export const rangeSchema = z.object({
  after: z.string().max(64).datetime({offset:true}).optional(), before: z.string().max(64).datetime({offset:true}).optional(),
  deviceId: z.string().max(128).optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
  source: sourceSchema.optional(),
  appId: z.string().min(1).max(300).optional(),
  collection: z.enum(['content','activity']).optional(),
}).refine(v => !v.after || !v.before || Date.parse(v.after)<Date.parse(v.before), {message:'after must be earlier than before'});
export type TimeRange = z.input<typeof rangeSchema>;
import type {EvidenceDependencies} from './assistant-contracts.js';
export const IMAGE_MAX_BYTES=8*1024*1024;
export const IMAGE_MAX_PIXELS=40_000_000;
export const IMAGE_REGION_MAX_SIDE=2048;
export const imageRegionSchema=z.object({x:z.number().int().nonnegative().max(IMAGE_MAX_PIXELS),y:z.number().int().nonnegative().max(IMAGE_MAX_PIXELS),width:z.number().int().positive().max(IMAGE_REGION_MAX_SIDE),height:z.number().int().positive().max(IMAGE_REGION_MAX_SIDE)}).strict();
const imageDigest=z.string().regex(/^[a-f0-9]{64}$/);
const imageMime=z.enum(['image/png','image/jpeg','image/webp']);
export const imageReadSchema=z.object({id:z.string().min(1).max(200),attachmentId:z.string().min(1).max(200).optional(),view:z.enum(['image','metadata']).optional(),expectedImageSha256:imageDigest.optional(),region:imageRegionSchema.optional()}).strict().superRefine((value,ctx)=>{
 if(value.region&&(value.view==='metadata'||!value.expectedImageSha256))ctx.addIssue({code:'custom',message:'A region requires expectedImageSha256 and image view'});
});
export const imageViewSchema=z.object({
 original:z.object({sha256:imageDigest,width:z.number().int().positive().max(IMAGE_MAX_PIXELS),height:z.number().int().positive().max(IMAGE_MAX_PIXELS),mimeType:imageMime,orientation:z.number().int().min(1).max(8),pages:z.number().int().positive()}).strict(),
 coordinateSpace:z.literal('encoded-raster-pixels-v1'),region:imageRegionSchema.nullable(),
 transform:z.enum(['original-bytes@1','crop-encoded-raster-png@1','metadata@1']),viewId:imageDigest,
 output:z.object({sha256:imageDigest,width:z.number().int().positive(),height:z.number().int().positive(),mimeType:imageMime,sizeBytes:z.number().int().positive().max(IMAGE_MAX_BYTES)}).strict().optional(),
}).strict().refine(value=>value.original.width*value.original.height<=IMAGE_MAX_PIXELS,'Original decoded pixel limit exceeded');
export type ImageReadInput=z.infer<typeof imageReadSchema>;
export type ImageView=z.infer<typeof imageViewSchema>;
/** A view identifies delivered pixels, never an independent citation or grant. */
export type ImageViewTrace=ImageView&{id:string;attachmentId?:string;delivery:'metadata'|'pending'|'prepared'|'failed'|'already_disclosed'};
export type ImageReadResult={mimeType:string;data?:string;imageView?:ImageView};
export type QueryResult = {/** Host-computed original context roles, including confirmed reads and explicit original selections. Never trust an Agent-supplied empty receipt. */originalEvidenceDependencies?:EvidenceDependencies;imageReadReceipts?:{id:string;imageView:ImageView}[];evidenceDependencies?:EvidenceDependencies;sourceContextDependencies?:import('./material-context.js').SourceContextDeclaration[];snapshot?:import('./page-contracts.js').InsightSnapshot;configuration?:import('./model-providers.js').ModelConfigurationReceipt;modelSelection?:import('./model-providers.js').ModelSelection;usage?:import('./usage.js').UsageReceipt;draft?:import('./assistant-contracts.js').AssistantDraft;currentAction?:import('./assistant-contracts.js').CurrentActionReference;rawAnswerBytes?:number;answer:string; citations:{id:string;capturedAt:string;appName:string;excerpt:string;passage?:{offset:number;length:number}}[]; trace:{tool:string;arguments:unknown;count:number;imageView?:ImageViewTrace}[];runId:string};
export type ActivityCounts = {activityEvents?:number;contentCaptures?:number};
export type Activity = ActivityCounts & {apps:(ActivityCounts & {appId?:string;appName:string;durationMs:number;captures:number})[];devices:(ActivityCounts & {deviceId:string;deviceName:string;durationMs:number;captures:number})[];totalDurationMs:number;captures:number};
export * from './connection.js';
export * from './deep-link.js';
export * from './page-routes.js';
export * from './protocol.js';

export * from './files.js';
export * from './file-policy.js';

export * from './capture-sessions.js';

export * from './actions.js';
export * from './execution.js';

export * from './source-capabilities.js';

export * from './failure-diagnostics.js';
export * from './evidence-ref.js';
export * from './feature-packs.js';
export * from './ui-presentation.js';
export * from './ui-navigation.js';

export * from './model-budget.js';
export * from './assistant-contracts.js';
export * from './page-contracts.js';
export * from './workspace-template.js';

export * from './material-context.js';
export type {
  ContentHash,
  InputStamp,
  DraftCacheKey,
  ContentHashInput,
  InputStampInput,
  DraftCacheKeyInput,
  RecipePin,
  MatchedKnownPerson,
  AmbientContextSlice,
  SelfProfileInput,
} from './fingerprints.js';
export type {PluginAction,CapabilityState,PluginCapability,PluginSource,PluginConfigurationField,PluginCatalogGroup,PluginCatalogEntry,PluginSourceContribution,PluginPackageView,PluginInstanceView,PluginReleasePreview,PluginCenterView,PluginBuildSelection,PluginBuildObserved,PluginBuildView,MemoryControlAction,MemoryModuleBinding,MemoryPlanView,MemoryPreparationView,MemoryBindingView,PluginCommand} from './plugin-center.js';
export {pluginInstanceActionSchema,pluginInstanceCommandSchema} from './plugin-center.js';
export type {PluginPresentationInventory,PluginPresentationInstance} from './plugin-center.js';
export type {PluginInstanceAction} from './plugin-center.js';

export * from './appearance.js';

export * from './http-failure.js';
export * from './action-capabilities.js';
export * from './action-grants.js';
export * from './agent-runtime-status.js';
export * from './sync-batch.js';
