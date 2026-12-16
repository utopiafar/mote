import {z} from 'zod';

/** Central configuration for Ideas/Goals follow-up ingestion, decay lifecycle,
 * Coding review gating, and cross-source duplicate suppression. */
export const assistantSettingsSchema=z.object({
  /** Maximum age (in days) between content time and ingestion time for automatic
   * Ideas/Goals follow-up and owner-question creation. Older historical backfills
   * remain searchable and Memory-eligible without generating active cards/questions. */
  backfillDays:z.number().int().min(1).max(365).default(30),
  /** Age (in days) after which open Ideas/Goals items without an explicit future
   * deadline and without recent updates are automatically archived (recoverable). */
  autoArchiveDays:z.number().int().min(7).max(365).default(30),
  /** Whether Coding session review findings may enter Ideas. Default 'unresolved_only'
   * suppresses routine single-session reviews and only allows cross-session unresolved
   * items verified unfixed against local git state. */
  codingReviewIdeas:z.enum(['off','unresolved_only']).default('unresolved_only'),
  /** Maximum open Coding cards per repository when codingReviewIdeas is enabled. */
  codingMaxOpenPerRepo:z.number().int().min(0).max(5).default(2),
  /** Skip redundant automatic follow-up and owner questions when another active
   * source already holds a canonical copy with identical file SHA-256 content. */
  dedupCrossSourceContent:z.boolean().default(true),
}).strict();

export type AssistantSettings=z.infer<typeof assistantSettingsSchema>;

export const DEFAULT_ASSISTANT_SETTINGS:AssistantSettings=assistantSettingsSchema.parse({});
