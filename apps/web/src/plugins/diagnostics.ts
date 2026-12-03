import {createElement,lazy} from 'react';
import {moteText} from '@mote/shared/i18n';
import type {PageEntry,PageProps} from '../features/types';
import type {BuiltinWebPlugin} from './types';

const loadDiagnostics=()=>import('../features/diagnostics');
const DiagnosticsPage=lazy(()=>loadDiagnostics().then(module=>({
  default:(props:PageProps)=>module.pages[0].render(props),
})));

const pages:PageEntry[]=[
  {id:'developer',route:'system/diagnostics',label:moteText('运行与诊断'),section:'system',order:7,featureId:'mote.diagnostics',preload:()=>{void loadDiagnostics().catch(()=>undefined);},render:(props:PageProps)=>createElement(DiagnosticsPage,props)},
];

export const diagnostics:BuiltinWebPlugin={id:'mote.diagnostics',pages};
