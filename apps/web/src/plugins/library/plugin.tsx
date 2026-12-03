import {moteText} from '@mote/shared/i18n';
import {pageRoutes} from '@mote/shared';
import React from 'react';
import {queryString,errorMessage,type Activity} from '../../api';
import type {CollectionEntry,CollectionProps,PageEntry,PageProps} from '../../features/types';
import {Loading} from '../../Loading';
import {ErrorNotice} from '../../shell-primitives';
import {useResource} from '../../useResource';
import type {BuiltinWebPlugin} from '../types';

const Archive=React.lazy(()=>import('./Archive').then(module=>({default:module.Archive})));
const ActivitySummary=React.lazy(()=>import('./Archive').then(module=>({default:module.ActivitySummary})));
const RecordTimeline=React.lazy(()=>import('./Archive').then(module=>({default:module.RecordTimeline})));
const LibraryMaterials=React.lazy(()=>import('./LibraryBrowse').then(module=>({default:module.LibraryMaterials})));
const CaptureSessions=React.lazy(()=>import('./CaptureSessions').then(module=>({default:module.CaptureSessions})));
const Sources=React.lazy(()=>import('../sources/Sources').then(module=>({default:module.Sources})));
const Files=React.lazy(()=>import('../intake/Files').then(module=>({default:module.Files})));
const MediaActivitySummary=React.lazy(()=>import('./Media').then(module=>({default:module.MediaActivitySummary})));
const CodingUploads=React.lazy(()=>import('../../CodingUploads').then(module=>({default:module.CodingUploads})));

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

const collections:CollectionEntry[]=[
  {id:'coding-status',featureId:'mote.coding',get label(){return moteText('Coding 会话同步状态');},order:7,group:'processing',layout:'standalone',usesTimeRange:false,requires:['http:GET:/api/coding/uploads'],render:props=><CodingUploads api={props.api} embedded onOpen={props.onOpen}/>},
  {id:'records',usesTimeRange:false,featureId:'mote.capture',label:moteText('原始采集记录'),order:1,group:'records',layout:'browser',requires:['http:GET:/api/capture-browser/timeline','http:GET:/api/capture-browser/timeline/members'],render:props=><RecordTimeline {...props} library onOpen={props.onOpen} selectedReference={props.selectedReference} onBrowseChanged={props.onBrowseChanged}/>},
  {id:'materials',usesTimeRange:false,featureId:'mote.materials',label:moteText('全部资料'),order:0,group:'browse',layout:'browser',requires:['http:GET:/api/library/browse'],render:props=><LibraryMaterials {...props} selected={props.selectedReference} onSelect={props.onOpen} sourceBar={props.sourceBar} onImport={props.onImport} onAddDevice={props.onAddDevice}/>},
  {id:'segments',usesTimeRange:false,featureId:'mote.capture',label:moteText('片段'),order:1.5,group:'records',render:props=><CaptureSessions {...props}/>},
  {id:'sources',usesTimeRange:false,featureId:'mote.sources',label:moteText('来源资料'),order:2,group:'views',render:props=><Sources {...props} mode="library" onImport={()=>{location.hash='/library/import';}}/>},
  {id:'files',usesTimeRange:false,featureId:'mote.files',label:moteText('文件与录音'),order:3,group:'views',render:props=><Files {...props}/>},
  {id:'activity',featureId:'mote.capture',label:moteText('应用活动'),order:4,group:'views',render:props=><ActivityCollection {...props}/>},
  {id:'media',featureId:'mote.media',label:moteText('媒体播放'),order:5,group:'views',render:props=><MediaActivitySummary {...props}/>},
];

const pages:PageEntry[]=[
  {
    id:'archive',
    route:pageRoutes.library,
    label:moteText('资料库'),
    navItem:'library',
    section:'library',
    order:0,
    featureId:'mote.library',
    render:({api,devices,activity,onOpen,onPage,range,rangeSelectionKey,archiveTab,setArchiveTab,timelineRevision,refresh}:PageProps)=>
      <><PageStyles/><Archive onChanged={refresh} tab={archiveTab} setTab={setArchiveTab} api={api} devices={devices} range={range} rangeSelectionKey={rangeSelectionKey} activity={activity} revision={timelineRevision} onOpen={onOpen} onPage={onPage}/></>,
  },
];

export const library:BuiltinWebPlugin={id:'mote.library',pages,collections};
