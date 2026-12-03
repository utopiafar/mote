import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadMaintenance=()=>import('./index');
const preloadMaintenance=()=>{void loadMaintenance().catch(()=>undefined);};
const VaultView=React.lazy(()=>loadMaintenance().then(module=>({default:({api,status,refresh,disconnect}:PageProps)=>module.storage.pages![0].render({api,status,refresh,disconnect} as PageProps)})));
const StatisticsView=React.lazy(()=>loadMaintenance().then(module=>({default:(props:PageProps)=>module.storage.pages![1].render(props)})));
const UsageStatisticsView=React.lazy(()=>loadMaintenance().then(module=>({default:(props:PageProps)=>module.usage.pages![0].render(props)})));
const UsageView=React.lazy(()=>loadMaintenance().then(module=>({default:(props:PageProps)=>module.usage.pages![1].render(props)})));

const storagePages:PageEntry[]=[
  {id:'vault',route:'system/storage',get label(){return moteText('存储与备份');},section:'system',order:6,featureId:'mote.storage',preload:preloadMaintenance,render:(props:PageProps)=><VaultView {...props}/>},
  {id:'statistics',route:'system',get label(){return moteText('运行状态与空间');},section:'system',order:0,featureId:'mote.storage',preload:preloadMaintenance,render:(props:PageProps)=><StatisticsView {...props}/>},
];

const usagePages:PageEntry[]=[
  {id:'usageStatistics',route:'system/usage-statistics',get label(){return moteText('使用统计');},section:'system',order:5,featureId:'mote.usage',preload:preloadMaintenance,render:(props:PageProps)=><UsageStatisticsView {...props}/>},
  {id:'usage',route:'system/usage',label:moteText('用量与费用'),section:'system',order:5,featureId:'mote.usage',preload:preloadMaintenance,render:(props:PageProps)=><UsageView {...props}/>},
];

export const storage:BuiltinWebPlugin={id:'mote.storage',pages:storagePages};
export const usage:BuiltinWebPlugin={id:'mote.usage',pages:usagePages};
