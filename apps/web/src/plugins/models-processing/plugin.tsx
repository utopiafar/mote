import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadServerSettings=()=>import('../../ServerSettings').then(module=>({default:module.ServerSettings}));
const loadProcessing=()=>import('./Processing').then(module=>({default:module.Processing}));
const ServerSettings=React.lazy(loadServerSettings);
const LazyProcessing=React.lazy(loadProcessing);
const modelSettingsStyles=new URL('../../model-settings.css?no-inline',import.meta.url).href;
const processingStyles=new URL('../../processing.css?no-inline',import.meta.url).href;
const modelStyles=[
  new URL('../../settings-ui.css?no-inline',import.meta.url).href,
  new URL('../../material-processing.css?no-inline',import.meta.url).href,
  new URL('../../discovery-ui.css?no-inline',import.meta.url).href,
];
function ModelStyles(){return <>{modelStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}

export const pages:PageEntry[]=[
  {
    id:'settings',
    route:'system/models',
    label:moteText('模型与服务'),
    section:'system',
    order:4,
    featureId:'mote.models',
    preload:()=>{void loadServerSettings().catch(()=>undefined);},
    render:({api,onPage,refresh}:PageProps)=><><link rel="stylesheet" href={modelSettingsStyles} precedence="default"/><ModelStyles/><ServerSettings api={api} onNavigate={onPage} onModelApplied={refresh}/></>,
  },
];

export const processingPages:PageEntry[]=[
  {
    id:'processing',
    route:'system/processing',
    label:moteText('技术执行记录'),
    featureId:'mote.processing',
    preload:()=>{void loadProcessing().catch(()=>undefined);},
    render:({api,onPage}:PageProps)=><><link rel="stylesheet" href={processingStyles} precedence="default"/><ModelStyles/><LazyProcessing api={api} onNavigate={onPage}/></>,
  },
];

export const models:BuiltinWebPlugin={id:'mote.models',pages};
export const processing:BuiltinWebPlugin={id:'mote.processing',pages:processingPages};
