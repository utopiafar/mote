import {AgentConfigurationError} from '../types.js';

/** No tokenizer is bundled with every provider. This strategy therefore
 * returns a deliberately conservative upper estimate and always reports that
 * it is an estimate; it is never presented as a tokenizer-exact count. */
export const TOKEN_COUNTING_STRATEGIES = ['conservative-unicode-v1'] as const;
export type TokenCountingStrategy = typeof TOKEN_COUNTING_STRATEGIES[number];
export const DEFAULT_TOKEN_COUNTING_STRATEGY: TokenCountingStrategy = 'conservative-unicode-v1';

export interface TokenEstimate {
  /** Conservative upper estimate in tokens. */
  tokens: number;
  unit: 'estimated_tokens';
  strategy: TokenCountingStrategy;
  exact: false;
}

/**
 * Conservative Unicode estimate. ASCII/code/JSON are charged at two tokens per
 * five code units; other BMP text at three tokens per two code points; astral
 * code points (most emoji) at three tokens each. The factors intentionally
 * leave headroom instead of pretending a fixed CJK/Latin ratio is exact.
 */
export function estimateTextTokens(text: string): TokenEstimate {
  if (typeof text !== 'string') throw new TypeError('Token estimates require text.');
  let ascii = 0, bmp = 0, astral = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x7f) ascii++;
    else if (codePoint <= 0xffff) bmp++;
    else astral++;
  }
  const tokens = Math.ceil(ascii * 2 / 5) + Math.ceil(bmp * 3 / 2) + astral * 3;
  return {tokens, unit: 'estimated_tokens', strategy: DEFAULT_TOKEN_COUNTING_STRATEGY, exact: false};
}

/** Estimate the exact JSON representation a provider receives. */
export function estimateSerializedTokens(value: unknown): TokenEstimate {
  const serialized = JSON.stringify(value);
  return estimateTextTokens(typeof serialized === 'string' ? serialized : '');
}

/** Both watermarks are fractions of the full window, including fixed costs.
 * Older serialized model budgets still carry these fields for compatibility. */
export const CONTEXT_COMPACTION = Object.freeze({historyRatio: 0.8, lowWatermarkRatio: 0.55});

export function contextWatermarks(contextWindow: number, fixedTokens: number) {
  const remaining = (ratio: number) => Math.max(0, Math.floor(contextWindow * ratio) - fixedTokens);
  return {target: remaining(CONTEXT_COMPACTION.historyRatio), lowWatermark: remaining(CONTEXT_COMPACTION.lowWatermarkRatio)};
}

export interface ContextBudgetUsage {
  systemTokens: number;
  toolSchemaTokens: number;
  currentInputTokens: number;
  toolReserveTokens: number;
  historyTokens: number;
}

export interface ContextBudgetInput {
  contextWindow: number;
  outputLimit: number;
  /** Vendor-specific completion/reasoning reserve. When present it replaces
   * outputLimit in the reserve; it is never added on top of it. */
  outputReserveTokens?: number;
  usage: ContextBudgetUsage;
}

export interface ContextBudgetResult {
  contextWindow: number;
  outputLimit: number;
  outputReserve: number;
  countingStrategy: TokenCountingStrategy;
  reserves: {
    system: number;
    tools: number;
    currentInput: number;
    output: number;
    toolReserve: number;
    total: number;
  };
  history: {
    /** History allowance before the whole request exceeds 80% of the window. */
    target: number;
    /** History allowance at 55% of the window after compaction. */
    lowWatermark: number;
    used: number;
    remaining: number;
    atOrOverTarget: boolean;
    overTarget: boolean;
    compactionRequired: boolean;
  };
  request: {
    total: number;
    fitsWindow: boolean;
    overflow: number;
    inputBudget: number;
    currentInputExceedsBudget: boolean;
  };
  status: 'fits' | 'compaction_required' | 'over_window';
}

function nonNegativeInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) throw new AgentConfigurationError(`Context budget ${name} must be a non-negative integer.`);
  return value;
}

export function calculateContextBudget(input: ContextBudgetInput): ContextBudgetResult {
  if (!Number.isInteger(input.contextWindow) || input.contextWindow < 1) throw new AgentConfigurationError('Context window must be a positive integer.');
  if (!Number.isInteger(input.outputLimit) || input.outputLimit < 1) throw new AgentConfigurationError('Output limit must be a positive integer.');
  const system = nonNegativeInteger('system tokens', input.usage.systemTokens);
  const tools = nonNegativeInteger('tool schema tokens', input.usage.toolSchemaTokens);
  const currentInput = nonNegativeInteger('current input tokens', input.usage.currentInputTokens);
  const toolReserve = nonNegativeInteger('tool reserve tokens', input.usage.toolReserveTokens);
  const historyUsed = nonNegativeInteger('history tokens', input.usage.historyTokens);
  const outputReserve = nonNegativeInteger('output reserve tokens', input.outputReserveTokens ?? input.outputLimit);
  const reserveTotal = system + tools + currentInput + outputReserve + toolReserve;
  const {target: historyTarget, lowWatermark} = contextWatermarks(input.contextWindow, reserveTotal);
  const total = reserveTotal + historyUsed;
  const overflow = Math.max(0, total - input.contextWindow);
  const overTarget = historyUsed > historyTarget;
  const atOrOverTarget = historyUsed >= historyTarget;
  const inputBudget = Math.max(0, input.contextWindow - (system + tools + outputReserve + toolReserve));
  const currentInputExceedsBudget = currentInput > inputBudget;
  const fitsWindow = overflow === 0;
  return {
    contextWindow: input.contextWindow,
    outputLimit: input.outputLimit,
    outputReserve,
    countingStrategy: DEFAULT_TOKEN_COUNTING_STRATEGY,
    reserves: {system, tools, currentInput, output: outputReserve, toolReserve, total: reserveTotal},
    history: {
      target: historyTarget,
      lowWatermark,
      used: historyUsed,
      remaining: Math.max(0, historyTarget - historyUsed),
      atOrOverTarget,
      overTarget,
      compactionRequired: overTarget,
    },
    request: {total, fitsWindow, overflow, inputBudget, currentInputExceedsBudget},
    status: !fitsWindow ? 'over_window' : overTarget ? 'compaction_required' : 'fits',
  };
}
