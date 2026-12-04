import {createElement,lazy} from 'react';
import {moteText} from '@mote/shared/i18n';
import type {PageEntry,PageProps} from '../features/types';
import type {BuiltinWebPlugin} from './types';

const loadSystem=()=>import('../features/system');
const preloadSystem=()=>{void loadSystem().catch(()=>undefined);};
const lazySystemPage=(id:string)=>lazy(()=>loadSystem().then(module=>{
  const entry=module.pages.find(page=>page.id===id)!;
  return {default:(props:PageProps)=>entry.render(props)};
}));

const HelpPage=lazySystemPage('help');
const LocalPreferencesPage=lazySystemPage('localPreferences');
const NotificationsPage=lazySystemPage('notifications');
const AboutPage=lazySystemPage('about');

const pages:PageEntry[]=[
  {id:'help',route:'help',label:moteText('版本与反馈'),featureId:'mote.system',preload:preloadSystem,render:(props:PageProps)=>createElement(HelpPage,props)},
  {id:'localPreferences',route:'preferences/session',label:moteText('外观、语言与会话'),featureId:'mote.system',preload:preloadSystem,render:(props:PageProps)=>createElement(LocalPreferencesPage,props)},
  {id:'notifications',route:'preferences/notifications',label:moteText('通知'),featureId:'mote.system',preload:preloadSystem,render:(props:PageProps)=>createElement(NotificationsPage,props)},
  {id:'about',route:'preferences',navItem:'settings',label:moteText('设置'),featureId:'mote.system',preload:preloadSystem,render:(props:PageProps)=>createElement(AboutPage,props)},
];

export const system:BuiltinWebPlugin={id:'mote.system',pages};
