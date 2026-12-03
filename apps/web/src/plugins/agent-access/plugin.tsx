import {moteText} from '@mote/shared/i18n';
import {ArrowRight,Eye} from 'lucide-react';
import React from 'react';
import type {HomeEntry,PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';
import {agentInspectorRoute} from './routes';

const loadAgentAccess=()=>import('./index').then(module=>({default:module.AgentAccessPage}));
const AgentAccessPage=React.lazy(loadAgentAccess);

const pages:PageEntry[]=[
  {id:'agentView',route:agentInspectorRoute,aliases:['agent'],section:'connections',label:moteText('Agent 视角'),featureId:'mote.agent-view',preload:()=>{void loadAgentAccess().catch(()=>undefined);},render:(props:PageProps)=><AgentAccessPage {...props}/>},
];

// Keep this small, read-only entry in the home bundle. An already-open home
// remains navigable when a deployment removes the previous hashed assets.
const homeEntries:HomeEntry[]=[
  {id:'agent-view',featureId:'mote.agent-view',order:0,render:({onPage})=><button className="home-agent-view" onClick={()=>onPage('agentView')}><span className="home-agent-icon"><Eye size={25}/></span><span><strong>{moteText('换个视角，看看 Agent 能看到什么')}</strong><small>{moteText('打开它的目录，查看首次上下文和实际读取。')}</small><span className="home-agent-layers">/context <span>memory</span><span>episodes</span><span>sources</span></span></span><ArrowRight size={20}/></button>},
];

export const agentAccess:BuiltinWebPlugin={id:'mote.agent-view',pages,home:homeEntries};
