import {moteText} from '@mote/shared/i18n';
import {pageRoutes} from '@mote/shared/web-shell';
import React from 'react';
import {queryString,errorMessage,type Activity} from '../../api';
import type {CollectionEntry,CollectionProps,PageEntry,PageProps} from '../../features/types';
import {Loading} from '../../Loading';
import {ErrorNotice} from '../../shell-primitives';
import {useResource} from '../../useResource';
import type {BuiltinWebPlugin} from '../types';

const loadArchive=()=>import('./Archive').then(module=>({default:module.Archive}));
const loadActivitySummary=()=>import('./Archive').then(module=>({default:module.ActivitySummary}));
const loadRecordTimeline=()=>import('./Archive').then(module=>({default:module.RecordTimeline}));
const loadLibraryMaterials=()=>import('./LibraryBrowse').then(module=>({default:module.LibraryMaterials}));
const loadCaptureSessions=()=>import('./CaptureSessions').then(module=>({default:module.CaptureSessions}));
const loadSources=()=>import('../sources/Sources').then(module=>({default:module.Sources}));
const loadFiles=()=>import('../intake/Files').then(module=>({default:module.Files}));
const loadMedia=()=>import('./Media').then(module=>({default:module.MediaActivitySummary}));
const loadCodingUploads=()=>import('../../CodingUploads').then(module=>({default:module.CodingUploads}));
const preload=(loader:()=>Promise<unknown>)=>()=>{void loader().catch(()=>undefined);};
const Archive=React.lazy(loadArchive);
const ActivitySummary=React.lazy(loadActivitySummary);
const RecordTimeline=React.lazy(loadRecordTimeline);
const LibraryMaterials=React.lazy(loadLibraryMaterials);
const CaptureSessions=React.lazy(loadCaptureSessions);
const Sources=React.lazy(loadSources);
const Files=React.lazy(loadFiles);
const MediaActivitySummary=React.lazy(loadMedia);
const CodingUploads=React.lazy(loadCodingUploads);

const libraryStyles=[
  new URL('../../library.css?no-inline',import.meta.url).href,
  new URL('../../library-final.css?no-inline',import.meta.url).href,
  new URL('../../special-materials-final.css?no-inline',import.meta.url).href,
];
function PageStyles(){return <>{libraryStyles.map(href=><link key={href} rel="stylesheet" href={href} precedence="default"/>)}</>;}

function ActivityCollection({api,range,revision,rangeSelectionKey}:CollectionProps){
  const continuity=rangeSelectionKey===undefined?undefined:JSON.stringify([rangeSelectionKey,range.deviceId]);
  const activity=useResource<Activity>(api,'/api/activity'+queryString(range),undefined,revision,continuity);
  if(activity.error)return <ErrorNotice text={errorMessage(activity.error)} retry={activity.refresh}/>;
  if(!activity.data)return <Loading/>;
  return <ActivitySummary activity={activity.data}/>;
}

export const collections:CollectionEntry[]=[
  {id:'coding-status',featureId:'mote.coding',get label(){return moteText('Coding 会话同步状态');},order:7,group:'processing',layout:'standalone',usesTimeRange:false,requires:['http:GET:/api/coding/uploads'],preload:preload(loadCodingUploads),render:props=><CodingUploads api={props.api} embedded onOpen={props.onOpen}/>},
  {id:'records',usesTimeRange:false,featureId:'mote.capture',label:moteText('原始采集记录'),order:1,group:'records',layout:'browser',requires:['http:GET:/api/capture-browser/timeline','http:GET:/api/capture-browser/timeline/members'],preload:preload(loadRecordTimeline),render:props=><RecordTimeline {...props} library onOpen={props.onOpen} selectedReference={props.selectedReference} onBrowseChanged={props.onBrowseChanged}/>},
  {id:'materials',usesTimeRange:false,featureId:'mote.materials',label:moteText('全部资料'),order:0,group:'browse',layout:'browser',requires:['http:GET:/api/library/browse'],preload:preload(loadLibraryMaterials),render:props=><LibraryMaterials {...props} selected={props.selectedReference} onSelect={props.onOpen} sourceBar={props.sourceBar} onImport={props.onImport} onAddDevice={props.onAddDevice}/>},
  {id:'segments',usesTimeRange:false,featureId:'mote.capture',label:moteText('片段'),order:1.5,group:'records',preload:preload(loadCaptureSessions),render:props=><CaptureSessions {...props}/>},
  {id:'sources',usesTimeRange:false,featureId:'mote.sources',label:moteText('来源资料'),order:2,group:'views',preload:preload(loadSources),render:props=><Sources {...props} mode="library" onImport={()=>{location.hash='/library/import';}}/>},
  {id:'files',usesTimeRange:false,featureId:'mote.files',label:moteText('文件与录音'),order:3,group:'views',preload:preload(loadFiles),render:props=><Files {...props}/>},
  {id:'activity',featureId:'mote.capture',label:moteText('应用活动'),order:4,group:'views',preload:preload(loadActivitySummary),render:props=><ActivityCollection {...props}/>},
  {id:'media',featureId:'mote.media',label:moteText('媒体播放'),order:5,group:'views',preload:preload(loadMedia),render:props=><MediaActivitySummary {...props}/>},
];

export const pages:PageEntry[]=[
  {
    id:'archive',
    route:pageRoutes.library,
    label:moteText('资料库'),
    navItem:'library',
    section:'library',
    order:0,
    featureId:'mote.library',
    preload:preload(loadArchive),
    render:({api,devices,activity,onOpen,onPage,range,rangeSelectionKey,archiveTab,setArchiveTab,timelineRevision,refresh}:PageProps)=>
      <><PageStyles/><Archive onChanged={refresh} tab={archiveTab} setTab={setArchiveTab} api={api} devices={devices} range={range} rangeSelectionKey={rangeSelectionKey} activity={activity} revision={timelineRevision} onOpen={onOpen} onPage={onPage}/></>,
  },
];

export const builtinCollections=collections;
export const library:BuiltinWebPlugin={id:'mote.library',pages,collections};
