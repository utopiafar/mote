/** Projection names shared by all vault backends and SSE subscribers. */
export const IDEAS_BASE_REVISION='ideas-base';
export const IDEAS_CONTENT_REVISION='ideas-content';
export const IDEAS_STARTED_REVISION='ideas-started';
export const LIBRARY_REVISION='library';
export const ASSISTANT_REVISION='assistant';
export const FOLLOWUP_REVISION='assistant-followup';
export const NAV_REVISION='nav';
export const OPERATIONS_REVISION='operations';
export const ACTIONS_REVISION='actions';
export const CONNECTIONS_REVISION='connections';
export const QUERY_REVISION='query';
export const CLIMATE_MAP_REVISION='climate-map';
export const MEMORY_RESULTS_REVISION='memory-results';
export const OWNER_QUESTIONS_REVISION='owner-questions';
export const PLUGIN_BUILDS_REVISION='plugin-builds';

export const ALL_SCOPES=[
  IDEAS_BASE_REVISION,
  IDEAS_CONTENT_REVISION,
  IDEAS_STARTED_REVISION,
  LIBRARY_REVISION,
  ASSISTANT_REVISION,
  FOLLOWUP_REVISION,
  NAV_REVISION,
  OPERATIONS_REVISION,
  ACTIONS_REVISION,
  CONNECTIONS_REVISION,
  QUERY_REVISION,
  CLIMATE_MAP_REVISION,
  MEMORY_RESULTS_REVISION,
  OWNER_QUESTIONS_REVISION,
  PLUGIN_BUILDS_REVISION,
] as const;
export type ProjectionScope=typeof ALL_SCOPES[number];
