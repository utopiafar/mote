import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const SearchWorkspace=React.lazy(()=>import('./SearchWorkspace').then(module=>({default:module.SearchWorkspace})));
const searchStyles=new URL('../../library.css?no-inline',import.meta.url).href;
function SearchStyles(){return <link rel="stylesheet" href={searchStyles} precedence="default"/>;}

const pages:PageEntry[]=[
  {id:'search',route:'search',label:moteText('搜索资料'),featureId:'mote.search',render:({api,onOpen}:PageProps)=><><SearchStyles/><SearchWorkspace api={api} onOpen={onOpen}/></>},
];

export const search:BuiltinWebPlugin={id:'mote.search',pages};
