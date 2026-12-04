import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadActivity=()=>import('./Activity').then(module=>({default:module.Activity}));
const loadActions=()=>import('./Actions').then(module=>({default:module.Actions}));
const preload=(loader:()=>Promise<unknown>)=>()=>{void loader().catch(()=>undefined);};
const Activity=React.lazy(loadActivity);
const Actions=React.lazy(loadActions);
const activityStyles=[
  new URL('../../activity-final.css?no-inline',import.meta.url).href,
  new URL('../../special-materials-final.css?no-inline',import.meta.url).href,
];
const actionStyles=[
  new URL('../../actions-final.css?no-inline',import.meta.url).href,
  new URL('../../settings-ui.css?no-inline',import.meta.url).href,
];
function ActivityStyles(){return <>{activityStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}
function ActionStyles(){return <>{actionStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}

export const pages:PageEntry[]=[
  {
    id:'activity',
    route:'activity',
    label:moteText('活动'),
    featureId:'mote.activity',
    preload:preload(loadActivity),
    render:({api,onPage,onOpen}:PageProps)=><><ActivityStyles/><Activity api={api} onNavigate={onPage} onOpen={onOpen}/></>,
  },
  {
    id:'actions',
    route:'actions',
    label:moteText('待办与日程'),
    featureId:'mote.actions',
    preload:preload(loadActions),
    render:({api,onOpen}:PageProps)=><><ActionStyles/><Actions api={api} onOpen={onOpen}/></>,
  },
];

export const work:BuiltinWebPlugin={id:'mote.work',pages};
