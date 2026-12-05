import {collectedMaterialVersions,sourceItemKinds} from '@mote/shared/web-shell';
import React,{createElement,lazy} from 'react';
import type {ViewEntry,ViewProps} from '../features/types';
import type {BuiltinWebPlugin} from './types';

const SourceMaterialView=lazy(()=>import('../features/source-material').then(module=>({default:module.SourceMaterialView})));

const sourceMaterialViews:ViewEntry[]=[
  ...sourceItemKinds.flatMap(kind=>[1,2].map(version=>['mote.'+kind,version] as const)),
  ...Object.entries(collectedMaterialVersions),
].map(([kind,schemaVersion])=>({
  id:'source-item.'+kind.slice(5)+(schemaVersion===1?'':'.v2'),
  kind,
  schemaVersion,
  representation:'owner-material',
  render:(props:ViewProps)=>createElement(React.Suspense,{fallback:null},createElement(SourceMaterialView,{key:props.value.ref,...props})),
}));

export const sourceMaterialViewsPlugin:BuiltinWebPlugin={
  id:'mote.source-material-views',
  renderers:sourceMaterialViews,
};
