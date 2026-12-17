import {z} from 'zod';

/** Owner declarations are control-plane metadata, never decoded from source prose. */
export const ownerRelationSchema=z.enum(['owner','third_party','mixed','unknown']);
export type OwnerRelation=z.infer<typeof ownerRelationSchema>;
/** Host-verified connected account identity for a source. Never decoded from captured prose. */
export const sourceOwnerAccountSchema=z.object({provider:z.string().min(1).max(64),name:z.string().trim().min(1).max(200)}).strict();
export type SourceOwnerAccount=z.infer<typeof sourceOwnerAccountSchema>;
/** Source-scoped exact owner prose lives in private storage; persisted evidence
 * carries only its immutable host-owned identity. Empty prose is a versioned clear. */
export const sourceDescriptionDeclarationSchema=z.object({sourceId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),version:z.number().int().positive(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
/** Query host receipts may additionally pin connection metadata. They are never
 * owner description pointers or attribution declarations. */
export const sourceContextDeclarationSchema=sourceDescriptionDeclarationSchema.extend({kind:z.literal('metadata').optional()}).strict();
export type SourceContextDeclaration=z.infer<typeof sourceContextDeclarationSchema>;
export const sourceContextSnapshotSchema=z.object({sourceId:sourceContextDeclarationSchema.shape.sourceId,version:z.number().int().nonnegative(),description:z.string().max(12000),fingerprint:sourceContextDeclarationSchema.shape.fingerprint.optional(),updatedAt:z.string().datetime({offset:true}).optional()}).strict();
export type SourceContextSnapshot=z.infer<typeof sourceContextSnapshotSchema>;
export const sourceContextUpdateSchema=z.object({expectedVersion:z.number().int().nonnegative(),description:z.string().max(12000)}).strict();
export const attributionContextSchema=z.object({
  version:z.literal(1),ownerRelation:ownerRelationSchema,
  basis:z.enum(['owner_material','owner_source','connector','default']),
  /** Host-verified connected account identity for this source, independent of ownerRelation. */
  ownerAccount:sourceOwnerAccountSchema.optional(),
  sourceDeclaration:z.object({sourceId:z.string().min(1).max(128),version:z.number().int().positive(),ownerRelation:ownerRelationSchema.nullable()}).strict().optional(),
  /** Conflicting current Material declarations; bounded display, complete lineage digest. */
  materialDeclarations:z.object({items:z.array(z.object({materialId:z.string().regex(/^mat_[a-f0-9]{64}$/),revision:z.string().regex(/^[a-f0-9]{64}$/),ownerRelation:ownerRelationSchema}).strict()).max(32),total:z.number().int().nonnegative(),digest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),
  correction:z.object({version:z.number().int().positive(),ownerRelation:ownerRelationSchema.nullable()}).strict().optional(),
  /** Host-owned declaration identities are persisted; prose is opened only for authorized reads. */
  declarations:z.array(z.object({id:z.string().uuid(),version:z.number().int().positive(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).optional(),
  ownerStatements:z.array(z.object({id:z.string().uuid(),question:z.string().max(2000),answer:z.string().max(8000)}).strict()).optional(),
  /** Exact owner-entered import context, limited to these original captures.
   * It is separate from a reply to a Material question and does not set ownerRelation. */
  importDeclarations:z.array(z.object({id:z.string().uuid(),version:z.number().int().positive(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),captureIds:z.array(z.string().uuid()).min(1)}).strict()).optional(),
  importStatements:z.array(z.object({id:z.string().uuid(),version:z.number().int().positive(),instruction:z.string().max(12000),captureIds:z.array(z.string().uuid()).min(1)}).strict()).optional(),
  sourceContextDeclarations:z.array(sourceDescriptionDeclarationSchema).optional(),
  sourceContextStatements:z.array(z.object({sourceId:sourceContextDeclarationSchema.shape.sourceId,version:z.number().int().positive(),description:z.string().max(12000),
    /** A capture-channel source is scoped to these exact originals in a mixed Material. */
    captureIds:z.array(z.string().uuid()).min(1).optional()}).strict()).optional(),
  /** A frozen owner description of this exact original and its derived excerpts. */
  recordContextDeclarations:z.array(z.object({captureId:z.string().uuid(),version:z.literal(1),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).optional(),
  recordContextStatements:z.array(z.object({captureId:z.string().uuid(),version:z.literal(1),description:z.string().max(12000)}).strict()).optional(),
}).strict();
export type AttributionContext=z.infer<typeof attributionContextSchema>;
export const unknownAttributionContext=():AttributionContext=>({version:1,ownerRelation:'unknown',basis:'default'});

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

export function hasMeaningfulAttribution(context:AttributionContext|undefined):boolean {
  return Boolean(context&&(context.basis!=='default'||context.correction||context.sourceDeclaration||context.materialDeclarations||context.declarations||context.ownerStatements||context.importDeclarations||context.importStatements||context.sourceContextDeclarations?.length||context.sourceContextStatements?.length||context.recordContextDeclarations?.length||context.recordContextStatements?.length));
}
