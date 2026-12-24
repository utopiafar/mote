import {AGENT_VIEW_ROUTE} from '@mote/shared/agent-view';
import {pageHash, pageRoutes} from '@mote/shared/web-shell';

export const aiAccessRoute = pageRoutes.connections + '/access';
export const agentInspectorRoute = AGENT_VIEW_ROUTE;

export function aiAccessHref(connection?: string) {
  return '#/' + aiAccessRoute + (connection ? '?' + new URLSearchParams({connection}) : '');
}

export function agentInspectorHref(origin?:boolean|{runId?:string;returnTo?:string}) {
  const hash = '#/' + agentInspectorRoute;
  if (typeof origin === 'boolean') return hash + (origin ? '?tab=input' : '');
  if (!origin) return hash;
  const runId = origin.runId?.trim();
  const query = new URLSearchParams({tab:runId?'input':'catalog'});
  if (runId) query.set('runId',runId);
  if (origin.returnTo) query.set('returnTo',origin.returnTo);
  return hash + '?' + query;
}

export const connectionsHref = pageHash('connections');
