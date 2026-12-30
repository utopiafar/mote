import {normalizeMemoryAnswer} from './memory-proof.js';
import {parseAnswer} from '../answer-parser.js';
import {restoreMemoryCoverageKeys} from '../tasks/memory-context.js';
import {AgentResponseError, reportTrace, validateHostOutput, type AgentAnswer} from '../types.js';
import type {HostEvidenceSnapshot, HostOutputDecision, HostOutputInput, HostOutputProvider} from './run-contracts.js';
import type {QueryInput} from '../query-contracts.js';
import {copyEvidencePresentation} from '../evidence-ledger.js';

export function hostOutputPolicy(input: QueryInput): HostOutputInput['policy'] {
  return {responseMode: input.responseMode, skill: input.skill, taskContext: input.taskContext,
    ...(input.structuredAnswer ? {structuredAnswer:input.structuredAnswer} : {}),
    ...(input.streamMarkdown ? {streamMarkdown: true} : {}),
    ...(input.assistantDraft ? {assistantDraft: true} : {}),
    ...(input.assistantCurrentInstruction ? {assistantCurrentInstruction: true} : {}),
    ...(input.selectChatMemory ? {selectChatMemory: true} : {}),
    ...(input.ownerActionTargets ? {ownerActionTargets: input.ownerActionTargets} : {}),
    ...(input.validateOutput ? {validateOutput: async (answer: AgentAnswer) => {
      const issue = await input.validateOutput!(answer);
      if (issue) reportTrace(input, {type: 'validation.host_rejected', runId: answer.runId, stage: 'validating', status: 'rejected', payload: input.responseMode==='memory-extraction'||input.structuredAnswer?.strictAnchorQuotes
        ? {code:issue.code,origin:issue.rejection?.origin??'memory'} : {code: issue.code, feedback: issue.feedback}});
      // Older paged scope validators only supplied the boolean. Never infer a tool from feedback text.
      if (issue?.requiresToolUse === true && !issue.requiredTool && issue.code === 'scope' && input.evidenceReadRangeFormat === 'paged' && input.evidenceReadRanges?.length) {
        return {...issue, requiredTool: 'context_evidence_catalog' as const};
      }
      return issue;
    }} : {}),
  };
}

/** Copy the Host ledger at evaluation time; neither model JSON nor validators own it. */
export function snapshotHostEvidence(source: HostEvidenceSnapshot): HostEvidenceSnapshot {
  const snapshot = structuredClone({
    records: new Map(source.records), deliveredRanges: source.deliveredRanges,
    imageReadReceipts: source.imageReadReceipts, sourceContextDependencies: source.sourceContextDependencies,
    evidenceDependencies: source.evidenceDependencies, trace: source.trace,
    deliveredCharacters: source.deliveredCharacters,
    ...(source.evidenceAnchors ? {evidenceAnchors: source.evidenceAnchors} : {}),
    ...(source.reportFiles ? {reportFiles: source.reportFiles} : {}),
  });
  for (const [id, record] of source.records) copyEvidencePresentation(record, snapshot.records.get(id)!);
  return snapshot;
}

/** The single parse -> coverage restoration -> domain validation pipeline. */
async function buildHostOutput(input: Omit<HostOutputInput, 'identity'> & {runId: string; includeReadRanges?: boolean}): Promise<AgentAnswer> {
  const evidence = snapshotHostEvidence(input.evidence);
  const allowObjectStructuredAnswer =
    Boolean(input.policy.structuredAnswer) ||
    input.policy.responseMode === 'memory-extraction' ||
    input.policy.responseMode === 'calendar-extraction' ||
    (input.policy.responseMode === 'other' && Boolean(input.policy.validateOutput));
  const extraCitationText = evidence.reportFiles
    ? [evidence.reportFiles.markdown, evidence.reportFiles.html].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n')
    : undefined;
  const parsed = parseAnswer(input.candidate.text, evidence.records, {draft: input.policy.assistantDraft === true,currentInstruction:input.policy.assistantCurrentInstruction===true,currentAction:Boolean(input.policy.ownerActionTargets?.length),selectChatMemory:input.policy.selectChatMemory===true,
    allowBareStructuredAnswer:input.policy.structuredAnswer?.allowBare===true&&Boolean(input.policy.validateOutput),
    allowObjectStructuredAnswer,
    strictAnchorQuotes:input.policy.responseMode==='memory-extraction'||input.policy.structuredAnswer?.strictAnchorQuotes===true,
    streamMarkdown: input.policy.streamMarkdown === true && !input.policy.structuredAnswer && (input.policy.responseMode ?? (input.policy.skill ? 'other' : 'answer')) === 'answer',
    ...(extraCitationText ? {extraCitationText} : {}),
    ...(evidence.evidenceAnchors?.length ? {evidenceAnchors: evidence.evidenceAnchors} : {})});
  const result: AgentAnswer = {
    ...parsed,
    answer: input.policy.responseMode==='memory-extraction'
      ? normalizeMemoryAnswer(parsed.answer,input.policy.taskContext,evidence)
      : restoreMemoryCoverageKeys(parsed.answer, input.policy.taskContext),
    imageReadReceipts: [...evidence.imageReadReceipts],
    ...(input.includeReadRanges !== false ? {evidenceReadRanges: [...evidence.deliveredRanges]} : {}),
    sourceContextDependencies: [...evidence.sourceContextDependencies],
    evidenceDependencies: evidence.evidenceDependencies,
    trace: [...evidence.trace],
    contextUsage: {...input.contextUsage, toolResults: evidence.deliveredCharacters},
    runId: input.runId,
  };
  // A trusted asynchronous domain validator receives a detached view, not a way
  // to replace the base parser's answer, ledger or final result by mutation.
  await validateHostOutput(input.policy, structuredClone(result));
  return result;
}

export function evaluateHostOutput(input: HostOutputInput): Promise<AgentAnswer> {
  return buildHostOutput({...input, runId: input.identity.runId});
}

async function decide(evaluate: () => Promise<AgentAnswer>): Promise<HostOutputDecision> {
  try { return {kind: 'accepted', result: await evaluate()}; }
  catch (error) {
    if (!(error instanceof AgentResponseError)) throw error;
    return {kind: 'rejected', reason: error.reason, feedback: error.message, ...(error.requiresToolUse ? {requiresToolUse: true} : {}),
      ...(error.requiredTool ? {requiredTool: error.requiredTool} : {}), ...(error.rejection ? {rejection:error.rejection} : {}), ...(error.memoryRepair ? {memoryRepair: error.memoryRepair} : {})};
  }
}

export function createHostOutputProvider(): HostOutputProvider {
  return Object.freeze({evaluate: (input: HostOutputInput) => decide(() => evaluateHostOutput(input))});
}
