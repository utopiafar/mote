import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadSearchWorkspace=()=>import('./SearchWorkspace').then(module=>({default:module.SearchWorkspace}));
const SearchWorkspace=React.lazy(loadSearchWorkspace);

const pages:PageEntry[]=[
  {id:'search',route:'search',label:moteText('搜索资料'),featureId:'mote.search',preload:()=>{void loadSearchWorkspace().catch(()=>undefined);},render:({api,onOpen}:PageProps)=><SearchWorkspace api={api} onOpen={onOpen}/>},
];

export const search:BuiltinWebPlugin={id:'mote.search',pages};
