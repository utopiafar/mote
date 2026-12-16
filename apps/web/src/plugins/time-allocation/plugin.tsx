import React from 'react';
import { moteText } from '@mote/shared/i18n';
import {
  TIME_ALLOCATION_PAGE_ID,
  TIME_ALLOCATION_PLUGIN_ID,
  TIME_ALLOCATION_ROUTE,
} from '@mote/shared/time-allocation';
import type { PageEntry, PageProps } from '../../features/types';
import type { BuiltinWebPlugin } from '../types';

const loadTimeAllocation = () =>
  import('./TimeAllocationPage').then(module => ({ default: module.TimeAllocationPage }));
const TimeAllocationPage = React.lazy(loadTimeAllocation);

const pages: PageEntry[] = [
  {
    id: TIME_ALLOCATION_PAGE_ID,
    route: TIME_ALLOCATION_ROUTE,
    label: moteText('时间分配'),
    navLabel: moteText('时间'),
    icon: 'clock',
    standalone: true,
    featureId: TIME_ALLOCATION_PLUGIN_ID,
    requires: ['http:GET:/api/plugins/time-allocation/summary'],
    preload: () => { void loadTimeAllocation().catch(() => undefined); },
    render: ({ api }: PageProps) => <TimeAllocationPage api={api} />,
  },
];

export const timeAllocation: BuiltinWebPlugin = {
  id: TIME_ALLOCATION_PLUGIN_ID,
  pages,
};
