import {z} from 'zod';

export const knownPersonSchema=z.object({
  id:z.string().min(1).max(128),
  name:z.string().trim().min(1).max(100),
  aliases:z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  phoneNumbers:z.array(z.string().trim().min(3).max(32)).max(10).default([]),
  relation:z.string().trim().max(80).optional(),
}).strict();
export type KnownPerson=z.infer<typeof knownPersonSchema>;

export const ownerIdentityRulesSchema=z.object({
  /** When true, automatic phone call recordings on the owner's device assume the
   * owner is one of the participants and the filename contact is the other party. */
  callRecordingOwnerAlwaysPresent:z.boolean().default(true),
  /** When true, single-speaker / monologue voice notes from personal connected
   * recording accounts (e.g. Feishu/DingTalk voice memos) default to the owner. */
  personalRecordingMonologueIsOwner:z.boolean().default(true),
  /** When true, confirming the owner identity may also confirm/enroll the
   * cross-call owner voiceprint anchor when a high-confidence hub exists. */
  autoEnrollVoiceprint:z.boolean().default(true),
}).strict();
export type OwnerIdentityRules=z.infer<typeof ownerIdentityRulesSchema>;

export const ownerIdentityProfileSchema=z.object({
  version:z.number().int().nonnegative(),
  attributionVersion:z.number().int().nonnegative().optional(),
  canonicalName:z.string().trim().max(100).default(''),
  aliases:z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  phoneNumbers:z.array(z.string().trim().min(3).max(32)).max(10).default([]),
  knownPeople:z.array(knownPersonSchema).max(200).default([]),
  rules:ownerIdentityRulesSchema.default({}),
  confirmed:z.boolean().default(false),
  confirmedAt:z.string().datetime({offset:true}).optional(),
  updatedAt:z.string().datetime({offset:true}),
  fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type OwnerIdentityProfile=z.infer<typeof ownerIdentityProfileSchema>;

/** Configuration-domain schema derived directly from `ownerIdentityProfileSchema`
 * so `mote.yaml` defaults stay locked to the single shared contract. */
export const ownerIdentityConfigSchema=ownerIdentityProfileSchema.extend({
  version:ownerIdentityProfileSchema.shape.version.default(0),
  updatedAt:ownerIdentityProfileSchema.shape.updatedAt.default('1970-01-01T00:00:00.000Z'),
  fingerprint:z.union([z.literal(''),ownerIdentityProfileSchema.shape.fingerprint]).default(''),
}).strict();
export type OwnerIdentityConfig=z.infer<typeof ownerIdentityConfigSchema>;

export const ownerIdentityUpdateSchema=z.object({
  canonicalName:z.string().trim().max(100).optional(),
  aliases:z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  phoneNumbers:z.array(z.string().trim().min(3).max(32)).max(10).optional(),
  knownPeople:z.array(knownPersonSchema).max(200).optional(),
  rules:ownerIdentityRulesSchema.partial().optional(),
  confirmed:z.boolean().optional(),
  confirmVoiceprintAnchor:z.object({
    captureId:z.string().uuid(),
    artifactId:z.string().uuid(),
    speakerLabel:z.string().regex(/^SPEAKER_[0-9]{1,5}$/),
  }).strict().optional(),
}).strict();
export type OwnerIdentityUpdate=z.infer<typeof ownerIdentityUpdateSchema>;

export const ownerIdentityInferenceSchema=z.object({
  canonicalName:z.string().max(100),
  aliases:z.array(z.string().max(100)),
  knownPeople:z.array(knownPersonSchema),
  evidenceSummary:z.array(z.string().max(300)),
  pendingOwnerQuestionsCount:z.number().int().nonnegative(),
  pendingVoiceprintAnchor:z.object({
    captureId:z.string().uuid(),
    artifactId:z.string().uuid(),
    speakerLabel:z.string(),
    durationMs:z.number().nonnegative(),
    distinctPhones:z.number().int().nonnegative(),
    clusterSize:z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();
export type OwnerIdentityInference=z.infer<typeof ownerIdentityInferenceSchema>;

export const ownerIdentityViewSchema=z.object({
  profile:ownerIdentityProfileSchema,
  inference:ownerIdentityInferenceSchema,
}).strict();
export type OwnerIdentityView=z.infer<typeof ownerIdentityViewSchema>;

export const ownerIdentityReprocessSourceSummarySchema=z.object({
  sourceId:z.string(),
  sourceName:z.string(),
  count:z.number().int().nonnegative(),
}).strict();
export type OwnerIdentityReprocessSourceSummary=z.infer<typeof ownerIdentityReprocessSourceSummarySchema>;

export const ownerIdentityReprocessCandidatesSchema=z.object({
  count:z.number().int().nonnegative(),
  bySource:z.array(ownerIdentityReprocessSourceSummarySchema),
  estimatedBatches:z.number().int().nonnegative(),
  identityFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  identityConfirmed:z.boolean(),
}).strict();
export type OwnerIdentityReprocessCandidates=z.infer<typeof ownerIdentityReprocessCandidatesSchema>;

export const ownerIdentityReprocessResultSchema=z.object({
  queued:z.number().int().nonnegative(),
  jobIds:z.array(z.string().uuid()),
  supersededMemoryIds:z.array(z.string()).default([]),
  identityFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type OwnerIdentityReprocessResult=z.infer<typeof ownerIdentityReprocessResultSchema>;
