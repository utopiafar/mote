import {moteText} from '@mote/shared/i18n';
import {pageRoutes} from '@mote/shared/web-shell';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadAskPage=()=>import('./index').then(module=>({default:module.AskPage}));
const AskPage=React.lazy(loadAskPage);

const pages:PageEntry[]=[
  {
    id:'ask',
    route:pageRoutes.chat,
    label:moteText('聊天'),
    navItem:'chat',
    featureId:'mote.ask',
    preload:()=>{void loadAskPage().catch(()=>undefined);},
    render:(props:PageProps)=><AskPage {...props}/>,
  },
];

export const ask:BuiltinWebPlugin={id:'mote.ask',pages};
