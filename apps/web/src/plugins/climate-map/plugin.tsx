import React from 'react';
import { moteText } from '@mote/shared/i18n';
import { CLIMATE_MAP_PAGE_ID, CLIMATE_MAP_PLUGIN_ID, CLIMATE_MAP_ROUTE } from '@mote/shared/climate-map';
import type { PageEntry, PageProps } from '../../features/types';
import type { BuiltinWebPlugin } from '../types';

const loadClimateMap = () => import('./ClimateMapPage').then(module => ({ default: module.ClimateMapPage }));
const ClimateMapPage = React.lazy(loadClimateMap);

const pages: PageEntry[] = [
  {
    id: CLIMATE_MAP_PAGE_ID,
    route: CLIMATE_MAP_ROUTE,
    label: moteText('气候地图'),
    navLabel: moteText('心情'),
    icon: 'cloud-sun',
    standalone: true,
    featureId: CLIMATE_MAP_PLUGIN_ID,
    requires: ['http:GET:/api/climate-map/month'],
    preload: () => { void loadClimateMap().catch(() => undefined); },
    render: ({ api, onOpen, onPage }: PageProps) => <ClimateMapPage api={api} onOpen={onOpen} onPage={onPage} />,
  },
];

export const climateMap: BuiltinWebPlugin = {
  id: CLIMATE_MAP_PLUGIN_ID,
  pages,
};
