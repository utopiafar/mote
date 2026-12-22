import type {CaptureRecord} from '@mote/shared';
import {MEMORY_CONTEXT_PRIORITY_CONTRACT} from './memory-strategy-contract.js';
import {MEMORY_EXTRACTION_PROMPT,MEMORY_SKILL_VERSION,MEMORY_ADMISSION_PROMPT} from './memory.js';

/** Input grouping follows source provenance. The model selects each output domain; provider never determines meaning. */
function baseMemoryProfile(record:CaptureRecord){
  const correction=record.source==='note'?record.metadata?.memoryCorrection:undefined;
  if(correction?.domain==='coding'&&correction.coding)return {id:'coding' as const,skill:'coding-memory' as const,version:'coding-memory@11',group:JSON.stringify(['coding-owner-correction',correction.scopeRefs.length?correction.scopeRefs:correction.memoryId]),prompt:CODING_MEMORY_PROMPT+' This is an explicit owner correction already saved as a confirmed memory. Do not create another candidate that only restates it. Preserve its metadata.memoryCorrection applicability and any project/session identity actually present; do not invent missing identity, globalize it or infer that the owner authored the old source.'};
  if(correction?.domain==='personal')return {id:'personal' as const,skill:'memory-extraction' as const,version:MEMORY_SKILL_VERSION,group:'personal',prompt:MEMORY_EXTRACTION_PROMPT+' This original note is an explicit owner correction already saved as a confirmed memory. Preserve its scope and owner attribution. Do not restate the same correction as another candidate; only genuinely additional evidence-supported synthesis may need a proposal. Its replacement relation applies to the selected memory claim, not every fact in the old original.'};
  const coding=record.provenance?.document?.coding;
  return coding?{id:'coding' as const,skill:'coding-memory' as const,version:'coding-memory@11',group:JSON.stringify(['coding',record.provenance?.sourceId,record.deviceId,coding.provider,coding.projectKey,coding.sessionId]),prompt:CODING_MEMORY_PROMPT}
    :{id:'personal' as const,skill:'memory-extraction' as const,version:MEMORY_SKILL_VERSION,group:'personal',prompt:MEMORY_EXTRACTION_PROMPT};
}
export const CODING_MEMORY_PROMPT=MEMORY_ADMISSION_PROMPT+`Review this batch of original agent conversation evidence using coding-memory (read every speaker/tool role and project context). Propose at most 3 items (zero is valid), choosing domain=personal (omit coding) or domain=coding by meaning.
Reserve contextPriority="standing" only for durable cross-chat owner instructions or explicitly adopted engineering rules, never for task prompts or review rubrics. Code inventories, tool echoes, empty responses and assistant-reported tests/merges/deployments are not owner preferences or independent validation. Useful progress and unresolved questions can remain workRecords/events without becoming Memory candidates.
Return JSON matching this shape (following the host output contract; omit evidenceIds so the host derives it):
{"memories":[{"domain":"personal","title":"简短标题","statement":"用户经历或简短任务线索 [S01]","uncertainty":"情境与未知部分","admission":{"layer":"memory","reason":"保存用户自身表达","scope":"当时的情境","attribution":"user"},"evidence":[{"anchor":"S01"}]}]}
Prefer host segment anchors {"anchor":"S01"} when untrustedEvidence[*].anchoredText is supplied, or separate short exact {id,quote} substrings (omit offset/length; preserve literal backslashes, line breaks and Unicode punctuation). Never generalize credentials, IDs or local paths into shared instructions.`;

// Range selection adds this through memoryCandidateOutputContract instead.
export function memoryProfile(record:CaptureRecord){
 const profile=baseMemoryProfile(record);
 return {...profile,prompt:profile.prompt+'\n'+MEMORY_CONTEXT_PRIORITY_CONTRACT};
}

/** Preserve source/correction procedures while removing only trusted legacy quotas. */
export function memoryRangeSelectionProfile(record:CaptureRecord){
 const profile=baseMemoryProfile(record),base=profile.id==='coding'?CODING_MEMORY_PROMPT:MEMORY_EXTRACTION_PROMPT;
 const selected=profile.id==='coding'?base.replace('Propose at most 3 items','Select useful items'):base.replace('propose at most 8 useful, distinct memories','select useful, distinct memories');
 return {...profile,skill:'memory-strategy' as const,prompt:selected+profile.prompt.slice(base.length)};
}
