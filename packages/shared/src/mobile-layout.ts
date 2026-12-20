import {z} from 'zod';

const pointSchema=z.tuple([z.number().finite(),z.number().finite()]);
const normalizedUnit=z.number().finite().min(0).max(1);

export const ocrBoxSchema=z.object({
  text:z.string().min(1).max(8000),
  polygon:z.array(pointSchema).min(3).max(16).optional(),
  bbox:z.object({x:normalizedUnit,y:normalizedUnit,w:normalizedUnit,h:normalizedUnit}).strict(),
  confidence:z.number().finite().min(0).max(1).optional(),
}).strict();
export type OcrBox=z.infer<typeof ocrBoxSchema>;

export const rawUiTreeNodeSchema:z.ZodType<RawUiTreeNode>=z.lazy(()=>z.object({
  className:z.string().max(500).optional(),
  viewId:z.string().max(1000).optional(),
  text:z.string().max(100000).optional(),
  contentDesc:z.string().max(10000).optional(),
  bounds:z.object({x:z.number().finite().min(0),y:z.number().finite().min(0),w:z.number().finite().nonnegative(),h:z.number().finite().nonnegative()}).strict().optional(),
  clickable:z.boolean().optional(),
  scrollable:z.boolean().optional(),
  children:z.array(rawUiTreeNodeSchema).max(10000).optional(),
}).strict());
export interface RawUiTreeNode {
  className?:string;
  viewId?:string;
  text?:string;
  contentDesc?:string;
  bounds?:{x:number;y:number;w:number;h:number};
  clickable?:boolean;
  scrollable?:boolean;
  children?:RawUiTreeNode[];
}

const app=z.string().min(1).max(300);
const occurredAt=z.string().max(64).datetime({offset:true}).optional();
const metric=z.string().min(1).max(100);
const contentStatsSchema=z.object({likes:metric.optional(),comments:metric.optional(),collects:metric.optional(),shares:metric.optional()}).strict();
const mediaStatsSchema=z.object({views:metric.optional(),likes:metric.optional(),coins:metric.optional(),favorites:metric.optional(),shares:metric.optional(),comments:metric.optional(),danmaku:metric.optional()}).strict();
export const structuredMobileFactSchema=z.discriminatedUnion('kind',[
  z.object({
    kind:z.literal('chat_session'),app,chatTitle:z.string().min(1).max(1000),isGroup:z.boolean().optional(),
    messages:z.array(z.object({sender:z.string().max(500).optional(),isOwner:z.boolean(),text:z.string().min(1).max(100000),timestamp:z.string().max(64).optional()}).strict()).min(1).max(5000),
  }).strict(),
  z.object({
    kind:z.literal('payment_receipt'),app,amount:z.number().finite().positive(),currency:z.string().min(1).max(10),merchant:z.string().min(1).max(1000),
    paymentMethod:z.string().max(500).optional(),orderId:z.string().max(500).optional(),status:z.string().max(200).optional(),occurredAt,
  }).strict(),
  z.object({
    kind:z.literal('order_record'),app,merchant:z.string().min(1).max(1000),items:z.array(z.string().min(1).max(4000)).min(1).max(500),
    amount:z.number().finite().positive().optional(),currency:z.string().min(1).max(10).optional(),status:z.string().max(200).optional(),orderId:z.string().max(500).optional(),occurredAt,
  }).strict(),
  z.object({
    kind:z.literal('content_view'),app,title:z.string().min(1).max(4000),author:z.string().max(1000).optional(),url:z.string().max(4000).optional(),
    bodyPreview:z.string().max(100000).optional(),pageKind:z.string().max(200).optional(),tags:z.array(z.string().min(1).max(200)).max(100).optional(),stats:contentStatsSchema.optional(),
  }).strict(),
  z.object({
    kind:z.literal('content_feed'),app,title:z.string().min(1).max(1000),pageKind:z.string().max(200).optional(),
    items:z.array(z.object({title:z.string().min(1).max(4000),author:z.string().max(1000).optional(),summary:z.string().max(10000).optional(),interaction:metric.optional()}).strict()).min(1).max(100),
  }).strict(),
  z.object({
    kind:z.literal('media_view'),app,title:z.string().min(1).max(4000),author:z.string().max(1000).optional(),bodyPreview:z.string().max(100000).optional(),
    tags:z.array(z.string().min(1).max(200)).max(100).optional(),stats:mediaStatsSchema.optional(),pageKind:z.string().max(200).optional(),
  }).strict(),
  z.object({
    kind:z.literal('product_listing'),app,title:z.string().min(1).max(4000),price:z.number().finite().positive(),currency:z.string().min(1).max(10),
    seller:z.string().max(1000).optional(),location:z.string().max(1000).optional(),condition:z.string().max(200).optional(),description:z.string().max(100000).optional(),
  }).strict(),
  z.object({
    kind:z.literal('notification_event'),app,title:z.string().max(4000).optional(),body:z.string().min(1).max(100000),sender:z.string().max(1000).optional(),occurredAt,
  }).strict(),
]);
export type StructuredMobileFact=z.infer<typeof structuredMobileFactSchema>;

export const appLayoutParseInputSchema=z.object({
  packageName:app,
  activityName:z.string().max(1000).optional(),
  appVersionName:z.string().max(200).optional(),
  appVersionCode:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  screenWidth:z.number().int().positive().max(32768),
  screenHeight:z.number().int().positive().max(32768),
  densityDpi:z.number().int().positive().max(2000).optional(),
  capturedAt:z.string().max(64).datetime({offset:true}).optional(),
  rawUiTree:rawUiTreeNodeSchema.optional(),
  ocrBoxes:z.array(ocrBoxSchema).max(50000).optional(),
}).strict();
export type AppLayoutParseInput=z.infer<typeof appLayoutParseInputSchema>;

export interface AppLayoutParseResult {
  matched:boolean;
  parserId:string;
  parserVersion:string;
  confidence:number;
  channel?:'ui_tree'|'ocr'|'hybrid';
  fact?:StructuredMobileFact;
  diagnostics?:string[];
}
