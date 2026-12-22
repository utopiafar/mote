import {z} from 'zod';
import {recipeIdentifierSchema,recipeFingerprint} from './recipe-contract.js';
import {materialRequirementsSchema} from './material-readiness.js';

export const memoryStrategyRefSchema=z.object({id:recipeIdentifierSchema,version:z.string().min(1).max(64).regex(/^[0-9A-Za-z][0-9A-Za-z._+-]*$/)}).strict();
export const memoryStrategyPinSchema=memoryStrategyRefSchema.extend({fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const memoryWorkContractSchema=z.literal('range-evaluation@1');
export type MemoryWorkContract=z.infer<typeof memoryWorkContractSchema>;
// null is an explicit trusted recipe decision, never a missing reviewer fallback.
export const memoryRecipeBindingSchema=z.object({recipe:memoryStrategyPinSchema,extract:memoryStrategyPinSchema,review:memoryStrategyPinSchema.nullable(),requires:materialRequirementsSchema.optional(),workContract:memoryWorkContractSchema}).strict();
export type MemoryStrategyRef=z.infer<typeof memoryStrategyRefSchema>;
export type MemoryStrategyPin=z.infer<typeof memoryStrategyPinSchema>;
export type MemoryRecipeBinding=z.infer<typeof memoryRecipeBindingSchema>;
export const memoryStrategyPin=(value:MemoryStrategyRef):MemoryStrategyPin=>({id:value.id,version:value.version,fingerprint:recipeFingerprint(value)});

// These are bounded data contracts. Installed policy cannot acquire write tools,
// replace validation, publish facts, or supply its own execution engine.
const common=memoryStrategyRefSchema.extend({output:z.literal('memory-candidates@1'),permissions:z.tuple([z.literal('evidence.read')])});
export const memoryExtractionStrategySchema=common.extend({input:z.literal('memory-evidence@1'),prompt:z.string().min(1).max(16000)}).strict();
export const memoryReviewStrategySchema=common.extend({input:z.literal('memory-candidates@1'),permissions:z.union([z.tuple([z.literal('evidence.read')]),z.tuple([z.literal('memory.read'),z.literal('evidence.read')])]),policy:z.string().min(1).max(16000)}).strict();
export const memoryRecipeSchema=memoryStrategyRefSchema.extend({extract:memoryStrategyRefSchema,review:memoryStrategyRefSchema.nullable(),requires:materialRequirementsSchema.optional(),workContract:memoryWorkContractSchema}).strict();
export type MemoryExtractionStrategy=z.infer<typeof memoryExtractionStrategySchema>;
export type MemoryReviewStrategy=z.infer<typeof memoryReviewStrategySchema>;

export const memoryIntegrationStrategySchema=memoryStrategyRefSchema.extend({input:z.literal('memory-cards@1'),output:z.literal('memory-candidates@1'),permissions:z.tuple([z.literal('memory.read'),z.literal('evidence.read')]),prompt:z.string().min(1).max(16000)}).strict();
export const memoryIntegrationRecipeSchema=memoryStrategyRefSchema.extend({integrate:memoryStrategyRefSchema,review:memoryStrategyRefSchema}).strict();
export const memoryIntegrationBindingSchema=z.object({recipe:memoryStrategyPinSchema,integrate:memoryStrategyPinSchema,review:memoryStrategyPinSchema}).strict();
export type MemoryIntegrationStrategy=z.infer<typeof memoryIntegrationStrategySchema>;
export type MemoryIntegrationBinding=z.infer<typeof memoryIntegrationBindingSchema>;

export const MEMORY_CANDIDATE_OUTPUT_CONTRACT=`Return {"memories":[{"domain":"personal","title":"brief title","statement":"supported claim [S01]","uncertainty":"material limits","admission":{"layer":"memory","reason":"specific future use","scope":"applicability","attribution":"user"},"evidence":[{"anchor":"S01"}]}]} following the host output contract (omit evidenceIds so the host derives it). Zero is valid. admission.layer is observation|memory; attribution is user|third_party|observed|inferred. Coding items add domain:"coding" and coding:{kind:"pitfall"|"decision"|"principle"|"preference",scope:"session"|"project"|"shared",applicability,validation:"observed"|"user_confirmed"|"tested"|"unverified"} (project scope requires host project identity). Never emit scopeRefs or strategy versions. Prefer {"anchor":"S01"} when anchoredText is supplied, or exact quotes (omit offsets).`;

/** Range-evaluation output policy. The candidate-only constant remains for raw, non-recipe review. */
export const MEMORY_RANGE_SELECTION_OUTPUT_CONTRACT=`Return {"memories":[...],"coverage":[{"key":"exact host target key","state":"checked|no_candidates|incomplete|needs_context|needs_owner_input"}]} following the host output contract (omit evidenceIds and candidateIndexes so the host derives them from verified evidence). Each memory uses {domain,title,statement,uncertainty,admission:{layer,reason,scope,attribution},evidence:[{"anchor":"S01"}]} plus coding:{kind,scope,applicability,validation} when domain="coding" (project scope requires host project identity). Assess every supplied target range in full with no candidate-count quota; do not emit capacity, saturated, scopeRefs or strategy versions. Use checked when selected candidates cover the target, no_candidates when fully assessed with none selected, or incomplete (with concrete reason) / needs_context / needs_owner_input—never disguise truncated output or unread evidence as complete.`;

// Apply at invocation time so installed strategy definitions keep their versioned fingerprints.
export const MEMORY_CONTEXT_PRIORITY_CONTRACT=`Use contextPriority:"standing" sparingly. Require evidence of an enduring owner identity or role, a stable global preference, or a hard standing rule that genuinely matters across most future unrelated conversations. Never infer standing from keywords, source type, repetition or observations. Routine experiences, one-off feelings or events, single-project or single-session details and restatements of existing facts must remain ordinary layer:"memory" when selected as memories, retrievable via memories without contextPriority. Preserve subject, scope, attribution, validity and uncertainty. Ask only when a missing fact materially affects the current goal.`;
export function memoryCandidateOutputContract(contract?:MemoryWorkContract){return (contract==='range-evaluation@1'?MEMORY_RANGE_SELECTION_OUTPUT_CONTRACT:MEMORY_CANDIDATE_OUTPUT_CONTRACT)+'\n'+MEMORY_CONTEXT_PRIORITY_CONTRACT;}
