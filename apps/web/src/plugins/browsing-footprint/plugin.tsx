import React from 'react';
import { moteText } from '@mote/shared/i18n';
import {
  BROWSING_FOOTPRINT_PAGE_ID,
  BROWSING_FOOTPRINT_PLUGIN_ID,
  BROWSING_FOOTPRINT_ROUTE,
} from '@mote/shared/browsing-footprint';
import type { PageEntry, PageProps } from '../../features/types';
import type { BuiltinWebPlugin } from '../types';

const loadBrowsingFootprint = () =>
  import('./BrowsingFootprintPage').then(module => ({ default: module.BrowsingFootprintPage }));
const BrowsingFootprintPage = React.lazy(loadBrowsingFootprint);

const pages: PageEntry[] = [
  {
    id: BROWSING_FOOTPRINT_PAGE_ID,
    route: BROWSING_FOOTPRINT_ROUTE,
    label: moteText('浏览足迹'),
    navLabel: moteText('足迹'),
    icon: 'footprints',
    standalone: true,
    featureId: BROWSING_FOOTPRINT_PLUGIN_ID,
    requires: ['http:GET:/api/plugins/browsing-footprint/summary'],
    preload: () => { void loadBrowsingFootprint().catch(() => undefined); },
    render: ({ api, onOpen }: PageProps) => <BrowsingFootprintPage api={api} onOpen={onOpen} />,
  },
];

export const browsingFootprint: BuiltinWebPlugin = {
  id: BROWSING_FOOTPRINT_PLUGIN_ID,
  pages,
};
