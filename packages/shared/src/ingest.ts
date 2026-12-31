import { z } from 'zod';
import { eventTimeBases, eventTimePrecisions } from './event-time.js';
import { isBrowserEvidenceUrl, sourceProviderMetadataSchema } from './browser-evidence.js';
import { platformSchema, sourceIdSchema } from './sources.js';

const timestamp = z.string().max(64).datetime({ offset: true });

/** Four unified ingest modalities shared by every source adapter and plugin. */
export const ingestModalities = ['event', 'document', 'conversation', 'blob'] as const;
export type IngestModality = (typeof ingestModalities)[number];

/** Open lowercase source/provider slug accepted by the unified ingest pipeline
 * without hardcoding vendor literals in `@mote/shared`. */
export const openSourceKindSchema = z.string().min(2).max(128).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);

export const ingestParticipantSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(200).optional(),
  handle: z.string().min(1).max(200).optional(),
  phoneNumber: z.string().min(1).max(64).optional(),
  email: z.string().min(1).max(320).optional(),
  role: z.enum(['owner', 'other', 'agent', 'system', 'unknown']).default('unknown'),
  speakerLabel: z.string().min(1).max(64).optional(),
}).strict();
export type IngestParticipant = z.infer<typeof ingestParticipantSchema>;

export const ingestOwnerRoleSchema = z.enum(['author', 'participant', 'observer', 'unknown']);
export type IngestOwnerRole = z.infer<typeof ingestOwnerRoleSchema>;

export const ingestConversationTurnSchema = z.object({
  id: z.string().min(1).max(200),
  speaker: z.string().max(200).optional(),
  speakerRole: z.enum(['owner', 'other', 'agent', 'system', 'unknown']).optional(),
  text: z.string(),
  occurredAt: timestamp.optional(),
  startMs: z.number().int().nonnegative().optional(),
  endMs: z.number().int().nonnegative().optional(),
  channel: z.string().min(1).max(64).optional(),
  order: z.object({
    entry: z.number().int().nonnegative().safe(),
    event: z.number().int().nonnegative().safe().default(0),
  }).strict().optional(),
}).strict();
export type IngestConversationTurn = z.infer<typeof ingestConversationTurnSchema>;

export const ingestEventPayloadSchema = z.object({
  kind: z.string().min(1).max(64).optional(),
  start: timestamp.optional(),
  end: timestamp.optional(),
  allDay: z.boolean().optional(),
  timeZone: z.string().max(100).optional(),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  appId: z.string().max(300).optional(),
  appName: z.string().max(200).optional(),
}).strict();

export const ingestDocumentPayloadSchema = z.object({
  path: z.string().max(4000).optional(),
  contentRole: z.enum(['authored', 'transcript', 'summary', 'reference', 'other']).optional(),
  language: z.string().max(32).optional(),
  format: z.string().max(64).optional(),
}).strict();

export const ingestConversationPayloadSchema = z.object({
  threadId: z.string().min(1).max(500),
  provider: openSourceKindSchema.optional(),
  parentThreadId: z.string().min(1).max(500).optional(),
  projectKey: z.string().min(1).max(200).optional(),
  projectName: z.string().max(400).optional(),
  cwd: z.string().max(4000).optional(),
  branch: z.string().max(500).optional(),
  appendOnly: z.boolean().optional(),
  turns: z.array(ingestConversationTurnSchema).max(5000).default([]),
}).strict();

export const ingestBlobPayloadSchema = z.object({
  assetHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  sizeBytes: z.number().int().nonnegative().safe().optional(),
  mimeType: z.string().max(200).optional(),
  fileName: z.string().max(1000).optional(),
  path: z.string().max(4000).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** Optional pre-provided transcript (e.g. cloud meeting recordings) folded onto
   * the same canonical blob item so downstream ASR is skipped automatically. */
  transcript: z.object({
    text: z.string(),
    turns: z.array(ingestConversationTurnSchema).max(20_000).optional(),
    language: z.string().max(32).optional(),
  }).strict().optional(),
}).strict();

/** Unified canonical ingest envelope accepted by `IngestPipeline.ingest()`.
 * Every ingress channel (device capture, file-sync, connectors, imports, coding
 * agents, notes, MCP, plugins) maps into this single vendor-neutral contract. */
export const canonicalIngestEnvelopeSchema = z.object({
  id: z.string().uuid().optional(),
  modality: z.enum(ingestModalities),
  sourceId: sourceIdSchema,
  sourceKind: openSourceKindSchema,
  externalId: z.string().min(1).max(1000),
  revision: z.string().min(1).max(200),
  deviceId: sourceIdSchema,
  deviceName: z.string().max(200).optional(),
  platform: platformSchema,
  observedAt: timestamp,
  modifiedAt: timestamp.optional(),
  occurredAt: timestamp.optional(),
  occurredEnd: timestamp.optional(),
  timeBasis: z.enum(eventTimeBases).optional(),
  timePrecision: z.enum(eventTimePrecisions).optional(),
  timeSource: z.string().max(128).optional(),
  deviceTimeZone: z.string().max(100).optional(),
  title: z.string().default(''),
  text: z.string().default(''),
  summary: z.string().optional(),
  uri: z.string().max(4000).optional(),
  mimeType: z.string().max(200).optional(),
  deleted: z.boolean().default(false),
  privacyExcluded: z.boolean().default(false),
  /** Normalized semantic dedup key (e.g. calendar iCalUID, external message ID). */
  semanticFingerprint: z.string().min(1).max(512).optional(),
  participants: z.array(ingestParticipantSchema).max(500).optional(),
  ownerRole: ingestOwnerRoleSchema.optional(),
  event: ingestEventPayloadSchema.optional(),
  document: ingestDocumentPayloadSchema.optional(),
  conversation: ingestConversationPayloadSchema.optional(),
  blob: ingestBlobPayloadSchema.optional(),
  /** Bounded vendor/plugin extension metadata (depth <= 8, <= 32KB). */
  providerMeta: sourceProviderMetadataSchema.optional(),
}).strict().superRefine((value,ctx)=>{
  const browser=value.providerMeta?.browser;
  if(browser&&(value.platform!=='import'||value.sourceKind!=='custom'||value.modality!=='event'||
      value.event?.kind!==(browser.kind==='message'?'message':'event')||value.deleted||
      !isBrowserEvidenceUrl(value.uri)||!value.text.trim()||value.title.length>500||value.participants?.length||
      (value.ownerRole&&value.ownerRole!=='unknown')||value.conversation||value.document||value.blob||value.summary||
      value.semanticFingerprint||value.mimeType||value.modifiedAt||value.occurredAt||value.event?.start||value.event?.end))
    ctx.addIssue({code:'custom',message:'Browser observations cannot declare participants or owner attribution'});
});
export type CanonicalIngestEnvelope = z.infer<typeof canonicalIngestEnvelopeSchema>;
export type CanonicalIngestEnvelopeInput = z.input<typeof canonicalIngestEnvelopeSchema>;
