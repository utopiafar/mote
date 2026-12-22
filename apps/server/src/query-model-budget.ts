import {CONTEXT_COMPACTION,resolveCliPluginContextWindow,resolveTaskBudget,type ModelTaskKind} from '@mote/agent';
import type {ModelBudget} from '@mote/shared';
import type {ModelSettings} from '@mote/shared/models';
import type {PluginCliRuntimeHost} from './plugins/cli-runtime-host.js';

export type CliWindowHost=Pick<PluginCliRuntimeHost,'resolve'>;
type QueryBudgetSettings=Pick<ModelSettings,'maxTokens'|'contextWindow'|'protocol'|'model'|'pluginInstanceId'>;

export function declaredContextWindow(settings:QueryBudgetSettings,host?:CliWindowHost){
  if(settings.protocol==='cli-plugin'&&settings.pluginInstanceId&&settings.contextWindow===undefined)
    return resolveCliPluginContextWindow(host?.resolve(settings.pluginInstanceId)?.binding);
}

/** Pin the same window for preparation, summarization and provider dispatch. */
export function queryModelBudget(settings:QueryBudgetSettings,host?:CliWindowHost,taskKind:ModelTaskKind='chat'):ModelBudget{
  const resolved=resolveTaskBudget({...settings,declaredContextWindow:declaredContextWindow(settings,host),taskKind});
  return {
    contextWindow:resolved.contextWindow,
    maxTokens:resolved.maxOutputTokens,
    outputReserve:resolved.outputReserve,
    ...CONTEXT_COMPACTION,
    tokenCounting:'estimated',
    contextWindowSource:resolved.contextWindowSource,
  };
}
