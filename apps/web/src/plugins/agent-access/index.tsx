import {useEffect,useMemo} from 'react';
import type {Api} from '../../api';
import type {PageProps} from '../../features/types';
import {AgentInspector} from './AgentInspector';
import {AgentAccessContext} from './context';
import {AgentAccessController,createAgentAccessController} from './controller';

export {AgentInspector} from './AgentInspector';
export {AgentAccessController,createAgentAccessController} from './controller';
export type {AgentAccessControllerOptions,AgentAccessScope,AgentAccessSnapshot,AgentAccessState,AgentAccessTab} from './controller';
export {AgentAccessContext,type AgentAccessPluginContextValue} from './context';
export {useAgentAccess} from './hooks';
export {StartupPreview,RecordedInput} from './agent-view-input';
export {recordedCitationIds,recordedContext,recordedReads,recordedResponse,traceLabel} from './agent-view-trace';
export type {InitialContext,RecordedRead,TraceEvent} from './agent-view-trace';
export {ClientLoginApproval,type ClientLoginOutcome} from './ClientLoginApproval';
export {ProviderAuthorization} from './ProviderAuthorization';
export {RequestedDetails} from './RequestedDetails';

export interface AgentAccessPluginOptions {
  readonly api:Api;
  /** Test/consumer seam; defaults create the plugin-owned route controller. */
  readonly controller?:AgentAccessController;
}

/** The Agent access package owns the outward catalog, first-context preview,
 * retained-run reader and client login panel. Activate starts the route
 * controller; dispose releases the same instance. */
export function createAgentAccessPlugin(options:AgentAccessPluginOptions){
  const controller=options.controller??createAgentAccessController();
  const context={controller};
  let active=false;
  return {
    id:'mote.agent-view' as const,
    get controller():AgentAccessController{return controller;},
    get context():{controller:AgentAccessController}{return context;},
    activate():AgentAccessController{
      if(active)return controller;
      active=true;
      controller.start();
      return controller;
    },
    deactivate():void{
      if(!active)return;
      active=false;
      controller.stop();
    },
    dispose():void{
      active=false;
      controller.dispose();
    },
  };
}

export type AgentAccessPlugin=ReturnType<typeof createAgentAccessPlugin>;

/** The page boundary activates the factory-owned controller; the inspector
 * renders its snapshot. The inspector also exposes the current snapshot when
 * directly rendered without a plugin context. */
export function AgentAccessPage(props:PageProps){
  const plugin=useMemo(()=>createAgentAccessPlugin({api:props.api}),[props.api]);
  useEffect(()=>{
    plugin.activate();
    return()=>plugin.deactivate();
  },[plugin]);
  return <><AgentStyles/><AgentAccessContext.Provider value={plugin.context}><AgentInspector api={props.api} onOpen={props.onOpen} devices={props.devices}/></AgentAccessContext.Provider></>;
}

const agentStyles=new URL('../../agent-final.css?no-inline',import.meta.url).href;
function AgentStyles(){return <link rel="stylesheet" href={agentStyles} precedence="default"/>;}
