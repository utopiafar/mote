import {createBrowserAppearance} from '@mote/shared/web-shell';
export const webAppearance=createBrowserAppearance(typeof window==='undefined'?undefined:window);
