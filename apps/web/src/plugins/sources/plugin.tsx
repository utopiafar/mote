import {moteText} from '@mote/shared/i18n';
import {pageRoutes} from '@mote/shared';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';
import {aiAccessRoute} from '../agent-access/routes';

const connectionCatalogRoute=pageRoutes.connections+'/add';
const loadSourceCatalog=()=>import('./SourceCatalog').then(module=>({default:module.SourceCatalog}));
const loadLarkSettings=()=>import('./LarkSettings').then(module=>({default:module.LarkSettings}));
const loadConnections=()=>import('./Connections').then(module=>({default:module.Connections}));
const loadDevicePairing=()=>import('./Connections').then(module=>({default:module.DevicePairing}));
const loadConnectionWorkspace=()=>import('./index').then(module=>({default:(props:PageProps)=>module.sources.pages!.find(entry=>entry.id==='sources')!.render(props)}));
const preload=(loader:()=>Promise<unknown>)=>()=>{void loader().catch(()=>undefined);};
const SourceCatalog=React.lazy(loadSourceCatalog);
const LarkSettings=React.lazy(loadLarkSettings);
const Connections=React.lazy(loadConnections);
const DevicePairing=React.lazy(loadDevicePairing);
const ConnectionWorkspace=React.lazy(loadConnectionWorkspace);

const connectionStyles=[
  new URL('../../source-workspace.css?no-inline',import.meta.url).href,
  new URL('../../settings-ui.css?no-inline',import.meta.url).href,
  new URL('../../discovery-ui.css?no-inline',import.meta.url).href,
  new URL('../../device-workspace.css?no-inline',import.meta.url).href,
];
function PageStyles(){return <>{connectionStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}

const pages:PageEntry[]=[
  {
    id:'sourceCatalog',
    route:connectionCatalogRoute,
    label:moteText('新建'),
    section:'connections',
    order:0.5,
    featureId:'mote.sources',
    preload:preload(loadSourceCatalog),
    render:({api,onPage}:PageProps)=><><PageStyles/><SourceCatalog api={api} onPage={onPage}/></>,
  },
  {
    id:'sources',
    route:pageRoutes.connections,
    label:moteText('连接'),
    navItem:'connections',
    section:'connections',
    order:0,
    featureId:'mote.sources',
    preload:preload(loadConnectionWorkspace),
    render:(props:PageProps)=><ConnectionWorkspace {...props}/>,
  },
  {
    id:'lark',
    route:pageRoutes.lark,
    label:moteText('飞书'),
    section:'connections',
    order:3,
    featureId:'mote.sources',
    preload:preload(loadLarkSettings),
    render:({api,onPage}:PageProps)=><><PageStyles/><LarkSettings api={api} onSources={()=>onPage('sources')}/></>,
  },
];

export const sources:BuiltinWebPlugin={id:'mote.sources',pages};

const connectionsPages:PageEntry[]=[
  {
    id:'connections',
    route:aiAccessRoute,
    label:moteText('AI 接入'),
    section:'connections',
    order:2,
    featureId:'mote.connections',
    preload:preload(loadConnections),
    render:({api,devices}:PageProps)=><><PageStyles/><Connections key="chatbot" mode="chatbot" api={api} serverUrl={window.location.origin} devices={devices}/></>,
  },
  {
    id:'deviceConnections',
    route:pageRoutes.connections+'/pair',
    label:moteText('连接设备'),
    section:'library',
    order:1,
    featureId:'mote.connections',
    preload:preload(loadDevicePairing),
    render:({api,devices}:PageProps)=><><PageStyles/><DevicePairing key="device" api={api} serverUrl={window.location.origin} devices={devices}/></>,
  },
];

export const connections:BuiltinWebPlugin={id:'mote.connections',pages:connectionsPages};
