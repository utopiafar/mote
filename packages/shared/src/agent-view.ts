import { moteText } from './i18n.js';

export const AGENT_VIEW_PLUGIN_ID = 'mote.agent-view';
export const AGENT_VIEW_BUILD_ID = 'bundled:agent-view';
export const AGENT_VIEW_PAGE_ID = 'agentView';
export const AGENT_VIEW_ROUTE = 'connections/access/agent';

export const AGENT_VIEW_NAVIGATION = {
  label: () => moteText('Agent 视角'),
  icon: 'sparkles',
  group: 'system',
  pinnable: false,
} as const;
