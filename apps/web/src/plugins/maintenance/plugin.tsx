import {moteText} from '@mote/shared/i18n';
import React from 'react';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';

const loadMaintenance=()=>import('./index');
const preloadMaintenance=()=>{void loadMaintenance().catch(()=>undefined);};
const VaultView=React.lazy(()=>loadMaintenance().then(module=>({default:module.VaultView})));
const StatisticsView=React.lazy(()=>loadMaintenance().then(module=>({default:module.StatisticsView})));
const UsageStatisticsView=React.lazy(()=>loadMaintenance().then(module=>({default:module.UsageStatisticsView})));
const UsageView=React.lazy(()=>loadMaintenance().then(module=>({default:module.UsageView})));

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
