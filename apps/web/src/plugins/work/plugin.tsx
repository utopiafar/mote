import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadActivity=()=>import('./Activity').then(module=>({default:module.Activity}));
const loadActions=()=>import('./Actions').then(module=>({default:module.Actions}));
const preload=(loader:()=>Promise<unknown>)=>()=>{void loader().catch(()=>undefined);};
const Activity=React.lazy(loadActivity);
const Actions=React.lazy(loadActions);

export const pages:PageEntry[]=[
  {
    id:'activity',
    route:'activity',
    label:moteText('后台任务'),
    featureId:'mote.activity',
    preload:preload(loadActivity),
    render:({api,onPage,onOpen}:PageProps)=><Activity api={api} onNavigate={onPage} onOpen={onOpen}/>,
  },
  {
    id:'actions',
    route:'actions',
    label:moteText('待办与日程'),
    featureId:'mote.actions',
    preload:preload(loadActions),
    render:({api,onOpen}:PageProps)=><Actions api={api} onOpen={onOpen}/>,
  },
];

export const work:BuiltinWebPlugin={id:'mote.work',pages};
