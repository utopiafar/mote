import {AGENT_VIEW_PAGE_ID} from '@mote/shared/agent-view';
import type {Api} from '../../api';
import {useDiscoveryState} from '../../DiscoveryLink';
import {resolveDiscoveryTarget} from '../../discovery-availability';
import {webFeatures} from '../../features/registry';
import {validatedReturnTarget} from '../../route-query';
import {agentInspectorHref,connectionsHref} from './routes';

export function useAgentViewHref(api:Api,origin?:{runId?:string;returnTo:string}){
  const state=useDiscoveryState(api,AGENT_VIEW_PAGE_ID);
  const returnTo=origin&&validatedReturnTarget(origin.returnTo,state.pages,state.collections);
  const href=agentInspectorHref(origin&&{runId:origin.runId,returnTo});
  return resolveDiscoveryTarget({pageId:AGENT_VIEW_PAGE_ID,href},state).href;
}

export function agentBackHref(){
  const query=new URLSearchParams(typeof window==='undefined'?'':window.location.hash.split('?')[1]);
  const target=query.getAll('returnTo');
  return (target.length===1&&validatedReturnTarget(target[0],webFeatures.pages().filter(page=>page.id!==AGENT_VIEW_PAGE_ID),webFeatures.collections()))||connectionsHref;
}
