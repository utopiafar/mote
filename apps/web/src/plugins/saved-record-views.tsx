import { moteText } from '@mote/shared/i18n';
import React from 'react';
import type { BuiltinWebPlugin } from './types';

const MemoryRecordPanel = React.lazy(() => import('../features/memory-record').then(module => ({ default: module.MemoryRecordPanel })));

export const savedRecordViews: BuiltinWebPlugin = {
  id: 'mote.saved-record-views',
  panels: [
    { id: 'memory.saved', kind: 'mote.memory', schemaVersion: 1, representation: 'saved-record', render: ({ value }) => <React.Suspense fallback={null}><MemoryRecordPanel record={JSON.parse(value.text)}/></React.Suspense> },
    { id: 'operation.saved', kind: 'mote.operation', schemaVersion: 1, representation: 'saved-record', render: ({ value }) => <details><summary>{moteText('保存记录（只读）')}</summary><pre className="feature-json">{value.text}</pre></details> },
  ],
};
