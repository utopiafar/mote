import {AGENT_VIEW_NAVIGATION,AGENT_VIEW_PAGE_ID,AGENT_VIEW_PLUGIN_ID} from '@mote/shared/agent-view';
import {moteText} from '@mote/shared/i18n';
import {pageHash} from '@mote/shared/web-shell';
import {ArrowLeft} from 'lucide-react';
import {lazy} from 'react';
import type {BuiltinWebPlugin} from '../types';
import {agentBackHref} from './availability';
import {agentInspectorRoute} from './routes';

const loadAgentAccess=()=>import('./index').then(module=>({default:module.AgentAccessPage}));
const AgentAccessPage=lazy(loadAgentAccess);

function AgentViewOff(){
  return <section className="agent-final agent-recovery panel panel-pad">
    <h1>{moteText('Agent 视角尚未开启')}</h1>
    <p>{moteText('这是一个可选插件，可以查看 Agent 实际收到的上下文和工具读取记录。')}</p>
    <p>{moteText('你仍然可以在聊天中查看引用，也可以在「连接」中管理 AI 接入权限。')}</p>
    <div className="processing-actions">
      <a className="button primary" href={pageHash('skills')}>{moteText('前往插件中心开启')}</a>
      <a className="text-button" href={agentBackHref()}><ArrowLeft size={14} aria-hidden="true"/>{moteText('返回')}</a>
    </div>
  </section>;
}

export const agentAccess:BuiltinWebPlugin={
  id:AGENT_VIEW_PLUGIN_ID,
  pages:[{
    id:AGENT_VIEW_PAGE_ID,route:agentInspectorRoute,aliases:['agent'],section:'connections',featureId:AGENT_VIEW_PLUGIN_ID,
    label:AGENT_VIEW_NAVIGATION.label(),icon:AGENT_VIEW_NAVIGATION.icon,pinnable:AGENT_VIEW_NAVIGATION.pinnable,
    requires:[
      {host:'server',id:'http:GET:/api/agent-view/runs',version:'1'},
      {host:'server',id:'http:GET:/api/agent-view/catalog',version:'1'},
    ],
    preload:()=>{void loadAgentAccess().catch(()=>undefined);},
    renderUnavailable:()=> <AgentViewOff/>,
    render:props=><AgentAccessPage {...props}/>,
  }],
};
