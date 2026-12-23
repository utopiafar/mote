import { lazy } from 'react';
import {
  LIFE_PULSE_NAVIGATION, LIFE_PULSE_PAGE_ID, LIFE_PULSE_PLUGIN_ID, LIFE_PULSE_ROUTE,
} from '@mote/shared/life-pulse';
import type { BuiltinWebPlugin } from '../types';

const load = async () => {
  const [page] = await Promise.all([import('./LifePulsePage'), import('./life-pulse.css')]);
  return { default: page.LifePulsePage };
};
const LifePulsePage = lazy(load);

export const lifePulse: BuiltinWebPlugin = {
  id: LIFE_PULSE_PLUGIN_ID,
  pages: [{
    id: LIFE_PULSE_PAGE_ID, route: LIFE_PULSE_ROUTE, featureId: LIFE_PULSE_PLUGIN_ID,
    label: LIFE_PULSE_NAVIGATION.label(), navLabel: LIFE_PULSE_NAVIGATION.navLabel(), icon: LIFE_PULSE_NAVIGATION.icon,
    standalone: true, requires: ['http:GET:/api/plugins/life-pulse/summary'],
    preload: () => { void load().catch(() => undefined); },
    render: ({ api, onOpen, timelineRevision }) => <LifePulsePage api={api} onOpen={onOpen} revision={timelineRevision} />,
  }],
};
