import React,{createElement,lazy} from 'react';
import type {ViewEntry} from '../features/types';
import type {BuiltinWebPlugin} from './types';

const OwnerQuestionWorkspace=lazy(()=>import('./memory/OwnerQuestions').then(module=>({default:module.OwnerQuestionWorkspace})));
const OwnerQuestionConversation=lazy(()=>import('./memory/OwnerQuestions').then(module=>({default:module.OwnerQuestionConversation})));
const OwnerQuestionLinks=lazy(()=>import('./memory/OwnerQuestions').then(module=>({default:module.OwnerQuestionLinks})));

const panels:ViewEntry[]=[
  {id:'owner-questions.standalone-detail',kind:'mote.ask.question',schemaVersion:1,representation:'standalone',requires:['http:GET:/api/owner-questions/:id','http:POST:/api/owner-questions/:id/reply'],render:({api,value,onOpen})=>createElement(React.Suspense,{fallback:null},createElement(OwnerQuestionWorkspace,{api,id:value.ref,onOpen}))},
  {id:'owner-questions.conversation',kind:'mote.ask.question',schemaVersion:1,representation:'workspace',requires:['http:GET:/api/owner-questions/:id','http:POST:/api/owner-questions/:id/reply'],render:({api,value,onOpen})=>createElement(React.Suspense,{fallback:null},createElement(OwnerQuestionConversation,{key:value.ref,api,id:value.ref,onOpen}))},
  {id:'owner-questions.work',kind:'mote.work.activity',schemaVersion:1,representation:'overview',requires:['http:GET:/api/owner-questions'],render:({api,value})=>createElement(React.Suspense,{fallback:null},createElement(OwnerQuestionLinks,{api,...value.operationIds?.length?{operationIds:value.operationIds.slice(0,100)}:{workId:value.ref}}))},
  {id:'owner-questions.material',kind:'mote.material.context',schemaVersion:1,representation:'source-context',requires:['http:GET:/api/owner-questions'],render:({api,value})=>createElement(React.Suspense,{fallback:null},createElement(OwnerQuestionLinks,{api,materialId:value.ref.split('@')[0].replace(/^material:/,'')}))},
];

export const ownerQuestionPanels:ViewEntry[]=panels;

export const ownerQuestions:BuiltinWebPlugin={
  id:'mote.owner-questions',
  panels,
};
