import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {Api} from '../../api';
import {modelSetupHref} from '../models-processing/ModelStartGuide';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadImports=()=>import('./Imports').then(module=>({default:module.Imports}));
const Imports=React.lazy(loadImports);
const importStyles=[new URL('../../imports-final.css?no-inline',import.meta.url).href];
function ImportStyles(){return <>{importStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}

const importOwners=new WeakMap<Api,number>();let nextImportOwner=0;
function importOwner(api:Api){let id=importOwners.get(api);if(id===undefined){id=++nextImportOwner;importOwners.set(api,id);}return id;}

export const pages:PageEntry[]=[
  {id:'imports',route:'library/import',label:moteText('导入'),section:'library',order:8,featureId:'mote.imports',preload:()=>{void loadImports().catch(()=>undefined);},render:({api,onPage,onOpen:setEvidenceId,timelineRevision,refresh}:PageProps)=><><ImportStyles/><Imports key={importOwner(api)} api={api} refreshVersion={timelineRevision} onOpen={setEvidenceId} onMemories={()=>onPage('assistantMemory')} onSettings={()=>{window.location.hash=modelSetupHref('providers',window.location.hash);}} onChanged={refresh}/></>},
];

export const intake:BuiltinWebPlugin={id:'mote.imports',pages};
