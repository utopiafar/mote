import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadSearchWorkspace=()=>import('./SearchWorkspace').then(module=>({default:module.SearchWorkspace}));
const SearchWorkspace=React.lazy(loadSearchWorkspace);
const searchStyles=new URL('../../library.css?no-inline',import.meta.url).href;
function SearchStyles(){return <link rel="stylesheet" href={searchStyles} precedence="default"/>;}

const pages:PageEntry[]=[
  {id:'search',route:'search',label:moteText('搜索资料'),featureId:'mote.search',preload:()=>{void loadSearchWorkspace().catch(()=>undefined);},render:({api,onOpen}:PageProps)=><><SearchStyles/><SearchWorkspace api={api} onOpen={onOpen}/></>},
];

export const search:BuiltinWebPlugin={id:'mote.search',pages};
