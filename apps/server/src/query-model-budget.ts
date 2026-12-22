import {codexContextCapacity,resolveTaskBudget,type ModelTaskKind} from '@mote/agent';
import type {ConversationSettings,ModelBudget} from '@mote/shared';
import type {ModelProtocol} from '@mote/shared/models';

export type QueryBudgetSettings = number | {
  maxTokens: number;
  contextWindow?: number;
  protocol?: ModelProtocol;
  model?: string;
  declaredContextWindow?: number;
  taskKind?: ModelTaskKind;
};

/** Unified query budget resolution across Model Profile capacity, runtime-known
 * capacity, and legacy conversation context preferences. */
export function queryModelBudget(settingsInput:QueryBudgetSettings,preferences:ConversationSettings['context']):ModelBudget{
 const settings=typeof settingsInput==='number'?{maxTokens:settingsInput}:settingsInput;
 const configuredWindow=settings.contextWindow??(preferences.contextWindowSource==='configured'&&preferences.contextWindow!==null?preferences.contextWindow:undefined);
 const resolved=resolveTaskBudget({
  protocol:settings.protocol,
  contextWindow:configuredWindow,
  maxTokens:settings.maxTokens,
  declaredContextWindow:settings.declaredContextWindow,
  codexCapacity:settings.protocol==='codex-app-server'&&settings.model?codexContextCapacity(settings.model,configuredWindow):undefined,
  taskKind:settings.taskKind??'chat',
 });
 return {
  contextWindow:resolved.contextWindow,
  maxTokens:resolved.maxOutputTokens,
  outputReserve:resolved.outputReserve,
  historyRatio:preferences.historyRatio,
  lowWatermarkRatio:preferences.lowWatermarkRatio,
  tokenCounting:'estimated',
  contextWindowSource:resolved.contextWindowSource,
 };
}
