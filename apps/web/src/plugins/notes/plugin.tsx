import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadNotes=()=>import('./Notes').then(module=>({default:module.Notes}));
const Notes=React.lazy(loadNotes);
const notesStyles=new URL('../../notes.css?no-inline',import.meta.url).href;

const pages:PageEntry[]=[
  {
    id:'notes',
    route:'library/notes',
    label:moteText('记录'),
    section:'library',
    order:5,
    featureId:'mote.notes',
    preload:()=>{void loadNotes().catch(()=>undefined);},
    render:({api,onOpen:setEvidenceId,timelineRevision,refresh}:PageProps)=><><link rel="stylesheet" href={notesStyles} precedence="default"/><Notes key={window.location.origin} api={api} namespace={window.location.origin} revision={timelineRevision} onOpen={setEvidenceId} onSaved={refresh}/></>,
  },
];

export const notes:BuiltinWebPlugin={id:'mote.notes',pages};
