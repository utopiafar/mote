import {moteText} from '@mote/shared/i18n';
import React from 'react';
import {modelSetupHref} from '../models-processing/ModelStartGuide';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadInsights=()=>import('./Insights').then(module=>({default:module.Insights}));
const Insights=React.lazy(loadInsights);

const pages:PageEntry[]=[
  {
    id:'insights',
    route:'library/insights',
    label:moteText('发现'),
    featureId:'mote.insights',
    preload:()=>{void loadInsights().catch(()=>undefined);},
    render:({api,status,onOpen:setEvidenceId,range,timelineRevision,refresh}:PageProps)=><Insights api={api} refreshVersion={timelineRevision} range={range} configured={status?.agent.configured??false} onOpen={setEvidenceId} onSettings={()=>{window.location.hash=modelSetupHref('providers',window.location.hash);}} onChanged={refresh}/>,
  },
];

export const discovery:BuiltinWebPlugin={id:'mote.insights',pages};
