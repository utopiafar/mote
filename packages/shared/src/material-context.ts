import {z} from 'zod';

/** Owner declarations are control-plane metadata, never decoded from source prose. */
export const ownerRelationSchema=z.enum(['owner','third_party','mixed','unknown']);
export type OwnerRelation=z.infer<typeof ownerRelationSchema>;
/** Host-verified connected account identity for a source. Never decoded from captured prose. */
export const sourceOwnerAccountSchema=z.object({provider:z.string().min(1).max(64),name:z.string().trim().min(1).max(200)}).strict();
export type SourceOwnerAccount=z.infer<typeof sourceOwnerAccountSchema>;
/** Unified two-level owner annotation target (`source` default vs `item` override). */
export const annotationTargetTypeSchema=z.enum(['source','item']);
export type AnnotationTargetType=z.infer<typeof annotationTargetTypeSchema>;
export const annotationTargetIdSchema=z.string().min(1).max(256);
export const contextAnnotationSchema=z.object({
  targetType:annotationTargetTypeSchema,
  targetId:annotationTargetIdSchema,
  ownerRelation:ownerRelationSchema.nullable(),
  note:z.string().max(12000),
  revision:z.number().int().nonnegative(),
  updatedAt:z.string().datetime({offset:true}).optional(),
}).strict();
export type ContextAnnotation=z.infer<typeof contextAnnotationSchema>;
export const contextAnnotationUpdateSchema=z.object({
  ownerRelation:ownerRelationSchema.nullable().optional(),
  note:z.string().max(12000).optional(),
}).strict();
export type ContextAnnotationUpdate=z.infer<typeof contextAnnotationUpdateSchema>;
export const sourceAnnotationUpdateSchema=contextAnnotationUpdateSchema.extend({
  reprocessExisting:z.boolean().optional(),
}).strict();
export type SourceAnnotationUpdate=z.infer<typeof sourceAnnotationUpdateSchema>;
export const resolvedContextAnnotationSchema=z.object({
  ownerRelation:ownerRelationSchema,
  basis:z.enum(['item','source','default']),
  note:z.string().max(12000),
  item:contextAnnotationSchema.nullable(),
  source:contextAnnotationSchema.nullable(),
}).strict();
export type ResolvedContextAnnotation=z.infer<typeof resolvedContextAnnotationSchema>;
/** Source-scoped version pin stored in source_connections and lineage receipts. */
export const sourceDescriptionDeclarationSchema=z.object({sourceId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),version:z.number().int().positive(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
/** Query host receipts may additionally pin connection metadata. They are never
 * owner description pointers or attribution declarations. */
export const sourceContextDeclarationSchema=sourceDescriptionDeclarationSchema.extend({kind:z.literal('metadata').optional()}).strict();
export type SourceContextDeclaration=z.infer<typeof sourceContextDeclarationSchema>;
export const sourceContextSnapshotSchema=z.object({sourceId:sourceContextDeclarationSchema.shape.sourceId,version:z.number().int().nonnegative(),description:z.string().max(12000),fingerprint:sourceContextDeclarationSchema.shape.fingerprint.optional(),updatedAt:z.string().datetime({offset:true}).optional()}).strict();
export type SourceContextSnapshot=z.infer<typeof sourceContextSnapshotSchema>;
export const sourceContextUpdateSchema=z.object({expectedVersion:z.number().int().nonnegative(),description:z.string().max(12000)}).strict();
/** Unified single-form source context entry (merges former *Declarations + *Statements). */
export const sourceContextEntrySchema=z.object({
  sourceId:sourceDescriptionDeclarationSchema.shape.sourceId,
  version:z.number().int().positive(),
  fingerprint:sourceDescriptionDeclarationSchema.shape.fingerprint,
  description:z.string().max(12000).optional(),
  /** A capture-channel source is scoped to these exact originals in a mixed Material. */
  captureIds:z.array(z.string().uuid()).min(1).optional(),
}).strict();
export type SourceContextEntry=z.infer<typeof sourceContextEntrySchema>;
/** Unified single-form item annotation entry (covers material notes, owner question
 * replies, capture descriptions, and import instructions mapped onto each item). */
export const itemAnnotationEntrySchema=z.object({
  targetId:annotationTargetIdSchema,
  revision:z.number().int().positive(),
  fingerprint:sourceDescriptionDeclarationSchema.shape.fingerprint,
  ownerRelation:ownerRelationSchema.nullable().optional(),
  note:z.string().max(12000).optional(),
}).strict();
export type ItemAnnotationEntry=z.infer<typeof itemAnnotationEntrySchema>;
export const attributionContextSchema=z.object({
  version:z.literal(1),ownerRelation:ownerRelationSchema,
  basis:z.enum(['owner_material','owner_source','connector','default']),
  /** Host-verified connected account identity for this source, independent of ownerRelation. */
  ownerAccount:sourceOwnerAccountSchema.optional(),
  sourceDeclaration:z.object({sourceId:z.string().min(1).max(128),version:z.number().int().positive(),ownerRelation:ownerRelationSchema.nullable()}).strict().optional(),
  /** Conflicting current Material declarations; bounded display, complete lineage digest. */
  materialDeclarations:z.object({items:z.array(z.object({materialId:z.string().regex(/^mat_[a-f0-9]{64}$/),revision:z.string().regex(/^[a-f0-9]{64}$/),ownerRelation:ownerRelationSchema}).strict()).max(32),total:z.number().int().nonnegative(),digest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),
  correction:z.object({version:z.number().int().positive(),ownerRelation:ownerRelationSchema.nullable()}).strict().optional(),
  /** Source-level annotations (plaintext prose omitted in compact metadata projections). */
  sourceContexts:z.array(sourceContextEntrySchema).optional(),
  /** Item-level annotations for this material and its ancestor captures. */
  itemAnnotations:z.array(itemAnnotationEntrySchema).optional(),
}).strict();
export type AttributionContext=z.infer<typeof attributionContextSchema>;
export const unknownAttributionContext=():AttributionContext=>({version:1,ownerRelation:'unknown',basis:'default'});

/** Single shared projection stripping long plaintext prose (`description`/`note`)
 * from `AttributionContext` for manifests and compact catalog metadata responses. */
export function attributionContextMetadata(context:AttributionContext):AttributionContext {
  const sourceContexts=context.sourceContexts?.map(({description:_description,...pin})=>pin);
  const itemAnnotations=context.itemAnnotations?.map(({note:_note,...pin})=>pin);
  return {
    ...context,
    ...(sourceContexts!==undefined?{sourceContexts}:{}),
    ...(itemAnnotations!==undefined?{itemAnnotations}:{}),
  };
}

/** Extract source-context lineage pins (`SourceContextDeclaration[]`) from an `AttributionContext`. */
export function sourceContextPins(context:AttributionContext|undefined):SourceContextDeclaration[] {
  return (context?.sourceContexts??[]).map(({sourceId,version,fingerprint})=>({sourceId,version,fingerprint}));
}

/** Confirmed Central owner identity snapshot attached strictly as read-time ambient context. */
export const ambientOwnerIdentitySchema=z.object({
  version:z.number().int().nonnegative(),
  fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  canonicalName:z.string().max(100).optional(),
  aliases:z.array(z.string().max(100)).max(50).optional(),
  confirmed:z.boolean(),
  personalMonologueIsOwner:z.boolean().optional(),
}).strict();
export type AmbientOwnerIdentity=z.infer<typeof ambientOwnerIdentitySchema>;

/** Calibrated speaker attribution from Central voiceprints for a recording. */
export const ambientVoiceprintSpeakerSchema=z.object({
  speakerLabel:z.string().min(1).max(64),
  name:z.string().min(1).max(100),
  role:z.enum(['owner','contact']),
  confidence:z.number().min(0).max(1),
  matchBasis:z.string().min(1).max(64),
}).strict();
export type AmbientVoiceprintSpeaker=z.infer<typeof ambientVoiceprintSpeakerSchema>;

/** Structured call-recording participant metadata derived from filename + owner identity rules. */
export const ambientCallParticipantContextSchema=z.object({
  isCallRecording:z.literal(true),
  contactName:z.string().max(100).optional(),
  phoneNumber:z.string().max(32).optional(),
  isServiceNumber:z.boolean(),
  ownerAlwaysPresent:z.boolean(),
  knownPersonName:z.string().max(100).optional(),
  knownPersonRelation:z.string().max(80).optional(),
}).strict();
export type AmbientCallParticipantContext=z.infer<typeof ambientCallParticipantContextSchema>;

/** Dynamic read-time Central environment context. Never persisted in manifests,
 * input pins, or AttributionContext, and excluded from stable input fingerprints. */
export const ambientContextSchema=z.object({
  ownerIdentity:ambientOwnerIdentitySchema.optional(),
  voiceprintSpeakers:z.array(ambientVoiceprintSpeakerSchema).max(32).optional(),
  callParticipantContext:ambientCallParticipantContextSchema.optional(),
}).strict();
export type AmbientContext=z.infer<typeof ambientContextSchema>;

export function isNonEmptyAmbientContext(context:AmbientContext|undefined):context is AmbientContext {
  return Boolean(context&&(context.ownerIdentity!==undefined||Boolean(context.voiceprintSpeakers?.length)||context.callParticipantContext!==undefined));
}
