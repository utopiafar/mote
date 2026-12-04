import {moteText} from '@mote/shared/i18n';
import {useEffect,useMemo,type ReactNode} from 'react';
import type {Api} from '../../api';
import type {PageProps} from '../../features/types';
import {MaintenanceFrame} from '../../MaintenanceFrame';
import {ContentStorage} from './ContentStorage';
import {MaintenanceContext} from './context';
import {MaintenanceController,createMaintenanceController} from './controller';
import {StorageStatistics} from './StorageStatistics';
import {Usage} from './Usage';
import {UsageStatistics} from './UsageStatistics';
import {Vault} from './Vault';

export {ContentStorage} from './ContentStorage';
export {MaintenanceController,createMaintenanceController} from './controller';
export type {ContentStorageState,MaintenanceControllerOptions,MaintenanceReadName,MaintenanceSnapshot} from './controller';
export {MaintenanceContext,type MaintenancePluginContextValue} from './context';
export {useMaintenanceController,useMaintenanceSnapshot,useMaintenanceWatch} from './hooks';
export {provideMaintenanceDownload,maintenanceFailure,maintenanceTechnicalFailure,useMaintenanceTransfer} from './maintenance-transfer';
export {StorageStatistics} from './StorageStatistics';
export {Usage,UsageGroups,TurnUsage} from './Usage';
export {Vault} from './Vault';

export interface MaintenancePluginOptions {
  readonly api:Api;
  /** Test/consumer seam; defaults create the plugin-owned controller. */
  readonly controller?:MaintenanceController;
}

/** The maintenance package owns the low-frequency storage, statistics and
 * usage surfaces plus the durable archive handoff. Activate starts the
 * controller; dispose releases the same instance. */
export function createMaintenancePlugin(options:MaintenancePluginOptions){
  const controller=options.controller??createMaintenanceController({api:options.api});
  const context={controller};
  let active=false;
  return {
    id:'mote.maintenance' as const,
    get controller():MaintenanceController{return controller;},
    get context():{controller:MaintenanceController}{return context;},
    activate():MaintenanceController{
      if(active)return controller;
      active=true;
      controller.start();
      return controller;
    },
    deactivate():void{
      if(!active)return;
      active=false;
      controller.stop();
    },
    dispose():void{
      active=false;
      controller.dispose();
    },
  };
}

export type MaintenancePlugin=ReturnType<typeof createMaintenancePlugin>;

/** One plugin-owned controller spans the maintenance page and its embedded
 * storage details, so reads, polling and the transfer receipt share one scope. */
export function MaintenancePage({api,children}:{api:Api;children:ReactNode}){
  const plugin=useMemo(()=>createMaintenancePlugin({api}),[api]);
  useEffect(()=>{
    plugin.activate();
    return()=>plugin.deactivate();
  },[plugin]);
  return <MaintenanceContext.Provider value={plugin.context}>{children}</MaintenanceContext.Provider>;
}

const maintenanceStyles=[
  new URL('../../owner-maintenance.css?no-inline',import.meta.url).href,
  new URL('../../settings-ui.css?no-inline',import.meta.url).href,
];
const statisticsStyle=new URL('../../usage-statistics.css?no-inline',import.meta.url).href;
function MaintenanceStyles(){return <>{maintenanceStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}

export function VaultView({api,status,refresh,disconnect}:PageProps){
  return status?<><MaintenanceStyles/><MaintenancePage api={api}><MaintenanceFrame title={moteText('存储与备份')}><Vault api={api} embedded status={status} refresh={refresh} disconnect={disconnect}><ContentStorage api={api} onChange={refresh}/></Vault></MaintenanceFrame></MaintenancePage></>:null;
}
export function StatisticsView({api,onPage}:PageProps){
  return <><MaintenanceStyles/><MaintenancePage api={api}><StorageStatistics api={api} onUsage={()=>onPage("usage")}/></MaintenancePage></>;
}
export function UsageStatisticsView({api,onOpen}:PageProps){
  return <><MaintenanceStyles/><link rel="stylesheet" href={statisticsStyle} precedence="default"/><MaintenancePage api={api}><UsageStatistics api={api} onOpen={onOpen}/></MaintenancePage></>;
}
export function UsageView({api}:PageProps){
  return <><MaintenanceStyles/><MaintenancePage api={api}><Usage api={api}/></MaintenancePage></>;
}
